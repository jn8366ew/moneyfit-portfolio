-- import-save: 가져오기 작업을 한 트랜잭션에서 재판정하고 전부 저장하거나 전혀 저장하지 않는다(C안, A7).
-- 같은 마이그레이션에서 import-preview의 판정을 MVP 1 범위로 줄인다(ADR-012, 오너 결정 2026-12-20 범위 축소).
--   · 행 형식은 금융기관마다 하나다. 현대카드는 HH:MM 확정 구매, 하나은행은 HH:MM:SS 확정 출금이다.
--     형식은 클라이언트 말이 아니라 본인 소유 instruments.institution으로 확인한다.
--   · 같은 금융수단의 파일은 한 작업에 하나다. 두 번째 파일은 작업 전체를 거절한다(MF001).
--   · 시각 정밀도 보류, 순번 충돌 보류, 최대 매칭, 보류 상대, 승인·매입 후보, 시각 차이 알림을 걷어 낸다.
--     n번째 대응을 안전하게 할 수 없으면 보류하지 않고 그 배치를 occurrence_conflict 오류로 중단한다.
-- 적용한 마이그레이션은 고치지 않는다. 바뀌는 함수는 여기서 다시 만들고 쓰지 않는 함수는 지운다. 표와 열은 그대로다.

grant create on schema private to ledger_writer;

-- 1. 저장 함수(ledger_writer)가 쓰는 표·열과 본인 행 정책. 표 단위 쓰기와 update·delete 권한은 주지 않는다.
-- 거래는 ID만 만든다. 사용자 판단(유형·카테고리·메모·고정)과 보류 열은 쓸 수 없다.
-- 근거의 외화 열과 환불·금융사 거래 ID 열은 MVP 1에서 쓰지 않는다.
grant select (institution) on table public.instruments to ledger_writer;

grant select (owner_id, id, request_digest, result) on table public.import_jobs to ledger_writer;
grant insert (owner_id, id, request_digest, result) on table public.import_jobs to ledger_writer;
alter policy import_jobs_select_own on public.import_jobs to authenticated, ledger_writer;
create policy import_jobs_insert_own on public.import_jobs
  for insert to ledger_writer
  with check (owner_id = (select auth.uid()));

grant insert (owner_id, id, source, job_id, instrument_id, range_start, range_end, full_range, parser_version,
  content_digest, precedence_at)
  on table public.batches to ledger_writer;
create policy batches_insert_own on public.batches
  for insert to ledger_writer
  with check (owner_id = (select auth.uid()));

grant insert (owner_id, id) on table public.entries to ledger_writer;
create policy entries_insert_own on public.entries
  for insert to ledger_writer
  with check (owner_id = (select auth.uid()));

grant insert (owner_id, batch_id, row_no, entry_id, day, time_key, merchant, kind, status, amount_krw,
  bank_outflow, occurrence, approval_no)
  on table public.evidence to ledger_writer;
create policy evidence_insert_own on public.evidence
  for insert to ledger_writer
  with check (owner_id = (select auth.uid()));

-- 2. 파일 내용 검사. 기관별 행 형식(src/domain/import-job.ts와 같은 규칙)을 본다. 잘못됐으면 이유 코드, 정상이면 null이다.
-- 기관은 판정 함수가 본인 소유 금융수단에서 읽어 넘긴다. 기간이 없거나 부분 조회인 배치는 판정하지 않는다.
create function private.import_batch_error(p_batch jsonb, p_institution text) returns text
language plpgsql immutable
set search_path = ''
as $$
declare
  c_batch_keys constant text[] := array['batchId', 'instrumentId', 'rangeStart', 'rangeEnd', 'fullRange', 'parserVersion', 'rows'];
  c_required_keys constant text[] := array['batchId', 'instrumentId', 'fullRange', 'parserVersion', 'rows'];
  c_row_keys constant text[] := array['rowNo', 'day', 'timeKey', 'merchant', 'kind', 'status', 'amountKrw',
    'originalAmount', 'originalCurrency', 'bankOutflow', 'approvalNo'];
  v_start date;
  v_end date;
