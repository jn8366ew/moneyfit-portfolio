-- 파일 JSON을 거래마다 정렬하면 임시 파일 크기가 행 수의 제곱에 비례해 커진다.
-- 정렬 전에 행별로 필요한 값만 확정한다. 기존 함수의 소유자와 실행 권한은 그대로 둔다.

-- 20261225010000의 판정 함수. 마지막 비교값 생성만 변경한다.
create or replace function private.judge_import(p_job jsonb, p_suggestions jsonb default null) returns jsonb
language plpgsql stable
set search_path = ''
as $$
declare
  v_owner uuid := private.jwt_owner_id();
  v_generation integer;
  v_batch jsonb;
  v_batch_id uuid;
  v_instrument uuid;
  v_institution text;
  v_error text;
  v_digest bytea;
  v_precedence timestamptz;
  v_start date;
  v_end date;
  v_rows private.import_evidence[];
  v_row private.import_evidence;
  -- 이번 작업에서 새로 생길 근거(정상 배치의 행)
  v_virtual private.import_evidence[] := '{}';
  v_out text[];
  v_ref text[];
  v_reason text[];
  v_count integer;
  v_text text;
  v_same_batch uuid;
  -- 되찾을 수 있는 근거(⑥, ⑦): 본인의 취소한 파일 근거 중 그 거래에 활성 근거가 없는 것
  v_cancelled private.import_evidence[];
  v_conflict boolean;
  v_e text;
  -- 새 거래 참조 → 되찾을 거래 ID(⑥, ⑦)
  v_reuse jsonb := '{}';
  v_reused text[] := '{}';
  -- ⑦ 후보가 있는 미연결 행의 판정과, 모호해서 새 거래로 둘 행의 참조
  v_candidates jsonb;
  v_item jsonb;
  v_ambiguous text[] := '{}';
  v_restore jsonb;
  -- 이번 작업의 모든 정상 행의 판정과 사유. v_virtual과 같은 순서다.
  v_row_out text[] := '{}';
  v_row_reason text[] := '{}';
  v_batches jsonb := '[]';
  v_final jsonb := '[]';
  v_batch_rows jsonb;
  v_items jsonb := '[]';
  v_batch_items jsonb;
  v_entries jsonb;
  v_totals jsonb;
  -- 정상 배치의 파일 지문(작업 순서). 확인이 필요하면 비교값에 넣는다(M1).
  v_inputs jsonb := '[]';
  -- 행 참조(배치/행) → 새 거래에 적용할 자동 유형
  v_kinds jsonb := '{}';
