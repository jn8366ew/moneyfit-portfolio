-- import-preview: 원장을 쓰지 않는 가져오기 판정. 미리보기(public.preview_import)와 이후 저장 함수가 같은 판정을 쓴다.
-- 판정은 원장을 쓰지도 잠그지도 않는다(stable). 저장한 뒤 되돌리는 방식으로 흉내 내지 않는다.
-- 판정 규칙은 오너 결정 2026-12-20을 따른다. 금융사 거래 ID는 쓰지 않으며 evidence.source_tx_id는 비워 둔다.

-- 1. 저장 함수(ledger_writer)도 같은 판정을 부른다. 판정이 읽는 열과 본인 행만 보게 한다.
grant select (owner_id, id, source, instrument_id, content_digest, imported_at, precedence_at, active)
  on table public.batches to ledger_writer;
grant select (owner_id, batch_id, row_no, entry_id, day, time_key, merchant, kind, status, amount_krw,
  original_amount, original_currency, bank_outflow, approval_no)
  on table public.evidence to ledger_writer;
grant select (owner_id, id, kind_override, hold_state) on table public.entries to ledger_writer;
alter policy batches_select_own on public.batches to authenticated, ledger_writer;
alter policy evidence_select_own on public.evidence to authenticated, ledger_writer;
alter policy entries_select_own on public.entries to authenticated, ledger_writer;

-- 판정 함수는 호출자 권한으로 실행된다. ledger_writer는 auth 스키마를 쓸 수 없어 신원을 이 함수로 읽는다.
-- 호출자 자신의 ID만 돌려주므로 로그인 사용자에게 열어도 드러나는 것이 없다.
grant execute on function private.jwt_owner_id() to authenticated;

-- 2. 판정에 쓰는 근거 한 건. 기존 근거와 이번 작업에서 새로 생길 근거를 같은 모양으로 다룬다.
-- entry_ref는 기존 거래 ID 문자열이거나, 새 거래면 작업 안의 참조(배치ID/행번호)다.
-- occurrence는 같은 배치 안에서 대응 키가 같은 행끼리 행 번호 순으로 매긴 순번이다.
create type private.import_evidence as (
  entry_ref text,
  batch_id uuid,
  row_no integer,
  instrument_id uuid,
  content_digest bytea,
  precedence_at timestamptz,
  day date,
  time_key text,
  merchant text,
  kind public.entry_kind,
  status public.evidence_status,
  amount_krw bigint,
  original_amount numeric,
  original_currency text,
  bank_outflow boolean,
  occurrence integer,
  approval_no text
);

-- 3. 거래별 유효 원본 값. 활성 근거에 p_extra(아직 저장하지 않은 근거)를 더해 계산한다.
-- 유효 거래 뷰와 미리보기의 적용 전후 값이 이 한 곳의 선택 규칙을 쓴다.
-- 본문을 만들 때 해석해 두는 SQL 표준 함수라 ledger_writer가 실행해도 auth.uid()가 동작한다.
create function private.entry_values(p_extra private.import_evidence[])
returns table (
  entry_ref text,
  day date,
  time_key text,
  merchant text,
  amount_krw bigint,
  original_amount numeric,
  original_currency text,
  status public.evidence_status,
  kind public.entry_kind,
  source public.batch_source,
  instrument_id uuid,
  outflow_krw bigint,
  outflow_day date,
  outflow_instrument_id uuid
)
language sql stable
set search_path = ''
begin atomic
  with active as (
    select e.entry_id::text as entry_ref, e.batch_id, e.row_no, e.day, e.time_key, e.merchant, e.kind, e.status,
      e.amount_krw, e.original_amount, e.original_currency, e.bank_outflow,
      b.source, b.instrument_id, b.precedence_at
    from public.evidence e
    join public.batches b on b.owner_id = e.owner_id and b.id = e.batch_id
    where e.owner_id = auth.uid() and b.owner_id = auth.uid() and b.active
    union all
    select x.entry_ref, x.batch_id, x.row_no, x.day, x.time_key, x.merchant, x.kind, x.status,
      x.amount_krw, x.original_amount, x.original_currency, x.bank_outflow,
      'file'::public.batch_source, x.instrument_id, x.precedence_at
    from unnest(p_extra) x
  ),
  -- 대표 근거. 활성 파일 근거 중 하나라도 cancelled면 그 근거가 대표라서 유효 상태가 cancelled다.
  -- 그다음은 확정 우선이다. 나중에 온 미결 근거가 확정 금액·날짜를 대체하지 못한다.
  representative as (
    select distinct on (a.entry_ref) a.*
    from active a
    order by a.entry_ref, (a.source = 'file' and a.status = 'cancelled') desc,
      (a.status = 'confirmed') desc, (a.source = 'file') desc, a.precedence_at desc, a.batch_id, a.row_no
  ),
  -- 출금은 은행 근거의 원본 값을 쓴다. 은행 근거끼리 대표와 같은 순서로 하나를 고르고 확정일 때만 출금이다.
  outflow as (
    select o.entry_ref, o.amount_krw, o.day, o.instrument_id
    from (
      select distinct on (a.entry_ref) a.entry_ref, a.amount_krw, a.day, a.instrument_id, a.status
      from active a
      where a.bank_outflow
      order by a.entry_ref, (a.source = 'file' and a.status = 'cancelled') desc,
        (a.status = 'confirmed') desc, (a.source = 'file') desc, a.precedence_at desc, a.batch_id, a.row_no
    ) o
    where o.status = 'confirmed'
  ),
  -- 대표 근거에 원래 외화가 없을 때 쓸, 가장 최근 근거의 금액·통화 한 쌍
  original as (
    select distinct on (a.entry_ref) a.entry_ref, a.original_amount, a.original_currency
    from active a
    where a.original_amount is not null
    order by a.entry_ref, a.precedence_at desc, a.batch_id, a.row_no
  )
  select r.entry_ref, r.day, r.time_key, r.merchant, r.amount_krw,
    coalesce(r.original_amount, o.original_amount), coalesce(r.original_currency, o.original_currency),
    r.status, r.kind, r.source, r.instrument_id, f.amount_krw, f.day, f.instrument_id
  from representative r
  left join outflow f on f.entry_ref = r.entry_ref
  left join original o on o.entry_ref = r.entry_ref;