begin
  if coalesce(jsonb_typeof(p_batch -> 'rangeStart'), 'null') = 'null'
    or coalesce(jsonb_typeof(p_batch -> 'rangeEnd'), 'null') = 'null'
  then
    return 'missing_range';
  end if;
  if p_batch -> 'fullRange' = 'false'::jsonb then
    return 'partial_range';
  end if;
  -- 알 수 없는 열은 거절한다. 원본에만 있는 값(잔액, 금융사 거래 ID 등)이 서버에 남지 않게 한다.
  if exists (select from jsonb_object_keys(p_batch) k where k <> all (c_batch_keys)) or not p_batch ?& c_required_keys then
    return 'invalid_batch';
  end if;
  if not coalesce(
    jsonb_typeof(p_batch -> 'fullRange') = 'boolean'
    and jsonb_typeof(p_batch -> 'parserVersion') = 'string' and p_batch ->> 'parserVersion' ~ '\S'
    and jsonb_typeof(p_batch -> 'rows') = 'array',
    false
  ) then
    return 'invalid_batch';
  end if;
  if not coalesce(
    jsonb_typeof(p_batch -> 'rangeStart') = 'string' and p_batch ->> 'rangeStart' ~ '^\d{4}-\d{2}-\d{2}$'
      and pg_input_is_valid(p_batch ->> 'rangeStart', 'date')
    and jsonb_typeof(p_batch -> 'rangeEnd') = 'string' and p_batch ->> 'rangeEnd' ~ '^\d{4}-\d{2}-\d{2}$'
      and pg_input_is_valid(p_batch ->> 'rangeEnd', 'date'),
    false
  ) then
    return 'invalid_range';
  end if;
  v_start := (p_batch ->> 'rangeStart')::date;
  v_end := (p_batch ->> 'rangeEnd')::date;
  if v_start >= v_end then
    return 'invalid_range';
  end if;

  if exists (
    select from jsonb_array_elements(p_batch -> 'rows') r
    where case
      when jsonb_typeof(r) <> 'object' then true
      when exists (select from jsonb_object_keys(r) k where k <> all (c_row_keys)) or not r ?& c_row_keys then true
      else not coalesce(
        -- 두 기관 공통: 행 번호, 날짜, 확정, 양의 원화 정수, 외화 없음
        jsonb_typeof(r -> 'rowNo') = 'number' and r ->> 'rowNo' ~ '^[1-9][0-9]{0,9}$'
          and pg_input_is_valid(r ->> 'rowNo', 'integer')
        and jsonb_typeof(r -> 'day') = 'string' and r ->> 'day' ~ '^\d{4}-\d{2}-\d{2}$' and pg_input_is_valid(r ->> 'day', 'date')
        and r -> 'status' = '"confirmed"'::jsonb
        and jsonb_typeof(r -> 'amountKrw') = 'string' and r ->> 'amountKrw' ~ '^[1-9][0-9]*$'
          and pg_input_is_valid(r ->> 'amountKrw', 'bigint')
        and jsonb_typeof(r -> 'originalAmount') = 'null' and jsonb_typeof(r -> 'originalCurrency') = 'null'
        and jsonb_typeof(r -> 'timeKey') = 'string' and jsonb_typeof(r -> 'merchant') = 'string'
        and case p_institution
          -- 현대카드: 분까지의 시각, 가맹점 있음, 구매, 은행 출금 아님, 승인번호는 앞자리 0을 보존한 숫자 문자열
          when 'hyundai_card' then
            r ->> 'timeKey' ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'
            and r ->> 'merchant' ~ '\S'
            and r -> 'kind' = '"purchase"'::jsonb
            and r -> 'bankOutflow' = 'false'::jsonb
            and (jsonb_typeof(r -> 'approvalNo') = 'null'
              or (jsonb_typeof(r -> 'approvalNo') = 'string' and r ->> 'approvalNo' ~ '^[0-9]+$'))
          -- 하나은행: 초까지의 시각, 빈 적요 허용, 유형 미정, 은행 출금, 승인번호 없음
          when 'hana_bank' then
            r ->> 'timeKey' ~ '^([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9]$'
            and r -> 'kind' = '"unresolved"'::jsonb
            and r -> 'bankOutflow' = 'true'::jsonb
            and jsonb_typeof(r -> 'approvalNo') = 'null'
          else false
        end,
        false
      )
    end
  ) then
    return 'invalid_row';
  end if;

  if (select count(distinct r ->> 'rowNo') <> count(*) from jsonb_array_elements(p_batch -> 'rows') r) then
    return 'duplicate_row_no';
  end if;
  if exists (
    select from jsonb_array_elements(p_batch -> 'rows') r
    where (r ->> 'day')::date < v_start or (r ->> 'day')::date >= v_end
  ) then
    return 'row_out_of_range';
  end if;
  return null;
