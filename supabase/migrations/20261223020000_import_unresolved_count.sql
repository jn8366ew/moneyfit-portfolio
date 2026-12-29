-- 저장 당시 용도 미확인 건수(2026-12-23 오너 결정, 7-A 후속). 이력이 저장 화면과 같은 기준으로 소비 증감을 0원과 ‘확인 전’으로
-- 나눠 보여 주도록, 새 저장 결과의 total에 unresolvedEntries 하나를 더한다.
--   · 세는 대상은 저장 화면과 같다. 이번 저장으로 새로 반영했거나 되찾았거나 값이 바뀐 거래 중 저장 당시 유형이 용도 미확인인 거래다.
--   · 키를 더하기만 하므로 결과 버전은 1 그대로다. 키가 없는 기존 결과는 고치지 않고 이력에서 null로 돌려준다.
--     현재 거래 유형으로 과거 건수를 추정하지 않는다.
--   · 표·권한·소비와 출금 계산은 그대로다. create or replace는 기존 소유자와 실행 권한을 유지한다.

grant create on schema private to ledger_writer;

-- 1. 저장 결과를 읽을 수 있는지. 20261223000000의 정의에 unresolvedEntries 검사만 더한다. 키가 있으면 음이 아닌 정수이고
-- 반영한 거래 수(새로 반영 + 되찾음 + 바뀜) 이하여야 한다. 형변환은 네 건수의 모양을 통과한 값에만 한다.
create or replace function private.import_result_error(p_result jsonb) returns text
language sql immutable
set search_path = ''
as $$
  select case
    when p_result is null or jsonb_typeof(p_result) <> 'object' then 'invalid_result'
    when p_result ? 'resultVersion' and p_result -> 'resultVersion' is distinct from '1'::jsonb then 'unsupported_version'
    when not coalesce(
      jsonb_typeof(p_result -> 'jobId') = 'string' and pg_input_is_valid(p_result ->> 'jobId', 'uuid')
      and jsonb_typeof(p_result -> 'generation') = 'number' and (p_result -> 'generation')::text ~ '^[1-9][0-9]{0,8}$'
      and jsonb_typeof(p_result -> 'total') = 'object'
      and jsonb_typeof(p_result #> '{total,spendingDeltaKrw}') = 'string'
      and p_result #>> '{total,spendingDeltaKrw}' ~ '^(0|-?[1-9][0-9]*)$'
      and jsonb_typeof(p_result #> '{total,outflowDeltaKrw}') = 'string'
      and p_result #>> '{total,outflowDeltaKrw}' ~ '^(0|-?[1-9][0-9]*)$'
      and not exists (
        select from unnest(array['newEntries', 'reusedEntries', 'changedEntries', 'existingRows']) k
        where not coalesce(jsonb_typeof(p_result -> 'total' -> k) = 'number'
          and (p_result -> 'total' -> k)::text ~ '^(0|[1-9][0-9]{0,8})$', false)
      )
      and case
        when not p_result -> 'total' ? 'unresolvedEntries' then true
        when exists (
          select from unnest(array['newEntries', 'reusedEntries', 'changedEntries', 'unresolvedEntries']) k
          where not coalesce(jsonb_typeof(p_result -> 'total' -> k) = 'number'
            and (p_result -> 'total' -> k)::text ~ '^(0|[1-9][0-9]{0,8})$', false)
        ) then false
        else (p_result #>> '{total,unresolvedEntries}')::bigint <= (p_result #>> '{total,newEntries}')::bigint
          + (p_result #>> '{total,reusedEntries}')::bigint + (p_result #>> '{total,changedEntries}')::bigint
      end
      and jsonb_typeof(p_result -> 'periods') = 'array'
      and not exists (
        select from jsonb_array_elements(case when jsonb_typeof(p_result -> 'periods') = 'array' then p_result -> 'periods'
          else '[]' end) p
        where not coalesce(
          jsonb_typeof(p) = 'object'
          and jsonb_typeof(p -> 'month') = 'string' and p ->> 'month' ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'
          and (jsonb_typeof(p -> 'spendingBeforeKrw') = 'null'
            or (jsonb_typeof(p -> 'spendingBeforeKrw') = 'string' and p ->> 'spendingBeforeKrw' ~ '^(0|-?[1-9][0-9]*)$'))
          and jsonb_typeof(p -> 'spendingAfterKrw') = 'string' and p ->> 'spendingAfterKrw' ~ '^(0|-?[1-9][0-9]*)$',
          false)
      )
      and jsonb_typeof(p_result -> 'batches') = 'array' and jsonb_array_length(p_result -> 'batches') > 0
      and not exists (
        select from jsonb_array_elements(case when jsonb_typeof(p_result -> 'batches') = 'array' then p_result -> 'batches'
          else '[]' end) b
        where not coalesce(
          jsonb_typeof(b) = 'object'
          and jsonb_typeof(b -> 'batchId') = 'string' and pg_input_is_valid(b ->> 'batchId', 'uuid')
          and jsonb_typeof(b -> 'instrumentId') = 'string' and pg_input_is_valid(b ->> 'instrumentId', 'uuid')
          and jsonb_typeof(b -> 'rowCount') = 'number' and (b -> 'rowCount')::text ~ '^(0|[1-9][0-9]{0,8})$'
          and jsonb_typeof(b -> 'amountKrw') = 'string' and b ->> 'amountKrw' ~ '^(0|[1-9][0-9]*)$'
          and jsonb_typeof(b #> '{summary,new,count}') = 'number' and (b #> '{summary,new,count}')::text ~ '^(0|[1-9][0-9]{0,8})$'
          and jsonb_typeof(b #> '{summary,existing,count}') = 'number'
          and (b #> '{summary,existing,count}')::text ~ '^(0|[1-9][0-9]{0,8})$',
          false)
      )
      and (
        select coalesce(sum(case when jsonb_typeof(b) = 'object' and jsonb_typeof(b -> 'rowCount') = 'number'
            and (b -> 'rowCount')::text ~ '^(0|[1-9][0-9]{0,8})$' then (b ->> 'rowCount')::bigint end), 0)
        from jsonb_array_elements(case when jsonb_typeof(p_result -> 'batches') = 'array' then p_result -> 'batches'
          else '[]' end) b
      ) <= 2147483647,
      false
    ) then 'invalid_result'
  end
$$;

-- 2. 저장. 20261223000000의 정의에서 total의 unresolvedEntries만 더한다.
create or replace function private.save_import(p_generation integer, p_job jsonb, p_comparison text, p_confirmed boolean default false)
returns jsonb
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
  v_judge := private.judge_import(p_job);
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
      sum(case coalesce(t.kind_override, v.kind) when 'purchase' then v.amount_krw when 'refund' then -v.amount_krw end)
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

  -- 새 거래. ID만 만든다. 금액·날짜는 근거에서 계산한다. 되찾은 거래와 모호해서 확인한 행의 비활성 거래는 건드리지 않는다.
  insert into public.entries (owner_id, id)
  select v_owner, n.value::uuid from jsonb_each_text(v_ids) n;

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

-- 3. 가져오기 이력. 기존 열은 그대로이고 changed_entries, unresolved_entries를 끝에 더한다. 건수가 없는 기존 결과는 unresolved_entries가
-- null이다(0이 아니라 모르는 값).
create or replace view public.import_history with (security_invoker = true) as
select j.owner_id, j.id as job_id, j.created_at as saved_at,
  case when s.active_count = s.total then 'active' when s.active_count = 0 then 'cancelled'
    else 'partially_cancelled' end as status,
  case when c.error is null then f.row_count::integer end as row_count,
  case when c.error is null then (j.result #>> '{total,newEntries}')::integer end as new_entries,
  case when c.error is null then (j.result #>> '{total,reusedEntries}')::integer end as reused_entries,
  case when c.error is null then (j.result #>> '{total,existingRows}')::integer end as existing_rows,
  case when c.error is null then j.result #>> '{total,spendingDeltaKrw}' end as spending_delta_krw,
  case when c.error is null then j.result #>> '{total,outflowDeltaKrw}' end as outflow_delta_krw,
  case when c.error is null then j.result -> 'periods' end as periods,
  case when c.error is null then f.batches else s.identities end as batches,
  case when c.error is null then 1 end as result_version,
  c.error as result_error,
  case when c.error is null then (j.result #>> '{total,changedEntries}')::integer end as changed_entries,
  case when c.error is null then (j.result #>> '{total,unresolvedEntries}')::integer end as unresolved_entries
from public.import_jobs j
cross join lateral (select private.import_job_result_error(j.owner_id, j.id, j.result) as error) c
-- 작업 상태와 식별 정보: 그 작업의 파일 배치 수, 지금 활성인 수, 결과 없이 만든 파일 목록
cross join lateral (
  select count(*)::integer as total, (count(*) filter (where b.active))::integer as active_count,
    coalesce(jsonb_agg(jsonb_build_object(
        'batchId', b.id, 'instrumentId', b.instrument_id, 'institution', i.institution, 'alias', i.alias,
        'rangeStart', b.range_start, 'rangeEnd', b.range_end,
        'rowCount', null, 'amountKrw', null, 'newCount', null, 'existingCount', null,
        'cancelled', not b.active
      ) order by b.imported_at, b.id), '[]') as identities
  from public.batches b
  join public.instruments i on i.owner_id = b.owner_id and i.id = b.instrument_id
  where b.owner_id = auth.uid() and i.owner_id = auth.uid() and b.owner_id = j.owner_id and b.job_id = j.id
    and b.source = 'file'
) s
-- 결과를 읽을 수 있는 작업의 파일별 저장 당시 값. 읽을 수 없으면 결과를 펼치지 않는다.
cross join lateral (
  select coalesce(sum((r.x ->> 'rowCount')::bigint), 0) as row_count,
    coalesce(jsonb_agg(jsonb_build_object(
        'batchId', b.id, 'instrumentId', b.instrument_id, 'institution', i.institution, 'alias', i.alias,
        'rangeStart', b.range_start, 'rangeEnd', b.range_end,
        'rowCount', (r.x ->> 'rowCount')::integer, 'amountKrw', r.x ->> 'amountKrw',
        'newCount', (r.x #>> '{summary,new,count}')::integer, 'existingCount', (r.x #>> '{summary,existing,count}')::integer,
        'cancelled', not b.active
      ) order by r.n, b.id), '[]') as batches
  from public.batches b
  join public.instruments i on i.owner_id = b.owner_id and i.id = b.instrument_id
  left join lateral (
    select t.x, t.n
    from jsonb_array_elements(case when c.error is null then j.result -> 'batches' else '[]' end) with ordinality t (x, n)
    where (t.x ->> 'batchId')::uuid = b.id
  ) r on true
  where b.owner_id = auth.uid() and i.owner_id = auth.uid() and b.owner_id = j.owner_id and b.job_id = j.id
    and b.source = 'file'
) f
where j.owner_id = auth.uid();

revoke create on schema private from ledger_writer;