end;
revoke all on function private.entry_values(private.import_evidence[]) from public, anon;
grant execute on function private.entry_values(private.import_evidence[]) to authenticated, ledger_writer;

-- 유효 거래 뷰가 같은 함수를 쓰게 바꾼다. 열과 값은 그대로다.
create or replace view private.effective_entry_values with (security_invoker = true) as
select t.owner_id, t.id as entry_id, v.day, v.time_key, v.merchant, v.amount_krw, v.original_amount, v.original_currency,
  v.status, coalesce(t.kind_override, v.kind) as kind, v.source, v.instrument_id,
  t.category_id, t.category_source, t.note, t.is_fixed, t.hold_state, t.hold_reason,
  v.outflow_krw, v.outflow_day, v.outflow_instrument_id
from public.entries t
join private.entry_values('{}'::private.import_evidence[]) v on v.entry_ref = t.id::text
where t.owner_id = auth.uid();

-- 4. 파일 지문. 수단·조회 조건·행의 원본 필드로 만든다. 배치 ID와 파서 버전은 넣지 않는다.
-- 검증을 통과한 배치에만 쓴다.
create function private.import_batch_digest(p_batch jsonb) returns bytea
language sql immutable
set search_path = ''
as $$
  select sha256(convert_to(jsonb_build_array(
    (p_batch ->> 'instrumentId')::uuid, (p_batch ->> 'rangeStart')::date, (p_batch ->> 'rangeEnd')::date,
    (p_batch ->> 'fullRange')::boolean,
    (select coalesce(jsonb_agg(jsonb_build_array(
        (r ->> 'rowNo')::integer, (r ->> 'day')::date, r -> 'timeKey', r -> 'merchant', r -> 'kind', r -> 'status',
        r -> 'amountKrw', trim_scale((r ->> 'originalAmount')::numeric), r -> 'originalCurrency', r -> 'bankOutflow',
        r -> 'approvalNo'
      ) order by (r ->> 'rowNo')::integer), '[]')
     from jsonb_array_elements(p_batch -> 'rows') r)
  )::text, 'UTF8'))
$$;
revoke all on function private.import_batch_digest(jsonb) from public, anon;
grant execute on function private.import_batch_digest(jsonb) to authenticated, ledger_writer;

-- 5. 파일 내용 검사. 잘못됐으면 이유 코드를, 정상이면 null을 돌려준다. 그 배치만 error가 된다.
-- 서버의 Zod 검사(src/domain/import-job.ts)와 같은 규칙이다. 외화 원금액은 정수부 18자리, 소수부 8자리까지다. API를 직접 부를 수 있어 DB에서도 검사한다.
-- 기간이 없거나 부분 조회인 배치는 판정하지 않는다(오너 결정 2026-12-20).
create function private.import_batch_error(p_batch jsonb) returns text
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
        jsonb_typeof(r -> 'rowNo') = 'number' and r ->> 'rowNo' ~ '^[1-9][0-9]{0,9}$'
          and pg_input_is_valid(r ->> 'rowNo', 'integer')
        and jsonb_typeof(r -> 'day') = 'string' and r ->> 'day' ~ '^\d{4}-\d{2}-\d{2}$' and pg_input_is_valid(r ->> 'day', 'date')
        and jsonb_typeof(r -> 'timeKey') = 'string'
          and r ->> 'timeKey' ~ '^$|^([01][0-9]|2[0-3]):[0-5][0-9](:[0-5][0-9])?$'
        and jsonb_typeof(r -> 'merchant') = 'string' and r ->> 'merchant' ~ '\S'
        and jsonb_typeof(r -> 'kind') = 'string'
          and r ->> 'kind' in ('purchase', 'refund', 'own_transfer', 'card_payment', 'unresolved')
        -- 파일의 취소·부분 환불 표시는 실제 사례를 확보한 뒤 다룬다.
        and jsonb_typeof(r -> 'status') = 'string' and r ->> 'status' in ('confirmed', 'pending')
        and (jsonb_typeof(r -> 'amountKrw') = 'null' or (jsonb_typeof(r -> 'amountKrw') = 'string'
          and r ->> 'amountKrw' ~ '^[1-9][0-9]*$' and pg_input_is_valid(r ->> 'amountKrw', 'bigint')))
        and (jsonb_typeof(r -> 'originalAmount') = 'null' or (jsonb_typeof(r -> 'originalAmount') = 'string'
          and r ->> 'originalAmount' ~ '^(0|[1-9][0-9]{0,17})(\.[0-9]{1,8})?$' and r ->> 'originalAmount' ~ '[1-9]'
          and pg_input_is_valid(r ->> 'originalAmount', 'numeric')))
        and (jsonb_typeof(r -> 'originalCurrency') = 'null' or (jsonb_typeof(r -> 'originalCurrency') = 'string'
          and r ->> 'originalCurrency' ~ '^[A-Z]{3}$'))
        and jsonb_typeof(r -> 'bankOutflow') = 'boolean'
        -- 승인번호는 앞자리 0을 보존한 숫자 문자열이다.
        and (jsonb_typeof(r -> 'approvalNo') = 'null'
          or (jsonb_typeof(r -> 'approvalNo') = 'string' and r ->> 'approvalNo' ~ '^[0-9]+$'))
        -- 금액·통화 조합: 원래 금액과 통화는 함께 있고, 확정이면 원화가 있고, 원화가 없으면 KRW가 아닌 통화가 있다.
        and (jsonb_typeof(r -> 'originalAmount') = 'null') = (jsonb_typeof(r -> 'originalCurrency') = 'null')
        and (r ->> 'status' <> 'confirmed' or jsonb_typeof(r -> 'amountKrw') <> 'null')
        and (jsonb_typeof(r -> 'amountKrw') <> 'null' or coalesce(r ->> 'originalCurrency' <> 'KRW', false)),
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
revoke all on function private.import_batch_error(jsonb) from public, anon;
grant execute on function private.import_batch_error(jsonb) to authenticated, ledger_writer;