end $$;
revoke all on function private.import_batch_error(jsonb, text) from public, anon;
grant execute on function private.import_batch_error(jsonb, text) to authenticated, ledger_writer;

-- 3. 판정. 배치마다 같은 금융수단의 활성 파일 근거와 비교한다. 한 작업의 배치는 금융수단이 모두 달라 서로 영향을 주지 않는다.
--   ① 같은 파일: 내용 지문이 같은 활성 배치가 있으면 행 번호대로 그 배치의 거래에 연결한다(same_file).
--   ② n번째 대응: 대응 키가 같은 i번째 행은, 같은 키의 i번째 근거가 가리키는 거래에 연결한다(occurrence).
--      m(같은 키의 근거가 가리키는 서로 다른 거래 수)보다 순번이 크면 신규다. 그래서 신규 = max(0, k − m)이다.
--      순번 i ≤ m인데 i번째 근거가 가리키는 거래가 정확히 하나가 아니면 안전하게 대응할 수 없다.
--      보류하지 않고 그 배치를 occurrence_conflict 오류로 중단한다. 저장은 오류 배치가 있으면 전체를 거절한다.
--   ⑥ 재사용: 새 거래가 될 행이, 근거가 모두 비활성인 거래를 같은 내용 지문·같은 행 번호로 가리키고 있었으면
--      새 거래를 만들지 않고 그 거래 ID를 되찾는다(reused). 사용자 판단이 따라온다.
-- 시각이 다르면 다른 대응 키라 별개 거래다. 알림이나 확인 대기를 만들지 않는다. 승인번호는 대응 키가 아니다.
create or replace function private.judge_import(p_job jsonb) returns jsonb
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
  v_rows private.import_evidence[];
  v_row private.import_evidence;
  -- 이번 작업에서 새로 생길 근거(정상 배치의 행)
  v_virtual private.import_evidence[] := '{}';
  v_out text[];
  v_ref text[];
  v_reason text[];
  v_count integer;
  v_text text;
  v_pool private.import_evidence[];
  v_same_batch uuid;
  -- 이 파일의 행이 이미 차지한 거래. 한 파일의 서로 다른 행은 같은 거래를 차지하지 않는다.
  v_claimed text[];
  v_i integer;
  v_m integer;
  v_refs text[];
  v_e text;
  -- 새 거래 참조 → 되찾을 거래 ID(⑥)
  v_reuse jsonb := '{}';
  v_reused text[] := '{}';
  v_new text[] := '{}';
  -- 이번 작업의 모든 정상 행의 판정과 사유. v_virtual과 같은 순서다.
  v_row_out text[] := '{}';
  v_row_reason text[] := '{}';
  v_batches jsonb := '[]';
  v_final jsonb := '[]';
  v_batch_rows jsonb;
  v_items jsonb := '[]';
  v_batch_items jsonb;
  v_entries jsonb;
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

  for v_batch in select b from jsonb_array_elements(p_job -> 'batches') with ordinality t (b, n) order by n loop
    v_batch_id := (v_batch ->> 'batchId')::uuid;
    v_instrument := (v_batch ->> 'instrumentId')::uuid;
    select i.institution into v_institution from public.instruments i where i.owner_id = v_owner and i.id = v_instrument;
    v_error := private.import_batch_error(v_batch, v_institution);

    if v_error is null then
      v_digest := private.import_batch_digest(v_batch);
      -- 같은 내용의 배치가 전에 있었으면(활성 여부와 무관) 그중 가장 이른 우선순위 시각을 이어받는다.
      -- 옛 파일을 다시 올렸다고 그 뒤에 온 자료의 금액이 되돌아가지 않게 한다.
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
      v_out := array_fill(null::text, array[v_count]);
      v_ref := array_fill(null::text, array[v_count]);
      v_reason := array_fill(null::text, array[v_count]);
      v_claimed := '{}';

      -- 비교 대상: 같은 수단의 활성 파일 근거. 순번은 저장된 값과 같은 규칙으로 다시 센다.
      select coalesce(array_agg(p), '{}') into v_pool
      from (
        select row(
          e.entry_id::text, e.batch_id, e.row_no, b.instrument_id, b.content_digest, b.precedence_at, e.day, e.time_key,
          e.merchant, e.kind, e.status, e.amount_krw, e.original_amount, e.original_currency, e.bank_outflow,
          row_number() over (
            partition by e.batch_id, e.day, e.time_key, e.merchant, e.amount_krw, e.original_amount, e.original_currency,
              e.kind, e.status, e.bank_outflow
            order by e.row_no
          )::integer,
          e.approval_no
        )::private.import_evidence as p
        from public.evidence e
        join public.batches b on b.owner_id = e.owner_id and b.id = e.batch_id
        where e.owner_id = v_owner and b.owner_id = v_owner and b.active and b.source = 'file'
          and b.instrument_id = v_instrument
      ) s;

      -- ① 같은 파일
      select p.batch_id into v_same_batch
      from unnest(v_pool) p where p.content_digest = v_digest
      order by p.precedence_at, p.batch_id limit 1;
      if found then
        for i in 1 .. v_count loop
          select p.entry_ref into v_text
          from unnest(v_pool) p where p.batch_id = v_same_batch and p.row_no = (v_rows[i]).row_no;
          v_out[i] := 'existing';
          v_ref[i] := v_text;
          v_reason[i] := 'same_file';
          v_claimed := v_claimed || v_text;
        end loop;
      end if;

      -- ② n번째 대응
      for v_i in
        select j from generate_subscripts(v_rows, 1) j where v_out[j] is null order by (v_rows[j]).occurrence, j
      loop
        v_row := v_rows[v_i];
        select count(distinct p.entry_ref)::integer into v_m
        from unnest(v_pool) p where private.import_same_key(p, v_row);
        continue when v_row.occurrence > v_m;

        select coalesce(array_agg(distinct p.entry_ref), '{}') into v_refs
        from unnest(v_pool) p
        where private.import_same_key(p, v_row) and p.occurrence = v_row.occurrence and p.entry_ref <> all (v_claimed);
        if cardinality(v_refs) <> 1 then
          v_error := 'occurrence_conflict';
          exit;
        end if;
        v_out[v_i] := 'existing';
        v_ref[v_i] := v_refs[1];
        v_reason[v_i] := 'occurrence';
        v_claimed := v_claimed || v_refs[1];
      end loop;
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

    -- 연결되지 않은 행은 새 거래다.
    for i in 1 .. v_count loop
      v_out[i] := coalesce(v_out[i], 'new');
      if v_ref[i] is null then
        v_ref[i] := format('%s/%s', v_batch_id, (v_rows[i]).row_no);
        v_new := v_new || v_ref[i];
      end if;
      v_row := v_rows[i];
      v_row.entry_ref := v_ref[i];
      v_virtual := v_virtual || v_row;
    end loop;
    v_row_out := v_row_out || v_out;
    v_row_reason := v_row_reason || v_reason;
    v_batches := v_batches || jsonb_build_array(jsonb_build_object('batchId', v_batch_id, 'status', 'ok', 'reason', null));
  end loop;

  -- ⑥ 취소했던 거래의 재사용. 새 거래에 연결된 행이 비활성 배치에 같은 내용 지문·같은 행 번호로 있었고
  -- 그 거래에 활성 근거가 없으면 그 거래에 새 근거를 붙인다. 여럿이면 가장 최근 배치의 것을 쓴다.
  for v_text, v_e in
    select x.entry_ref, e.entry_id::text
    from unnest(v_virtual) x
    join public.evidence e on e.owner_id = v_owner and e.row_no = x.row_no
    join public.batches b on b.owner_id = e.owner_id and b.id = e.batch_id
    where x.entry_ref = any (v_new) and b.owner_id = v_owner and not b.active and b.source = 'file'
      and b.content_digest = x.content_digest
      and not exists (
        select from public.evidence a
        join public.batches ab on ab.owner_id = a.owner_id and ab.id = a.batch_id
        where a.owner_id = v_owner and ab.owner_id = v_owner and a.entry_id = e.entry_id and ab.active
      )
    order by b.imported_at desc, b.id desc, x.entry_ref
  loop
    continue when v_reuse ? v_text or v_e = any (v_reused);
    v_reuse := v_reuse || jsonb_build_object(v_text, v_e);
    v_reused := v_reused || v_e;
  end loop;
  if v_reuse <> '{}' then
    for i in 1 .. cardinality(v_virtual) loop
      v_row := v_virtual[i];
      v_row.entry_ref := coalesce(v_reuse ->> v_row.entry_ref, v_row.entry_ref);
      v_virtual[i] := v_row;
    end loop;
  end if;

  -- 배치별 행 결과와 건수. 되찾은 거래를 가리키는 신규 행은 reused다.
  for v_batch in select b from jsonb_array_elements(v_batches) with ordinality t (b, n) order by n loop
    if v_batch ->> 'status' = 'ok' then
      select coalesce(jsonb_agg(jsonb_build_object('rowNo', s.row_no, 'outcome', s.o, 'entryRef', s.entry_ref, 'reason', s.reason)
          order by s.j), '[]'),
        coalesce(jsonb_agg(jsonb_build_object('o', s.o, 'a', s.amount_krw)), '[]')
      into v_batch_rows, v_batch_items
      from (
        select j, (v_virtual[j]).row_no, (v_virtual[j]).entry_ref, (v_virtual[j]).amount_krw, v_row_out[j] as o,
          case when v_row_out[j] <> 'new' then v_row_reason[j]
            when (v_virtual[j]).entry_ref = any (v_reused) then 'reused' end as reason
        from generate_subscripts(v_virtual, 1) j
        where (v_virtual[j]).batch_id = (v_batch ->> 'batchId')::uuid
      ) s;
      v_items := v_items || v_batch_items;
      v_batch := v_batch || jsonb_build_object('rows', v_batch_rows, 'summary', private.import_summary(v_batch_items));
    end if;
    v_final := v_final || jsonb_build_array(v_batch);
  end loop;
  v_batches := v_final;

  -- 거래별 적용 전후 값. 유효 거래 뷰와 같은 선택 규칙(private.entry_values)으로 계산한다. 메모·카테고리는 넣지 않는다.
  -- 같은 거래의 유효 원본 금액이나 날짜가 바뀌면 changed로 알린다. 판정은 보류를 만들지 않는다.
  select coalesce(jsonb_agg(jsonb_build_object(
      'entryRef', r.entry_ref,
      'before', case when b.entry_ref is not null then jsonb_build_object(
        'day', b.day, 'amountKrw', b.amount_krw::text, 'status', b.status, 'kind', coalesce(t.kind_override, b.kind),
        'holdState', t.hold_state, 'originalAmount', b.original_amount::text, 'originalCurrency', b.original_currency,
        'outflowKrw', b.outflow_krw::text, 'outflowDay', b.outflow_day,
        'outflowInstrumentId', b.outflow_instrument_id
      ) end,
      'after', jsonb_build_object(
        'day', a.day, 'amountKrw', a.amount_krw::text, 'status', a.status, 'kind', coalesce(t.kind_override, a.kind),
        'holdState', t.hold_state,
        'originalAmount', a.original_amount::text, 'originalCurrency', a.original_currency,
        'outflowKrw', a.outflow_krw::text, 'outflowDay', a.outflow_day, 'outflowInstrumentId', a.outflow_instrument_id
      ),
      'changed', b.entry_ref is not null and (b.day <> a.day or b.amount_krw is distinct from a.amount_krw
        or b.original_amount is distinct from a.original_amount or b.original_currency is distinct from a.original_currency)
    ) order by r.entry_ref), '[]')
  into v_entries
  from (select distinct x.entry_ref from unnest(v_virtual) x) r
  join private.entry_values(v_virtual) a on a.entry_ref = r.entry_ref
  left join private.entry_values('{}'::private.import_evidence[]) b on b.entry_ref = r.entry_ref
  left join public.entries t on t.owner_id = v_owner and t.id::text = r.entry_ref;

  -- 비교 지문(A7). 행별 판정·연결 대상, 거래별 전후 값 전체, generation으로 만든다.
  return jsonb_build_object(
    'generation', v_generation,
    'batches', v_batches,
    'summary', private.import_summary(v_items),
    'entries', v_entries,
    'totals', jsonb_build_object('before', private.import_totals(v_entries, 'before'),
      'after', private.import_totals(v_entries, 'after')),
    'comparison', encode(sha256(convert_to(jsonb_build_object(
      'generation', v_generation,
      'rows', (
        select jsonb_agg(jsonb_build_array(b -> 'batchId', b -> 'status', r -> 'rowNo', r -> 'outcome', r -> 'entryRef')
          order by bn, rn)
        from jsonb_array_elements(v_batches) with ordinality bt (b, bn)
        left join lateral jsonb_array_elements(b -> 'rows') with ordinality rt (r, rn) on true
      ),
      'entries', v_entries
    )::text, 'UTF8')), 'hex')
  );
