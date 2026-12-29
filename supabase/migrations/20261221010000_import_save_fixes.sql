-- import-save 독립 리뷰 후속(docs/review/claude-import-save-fixes.md). 적용한 20261221000000은 고치지 않고 여기서 다시 정의한다.
--   M1 · 판정의 n번째 대응을 행마다 전체 근거를 훑는 반복에서, 입력과 같은 대응 키의 활성 근거만 모아 한 번에 집계·조인하는
--        방식으로 바꾼다. 결과(같은 파일, n번째 대응, 순번 충돌 오류, 되찾기, 우선순위 계승)는 그대로다.
--        저장의 근거 입력도 행마다 판정 결과 배열을 다시 펼치던 조인을 한 번의 조인으로 바꾼다.
--   M2 · 저장 결과의 월별 이전 소비를 조회 범위로도 판단한다. 저장 직전 본인의 활성 전체 조회 파일 범위가 그달과 겹치면
--        거래가 없어도 그달의 자료가 있다(0원). 이번 작업 파일의 조회 범위가 걸친 달도 영향받은 달로 돌려준다.
--   m1 · 공백 판정을 서버(Zod의 JS \s)와 같은 문자 집합으로 고정한다. U+FEFF만 있는 가맹점명·parserVersion을 거절한다.
--   m2 · 철회한 보류 필드(summary.review, totals.holdKrw, entries[].before/after.holdState)를 응답과 비교값에서 뺀다.
--        보류·제외 거래를 합계에서 빼는 원장 규칙은 그대로다.

grant create on schema private to ledger_writer;

-- M2: 저장 함수가 이전 달의 조회 범위를 읽는다. 조회 범위 판단에 필요한 열만 연다.
grant select (range_start, range_end, full_range) on table public.batches to ledger_writer;

-- 1. 파일 내용 검사(m1). 공백 문자 집합은 JS 정규식 \s와 같다: \t \n \v \f \r, 공백, U+00A0, U+1680, U+2000~U+200A,
-- U+2028, U+2029, U+202F, U+205F, U+3000, U+FEFF. DB 지역 설정의 [:space:]에 기대지 않는다.
-- 날짜는 PostgreSQL date가 받는 4자리 연도(0001~9999)이고 0000년은 date 변환에서 거절된다. 서버도 같은 기준이다.
create or replace function private.import_batch_error(p_batch jsonb, p_institution text) returns text
language plpgsql immutable
set search_path = ''
as $$
declare
  c_batch_keys constant text[] := array['batchId', 'instrumentId', 'rangeStart', 'rangeEnd', 'fullRange', 'parserVersion', 'rows'];
  c_required_keys constant text[] := array['batchId', 'instrumentId', 'fullRange', 'parserVersion', 'rows'];
  c_row_keys constant text[] := array['rowNo', 'day', 'timeKey', 'merchant', 'kind', 'status', 'amountKrw',
    'originalAmount', 'originalCurrency', 'bankOutflow', 'approvalNo'];
  -- 공백이 아닌 문자가 하나라도 있는지
  c_visible constant text := '[^\t\n\v\f\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]';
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
    and jsonb_typeof(p_batch -> 'parserVersion') = 'string' and p_batch ->> 'parserVersion' ~ c_visible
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
          -- 현대카드: 분까지의 시각, 공백만이 아닌 가맹점명(원문 그대로), 구매, 은행 출금 아님, 승인번호는 앞자리 0을 보존한 숫자
          when 'hyundai_card' then
            r ->> 'timeKey' ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'
            and r ->> 'merchant' ~ c_visible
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