-- 6. 판정별 건수와 원화 합계. p_items는 [{"o": 판정, "a": 원화액}]이다.
-- 그 판정의 행이 있는데 원화액이 하나도 없으면(원화액 없는 외화) 금액은 null이다. 합계(totals)의 미확정 원화와 같다.
create function private.import_summary(p_items jsonb) returns jsonb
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
    'review', jsonb_build_object('count', count(*) filter (where x ->> 'o' = 'review'),
      'amountKrw', coalesce(sum((x ->> 'a')::numeric) filter (where x ->> 'o' = 'review'),
        case when count(*) filter (where x ->> 'o' = 'review') = 0 then 0 end)::text),
    'error', jsonb_build_object('count', count(*) filter (where x ->> 'o' = 'error'))
  )
  from jsonb_array_elements(p_items) x
$$;
revoke all on function private.import_summary(jsonb) from public, anon;
grant execute on function private.import_summary(jsonb) to authenticated, ledger_writer;

-- 7. entries에 나온 거래의 적용 전(before) 또는 후(after) 합계.
-- 소비: 확정이고 보류·제외되지 않은 구매(+)와 환불(−). 총출금: 보류·제외되지 않은 거래의 확정 은행 출금.
-- 미확정: 보류·제외되지 않은 미확정 거래의 원화 합(원화액이 하나도 없으면 null)과, 원화액이 없는 외화의 통화별 합.
-- 보류: hold_state가 open인 거래의 원화 합.
create function private.import_totals(p_entries jsonb, p_side text) returns jsonb
language sql immutable
set search_path = ''
as $$
  with v as (
    select e -> p_side as x
    from jsonb_array_elements(p_entries) e
    where jsonb_typeof(e -> p_side) = 'object'
  )
  select jsonb_build_object(
    'spendingKrw', coalesce(sum(case x ->> 'kind' when 'purchase' then (x ->> 'amountKrw')::numeric
        when 'refund' then -(x ->> 'amountKrw')::numeric end)
      filter (where x ->> 'status' = 'confirmed' and x ->> 'holdState' is null), 0)::text,
    'outflowKrw', coalesce(sum((x ->> 'outflowKrw')::numeric) filter (where x ->> 'holdState' is null), 0)::text,
    'pendingKrw', (sum((x ->> 'amountKrw')::numeric) filter (where x ->> 'status' = 'pending' and x ->> 'holdState' is null))::text,
    'pendingForeign', coalesce((
      select jsonb_object_agg(f.currency, f.amount::text)
      from (
        select y.x ->> 'originalCurrency' as currency, sum((y.x ->> 'originalAmount')::numeric) as amount
        from v y
        where y.x ->> 'status' = 'pending' and y.x ->> 'holdState' is null and y.x ->> 'amountKrw' is null
          and y.x ->> 'originalCurrency' is not null
        group by 1
      ) f
    ), '{}'),
    'holdKrw', coalesce(sum((x ->> 'amountKrw')::numeric) filter (where x ->> 'holdState' = 'open'), 0)::text
  )
  from v
$$;
revoke all on function private.import_totals(jsonb, text) from public, anon;
grant execute on function private.import_totals(jsonb, text) to authenticated, ledger_writer;

-- 8. 대응 키 비교. 키 = (날짜, 시각, 거래처, 원화액, 원래 금액, 통화, 유형, 상태, 출금 여부). 유형은 원본 값이다.
-- 승인번호는 넣지 않는다. 재다운로드 때 바뀌면 같은 거래가 두 번 더해지기 때문이다.
create function private.import_same_key(a private.import_evidence, b private.import_evidence) returns boolean
language sql immutable
set search_path = ''
as $$
  select a.day = b.day and a.time_key = b.time_key and a.merchant = b.merchant
    and a.amount_krw is not distinct from b.amount_krw and a.original_amount is not distinct from b.original_amount
    and a.original_currency is not distinct from b.original_currency
    and a.kind = b.kind and a.status = b.status and a.bank_outflow = b.bank_outflow