end $$;

-- 철회한 판정 도우미. 판정이 더 이상 부르지 않는다.
drop function private.import_batch_error(jsonb);
drop function private.import_precision_pairs(jsonb);
drop function private.import_precision_match(private.import_evidence, private.import_evidence);

-- 4. 작업 입력의 지문(재시도 대조용). 비교값은 넣지 않는다. 작업 구조가 잘못되면 null이다.
-- UUID는 값으로 비교해 대소문자만 다른 재전송도 같은 입력으로 본다. 입력 원문은 저장하지 않는다.
create function private.import_job_digest(p_job jsonb) returns bytea
language sql immutable
set search_path = ''
as $$
  select case when jsonb_typeof(p_job) = 'object'
    and jsonb_typeof(p_job -> 'jobId') = 'string' and pg_input_is_valid(p_job ->> 'jobId', 'uuid')
    and jsonb_typeof(p_job -> 'batches') = 'array'
    and not exists (
      select from jsonb_array_elements(p_job -> 'batches') b
      where not coalesce(jsonb_typeof(b) = 'object'
        and jsonb_typeof(b -> 'batchId') = 'string' and pg_input_is_valid(b ->> 'batchId', 'uuid')
        and jsonb_typeof(b -> 'instrumentId') = 'string' and pg_input_is_valid(b ->> 'instrumentId', 'uuid'), false)
    )
  then sha256(convert_to(jsonb_build_array(
    (p_job ->> 'jobId')::uuid,
    (select coalesce(jsonb_agg(jsonb_build_array((b ->> 'batchId')::uuid, (b ->> 'instrumentId')::uuid,
        b - 'batchId' - 'instrumentId') order by n), '[]')
     from jsonb_array_elements(p_job -> 'batches') with ordinality t (b, n)),
    p_job - 'jobId' - 'batches'
  )::text, 'UTF8')) end