begin
  if v_owner is null then
    raise exception '로그인이 필요합니다.' using errcode = '42501';
  end if;
  select l.generation into v_generation from public.ledgers l where l.owner_id = v_owner;
  if not found then
    raise exception '발급된 원장이 없습니다.' using errcode = 'MF006';
  end if;

  -- 작업 구조가 잘못되면 작업 전체를 거절한다. ID는 uuid로 바꿔 대소문자와 관계없이 중복을 본다.
  -- 같은 금융수단의 파일은 한 작업에 하나만 받는다.
  if p_job is null or jsonb_typeof(p_job) <> 'object' then
    raise exception '입력이 잘못됐습니다.' using errcode = 'MF001';
  end if;
  if exists (select from jsonb_object_keys(p_job) k where k not in ('jobId', 'batches'))
    or not coalesce(jsonb_typeof(p_job -> 'jobId') = 'string' and pg_input_is_valid(p_job ->> 'jobId', 'uuid'), false)
    or not coalesce(jsonb_typeof(p_job -> 'batches') = 'array' and jsonb_array_length(p_job -> 'batches') > 0, false)
  then
    raise exception '입력이 잘못됐습니다.' using errcode = 'MF001';
  end if;
  if exists (
    select from jsonb_array_elements(p_job -> 'batches') b
    where not coalesce(
      jsonb_typeof(b) = 'object'
      and jsonb_typeof(b -> 'batchId') = 'string' and pg_input_is_valid(b ->> 'batchId', 'uuid')
      and jsonb_typeof(b -> 'instrumentId') = 'string' and pg_input_is_valid(b ->> 'instrumentId', 'uuid'),
      false
    )
  ) or (
    select count(distinct (b ->> 'batchId')::uuid) <> count(*) or count(distinct (b ->> 'instrumentId')::uuid) <> count(*)
    from jsonb_array_elements(p_job -> 'batches') b
  ) then
    raise exception '입력이 잘못됐습니다.' using errcode = 'MF001';
  end if;
  if exists (
    select from jsonb_array_elements(p_job -> 'batches') b
    where not exists (
      select from public.instruments i where i.owner_id = v_owner and i.id = (b ->> 'instrumentId')::uuid
    )
  ) then
    raise exception '금융수단을 찾을 수 없습니다.' using errcode = 'MF004';
  end if;

  if p_suggestions is not null then
    v_kinds := private.suggested_kinds(v_owner, p_job, p_suggestions);
    if v_kinds is null then
      return jsonb_build_object('status', 'stale_rules');
    end if;
  end if;

  for v_batch in select b from jsonb_array_elements(p_job -> 'batches') with ordinality t (b, n) order by n loop
    v_batch_id := (v_batch ->> 'batchId')::uuid;
    v_instrument := (v_batch ->> 'instrumentId')::uuid;
    select i.institution into v_institution from public.instruments i where i.owner_id = v_owner and i.id = v_instrument;
    v_error := private.import_batch_error(v_batch, v_institution);

    if v_error is null then
      v_digest := private.import_batch_digest(v_batch);
      v_start := (v_batch ->> 'rangeStart')::date;
      v_end := (v_batch ->> 'rangeEnd')::date;
      -- 같은 내용의 배치가 전에 있었으면(활성 여부와 무관) 그중 가장 이른 우선순위 시각을 이어받는다.
      select coalesce(min(b.precedence_at), now()) into v_precedence
      from public.batches b where b.owner_id = v_owner and b.content_digest = v_digest;

      -- 새 행. 대응 키가 같은 행끼리 파일 안에서 1부터 순번을 매긴다. 유형은 원본 값이다.
      select coalesce(array_agg(row(
          null, v_batch_id, r."rowNo", v_instrument, v_digest, v_precedence, r.day, r."timeKey", r.merchant, r.kind, r.status,
          r."amountKrw", r."originalAmount", r."originalCurrency", r."bankOutflow", r.occurrence, r."approvalNo"
        )::private.import_evidence order by r."rowNo"), '{}')
      into v_rows
      from (
        select x.*, row_number() over (
          partition by x.day, x."timeKey", x.merchant, x."amountKrw", x."originalAmount", x."originalCurrency",
            x.kind, x.status, x."bankOutflow"
          order by x."rowNo"
        )::integer as occurrence
        from jsonb_to_recordset(v_batch -> 'rows') as x (
          "rowNo" integer, day date, "timeKey" text, merchant text, kind public.entry_kind, status public.evidence_status,
          "amountKrw" bigint, "originalAmount" numeric, "originalCurrency" text, "bankOutflow" boolean, "approvalNo" text
        )
      ) r;
      v_count := cardinality(v_rows);

      -- ① 같은 파일: 내용 지문이 같고 근거가 있는 활성 배치 중 우선순위가 가장 이른 것
      select b.id into v_same_batch
      from public.batches b
      where b.owner_id = v_owner and b.active and b.source = 'file' and b.instrument_id = v_instrument
        and b.content_digest = v_digest
        and exists (select from public.evidence e where e.owner_id = v_owner and e.batch_id = b.id)
      order by b.precedence_at, b.id
      limit 1;
      if found then
        v_out := array_fill('existing'::text, array[v_count]);
        v_reason := array_fill('same_file'::text, array[v_count]);
        v_ref := array(
          select e.entry_id::text
          from unnest(v_rows) with ordinality u
          left join public.evidence e on e.owner_id = v_owner and e.batch_id = v_same_batch and e.row_no = u.row_no
          order by u.ordinality
        );
      else
        -- ② n번째 대응. 행마다 (판정, 연결 거래, 사유)를 한 번에 계산한다.
        with input as (
          select u.ordinality as j, u.occurrence,
            jsonb_build_array(u.day, u.time_key, u.merchant, u.amount_krw, u.original_amount, u.original_currency, u.kind,
              u.status, u.bank_outflow) as key
          from unnest(v_rows) with ordinality u
        ),
        pool as (
          select s.key, s.entry_ref, s.occurrence
          from (
            select e.entry_id::text as entry_ref,
              jsonb_build_array(e.day, e.time_key, e.merchant, e.amount_krw, e.original_amount, e.original_currency, e.kind,
                e.status, e.bank_outflow) as key,
              row_number() over (
                partition by e.batch_id, e.day, e.time_key, e.merchant, e.amount_krw, e.original_amount, e.original_currency,
                  e.kind, e.status, e.bank_outflow
                order by e.row_no
              )::integer as occurrence
            from public.evidence e
            join public.batches b on b.owner_id = e.owner_id and b.id = e.batch_id
            where e.owner_id = v_owner and b.owner_id = v_owner and b.active and b.source = 'file'
              and b.instrument_id = v_instrument and e.day >= v_start and e.day < v_end
          ) s
          where s.key in (select i.key from input i)
        ),
        first_seen as (
          select p.key, p.entry_ref, min(p.occurrence) as occurrence from pool p group by p.key, p.entry_ref
        ),
        per_key as (select f.key, count(*) as m from first_seen f group by f.key),
        per_level as (
          select f.key, f.occurrence, array_agg(f.entry_ref) as refs from first_seen f group by f.key, f.occurrence
        ),
        judged as (
          select i.j,
            case when i.occurrence > coalesce(k.m, 0) then 'new'
              when cardinality(l.refs) = 1 then 'existing'
              else 'conflict' end as state,
            l.refs[1] as ref
          from input i
          left join per_key k on k.key = i.key
          left join per_level l on l.key = i.key and l.occurrence = i.occurrence
        )
        select coalesce(bool_or(s.state = 'conflict'), false),
          coalesce(array_agg(case when s.state = 'existing' then 'existing' end order by s.j), '{}'),
          coalesce(array_agg(case when s.state = 'existing' then s.ref end order by s.j), '{}'),
          coalesce(array_agg(case when s.state = 'existing' then 'occurrence' end order by s.j), '{}')
        into v_conflict, v_out, v_ref, v_reason
        from judged s;
        if v_conflict then
          v_error := 'occurrence_conflict';
        end if;
      end if;
    end if;

    -- 오류 배치. 행 번호는 올바른 양의 정수일 때만 돌려준다(소수·문자열·범위 밖 값은 null).
    if v_error is not null then
      select coalesce(jsonb_agg(jsonb_build_object(
          'rowNo', case when jsonb_typeof(r -> 'rowNo') = 'number' and r ->> 'rowNo' ~ '^[1-9][0-9]{0,9}$'
            and pg_input_is_valid(r ->> 'rowNo', 'integer') then r -> 'rowNo' end,
          'outcome', 'error', 'entryRef', null, 'reason', null
        ) order by n), '[]'),
        coalesce(jsonb_agg(jsonb_build_object('o', 'error')), '[]')
      into v_text, v_batch_items
      from jsonb_array_elements(case when jsonb_typeof(v_batch -> 'rows') = 'array' then v_batch -> 'rows' else '[]' end)
        with ordinality t (r, n);
      v_items := v_items || v_batch_items;
      v_batches := v_batches || jsonb_build_array(jsonb_build_object(
        'batchId', v_batch_id, 'status', 'error', 'reason', v_error, 'rows', v_text::jsonb,
        'summary', private.import_summary(v_batch_items)
      ));
      continue;
    end if;

    -- 연결되지 않은 행은 새 거래다. 새 거래 참조는 "배치ID/행번호"라 기존 거래 ID(uuid)와 겹치지 않는다.
    for i in 1 .. v_count loop
      v_out[i] := coalesce(v_out[i], 'new');
      if v_ref[i] is null then
        v_ref[i] := format('%s/%s', v_batch_id, (v_rows[i]).row_no);
      end if;
      v_row := v_rows[i];
      v_row.entry_ref := v_ref[i];
      v_virtual := v_virtual || v_row;
    end loop;
    v_row_out := v_row_out || v_out;
    v_row_reason := v_row_reason || v_reason;
    v_inputs := v_inputs || to_jsonb(encode(v_digest, 'hex'));
    v_batches := v_batches || jsonb_build_array(jsonb_build_object('batchId', v_batch_id, 'status', 'ok', 'reason', null));
  end loop;

  -- ⑥과 ⑦의 후보를 한 번만 모은다. 활성 근거를 조인으로 확인하면 DB 통계가 실제보다 적을 때 근거 수의 제곱만큼 반복한다.
  -- not in은 활성 거래 ID의 해시를 한 번만 만들어 통계와 관계없이 근거 수에 비례한다. entry_id는 null이 아니다.
  select coalesce(array_agg(row(
      e.entry_id::text, e.batch_id, e.row_no, b.instrument_id, b.content_digest, b.precedence_at, e.day, e.time_key, e.merchant,
      e.kind, e.status, e.amount_krw, e.original_amount, e.original_currency, e.bank_outflow, null, e.approval_no
    )::private.import_evidence), '{}')
  into v_cancelled
  from public.evidence e
  join public.batches b on b.owner_id = e.owner_id and b.id = e.batch_id
  where e.owner_id = v_owner and b.owner_id = v_owner and not b.active and b.source = 'file'
    and e.entry_id not in (
      select a.entry_id from public.evidence a
      where a.owner_id = v_owner
        and a.batch_id = any (array(select ab.id from public.batches ab where ab.owner_id = v_owner and ab.active))
    );

  -- ⑥ 취소했던 거래의 재사용(같은 파일). 새 거래에 연결된 행이 비활성 배치에 같은 내용 지문·같은 행 번호로 있었고
  -- 그 거래에 활성 근거가 없으면 그 거래에 새 근거를 붙인다. 여럿이면 가장 최근 배치의 것을 쓴다.
  for v_text, v_e in
    select x.entry_ref, e.entry_ref
    from unnest(v_virtual) x
    join unnest(v_cancelled) e on e.content_digest = x.content_digest and e.row_no = x.row_no
    join public.batches b on b.owner_id = v_owner and b.id = e.batch_id
    where strpos(x.entry_ref, '/') > 0
    order by b.imported_at desc, b.id desc, x.entry_ref
  loop
    continue when v_reuse ? v_text or v_e = any (v_reused);
    v_reuse := v_reuse || jsonb_build_object(v_text, v_e);
    v_reused := v_reused || v_e;
  end loop;

  -- ⑦ 조회 기간이 다른 파일의 되찾기(Q1). ⑥ 뒤에도 새 거래인 행만 본다. 후보는 같은 소유자·금융수단의 비활성 파일 근거 중
  -- 원본 거래 조건이 같고, 그 거래에 활성 근거가 없으며, ⑥에서 이미 배정하지 않은 거래다. 근거 여러 개가 한 거래를 가리킬 수 있어
  -- 서로 다른 거래 ID를 센다.
  with unresolved as (
    select x.ordinality as j, x.entry_ref, x.batch_id, x.row_no, x.instrument_id, x.approval_no, x.day, x.time_key, x.merchant,
      x.amount_krw, x.original_amount, x.original_currency, x.kind, x.status, x.bank_outflow,
      jsonb_build_array(x.day, x.time_key, x.merchant, x.amount_krw, x.original_amount, x.original_currency, x.kind, x.status,
        x.bank_outflow) as key
    from unnest(v_virtual) with ordinality x
    where strpos(x.entry_ref, '/') > 0 and not v_reuse ? x.entry_ref
  ),
  candidate as (
    select u.j, e.entry_ref::uuid as entry_id, e.approval_no
    from unresolved u
    join unnest(v_cancelled) e on e.instrument_id = u.instrument_id and e.day = u.day and e.time_key = u.time_key and e.merchant = u.merchant
      and e.amount_krw is not distinct from u.amount_krw and e.original_amount is not distinct from u.original_amount
      and e.original_currency is not distinct from u.original_currency and e.kind = u.kind and e.status = u.status
      and e.bank_outflow = u.bank_outflow
    where e.entry_ref <> all (v_reused)
  ),
  per_row as (
    select u.j, u.entry_ref, u.batch_id, u.row_no, u.key,
      count(distinct c.entry_id) as n,
      coalesce(bool_or(u.approval_no is not null and c.approval_no is not null and c.approval_no <> u.approval_no), false)
        as approval_conflict,
      coalesce(jsonb_agg(distinct c.entry_id) filter (where c.entry_id is not null), '[]') as cands
    from unresolved u
    left join candidate c on c.j = u.j
    group by u.j, u.entry_ref, u.batch_id, u.row_no, u.key
  ),
  -- 같은 파일·같은 조건의 미연결 행 수(입력의 반복)와 거래마다 후보로 삼은 행 수(한 거래의 중복 배정)
  repeats as (select p.batch_id, p.key, count(*) as u from per_row p group by p.batch_id, p.key),
  shared as (
    select c.entry_id, count(distinct c.j) as rows from candidate c group by c.entry_id
  ),
  decided as (
    select p.j, p.entry_ref, p.batch_id, p.row_no, p.key, p.cands,
      p.n = 1 and r.u = 1 and not p.approval_conflict
        and (select s.rows from shared s where s.entry_id = (p.cands ->> 0)::uuid) = 1 as clear,
      case when p.approval_conflict then 'approval_conflict' when p.n > 1 then 'multiple_candidates'
        when r.u > 1 then 'repeated_rows' else 'shared_candidate' end as cause
    from per_row p
    join repeats r on r.batch_id = p.batch_id and r.key = p.key
    where p.n > 0
  )
  select coalesce(jsonb_agg(jsonb_build_object('j', d.j, 'ref', d.entry_ref, 'batchId', d.batch_id, 'rowNo', d.row_no,
      'key', d.key, 'candidates', d.cands, 'entry', case when d.clear then d.cands ->> 0 end,
      'cause', case when not d.clear then d.cause end) order by d.j), '[]')
  into v_candidates
  from decided d;

  for v_item in select x from jsonb_array_elements(v_candidates) x loop
    if v_item ->> 'entry' is not null then
      v_reuse := v_reuse || jsonb_build_object(v_item ->> 'ref', v_item ->> 'entry');
      v_reused := v_reused || (v_item ->> 'entry');
    else
      v_ambiguous := v_ambiguous || (v_item ->> 'ref');
    end if;
  end loop;

  -- 모호한 행. 같은 파일·같은 조건·같은 원인의 행을 한 묶음으로 알린다. 후보 ID는 확인 대상을 비교값에 묶는다.
  v_restore := jsonb_build_object(
    'required', cardinality(v_ambiguous) > 0,
    'rowCount', cardinality(v_ambiguous),
    'groups', coalesce((
      select jsonb_agg(jsonb_build_object('batchId', g.batch_id, 'rowNos', g.row_nos, 'candidateEntryIds', g.candidates,
          'cause', g.cause) order by g.first_j)
      from (
        select x ->> 'batchId' as batch_id, min((x ->> 'j')::integer) as first_j,
          jsonb_agg((x -> 'rowNo') order by (x ->> 'rowNo')::integer) as row_nos,
          (select jsonb_agg(c order by c) from jsonb_array_elements_text((array_agg(x -> 'candidates'))[1]) c) as candidates,
          x ->> 'cause' as cause
        from jsonb_array_elements(v_candidates) x
        where x ->> 'entry' is null
        group by x ->> 'batchId', x -> 'key', x ->> 'cause'
      ) g
    ), '[]')
  );

  if v_reuse <> '{}' then
    for i in 1 .. cardinality(v_virtual) loop
      v_row := v_virtual[i];
      v_row.entry_ref := coalesce(v_reuse ->> v_row.entry_ref, v_row.entry_ref);
      v_virtual[i] := v_row;
    end loop;
  end if;

  -- 배치별 행 결과와 건수. 되찾은 거래를 가리키는 신규 행은 reused, 모호해서 새 거래로 둘 행은 ambiguous다.
  for v_batch in select b from jsonb_array_elements(v_batches) with ordinality t (b, n) order by n loop
    if v_batch ->> 'status' = 'ok' then
      select coalesce(jsonb_agg(jsonb_build_object('rowNo', s.row_no, 'outcome', s.o, 'entryRef', s.entry_ref, 'reason', s.reason)
          order by s.j), '[]'),
        coalesce(jsonb_agg(jsonb_build_object('o', s.o, 'a', s.amount_krw)), '[]')
      into v_batch_rows, v_batch_items
      from (
        select u.j, u.row_no, u.entry_ref, u.amount_krw, u.o,
          case when u.o <> 'new' then u.reason when u.entry_ref = any (v_reused) then 'reused'
            when u.entry_ref = any (v_ambiguous) then 'ambiguous' end as reason
        from (
          select x.ordinality as j, x.batch_id, x.row_no, x.entry_ref, x.amount_krw,
            v_row_out[x.ordinality] as o, v_row_reason[x.ordinality] as reason
          from unnest(v_virtual) with ordinality x
        ) u
        where u.batch_id = (v_batch ->> 'batchId')::uuid
      ) s;
      v_items := v_items || v_batch_items;
      v_batch := v_batch || jsonb_build_object('rows', v_batch_rows, 'summary', private.import_summary(v_batch_items));
    end if;
    v_final := v_final || jsonb_build_array(v_batch);
  end loop;
  v_batches := v_final;

  -- 거래별 적용 전후 값. 유효 유형은 직접 지정 → 자동 → 원본 순이다. 활성 거래는 저장된 자동 유형을 유지한다. 새 거래와 되찾은
  -- 거래만 이번 제안으로 다시 정하며, 사용자가 직접 해제한 유형은 용도 미확인으로 둔다. 카테고리는 금액을 바꾸지 않아 넣지 않는다.
  select coalesce(jsonb_agg(jsonb_build_object(
      'entryRef', r.entry_ref,
      'before', case when b.entry_ref is not null then jsonb_build_object(
        'day', b.day, 'amountKrw', b.amount_krw::text, 'status', b.status, 'kind', coalesce(t.kind_override, t.auto_kind, b.kind),
        'originalAmount', b.original_amount::text, 'originalCurrency', b.original_currency,
        'outflowKrw', b.outflow_krw::text, 'outflowDay', b.outflow_day,
        'outflowInstrumentId', b.outflow_instrument_id
      ) end,
      'after', jsonb_build_object(
        'day', a.day, 'amountKrw', a.amount_krw::text, 'status', a.status, 'kind', coalesce(t.kind_override,
          case when b.entry_ref is not null then t.auto_kind when not coalesce(t.kind_cleared, false) then r.kind end, a.kind),
        'originalAmount', a.original_amount::text, 'originalCurrency', a.original_currency,
        'outflowKrw', a.outflow_krw::text, 'outflowDay', a.outflow_day, 'outflowInstrumentId', a.outflow_instrument_id
      ),
      'changed', b.entry_ref is not null and (b.day <> a.day or b.amount_krw is distinct from a.amount_krw
        or b.original_amount is distinct from a.original_amount or b.original_currency is distinct from a.original_currency),
      'held', t.hold_state is not null
    ) order by r.entry_ref), '[]')
  into v_entries
  from (
    select x.entry_ref, max(v_kinds ->> format('%s/%s', x.batch_id, x.row_no))::public.entry_kind as kind
    from unnest(v_virtual) x group by x.entry_ref
  ) r
  join private.entry_values(v_virtual) a on a.entry_ref = r.entry_ref
  left join private.entry_values('{}'::private.import_evidence[]) b on b.entry_ref = r.entry_ref
  left join public.entries t on t.owner_id = v_owner and t.id::text = r.entry_ref;

  v_totals := jsonb_build_object('before', private.import_totals(v_entries, 'before'),
    'after', private.import_totals(v_entries, 'after'));
  select coalesce(jsonb_agg(x - 'held' order by n), '[]') into v_entries
  from jsonb_array_elements(v_entries) with ordinality t (x, n);

  -- 비교 지문(A7). 행별 판정·연결 대상, 거래별 전후 값 전체, 모호한 행과 그 후보(Q1), generation으로 만든다.
  -- 확인이 필요한 작업만 파일 지문을 더한다(M1). 확인은 그 입력(승인번호·조회 기간 포함)에만 유효하다. 파일 지문은 입력에서만
  -- 계산하므로 무관한 원장 변경으로 바뀌지 않는다.
  return jsonb_build_object(
    'generation', v_generation,
    'batches', v_batches,
    'summary', private.import_summary(v_items),
    'entries', v_entries,
    'totals', v_totals,
    'restore', v_restore,
    'comparison', encode(sha256(convert_to(jsonb_build_object(
      'generation', v_generation,
      'rows', (
        -- 행이 없는 파일도 기존과 같이 한 번 포함한다. 파일 순서와 파일 안의 행 순서를 유지한다.
        with comparison_rows as materialized (
          select bn, rn, jsonb_build_array(b -> 'batchId', b -> 'status', r -> 'rowNo', r -> 'outcome', r -> 'entryRef') as item
          from jsonb_array_elements(v_batches) with ordinality bt (b, bn)
          left join lateral jsonb_array_elements(b -> 'rows') with ordinality rt (r, rn) on true
        )
        select jsonb_agg(item order by bn, rn) from comparison_rows
      ),
      'entries', v_entries,
      'restore', v_restore,
      'inputs', case when cardinality(v_ambiguous) > 0 then v_inputs end
    )::text, 'UTF8')), 'hex')
  );