$$;
revoke all on function private.import_same_key(private.import_evidence, private.import_evidence) from public, anon;
grant execute on function private.import_same_key(private.import_evidence, private.import_evidence)
  to authenticated, ledger_writer;

-- 시각 정밀도만 다른 같은 거래 후보. 날짜·원화액·원래 금액·통화·유형·상태·출금 여부가 같고, 시각의 정밀도(없음, 분, 초)가
-- 다르며 공통 단위까지 같다. 예: 09:30과 09:30:42, 시각 없음과 09:30.
create function private.import_precision_match(a private.import_evidence, b private.import_evidence) returns boolean
language sql immutable
set search_path = ''
as $$
  select a.day = b.day
    and a.amount_krw is not distinct from b.amount_krw and a.original_amount is not distinct from b.original_amount
    and a.original_currency is not distinct from b.original_currency
    and a.kind = b.kind and a.status = b.status and a.bank_outflow = b.bank_outflow
    and length(a.time_key) <> length(b.time_key)
    and left(a.time_key, least(length(a.time_key), length(b.time_key)))
      = left(b.time_key, least(length(a.time_key), length(b.time_key)))
$$;
revoke all on function private.import_precision_match(private.import_evidence, private.import_evidence) from public, anon;
grant execute on function private.import_precision_match(private.import_evidence, private.import_evidence)
  to authenticated, ledger_writer;

-- 9. 시각 정밀도 짝짓기. 시각 없음·분·초가 서로 후보가 될 수 있어 후보 그래프에는 삼각형도 생긴다.
-- Edmonds의 최대 매칭. 거래 한 건을 두 번 쓰지 않고, 기존 짝을 바꾸면 한 쌍을 더
-- 만들 수 있을 때 그 경로를 뒤집는다. 입력은 우선순위순 정점별 이웃 번호(1부터)다.
-- 결과의 i번째 값은 i의 짝 번호이며 0이면 짝이 없다. 원장에는 접근하지 않는다.
create function private.import_precision_pairs(p_graph jsonb) returns integer[]
language plpgsql immutable strict
set search_path = ''
as $$
declare
  n integer := jsonb_array_length(p_graph);
  mate integer[] := array_fill(0, array[n]);
  parent integer[];
  base integer[];
  queued boolean[];
  queue integer[];
  path boolean[];
  blossom boolean[];
  root integer;
  head integer;
  v integer;
  u integer;
  a integer;
  b integer;
  common integer;
  child integer;
  prev integer;
begin
  for root in 1..n loop
    continue when mate[root] <> 0;
    parent := array_fill(0, array[n]);
    base := array(select generate_series(1,n));
    queued := array_fill(false, array[n]);
    queued[root] := true;
    queue := array[root];
    head := 1;
    <<search>>
    while head <= cardinality(queue) loop
      v := queue[head];
      head := head + 1;
      for u in select value::integer from jsonb_array_elements_text(p_graph -> (v-1)) loop
        continue when base[v] = base[u] or mate[v] = u;
        if u = root or (mate[u] <> 0 and parent[mate[u]] <> 0) then
          -- 홀수 길이 순환의 공통 조상을 찾고, 양쪽 경로를 한 정점처럼 탐색한다.
          path := array_fill(false, array[n]);
          a := base[v];
          loop
            path[a] := true;
            exit when mate[a] = 0;
            a := base[parent[mate[a]]];
          end loop;
          common := base[u];
          while not path[common] loop
            common := base[parent[mate[common]]];
          end loop;
          blossom := array_fill(false, array[n]);
          foreach a in array array[v,u] loop
            child := case when a = v then u else v end;
            while base[a] <> common loop
              blossom[base[a]] := true;
              blossom[base[mate[a]]] := true;
              parent[a] := child;
              child := mate[a];
              a := parent[child];
            end loop;
          end loop;
          for i in 1..n loop
            if blossom[base[i]] then
              base[i] := common;
              if not queued[i] then
                queue := array_append(queue,i);
                queued[i] := true;
              end if;
            end if;
          end loop;
        elsif parent[u] = 0 then
          parent[u] := v;
          if mate[u] = 0 then
            -- 양 끝이 모두 비어 있다. 경로의 기존 짝을 한 칸씩 옮긴다.
            a := u;
            while a <> 0 loop
              b := parent[a];
              prev := mate[b];
              mate[a] := b;
              mate[b] := a;
              a := prev;
            end loop;
            exit search;
          end if;
          queue := array_append(queue, mate[u]);
          queued[mate[u]] := true;
        end if;
      end loop;
    end loop;
  end loop;
  return mate;
end $$;
revoke all on function private.import_precision_pairs(jsonb) from public, anon;
grant execute on function private.import_precision_pairs(jsonb) to authenticated, ledger_writer;

