-- 기존 자동 유형은 모두 기억에서 왔다. 새 규칙의 출처만 구별하고 기존 거래는 갱신하지 않는다.
alter table public.entries add column rule_kind boolean not null default false;
grant select (rule_kind), insert (rule_kind), update (rule_kind) on public.entries to ledger_writer;

create or replace view private.effective_entry_values with (security_invoker = true) as
select t.owner_id, t.id as entry_id, v.day, v.time_key, v.merchant, v.amount_krw, v.original_amount, v.original_currency,
  v.status, coalesce(t.kind_override, t.auto_kind, v.kind) as kind, v.source, v.instrument_id,
  t.category_id, t.category_source, t.note, t.is_fixed, t.hold_state, t.hold_reason,
  v.outflow_krw, v.outflow_day, v.outflow_instrument_id,
  case when t.kind_override is not null then 'user' when t.auto_kind is not null then
    case when t.rule_kind then 'rule' else 'memory' end end as kind_source, t.kind_cleared, t.category_cleared
from public.entries t
join private.entry_values('{}'::private.import_evidence[]) v on v.entry_ref = t.id::text
where t.owner_id = auth.uid();

create or replace view public.effective_entries with (security_invoker = true) as
select v.owner_id, v.entry_id, v.day, v.time_key, v.merchant,
  v.amount_krw::text as amount_krw, v.original_amount::text as original_amount, v.original_currency,
  v.status, v.kind, v.source, v.instrument_id,
  v.category_id, v.category_source, v.note, v.is_fixed, v.hold_state, v.hold_reason,
  v.outflow_krw::text as outflow_krw, v.outflow_day, v.outflow_instrument_id, v.kind_source, v.kind_cleared, v.category_cleared
from private.effective_entry_values v
where v.owner_id = auth.uid();

-- 업종 판정은 서버의 공통 규칙이 맡는다. DB는 허용 유형, 결제 단서와 카테고리 유무를 재검사한다.
create function private.rule_kind_allowed(p_key text, p_kind public.entry_kind, p_category uuid) returns boolean
language sql immutable set search_path = ''
as $$
  select case p_kind
    when 'card_payment' then name ~ '^(현대)?카드(이용|결제)?대금(납부|출금|자동이체)?$'
    when 'purchase' then p_category is not null
      and name !~ '취소|환불|환급|가승|선승인|승인대기|상품권|기프티콘|선불|충전|대출|상환|정산|송금|입금|대금|중고거래|카드값|수수료|인출'
      and (name !~ '이체' or name ~ '보험료|통신요금|납부|납입|정기납')
    else false end
  from (select regexp_replace(normalize(p_key, NFKC), '[[:space:]_()-]', '', 'g') as name) n
$$;
revoke all on function private.rule_kind_allowed(text, public.entry_kind, uuid) from public, anon;
grant execute on function private.rule_kind_allowed(text, public.entry_kind, uuid) to authenticated, ledger_writer;

create function private.classification_rows(p_suggestions jsonb)
returns table (ref text, kind public.entry_kind, category_id uuid, category_source text, kind_source text)
language sql immutable
set search_path = ''
as $$
  select format('%s/%s', (r ->> 'batchId')::uuid, r ->> 'rowNo'), (r ->> 'kind')::public.entry_kind, (r ->> 'categoryId')::uuid, r ->> 'categorySource', r ->> 'kindSource'
  from jsonb_array_elements(p_suggestions -> 'rows') r
$$;
revoke all on function private.classification_rows(jsonb) from public, anon;
grant execute on function private.classification_rows(jsonb) to authenticated, ledger_writer;

-- 사용자 기억은 일치해야 하며 규칙 유형으로 대신할 수 없다.
create or replace function private.suggested_kinds(p_owner uuid, p_job jsonb, p_suggestions jsonb) returns jsonb
language plpgsql stable
set search_path = ''
as $$
declare
  c_keys constant text[] := array['batchId', 'rowNo', 'categoryId', 'categorySource', 'kind', 'kindSource'];
  v_kinds jsonb;