end $$;

-- 20261224010000의 저장 함수. 근거를 넣을 때 파일 ID와 원본 행을 먼저 분리한다.
create or replace function private.save_import(p_generation integer, p_job jsonb, p_comparison text, p_confirmed boolean default false,
  p_suggestions jsonb default null) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_owner uuid := private.lock_ledger(p_generation);
  v_digest bytea := private.import_job_digest(p_job);
  v_job_id uuid;
  v_stored_digest bytea;
  v_stored_result jsonb;
  v_result_error text;
  v_judge jsonb;
  -- 새 거래 참조(배치/행) → DB가 만든 거래 ID
  v_ids jsonb;
  v_result jsonb;
begin
  if v_digest is null then
    raise exception '입력이 잘못됐습니다.' using errcode = 'MF001';
  end if;
  v_job_id := (p_job ->> 'jobId')::uuid;

  -- 재시도: 같은 작업 ID와 같은 입력이면 아무것도 바꾸지 않고 저장 당시 결과를 돌려준다. 확인 여부는 보지 않는다.
  -- 일부 또는 전체를 취소한 작업이어도 되살리지 않는다. 원장이 초기화됐으면 위 잠금에서 MF003이다.
  -- 저장 당시 결과를 읽을 수 없으면(Q3) 다시 계산하거나 고치지 않고 작업 ID와 오류 코드만 돌려준다. 이력과 같은 판정이다(M3).
  select i.request_digest, i.result into v_stored_digest, v_stored_result
  from public.import_jobs i where i.owner_id = v_owner and i.id = v_job_id;
  if found then
    if v_stored_digest <> v_digest then
      raise exception '같은 작업 ID를 다른 내용으로 다시 보냈습니다.' using errcode = 'MF002';
    end if;
    v_result_error := private.import_job_result_error(v_owner, v_job_id, v_stored_result);
    if v_result_error is not null then
      return jsonb_build_object('jobId', v_job_id, 'status', 'already_saved', 'resultError', v_result_error);
    end if;
    return v_stored_result || jsonb_build_object('status', 'already_saved');
  end if;
  -- 배치 ID도 호출자가 만든 요청 ID다. 다른 작업에서 쓴 배치 ID는 충돌이다.
  if exists (
    select from public.batches b
    where b.owner_id = v_owner and b.id in (select (x ->> 'batchId')::uuid from jsonb_array_elements(p_job -> 'batches') x)
  ) then
    raise exception '같은 배치 ID를 다른 작업에서 다시 보냈습니다.' using errcode = 'MF002';
  end if;
  if p_comparison is null then
    raise exception '입력이 잘못됐습니다.' using errcode = 'MF001';
  end if;

  -- 최신 원장으로 다시 판정한다. 오류인 파일이 하나라도 있으면 전체를 반영하지 않는다(C안). 확인으로 우회하지 않는다.
  v_judge := private.judge_import(p_job, p_suggestions);
  -- 제안을 계산한 뒤 기억이 바뀌었다. 아무것도 쓰지 않고 다시 계산하게 한다.
  if v_judge ->> 'status' = 'stale_rules' then
    return v_judge;
  end if;
  if exists (select from jsonb_array_elements(v_judge -> 'batches') b where b ->> 'status' <> 'ok') then
    raise exception '입력이 잘못됐습니다.' using errcode = 'MF001';
  end if;
  -- 한 파일의 판정만 달라져도 작업 전체를 저장하지 않고 최신 판정을 돌려준다(A7). 모호한 행과 후보도 비교값에 있어
  -- 확인한 미리보기와 대상·영향이 다르면 여기서 멈춘다.
  if v_judge ->> 'comparison' <> p_comparison then
    return v_judge || jsonb_build_object('status', 'needs_review');
  end if;
  -- 모호한 복구 대상이 있으면 사용자가 확인한 요청만 저장한다(Q1). 확인하지 않았으면 아무것도 쓰지 않는다.
  if (v_judge #>> '{restore,required}')::boolean and not coalesce(p_confirmed, false) then
    return v_judge || jsonb_build_object('status', 'needs_confirmation');
  end if;

  select coalesce(jsonb_object_agg(r.ref, gen_random_uuid()), '{}') into v_ids
  from (
    select distinct x ->> 'entryRef' as ref
    from jsonb_array_elements(v_judge -> 'batches') b, jsonb_array_elements(b -> 'rows') x
    where not pg_input_is_valid(x ->> 'entryRef', 'uuid')
  ) r;

  -- 저장 당시 결과(Q19). 쓰기 전에 계산한다. 이후 거래가 바뀌어도 이 값은 바꾸지 않는다. 결과 형식 v1(Q3).
  with e as (
    select x -> 'before' as b, x -> 'after' as a, (x ->> 'changed')::boolean as changed, x ->> 'entryRef' as ref
    from jsonb_array_elements(v_judge -> 'entries') x
  ),
  judged_rows as (
    select x ->> 'outcome' as outcome, x ->> 'reason' as reason, x ->> 'entryRef' as ref
    from jsonb_array_elements(v_judge -> 'batches') b, jsonb_array_elements(b -> 'rows') x
  ),
  contribution as (
    select date_trunc('month', (s.v ->> 'day')::date::timestamp)::date as month,
      s.sign * case when s.v ->> 'status' = 'confirmed' and t.hold_state is null then
        case s.v ->> 'kind' when 'purchase' then (s.v ->> 'amountKrw')::numeric
          when 'refund' then -(s.v ->> 'amountKrw')::numeric else 0 end else 0 end as delta
    from e
    left join public.entries t on t.owner_id = v_owner
      and t.id = case when pg_input_is_valid(e.ref, 'uuid') then e.ref::uuid end
    cross join lateral (values (-1, e.b), (1, e.a)) s (sign, v)
    where jsonb_typeof(s.v) = 'object'
  ),
  range_months as (
    select m::date as month
    from jsonb_array_elements(p_job -> 'batches') i
    cross join lateral generate_series(date_trunc('month', (i ->> 'rangeStart')::date::timestamp),
      date_trunc('month', ((i ->> 'rangeEnd')::date - 1)::timestamp), interval '1 month') m
  ),
  months as (
    select x.month, coalesce(sum(c.delta), 0) as delta
    from (select c.month from contribution c union select r.month from range_months r) x
    left join contribution c on c.month = x.month
    group by x.month
  ),
  base as (
    select date_trunc('month', v.day::timestamp)::date as month, count(*) as entry_count,
      sum(case coalesce(t.kind_override, t.auto_kind, v.kind) when 'purchase' then v.amount_krw when 'refund' then -v.amount_krw end)
        filter (where v.status = 'confirmed' and t.hold_state is null) as spend
    from private.entry_values('{}'::private.import_evidence[]) v
    join public.entries t on t.owner_id = v_owner and t.id::text = v.entry_ref
    where date_trunc('month', v.day::timestamp)::date in (select m.month from months m)
    group by 1
  ),
  known as (
    select m.month
    from months m
    where exists (
      select from public.batches b
      where b.owner_id = v_owner and b.active and b.source = 'file' and b.full_range
        and b.range_start < (m.month + interval '1 month')::date and b.range_end > m.month
    )
  )
  select jsonb_build_object(
    'resultVersion', 1,
    'jobId', v_job_id,
    'generation', v_judge -> 'generation',
    'batches', (
      select jsonb_agg(jsonb_build_object(
          'batchId', b -> 'batchId', 'instrumentId', (i ->> 'instrumentId')::uuid,
          'rowCount', jsonb_array_length(i -> 'rows'),
          'amountKrw', (select coalesce(sum((r ->> 'amountKrw')::numeric), 0)::text from jsonb_array_elements(i -> 'rows') r),
          'summary', b -> 'summary'
        ) order by n)
      from jsonb_array_elements(p_job -> 'batches') with ordinality u (i, n)
      join jsonb_array_elements(v_judge -> 'batches') with ordinality t (b, m) on m = n
    ),
    'summary', v_judge -> 'summary',
    'total', jsonb_build_object(
      'spendingDeltaKrw', ((v_judge #>> '{totals,after,spendingKrw}')::numeric
        - (v_judge #>> '{totals,before,spendingKrw}')::numeric)::text,
      'outflowDeltaKrw', ((v_judge #>> '{totals,after,outflowKrw}')::numeric
        - (v_judge #>> '{totals,before,outflowKrw}')::numeric)::text,
      'newEntries', (select count(*) from jsonb_object_keys(v_ids)),
      'reusedEntries', (select count(distinct j.ref) from judged_rows j where j.reason = 'reused'),
      'changedEntries', (select count(*) from e where e.changed),
      'existingRows', (select count(*) from judged_rows j where j.outcome = 'existing'),
      -- 저장 화면이 보는 반영 거래(저장 전에 없었거나 값이 바뀐 거래) 중 용도 미확인. 유형은 사용자가 바꾼 값이 우선이다.
      'unresolvedEntries', (
        select count(*) from e
        where (jsonb_typeof(e.b) is distinct from 'object' or e.changed) and e.a ->> 'kind' = 'unresolved'
      )
    ),
    'periods', coalesce((
      select jsonb_agg(jsonb_build_object('month', to_char(m.month, 'YYYY-MM'),
          'spendingBeforeKrw', case when b.entry_count > 0 or m.month in (select k.month from known k)
            then coalesce(b.spend, 0)::text end,
          'spendingAfterKrw', (coalesce(b.spend, 0) + m.delta)::text) order by m.month)
      from months m left join base b on b.month = m.month
    ), '[]')
  ) into v_result;

  insert into public.import_jobs (owner_id, id, request_digest, result) values (v_owner, v_job_id, v_digest, v_result);

  insert into public.batches (owner_id, id, source, job_id, instrument_id, range_start, range_end, full_range,
    parser_version, content_digest, precedence_at)
  select v_owner, (i ->> 'batchId')::uuid, 'file', v_job_id, (i ->> 'instrumentId')::uuid, (i ->> 'rangeStart')::date,
    (i ->> 'rangeEnd')::date, true, i ->> 'parserVersion', d.digest,
    coalesce((select min(b.precedence_at) from public.batches b where b.owner_id = v_owner and b.content_digest = d.digest), now())
  from jsonb_array_elements(p_job -> 'batches') i
  cross join lateral (select private.import_batch_digest(i) as digest) d;

  -- 새 거래. ID와 자동 분류만 만든다. 금액·날짜는 근거에서 계산한다. 모호해서 확인한 행의 비활성 거래는 건드리지 않는다.
  insert into public.entries (owner_id, id, auto_kind, category_id, category_source)
  select v_owner, n.value::uuid, s.kind, s.category_id, s.category_source
  from jsonb_each_text(v_ids) n left join private.suggestion_rows(p_suggestions) s on s.ref = n.key;

  with input_rows as materialized (
    select u.n, (u.i ->> 'batchId')::uuid as batch_id, x.*
    from jsonb_array_elements(p_job -> 'batches') with ordinality u (i, n)
    cross join lateral jsonb_to_recordset(u.i -> 'rows') as x (
      "rowNo" integer, day date, "timeKey" text, merchant text, kind public.entry_kind, status public.evidence_status,
      "amountKrw" bigint, "bankOutflow" boolean, "approvalNo" text
    )
  )
  insert into public.evidence (owner_id, batch_id, row_no, entry_id, day, time_key, merchant, kind, status, amount_krw,
    bank_outflow, occurrence, approval_no)
  select v_owner, r.batch_id, r."rowNo", coalesce(v_ids ->> o.ref, o.ref)::uuid,
    r.day, r."timeKey", r.merchant, r.kind, r.status, r."amountKrw", r."bankOutflow",
    row_number() over (
      partition by r.batch_id, r.day, r."timeKey", r.merchant, r."amountKrw", r.kind, r.status, r."bankOutflow"
      order by r."rowNo"
    )::integer,
    r."approvalNo"
  from input_rows r
  join (
    select t.m, (x ->> 'rowNo')::integer as row_no, x ->> 'entryRef' as ref
    from jsonb_array_elements(v_judge -> 'batches') with ordinality t (b, m)
    cross join lateral jsonb_array_elements(t.b -> 'rows') x
  ) o on o.m = r.n and o.row_no = r."rowNo";

  -- 되찾은 거래. 항목마다 사용자가 직접 지정했거나 해제한 값과 메모는 그대로 두고 나머지만 이번 제안으로 다시 정한다.
  -- 활성 근거가 있는 거래만 바꾸는 정책 때문에 근거를 넣은 뒤에 한다.
  update public.entries t
  set auto_kind = case when t.kind_override is null and not t.kind_cleared then s.kind end,
      category_id = case when t.category_source = 'user' or t.category_cleared then t.category_id else s.category_id end,
      category_source = case when t.category_source = 'user' or t.category_cleared then t.category_source else s.category_source end
  from jsonb_array_elements(v_judge -> 'batches') b
  cross join lateral jsonb_array_elements(b -> 'rows') x
  left join private.suggestion_rows(p_suggestions) s on s.ref = format('%s/%s', b ->> 'batchId', x ->> 'rowNo')
  where x ->> 'reason' = 'reused' and t.owner_id = v_owner and t.id = (x ->> 'entryRef')::uuid;

  return v_result || jsonb_build_object('status', 'saved');
end $$;