-- 2. 판정별 건수와 원화 합계(m2). 철회한 review 칸을 뺀다. p_items는 [{"o": 판정, "a": 원화액}]이다.
create or replace function private.import_summary(p_items jsonb) returns jsonb
language sql immutable
set search_path = ''
as $$
  select jsonb_build_object(
    'new', jsonb_build_object('count', count(*) filter (where x ->> 'o' = 'new'),
      'amountKrw', coalesce(sum((x ->> 'a')::numeric) filter (where x ->> 'o' = 'new'),
        case when count(*) filter (where x ->> 'o' = 'new') = 0 then 0 end)::text),
    'existing', jsonb_build_object('count', count(*) filter (where x ->> 'o' = 'existing'),
      'amountKrw', coalesce(sum((x ->> 'a')::numeric) filter (where x ->> 'o' = 'existing'),
        case when count(*) filter (where x ->> 'o' = 'existing') = 0 then 0 end)::text),
    'error', jsonb_build_object('count', count(*) filter (where x ->> 'o' = 'error'))
  )
  from jsonb_array_elements(p_items) x
$$;

-- 3. entries에 나온 거래의 적용 전(before) 또는 후(after) 합계(m2). 철회한 holdKrw를 뺀다.
-- 보류·제외 거래를 빼는 규칙은 그대로다. 판정이 넘기는 내부 표시 held(거래의 hold_state가 있음)로 거른다.
-- held는 판정 안에서만 쓰고 응답과 비교값에는 넣지 않는다.
create or replace function private.import_totals(p_entries jsonb, p_side text) returns jsonb
language sql immutable
set search_path = ''
as $$
  with v as (
    select e -> p_side as x
    from jsonb_array_elements(p_entries) e
    where jsonb_typeof(e -> p_side) = 'object' and not coalesce((e ->> 'held')::boolean, false)
  )
  select jsonb_build_object(
    'spendingKrw', coalesce(sum(case x ->> 'kind' when 'purchase' then (x ->> 'amountKrw')::numeric
        when 'refund' then -(x ->> 'amountKrw')::numeric end)
      filter (where x ->> 'status' = 'confirmed'), 0)::text,
    'outflowKrw', coalesce(sum((x ->> 'outflowKrw')::numeric), 0)::text,
    'pendingKrw', (sum((x ->> 'amountKrw')::numeric) filter (where x ->> 'status' = 'pending'))::text,
    'pendingForeign', coalesce((
      select jsonb_object_agg(f.currency, f.amount::text)
      from (
        select y.x ->> 'originalCurrency' as currency, sum((y.x ->> 'originalAmount')::numeric) as amount
        from v y
        where y.x ->> 'status' = 'pending' and y.x ->> 'amountKrw' is null and y.x ->> 'originalCurrency' is not null
        group by 1
      ) f
    ), '{}')
  )
  from v
$$;