begin
  if jsonb_typeof(p_suggestions) <> 'object' or jsonb_typeof(p_suggestions -> 'rulesDigest') is distinct from 'string'
    or jsonb_typeof(p_suggestions -> 'rows') is distinct from 'array'
    or exists (select from jsonb_object_keys(p_suggestions) k where k not in ('rulesDigest', 'rows'))
  then
    raise exception '입력이 잘못됐습니다.' using errcode = 'MF001';
  end if;
  if exists (
    select from jsonb_array_elements(p_suggestions -> 'rows') r
    where case when jsonb_typeof(r) <> 'object' then true else
      exists (select from jsonb_object_keys(r) k where k <> all (c_keys))
      or not coalesce(jsonb_typeof(r -> 'batchId') = 'string' and pg_input_is_valid(r ->> 'batchId', 'uuid')
        and jsonb_typeof(r -> 'rowNo') = 'number' and r ->> 'rowNo' ~ '^[1-9][0-9]{0,9}$', false)
      or not r ?| array['categoryId', 'kind']
      or (r ? 'categoryId') <> (r ? 'categorySource') or (r ? 'kind') <> (r ? 'kindSource')
      or (r ? 'categoryId' and not coalesce(jsonb_typeof(r -> 'categoryId') = 'string' and pg_input_is_valid(r ->> 'categoryId', 'uuid')
        and r ->> 'categorySource' in ('memory', 'rule'), false))
      or (r ? 'kind' and not coalesce(r ->> 'kind' in ('purchase', 'own_transfer', 'card_payment')
        and r ->> 'kindSource' in ('memory', 'rule'), false))
    end
  ) or (
    select count(distinct s.ref) <> count(*)
    from (select lower(r ->> 'batchId') || '/' || (r ->> 'rowNo') as ref from jsonb_array_elements(p_suggestions -> 'rows') r) s
  ) then
    raise exception '입력이 잘못됐습니다.' using errcode = 'MF001';
  end if;

  if private.rules_digest(p_owner) <> p_suggestions ->> 'rulesDigest' then
    return null;
  end if;

  if exists (
    with input as materialized (
      select format('%s/%s', (b ->> 'batchId')::uuid, r ->> 'rowNo') as ref, (b ->> 'instrumentId')::uuid as instrument_id,
        private.merchant_key(r ->> 'merchant') as key, r -> 'kind' = '"unresolved"' and r -> 'bankOutflow' = 'true' as unresolved
      from jsonb_array_elements(p_job -> 'batches') b
      cross join lateral jsonb_array_elements(case when jsonb_typeof(b -> 'rows') = 'array' then b -> 'rows' else '[]' end) r
    )
    select from private.classification_rows(p_suggestions) s
    left join input i on i.ref = s.ref
    left join public.merchant_rules c on c.owner_id = p_owner and c.merchant = i.key and c.instrument_id is null
    left join public.merchant_rules k on k.owner_id = p_owner and k.merchant = i.key and k.instrument_id = i.instrument_id
    left join public.categories g on g.owner_id = p_owner and g.id = s.category_id
    where i.key is null
      or (s.kind is not null and not coalesce(i.unresolved and case s.kind_source
        when 'memory' then k.kind = s.kind
        else k.id is null and private.rule_kind_allowed(i.key, s.kind, s.category_id)
      end, false))
      or (s.category_id is not null and (g.id is null
        or case s.category_source when 'memory' then c.category_id is distinct from s.category_id else c.id is not null end))
  ) or exists (
    select from (select distinct s.category_id from private.classification_rows(p_suggestions) s where s.category_id is not null) d
    where private.is_other_category(p_owner, d.category_id)
  ) then
    raise exception '기억이나 분류 규칙과 맞지 않는 제안입니다.' using errcode = 'MF005';
  end if;

  select coalesce(jsonb_object_agg(s.ref, s.kind), '{}') into v_kinds
  from private.classification_rows(p_suggestions) s where s.kind is not null;
  return v_kinds;
end $$;

-- 20261229010000의 판정·정렬·저장 순서를 유지하고 신규·복구 행에 유형 출처를 기록한다.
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
  insert into public.entries (owner_id, id, auto_kind, rule_kind, category_id, category_source)
  select v_owner, n.value::uuid, s.kind, s.kind_source is not distinct from 'rule', s.category_id, s.category_source
  from jsonb_each_text(v_ids) n left join private.classification_rows(p_suggestions) s on s.ref = n.key;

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
      rule_kind = t.kind_override is null and not t.kind_cleared and s.kind_source is not distinct from 'rule',
      category_id = case when t.category_source = 'user' or t.category_cleared then t.category_id else s.category_id end,
      category_source = case when t.category_source = 'user' or t.category_cleared then t.category_source else s.category_source end
  from jsonb_array_elements(v_judge -> 'batches') b
  cross join lateral jsonb_array_elements(b -> 'rows') x
  left join private.classification_rows(p_suggestions) s on s.ref = format('%s/%s', b ->> 'batchId', x ->> 'rowNo')
  where x ->> 'reason' = 'reused' and t.owner_id = v_owner and t.id = (x ->> 'entryRef')::uuid;

  return v_result || jsonb_build_object('status', 'saved');