$$;
revoke all on function private.import_job_digest(jsonb) from public, anon;
grant execute on function private.import_job_digest(jsonb) to ledger_writer;

-- 5. 저장. 한 트랜잭션에서 잠금 → 재시도 대조 → 재판정 → 비교 → 전부 저장한다. 일부만 저장하지 않는다.
-- 저장할 내용은 DB가 다시 판정한 결과로 정한다. p_comparison은 미리보기와 달라졌는지 확인하는 데만 쓴다.
create function private.save_import(p_generation integer, p_job jsonb, p_comparison text) returns jsonb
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
  v_judge jsonb;
  -- 새 거래 참조(배치/행) → DB가 만든 거래 ID
  v_ids jsonb;
  v_result jsonb;
begin
  if v_digest is null then
    raise exception '입력이 잘못됐습니다.' using errcode = 'MF001';
  end if;
  v_job_id := (p_job ->> 'jobId')::uuid;

  -- 재시도: 같은 작업 ID와 같은 입력이면 아무것도 바꾸지 않고 저장 당시 결과를 돌려준다.
  -- 일부 또는 전체를 취소한 작업이어도 되살리지 않는다. 원장이 초기화됐으면 위 잠금에서 MF003이다.
  select i.request_digest, i.result into v_stored_digest, v_stored_result
  from public.import_jobs i where i.owner_id = v_owner and i.id = v_job_id;
  if found then
    if v_stored_digest <> v_digest then
      raise exception '같은 작업 ID를 다른 내용으로 다시 보냈습니다.' using errcode = 'MF002';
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

  -- 최신 원장으로 다시 판정한다. 오류인 파일이 하나라도 있으면 전체를 반영하지 않는다(C안).
  v_judge := private.judge_import(p_job);
  if exists (select from jsonb_array_elements(v_judge -> 'batches') b where b ->> 'status' <> 'ok') then
    raise exception '입력이 잘못됐습니다.' using errcode = 'MF001';
  end if;
  -- 한 파일의 판정만 달라져도 작업 전체를 저장하지 않고 최신 판정을 돌려준다(A7).
  if v_judge ->> 'comparison' <> p_comparison then
    return v_judge || jsonb_build_object('status', 'needs_review');
  end if;

  select coalesce(jsonb_object_agg(r.ref, gen_random_uuid()), '{}') into v_ids
  from (
    select distinct x ->> 'entryRef' as ref
    from jsonb_array_elements(v_judge -> 'batches') b, jsonb_array_elements(b -> 'rows') x
    where not pg_input_is_valid(x ->> 'entryRef', 'uuid')
  ) r;

  -- 저장 당시 결과(Q19). 쓰기 전에 계산한다. 이후 거래가 바뀌어도 이 값은 바꾸지 않는다.
  with e as (
    select x -> 'before' as b, x -> 'after' as a, (x ->> 'changed')::boolean as changed, x ->> 'entryRef' as ref
    from jsonb_array_elements(v_judge -> 'entries') x
  ),
  judged_rows as (
    select x ->> 'outcome' as outcome, x ->> 'reason' as reason, x ->> 'entryRef' as ref
    from jsonb_array_elements(v_judge -> 'batches') b, jsonb_array_elements(b -> 'rows') x
  ),
  -- 달별 소비 변화. 확정이고 보류·제외되지 않은 구매(+)와 환불(−)이다.
  contribution as (
    select date_trunc('month', (s.v ->> 'day')::date)::date as month,
      s.sign * case when s.v ->> 'status' = 'confirmed' and s.v ->> 'holdState' is null then
        case s.v ->> 'kind' when 'purchase' then (s.v ->> 'amountKrw')::numeric
          when 'refund' then -(s.v ->> 'amountKrw')::numeric else 0 end else 0 end as delta
    from e cross join lateral (values (-1, e.b), (1, e.a)) s (sign, v)
    where jsonb_typeof(s.v) = 'object'
  ),
  months as (select c.month, sum(c.delta) as delta from contribution c group by c.month),
  base as (
    select date_trunc('month', v.day)::date as month, count(*) as entry_count,
      sum(case coalesce(t.kind_override, v.kind) when 'purchase' then v.amount_krw when 'refund' then -v.amount_krw end)
        filter (where v.status = 'confirmed' and t.hold_state is null) as spend
    from private.entry_values('{}'::private.import_evidence[]) v
    join public.entries t on t.owner_id = v_owner and t.id::text = v.entry_ref
    where date_trunc('month', v.day)::date in (select m.month from months m)
    group by 1
  )
  select jsonb_build_object(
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
      -- 중복을 뺀 실제 반영액: 이 작업으로 바뀌는 거래의 적용 전후 합계 차이
      'spendingDeltaKrw', ((v_judge #>> '{totals,after,spendingKrw}')::numeric
        - (v_judge #>> '{totals,before,spendingKrw}')::numeric)::text,
      'outflowDeltaKrw', ((v_judge #>> '{totals,after,outflowKrw}')::numeric
        - (v_judge #>> '{totals,before,outflowKrw}')::numeric)::text,
      -- 새로 만든 거래, 되찾은 거래, 유효 금액·날짜가 바뀐 기존 거래, 기존 거래에 붙은 행
      'newEntries', (select count(*) from jsonb_object_keys(v_ids)),
      'reusedEntries', (select count(distinct j.ref) from judged_rows j where j.reason = 'reused'),
      'changedEntries', (select count(*) from e where e.changed),
      'existingRows', (select count(*) from judged_rows j where j.outcome = 'existing')
    ),
    'periods', coalesce((
      select jsonb_agg(jsonb_build_object('month', to_char(m.month, 'YYYY-MM'),
          'spendingBeforeKrw', case when b.entry_count > 0 then coalesce(b.spend, 0)::text end,
          'spendingAfterKrw', (coalesce(b.spend, 0) + m.delta)::text) order by m.month)
      from months m left join base b on b.month = m.month
    ), '[]')
  ) into v_result;

  insert into public.import_jobs (owner_id, id, request_digest, result) values (v_owner, v_job_id, v_digest, v_result);

  -- 같은 내용의 배치가 전에 있었으면(활성 여부와 무관) 가장 이른 우선순위 시각을 이어받는다. 판정과 같은 규칙이다.
  insert into public.batches (owner_id, id, source, job_id, instrument_id, range_start, range_end, full_range,
    parser_version, content_digest, precedence_at)
  select v_owner, (i ->> 'batchId')::uuid, 'file', v_job_id, (i ->> 'instrumentId')::uuid, (i ->> 'rangeStart')::date,
    (i ->> 'rangeEnd')::date, true, i ->> 'parserVersion', d.digest,
    coalesce((select min(b.precedence_at) from public.batches b where b.owner_id = v_owner and b.content_digest = d.digest), now())
  from jsonb_array_elements(p_job -> 'batches') i
  cross join lateral (select private.import_batch_digest(i) as digest) d;

  -- 새 거래. ID만 만든다. 금액·날짜는 근거에서 계산한다.
  insert into public.entries (owner_id, id)
  select v_owner, n.value::uuid from jsonb_each_text(v_ids) n;

  -- 근거. 기존 행(existing)도 남긴다. 순번은 배치 안에서 같은 원본 키의 행을 행 번호순으로 1부터 센다.
  -- 승인번호는 문자열 그대로(앞자리 0 보존) 저장한다. 외화·금융사 거래 ID 열은 비워 둔다.
  insert into public.evidence (owner_id, batch_id, row_no, entry_id, day, time_key, merchant, kind, status, amount_krw,
    bank_outflow, occurrence, approval_no)
  select v_owner, (i ->> 'batchId')::uuid, r."rowNo", coalesce(v_ids ->> (o ->> 'entryRef'), o ->> 'entryRef')::uuid,
    r.day, r."timeKey", r.merchant, r.kind, r.status, r."amountKrw", r."bankOutflow",
    row_number() over (
      partition by i ->> 'batchId', r.day, r."timeKey", r.merchant, r."amountKrw", r.kind, r.status, r."bankOutflow"
      order by r."rowNo"
    )::integer,
    r."approvalNo"
  from jsonb_array_elements(p_job -> 'batches') with ordinality u (i, n)
  join jsonb_array_elements(v_judge -> 'batches') with ordinality t (b, m) on m = n
  cross join lateral jsonb_to_recordset(i -> 'rows') as r (
    "rowNo" integer, day date, "timeKey" text, merchant text, kind public.entry_kind, status public.evidence_status,
    "amountKrw" bigint, "bankOutflow" boolean, "approvalNo" text
  )
  join lateral jsonb_array_elements(b -> 'rows') o on (o ->> 'rowNo')::integer = r."rowNo";

  return v_result || jsonb_build_object('status', 'saved');
end $$;
revoke all on function private.save_import(integer, jsonb, text) from public, anon;
grant execute on function private.save_import(integer, jsonb, text) to authenticated;
alter function private.save_import(integer, jsonb, text) owner to ledger_writer;

-- 공개 래퍼. 보안 경계가 아니며 비공개 함수를 부르기만 한다.
create function public.save_import(p_generation integer, p_job jsonb, p_comparison text) returns jsonb
language sql
set search_path = ''
as $$
  select private.save_import(p_generation, p_job, p_comparison)
$$;
revoke all on function public.save_import(integer, jsonb, text) from public, anon;
grant execute on function public.save_import(integer, jsonb, text) to authenticated;

revoke create on schema private from ledger_writer;