-- 10. 판정. 배치를 배열 순서대로 판정하고 앞 배치의 결과(새로 생길 거래 포함)를 뒤 배치의 비교 대상에 넣는다.
-- 비교 대상은 같은 소유자·같은 금융수단의 활성 파일 근거다. 배치마다 완전히 일치하는 근거를 연결한다(①②).
-- 그래서 새로 생길 거래의 집합은 배치 순서·행 순서와 관계없이 같다.
-- 취소한 거래의 재사용(⑥), 시각 정밀도 보류(③), 시각 차이 알림(④), 승인·매입 후보(⑤)는 모든 배치를 연결한 뒤
-- 거래 단위로 한 번에 정한다. 배치 순서대로 정하면 먼저 온 파일에 따라 보류 건수와 합계가 달라지기 때문이다.
-- 한 파일의 서로 다른 행은 같은 거래에 연결되지 않는다. 행 하나는 거래 하나만, 거래 하나는 그 파일의 행 하나만 차지한다.
create function private.judge_import(p_job jsonb) returns jsonb
language plpgsql stable
set search_path = ''
as $$
declare
  -- Q17 후보 기준(구현 설계 값): 이용일 차이 7일 이내, 금액 차이가 승인 금액의 20% 이내
  c_candidate_days constant integer := 7;
  c_candidate_percent constant integer := 20;
  v_owner uuid := private.jwt_owner_id();
  v_generation integer;
  v_batch jsonb;
  v_batch_id uuid;
  v_instrument uuid;
  v_error text;
  v_digest bytea;
  v_precedence timestamptz;
  v_rows private.import_evidence[];
  v_row private.import_evidence;
  -- 이번 작업에서 새로 생길 근거(앞 배치들의 판정 결과)
  v_virtual private.import_evidence[] := '{}';
  -- 보류로 저장될 거래(hold_state = open)
  v_held text[] := '{}';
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
  -- 새 거래 참조 → 되찾을 취소 거래 ID(⑥)
  v_reuse jsonb := '{}';
  v_reused text[] := '{}';
  -- 신규로 판정된 행의 거래 참조(알림 대상)
  v_new text[] := '{}';
  -- 이번 작업의 모든 행의 판정과 사유. v_virtual과 같은 순서다.
  v_row_out text[] := '{}';
  v_row_reason text[] := '{}';
  -- ③에서 쓰는 근거(활성 파일 근거와 이번 작업의 근거), 정밀도 보류로 정한 거래
  v_all private.import_evidence[];
  v_precision text[] := '{}';
  v_batches jsonb := '[]';
  v_final jsonb := '[]';
  v_batch_rows jsonb;
  v_items jsonb := '[]';
  v_batch_items jsonb;
  v_entries jsonb;
  v_candidates jsonb;
  v_notices jsonb;