end $$;

-- 기존 자료는 별도 확인 후에만 적용한다. 승인한 대상 중 하나라도 달라졌으면 전부 되돌린다.
grant create on schema private to ledger_writer;
create function private.apply_merchant_matches(p_generation integer, p_digest text, p_rows jsonb) returns integer
language plpgsql security definer set search_path = ''
as $$
declare
  v_owner uuid := private.lock_ledger(p_generation);
  v_count integer;
begin
  if jsonb_typeof(p_rows) is distinct from 'array' or jsonb_array_length(p_rows) = 0 then
    raise exception '잘못된 대상입니다.' using errcode = 'MF001';
  end if;
  if p_digest is distinct from private.rules_digest(v_owner) then
    raise exception '기억이 변경됐습니다.' using errcode = 'MF003';
  end if;
  with targets as materialized (
    select x.*, private.merchant_key(x.merchant) as key
    from jsonb_to_recordset(p_rows) x(id uuid, day date, merchant text, "amountKrw" text, "instrumentId" uuid,
      kind public.entry_kind, "categoryId" uuid, "previousId" uuid, "previousSource" text)
  ), paired as materialized (
    -- 먼저 ID로만 연결한다. 유형 판정과 허용 분류 검사가 모든 행 조합에서 반복되지 않게 한다.
    select x.*, v.day as actual_day, v.merchant as actual_merchant, v.instrument_id,
      v.amount_krw, v.kind as original_kind, v.outflow_krw, v.source, v.status
    from targets x
    join private.entry_values('{}'::private.import_evidence[]) v on v.entry_ref = x.id::text
  ), allowed as materialized (
    select g.id from public.categories g
    where g.owner_id = v_owner and not private.is_other_category(v_owner, g.id)
  ), matched as materialized (
    -- 활성 근거와 처리 대상을 한 번 대조한 뒤 ID로만 원장 행을 찾는다.
    select x.id, x.kind, x."categoryId", x."previousId", x."previousSource", c.id is not null as remembered
    from paired x
    left join public.merchant_rules c on c.owner_id = v_owner and c.merchant = x.key and c.instrument_id is null
    left join public.merchant_rules k on k.owner_id = v_owner and k.merchant = x.key and k.instrument_id = x.instrument_id
    where x.key is not null and x.source = 'file' and x.status = 'confirmed'
      and x.instrument_id = x."instrumentId" and x.actual_merchant = x.merchant and x.actual_day = x.day and x.amount_krw::text = x."amountKrw"
      and (c.id is null or c.category_id = x."categoryId")
      and (x."categoryId" is null or x."categoryId" in (select id from allowed))
      and (
        (x.original_kind = 'unresolved' and x.outflow_krw is not null and k.id is null
          and private.rule_kind_allowed(x.key, x.kind, x."categoryId"))
        or (x.original_kind = 'purchase' and x.outflow_krw is null and x.kind is null
          and x."previousId" is null and x."categoryId" is not null)
      )
  )
  update public.entries t
    set auto_kind = x.kind, rule_kind = x.kind is not null,
        category_id = x."categoryId",
        category_source = case when t.category_id is not null then t.category_source
          when x."categoryId" is null then null when x.remembered then 'memory' else 'rule' end
  from matched x
  where t.owner_id = v_owner and t.id = x.id and t.hold_state is null
    and not t.kind_cleared and not t.category_cleared and t.kind_override is null and t.auto_kind is null
    and t.category_source is distinct from 'user' and t.category_source is not distinct from x."previousSource"
    and t.category_id is not distinct from x."previousId"
    and (t.category_id is null or t.category_id = x."categoryId");
  get diagnostics v_count = row_count;
  if v_count <> jsonb_array_length(p_rows) then
    raise exception '거래가 변경됐습니다.' using errcode = 'MF003';
  end if;
  return v_count;
end $$;
revoke all on function private.apply_merchant_matches(integer, text, jsonb) from public, anon;
grant execute on function private.apply_merchant_matches(integer, text, jsonb) to authenticated;
alter function private.apply_merchant_matches(integer, text, jsonb) owner to ledger_writer;
revoke create on schema private from ledger_writer;

create function public.apply_merchant_matches(p_generation integer, p_digest text, p_rows jsonb) returns integer
language sql security invoker set search_path = ''
as $$
  select private.apply_merchant_matches(p_generation, p_digest, p_rows)
$$;
revoke all on function public.apply_merchant_matches(integer, text, jsonb) from public, anon;
grant execute on function public.apply_merchant_matches(integer, text, jsonb) to authenticated;