-- 4. 판정. 규칙은 20261221000000과 같다(①같은 파일, ②n번째 대응, ⑥되찾기). 바뀐 것은 ②의 계산 방법과 응답의 보류 필드다.
--   ② 비교 대상은 같은 소유자·수단의 활성 파일 근거 중 이 파일의 조회 범위 안에 있고 대응 키가 입력의 키와 같은 근거다.
--      대응 키에 날짜가 있어 조회 범위 밖의 근거는 어떤 행과도 대응하지 않는다. 순번은 배치 안에서 같은 키끼리 다시 센다.
--      키마다 m = 근거가 가리키는 서로 다른 거래 수, 거래마다 처음 나온 순번을 한 번에 집계한다.
--      순번 i ≤ m인 행은 "처음 나온 순번이 i인 거래"가 정확히 하나일 때 그 거래에 연결한다. 아니면 occurrence_conflict다.
--      (이전 구현의 "i번째 근거 중 앞 순번 행이 이미 차지하지 않은 거래"와 같은 집합이다. 앞 순번에서 충돌이 없으면 앞 순번이
--       차지한 거래는 처음 나온 순번이 i보다 작은 거래 전부이기 때문이다.)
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
  v_conflict boolean;
  v_e text;
  -- 새 거래 참조 → 되찾을 거래 ID(⑥)
  v_reuse jsonb := '{}';
  v_reused text[] := '{}';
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
      v_start := (v_batch ->> 'rangeStart')::date;
      v_end := (v_batch ->> 'rangeEnd')::date;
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
        -- 거래마다 그 키에서 처음 나온 순번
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
    v_batches := v_batches || jsonb_build_array(jsonb_build_object('batchId', v_batch_id, 'status', 'ok', 'reason', null));
  end loop;

  -- ⑥ 취소했던 거래의 재사용. 새 거래에 연결된 행이 비활성 배치에 같은 내용 지문·같은 행 번호로 있었고
  -- 그 거래에 활성 근거가 없으면 그 거래에 새 근거를 붙인다. 여럿이면 가장 최근 배치의 것을 쓴다.
  for v_text, v_e in
    select x.entry_ref, e.entry_id::text
    from unnest(v_virtual) x
    join public.evidence e on e.owner_id = v_owner and e.row_no = x.row_no
    join public.batches b on b.owner_id = e.owner_id and b.id = e.batch_id
    where strpos(x.entry_ref, '/') > 0 and b.owner_id = v_owner and not b.active and b.source = 'file'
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
        select u.j, u.row_no, u.entry_ref, u.amount_krw, u.o,
          case when u.o <> 'new' then u.reason when u.entry_ref = any (v_reused) then 'reused' end as reason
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

  -- 거래별 적용 전후 값. 유효 거래 뷰와 같은 선택 규칙(private.entry_values)으로 계산한다. 메모·카테고리는 넣지 않는다.
  -- 같은 거래의 유효 원본 금액이나 날짜가 바뀌면 changed로 알린다. 판정은 보류를 만들지 않는다.
  -- held(보류·제외된 거래)는 합계 계산에만 쓰는 내부 표시다. 응답과 비교값에 넣기 전에 뺀다(m2).
  select coalesce(jsonb_agg(jsonb_build_object(
      'entryRef', r.entry_ref,
      'before', case when b.entry_ref is not null then jsonb_build_object(
        'day', b.day, 'amountKrw', b.amount_krw::text, 'status', b.status, 'kind', coalesce(t.kind_override, b.kind),
        'originalAmount', b.original_amount::text, 'originalCurrency', b.original_currency,
        'outflowKrw', b.outflow_krw::text, 'outflowDay', b.outflow_day,
        'outflowInstrumentId', b.outflow_instrument_id
      ) end,
      'after', jsonb_build_object(
        'day', a.day, 'amountKrw', a.amount_krw::text, 'status', a.status, 'kind', coalesce(t.kind_override, a.kind),
        'originalAmount', a.original_amount::text, 'originalCurrency', a.original_currency,
        'outflowKrw', a.outflow_krw::text, 'outflowDay', a.outflow_day, 'outflowInstrumentId', a.outflow_instrument_id
      ),
      'changed', b.entry_ref is not null and (b.day <> a.day or b.amount_krw is distinct from a.amount_krw
        or b.original_amount is distinct from a.original_amount or b.original_currency is distinct from a.original_currency),
      'held', t.hold_state is not null
    ) order by r.entry_ref), '[]')
  into v_entries
  from (select distinct x.entry_ref from unnest(v_virtual) x) r
  join private.entry_values(v_virtual) a on a.entry_ref = r.entry_ref
  left join private.entry_values('{}'::private.import_evidence[]) b on b.entry_ref = r.entry_ref
  left join public.entries t on t.owner_id = v_owner and t.id::text = r.entry_ref;

  v_totals := jsonb_build_object('before', private.import_totals(v_entries, 'before'),
    'after', private.import_totals(v_entries, 'after'));
  select coalesce(jsonb_agg(x - 'held' order by n), '[]') into v_entries
  from jsonb_array_elements(v_entries) with ordinality t (x, n);

  -- 비교 지문(A7). 행별 판정·연결 대상, 거래별 전후 값 전체, generation으로 만든다.
  return jsonb_build_object(
    'generation', v_generation,
    'batches', v_batches,
    'summary', private.import_summary(v_items),
    'entries', v_entries,
    'totals', v_totals,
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

-- 5. 저장. 순서와 규칙은 20261221000000과 같다(잠금 → 재시도 대조 → 재판정 → 비교 → 전부 저장).
-- 바뀐 것: 월별 이전 소비(M2), 보류 거래 판단을 응답 대신 거래 표에서 읽기(m2), 근거 입력의 조인(M1).
create or replace function private.save_import(p_generation integer, p_job jsonb, p_comparison text) returns jsonb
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
  -- 달별 소비 변화. 확정이고 보류·제외되지 않은 구매(+)와 환불(−)이다. 보류 여부는 거래 표에서 읽는다(새 거래는 보류가 없다).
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
  -- 이번 작업 파일의 조회 범위가 걸친 달(시작 포함·종료 제외). 거래가 없는 달도 영향받은 달이다(M2).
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
      sum(case coalesce(t.kind_override, v.kind) when 'purchase' then v.amount_krw when 'refund' then -v.amount_krw end)
        filter (where v.status = 'confirmed' and t.hold_state is null) as spend
    from private.entry_values('{}'::private.import_evidence[]) v
    join public.entries t on t.owner_id = v_owner and t.id::text = v.entry_ref
    where date_trunc('month', v.day::timestamp)::date in (select m.month from months m)
    group by 1
  ),
  -- 저장 직전에 그달의 자료가 있었는지: 유효 거래가 있거나, 본인의 활성 전체 조회 파일 범위가 그달과 겹친다.
  -- 이번 작업의 배치는 아직 넣지 않았으므로 세지 않는다. 비활성 파일과 다른 사용자의 파일은 보지 않는다.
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
    -- 이전 소비: 저장 직전에 그달의 자료가 없었으면 null, 있었으면 원화 문자열(무지출은 "0")
    'periods', coalesce((
      select jsonb_agg(jsonb_build_object('month', to_char(m.month, 'YYYY-MM'),
          'spendingBeforeKrw', case when b.entry_count > 0 or m.month in (select k.month from known k)
            then coalesce(b.spend, 0)::text end,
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
  -- 입력 행과 판정 행을 (배치 순서, 행 번호)로 한 번에 조인한다.
  insert into public.evidence (owner_id, batch_id, row_no, entry_id, day, time_key, merchant, kind, status, amount_krw,
    bank_outflow, occurrence, approval_no)
  select v_owner, r.batch_id, r."rowNo", coalesce(v_ids ->> o.ref, o.ref)::uuid,
    r.day, r."timeKey", r.merchant, r.kind, r.status, r."amountKrw", r."bankOutflow",
    row_number() over (
      partition by r.batch_id, r.day, r."timeKey", r.merchant, r."amountKrw", r.kind, r.status, r."bankOutflow"
      order by r."rowNo"
    )::integer,
    r."approvalNo"
  from (
    select u.n, (u.i ->> 'batchId')::uuid as batch_id, x.*
    from jsonb_array_elements(p_job -> 'batches') with ordinality u (i, n)
    cross join lateral jsonb_to_recordset(u.i -> 'rows') as x (
      "rowNo" integer, day date, "timeKey" text, merchant text, kind public.entry_kind, status public.evidence_status,
      "amountKrw" bigint, "bankOutflow" boolean, "approvalNo" text
    )
  ) r
  join (
    select t.m, (x ->> 'rowNo')::integer as row_no, x ->> 'entryRef' as ref
    from jsonb_array_elements(v_judge -> 'batches') with ordinality t (b, m)
    cross join lateral jsonb_array_elements(t.b -> 'rows') x
  ) o on o.m = r.n and o.row_no = r."rowNo";

  return v_result || jsonb_build_object('status', 'saved');
end $$;

revoke create on schema private from ledger_writer;