begin
  if v_owner is null then
    raise exception '로그인이 필요합니다.' using errcode = '42501';
  end if;
  select l.generation into v_generation from public.ledgers l where l.owner_id = v_owner;
  if not found then
    raise exception '발급된 원장이 없습니다.' using errcode = 'MF006';
  end if;

  -- 작업 구조가 잘못되면 작업 전체를 거절한다. 배치 ID는 uuid로 바꿔 대소문자와 관계없이 중복을 본다.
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
    select count(distinct (b ->> 'batchId')::uuid) <> count(*) from jsonb_array_elements(p_job -> 'batches') b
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
    v_error := private.import_batch_error(v_batch);

    if v_error is not null then
      select coalesce(jsonb_agg(jsonb_build_object(
          'rowNo', case when jsonb_typeof(r -> 'rowNo') = 'number' then r -> 'rowNo' end,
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

    -- 비교 대상: 같은 수단의 활성 파일 근거(보류·제외된 거래 포함)와 앞 배치에서 새로 생길 근거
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
      union all
      select v from unnest(v_virtual) v where v.instrument_id = v_instrument
    ) s;

    -- ① 같은 파일. 기간과 행 전체가 같은 활성 배치가 있으면 행 번호대로 그 배치의 거래에 연결한다.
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

    -- 같은 파일 재업로드는 위에서 원래 보류 참조를 그대로 사용한다. 다른 파일에서는
    -- 이번 작업의 순번 충돌 보류가 이미 차지한 활성 거래와 별도로 m을 늘리지 않는다.
    if cardinality(v_held) > 0 then
      select coalesce(array_agg(p), '{}') into v_pool
      from unnest(v_pool) p where p.entry_ref <> all (v_held);
    end if;

    -- ② n번째 대응. m은 같은 키의 활성 근거가 가리키는 서로 다른 거래 수다. 순번 i ≤ m인 행은 신규가 아니다.
    -- i번째 같은 키 근거가 가리키는 거래 중 이 파일이 아직 차지하지 않은 것이 하나면 연결하고,
    -- 아니면 보류하고 후보 중 한 건만 차지한다. 고르는 순서는 배치 순서와 무관하다(우선순위 시각, 거래 참조).
    for v_i in
      select j from generate_subscripts(v_rows, 1) j where v_out[j] is null order by (v_rows[j]).occurrence, j
    loop
      v_row := v_rows[v_i];
      select count(distinct p.entry_ref)::integer into v_m
      from unnest(v_pool) p where private.import_same_key(p, v_row);
      continue when v_row.occurrence > v_m;

      select array_agg(distinct p.entry_ref) into v_refs
      from unnest(v_pool) p
      where private.import_same_key(p, v_row) and p.occurrence = v_row.occurrence and p.entry_ref <> all (v_claimed);
      if cardinality(v_refs) = 1 then
        v_out[v_i] := 'existing';
        v_ref[v_i] := v_refs[1];
        v_reason[v_i] := 'occurrence';
        v_claimed := v_claimed || v_refs[1];
      else
        v_out[v_i] := 'review';
        v_reason[v_i] := 'ambiguous_occurrence';
        select c.entry_ref into v_text
        from (
          select p.entry_ref, bool_or(p.occurrence = v_row.occurrence) as same_occurrence, min(p.precedence_at) as at
          from unnest(v_pool) p
          where private.import_same_key(p, v_row) and p.entry_ref <> all (v_claimed)
          group by p.entry_ref
        ) c
        order by c.same_occurrence desc, c.at, c.entry_ref
        limit 1;
        if found then
          v_claimed := v_claimed || v_text;
        end if;
      end if;
    end loop;

    -- 연결되지 않은 행은 새 거래다. ②의 보류도 새 거래를 만든다(저장 시 hold_state = open).
    for i in 1 .. v_count loop
      v_out[i] := coalesce(v_out[i], 'new');
      if v_ref[i] is null then
        v_ref[i] := format('%s/%s', v_batch_id, (v_rows[i]).row_no);
        if v_out[i] = 'review' then
          v_held := v_held || v_ref[i];
        else
          v_new := v_new || v_ref[i];
        end if;
      end if;
      v_row := v_rows[i];
      v_row.entry_ref := v_ref[i];
      v_virtual := v_virtual || v_row;
    end loop;
    v_row_out := v_row_out || v_out;
    v_row_reason := v_row_reason || v_reason;
    v_batches := v_batches || jsonb_build_array(jsonb_build_object('batchId', v_batch_id, 'status', 'ok', 'reason', null));
  end loop;

  -- ⑥ 취소했던 거래의 재사용. 새 거래에 연결된 행 중 하나라도 취소된 배치에 같은 내용 지문·같은 행 번호로 있었고
  -- 그 거래에 활성 근거가 없으면, 새 거래를 만들지 않고 그 거래에 새 근거를 붙인다. 여럿이면 가장 최근 배치의 것을 쓴다.
  -- 메모·카테고리·정정 같은 사용자 판단이 따라온다. ③보다 먼저 정해, 되찾은 거래가 새 거래보다 먼저 자리를 잡게 한다.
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
    select array_agg(coalesce(v_reuse ->> r, r)) into v_new from unnest(v_new) r;
  end if;

  -- ③ 시각 정밀도 보류. 날짜·금액·통화·유형·상태·출금 여부가 같고 시각의 정밀도(없음, 분, 초)만 다르며 공통 단위까지
  -- 같은 두 거래는 같은 거래일 수 있다. 그중 한 건을 추가 합산하지 않고 보류한다. 상태가 다르면 보류하지 않는다(⑤).
  -- 보류 한 건은 보류되지 않은 거래 한 건과 일대일로 대응하고, 한 거래는 보류 한 건하고만 대응한다.
  -- 두 거래의 근거가 같은 배치에 함께 있으면 별개 거래이므로 대응하지 않는다. 대응할 거래가 남지 않으면 신규다.
  -- 대응은 작업 전체(활성 근거와 이번 작업의 모든 행)를 한 그래프로 보고 짝의 수가 최대가 되게 정한다(9).
  -- 우선순위는 짝 안에서 어느 쪽을 보류할지 정할 때 쓴다. 순위: 기존 거래(0) → 되찾은 거래(1) → 새 거래의
  -- 초(2)·분(3)·시각 없음(4). 이미 보류한 거래가 맨 앞이다. 활성 거래는 새로 보류하지 않는다.
  -- 새 거래는 참조(배치/행) 대신 내용으로 줄을 세우므로 배치 순서와 행 순서에 관계없이 보류 건수와 합계가 같다.
  select coalesce(array_agg(row(
      e.entry_id::text, e.batch_id, e.row_no, b.instrument_id, b.content_digest, b.precedence_at, e.day, e.time_key,
      e.merchant, e.kind, e.status, e.amount_krw, e.original_amount, e.original_currency, e.bank_outflow, null, e.approval_no
    )::private.import_evidence), '{}') || v_virtual
  into v_all
  from public.evidence e
  join public.batches b on b.owner_id = e.owner_id and b.id = e.batch_id
  where e.owner_id = v_owner and b.owner_id = v_owner and b.active and b.source = 'file'
    and b.instrument_id in (select x.instrument_id from unnest(v_virtual) x);

  with ev as (select * from unnest(v_all)),
    node as (
      select v.entry_ref, max(length(v.time_key)) as len,
        v.entry_ref = any (v_held) or t.hold_state is not null as held,
        case when t.id is null then case max(length(v.time_key)) when 8 then 2 when 5 then 3 else 4 end
          when v.entry_ref = any (v_reused) then 1 else 0 end as rank,
        -- 새 거래는 참조(배치/행) 대신 내용으로 줄을 세운다. 같은 키의 새 거래는 순번으로 구분된다.
        case when t.id is null
          then min(concat_ws(chr(31), v.time_key, v.merchant, lpad(v.occurrence::text, 10, '0')))
          else v.entry_ref end as label
      from ev v
      left join public.entries t on t.owner_id = v_owner and t.id::text = v.entry_ref
      group by v.entry_ref, t.id, t.hold_state
  -- 보류할 거래와 그 상대가 될 거래의 쌍. 이미 보류한 거래는 활성·복원 거래하고만 짝이 되고,
  -- 나머지는 순위가 앞선 거래를 상대로만 보류된다. 복원 거래끼리는 서로 짝이 될 수 있다.
  ), candidates as (
    select distinct h.entry_ref as lhs, p.entry_ref as rhs
    from ev a
    join ev b on b.instrument_id = a.instrument_id and b.day = a.day and private.import_precision_match(a, b)
    join node h on h.entry_ref = a.entry_ref
    join node p on p.entry_ref = b.entry_ref
    where not p.held and h.entry_ref <> p.entry_ref
      and case when h.held then h.rank <= 1 and p.rank <= 1
               else p.rank < h.rank or (h.rank = 1 and p.rank = 1) end
      and not exists (
        select from ev s join ev t on t.batch_id = s.batch_id
        where s.entry_ref = h.entry_ref and t.entry_ref = p.entry_ref
      )
  ), edges as (
    select lhs, rhs from candidates union select rhs, lhs from candidates
  ), vertices as (
    select entry_ref, held,
      row_number() over (order by held desc, rank, len desc, label, entry_ref)::integer as idx
    from node where entry_ref in (select lhs from edges)
  ), adjacency as (
    select a.idx, a.entry_ref, a.held, jsonb_agg(b.idx order by b.idx) as neighbors
    from edges e
    join vertices a on a.entry_ref = e.lhs
    join vertices b on b.entry_ref = e.rhs
    group by a.idx, a.entry_ref, a.held
  ), matching as materialized (
    select private.import_precision_pairs(coalesce(jsonb_agg(neighbors order by idx), '[]')) as mate
    from adjacency
  )
  -- 이미 보류한 거래의 상대는 재사용하지 않는다. 다른 짝은 우선순위가 낮은 쪽만 보류한다.
  select coalesce(array_agg(a.entry_ref order by a.idx), '{}') into v_precision
  from matching m
  join vertices a on m.mate[a.idx] between 1 and a.idx - 1
  join vertices b on b.idx = m.mate[a.idx]
  where not b.held;
  v_held := v_held || v_precision;
  select coalesce(array_agg(r), '{}') into v_new from unnest(v_new) r where r <> all (v_precision);

  -- 배치별 행 결과와 건수. 정밀도 보류가 된 거래를 만든 행은 review다. 되찾은 거래를 가리키는 신규 행은 reused다.
  for v_batch in select b from jsonb_array_elements(v_batches) with ordinality t (b, n) order by n loop
    if v_batch ->> 'status' = 'ok' then
      select coalesce(jsonb_agg(jsonb_build_object('rowNo', s.row_no, 'outcome', s.o, 'entryRef', s.entry_ref, 'reason', s.reason)
          order by s.j), '[]'),
        coalesce(jsonb_agg(jsonb_build_object('o', s.o, 'a', s.amount_krw)), '[]')
      into v_batch_rows, v_batch_items
      from (
        select j, (v_virtual[j]).row_no, (v_virtual[j]).entry_ref, (v_virtual[j]).amount_krw,
          case when v_row_out[j] = 'new' and (v_virtual[j]).entry_ref = any (v_precision) then 'review' else v_row_out[j] end as o,
          case when v_row_out[j] <> 'new' then v_row_reason[j]
            when (v_virtual[j]).entry_ref = any (v_precision) then 'precision_hold'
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
  -- 같은 거래의 유효 원본 금액(원화, 원래 금액·통화)이나 날짜가 바뀌면 changed로 알린다.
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
        'holdState', case when r.entry_ref = any (v_held) then 'open' else t.hold_state end,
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

  -- ⑤ 승인·매입 후보(Q17). 이번 작업의 행이 있는 확정 구매 거래와 미확정 구매 거래가 승인번호가 같거나,
  -- 거래처가 같고 이용일 차이와 금액 차이(승인 금액에 대한 비율)가 기준 안이면 후보다. 자동 연결하지 않는다.
  -- 기존 거래에 연결된 행도 본다. 새 근거로 처음 조건이 충족될 수 있다. 환불은 후보에서 제외한다.
  -- 비율은 numeric으로 계산해 큰 금액에서도 넘치지 않는다.
  with pool as (
    select e.entry_id::text as entry_ref, b.instrument_id, e.day, e.merchant, e.kind, e.status, e.amount_krw, e.approval_no
    from public.evidence e
    join public.batches b on b.owner_id = e.owner_id and b.id = e.batch_id
    where e.owner_id = v_owner and b.owner_id = v_owner and b.active and b.source = 'file'
    union all
    select x.entry_ref, x.instrument_id, x.day, x.merchant, x.kind, x.status, x.amount_krw, x.approval_no
    from unnest(v_virtual) x
  ),
  after as (select a.entry_ref, a.status from private.entry_values(v_virtual) a),
  pairs as (
    select case when r.status = 'pending' then r.entry_ref else p.entry_ref end as pending_ref,
      case when r.status = 'pending' then p.entry_ref else r.entry_ref end as confirmed_ref,
      case when r.approval_no = p.approval_no then 'approval_no' else 'similar' end as reason
    from unnest(v_virtual) r
    join pool p on p.instrument_id = r.instrument_id and p.entry_ref <> r.entry_ref
      and r.kind = 'purchase' and p.kind = 'purchase'
      and r.status in ('confirmed', 'pending') and p.status in ('confirmed', 'pending') and p.status <> r.status
    join after ar on ar.entry_ref = r.entry_ref and ar.status = r.status
    join after ap on ap.entry_ref = p.entry_ref and ap.status = p.status
    where r.approval_no = p.approval_no
      or (r.merchant = p.merchant and abs(r.day - p.day) <= c_candidate_days
        and abs(r.amount_krw::numeric - p.amount_krw::numeric) * 100
          <= c_candidate_percent * (case when r.status = 'pending' then r.amount_krw else p.amount_krw end)::numeric)
  )
  select coalesce(jsonb_agg(jsonb_build_object('pendingRef', s.pending_ref, 'confirmedRef', s.confirmed_ref, 'reason', s.reason)
    order by s.pending_ref, s.confirmed_ref), '[]')
  into v_candidates
  from (select pr.pending_ref, pr.confirmed_ref, min(pr.reason) as reason from pairs pr group by 1, 2) s;

  -- ④ 시각 차이 알림. 신규로 판정된 행의 거래와, 같은 수단·날짜·거래처·원화액이면서 시각이 공통 단위에서 다른
  -- 다른 거래를 알린다(예: 09:30과 10:15:42). 보류하지 않고 별개 거래로 합산한다.
  -- 알림은 거래 쌍 단위로 정한다. 두 거래의 근거가 함께 있는 배치가 하나라도 있으면 알리지 않는다
  -- (같은 전체 내역 파일에 따로 있으면 별개다). 거래마다 연결된 이번 작업의 행 중 가장 작은 (배치 ID, 행 번호)를
  -- 첫 행으로 둔다. 새 거래끼리는 첫 행이 큰 쪽에만 한 번 알리고, 알림의 배치·행은 그 거래의 첫 행이다.
  -- 새 거래의 참조는 그 거래를 처음 만든 배치에 따라 달라지므로 비교하지 않는다. 그래서 배치 순서와 무관하다.
  with ev as (
    select e.entry_id::text as entry_ref, e.batch_id, b.instrument_id, e.day, e.time_key, e.merchant, e.amount_krw
    from public.evidence e
    join public.batches b on b.owner_id = e.owner_id and b.id = e.batch_id
    where e.owner_id = v_owner and b.owner_id = v_owner and b.active and b.source = 'file'
    union all
    select x.entry_ref, x.batch_id, x.instrument_id, x.day, x.time_key, x.merchant, x.amount_krw from unnest(v_virtual) x
  ),
  first_row as (
    select v.entry_ref, min(v.batch_id::text || '/' || lpad(v.row_no::text, 10, '0')) as k
    from unnest(v_virtual) v
    group by v.entry_ref
  ),
  pairs as (
    select distinct x.entry_ref, o.entry_ref as other_ref
    from ev x
    join ev o on o.instrument_id = x.instrument_id and o.day = x.day and o.merchant = x.merchant
      and o.amount_krw is not distinct from x.amount_krw and o.entry_ref <> x.entry_ref
      and least(length(o.time_key), length(x.time_key)) > 0
      and left(o.time_key, least(length(o.time_key), length(x.time_key)))
        <> left(x.time_key, least(length(o.time_key), length(x.time_key)))
    join first_row fx on fx.entry_ref = x.entry_ref
    left join first_row fo on fo.entry_ref = o.entry_ref
    where x.entry_ref = any (v_new)
      and not (o.entry_ref = any (v_new) and fo.k > fx.k)
      and not exists (
        select from ev s join ev t on t.batch_id = s.batch_id
        where s.entry_ref = x.entry_ref and t.entry_ref = o.entry_ref
      )
  )
  select coalesce(jsonb_agg(jsonb_build_object('batchId', f.batch_id, 'rowNo', f.row_no, 'entryRef', s.entry_ref,
      'otherRef', s.other_ref, 'reason', 'similar_time') order by f.batch_id::text, f.row_no, s.other_ref), '[]')
  into v_notices
  from pairs s
  cross join lateral (
    select v.batch_id, v.row_no from unnest(v_virtual) v where v.entry_ref = s.entry_ref
    order by v.batch_id::text, v.row_no limit 1
  ) f;

  -- 비교 지문(A7). 행별 판정·연결 대상, 거래별 전후 값 전체, 후보, 알림, generation으로 만든다.
  return jsonb_build_object(
    'generation', v_generation,
    'batches', v_batches,
    'summary', private.import_summary(v_items),
    'entries', v_entries,
    'candidates', v_candidates,
    'notices', v_notices,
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
      'entries', v_entries,
      'candidates', v_candidates,
      'notices', v_notices
    )::text, 'UTF8')), 'hex')
  );
end $$;
revoke all on function private.judge_import(jsonb) from public, anon;
grant execute on function private.judge_import(jsonb) to authenticated, ledger_writer;

-- 11. 미리보기. 호출자 권한으로 판정만 한다. 쓰기도 잠금도 하지 않는다.
create function public.preview_import(p_job jsonb) returns jsonb
language sql stable
set search_path = ''
as $$
  select private.judge_import(p_job)
$$;
revoke all on function public.preview_import(jsonb) from public, anon;
grant execute on function public.preview_import(jsonb) to authenticated;
