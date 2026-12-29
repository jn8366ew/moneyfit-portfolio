-- ledger-undo: 가져오기 취소(파일·작업), 취소 미리보기, 가져오기 이력(7단계, 2026-12-20 MVP 1 범위 · ADR-012).
--   · 취소는 배치의 활성 표시만 끈다. 거래·근거 행을 지우거나 값을 되돌려 쓰지 않는다. 유효값은 남은 활성 근거에서 계산한다.
--   · 다시 켜는 기능은 없다. 정책이 활성 → 비활성 한 방향만 허용한다.
--   · 미리보기와 실제 취소는 같은 계산(private.cancel_effect)을 쓴다. 실제 취소는 잠금 안에서 그 계산을 하고 바로 반영한다.
--   · 이력은 저장 당시 결과(import_jobs.result)와 배치의 현재 활성 여부로 만든다. 저장 당시 값은 다시 계산하지 않는다.
-- 적용한 마이그레이션은 고치지 않는다. 바뀌는 함수는 여기서 다시 정의한다.

grant create on schema private to ledger_writer;

-- 1. 취소 함수(ledger_writer)가 쓰는 열과 본인 행 정책. 바꿀 수 있는 열은 batches.active 하나다.
-- job_id는 작업 전체 취소가 그 작업의 배치를 찾는 데 읽는다.
grant select (job_id) on table public.batches to ledger_writer;
grant update (active) on table public.batches to ledger_writer;
-- using은 바꾸기 전 행, with check는 바꾼 뒤 행에 적용된다. 본인의 활성 파일 배치만 비활성으로 바꿀 수 있다.
create policy batches_cancel_own on public.batches
  for update to ledger_writer
  using (owner_id = (select auth.uid()) and active and source = 'file')
  with check (owner_id = (select auth.uid()) and not active);

-- 2. 거래별 유효 원본 값에서 일부 배치를 뺀 값. 취소 뒤 값을 미리 계산한다.
-- 선택 규칙은 20261220000000의 private.entry_values와 같다. 그 함수는 아래에서 이 함수를 부르도록 바꿔 규칙을 한 곳에 둔다.
create function private.entry_values(p_extra private.import_evidence[], p_excluded uuid[])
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
    where e.owner_id = auth.uid() and b.owner_id = auth.uid() and b.active and b.id <> all (coalesce(p_excluded, '{}'))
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
revoke all on function private.entry_values(private.import_evidence[], uuid[]) from public, anon;
grant execute on function private.entry_values(private.import_evidence[], uuid[]) to authenticated, ledger_writer;

-- 기존 함수는 뺄 배치 없이 위 함수를 부른다. 열과 값은 그대로라 유효 거래 뷰·판정·저장이 같은 결과를 낸다.
create or replace function private.entry_values(p_extra private.import_evidence[])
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
  select v.entry_ref, v.day, v.time_key, v.merchant, v.amount_krw, v.original_amount, v.original_currency, v.status,
    v.kind, v.source, v.instrument_id, v.outflow_krw, v.outflow_day, v.outflow_instrument_id
  from private.entry_values(p_extra, '{}'::uuid[]) v;
end;

-- 3. 취소의 효과. 원장을 쓰지도 잠그지도 않는다. 미리보기(호출자 권한)와 실제 취소(ledger_writer, 잠금 안)가 같이 쓴다.
-- 대상은 파일(배치) 하나 또는 작업 하나다. 둘 다이거나 둘 다 없으면 MF001, 본인 자료에 없으면 MF004,
-- 파일이 아닌 배치(수동 배치)는 MF005다. 이미 비활성인 배치는 대상에서 빠지므로 다시 취소하면 바뀌는 것이 없다.
--   removed — 취소하면 활성 근거가 하나도 남지 않아 유효 거래에서 빠질 거래와 그 현재 값
--   changed — 남지만 유효 금액·날짜·상태·유형·출금 값이 바뀔 거래의 전후 값(MVP 1의 입력에서는 생기지 않는다)
--   totals  — 원장 전체의 거래 수·확인된 소비·총출금 전후 값. spending_totals와 같은 규칙(자료 없음은 null)이다.
create function private.cancel_effect(p_batch_id uuid, p_job_id uuid) returns jsonb
language plpgsql stable
set search_path = ''
as $$
declare
  v_owner uuid := private.jwt_owner_id();
  v_generation integer;
  v_job_id uuid;
  v_source public.batch_source;
  v_targets uuid[];
  v_counts record;
  v_effect jsonb;
begin
  if v_owner is null then
    raise exception '로그인이 필요합니다.' using errcode = '42501';
  end if;
  select l.generation into v_generation from public.ledgers l where l.owner_id = v_owner;
  if not found then
    raise exception '발급된 원장이 없습니다.' using errcode = 'MF006';
  end if;
  if (p_batch_id is null) = (p_job_id is null) then
    raise exception '취소할 파일이나 작업 중 하나를 지정하세요.' using errcode = 'MF001';
  end if;

  if p_batch_id is not null then
    select b.job_id, b.source into v_job_id, v_source
    from public.batches b where b.owner_id = v_owner and b.id = p_batch_id;
    if not found then
      raise exception '파일을 찾을 수 없습니다.' using errcode = 'MF004';
    end if;
    if v_source <> 'file' then
      raise exception '가져온 파일만 취소할 수 있습니다.' using errcode = 'MF005';
    end if;
    select coalesce(array_agg(b.id), '{}') into v_targets
    from public.batches b where b.owner_id = v_owner and b.id = p_batch_id and b.active;
  else
    perform from public.import_jobs j where j.owner_id = v_owner and j.id = p_job_id;
    if not found then
      raise exception '가져오기 작업을 찾을 수 없습니다.' using errcode = 'MF004';
    end if;
    v_job_id := p_job_id;
    select coalesce(array_agg(b.id order by b.id), '{}') into v_targets
    from public.batches b where b.owner_id = v_owner and b.job_id = p_job_id and b.source = 'file' and b.active;
  end if;

  -- 작업의 파일 수, 지금 활성인 수, 취소 뒤 활성인 수
  select count(*) as total, count(*) filter (where b.active) as active_before,
    count(*) filter (where b.active and b.id <> all (v_targets)) as active_after
  into v_counts
  from public.batches b where b.owner_id = v_owner and b.job_id = v_job_id and b.source = 'file';

  with cur as materialized (
    select v.*, t.kind_override, t.hold_state
    from private.entry_values('{}'::private.import_evidence[], '{}'::uuid[]) v
    join public.entries t on t.owner_id = v_owner and t.id::text = v.entry_ref
  ),
  -- 뺄 배치가 없으면 취소 뒤 값은 지금 값과 같다. 다시 계산하지 않는다.
  nxt as materialized (
    select * from cur where cardinality(v_targets) = 0
    union all
    select v.*, t.kind_override, t.hold_state
    from private.entry_values('{}'::private.import_evidence[], v_targets) v
    join public.entries t on t.owner_id = v_owner and t.id::text = v.entry_ref
    where cardinality(v_targets) > 0
  ),
  affected as (
    select distinct e.entry_id::text as entry_ref
    from public.evidence e where e.owner_id = v_owner and e.batch_id = any (v_targets)
  ),
  -- 화면이 쓰는 거래 값. 유형은 사용자가 바꾼 값이 우선이다. 원화는 정수 문자열이다.
  shown as (
    select 'before' as side, b.entry_ref, b.day, b.time_key, jsonb_build_object(
        'day', b.day, 'timeKey', b.time_key, 'merchant', b.merchant, 'amountKrw', b.amount_krw::text,
        'kind', coalesce(b.kind_override, b.kind), 'status', b.status, 'instrumentId', b.instrument_id,
        'outflowKrw', b.outflow_krw::text, 'outflowDay', b.outflow_day) as v
    from cur b join affected x on x.entry_ref = b.entry_ref
    union all
    select 'after', a.entry_ref, a.day, a.time_key, jsonb_build_object(
        'day', a.day, 'timeKey', a.time_key, 'merchant', a.merchant, 'amountKrw', a.amount_krw::text,
        'kind', coalesce(a.kind_override, a.kind), 'status', a.status, 'instrumentId', a.instrument_id,
        'outflowKrw', a.outflow_krw::text, 'outflowDay', a.outflow_day)
    from nxt a join affected x on x.entry_ref = a.entry_ref
  ),
  -- 전체 조회 파일은 그 범위에 다른 지출이 없음을 보증한다(spending_totals와 같은 기준).
  files as (
    select count(*) > 0 as has_file_before,
      count(*) filter (where b.id <> all (v_targets)) > 0 as has_file_after,
      count(*) filter (where i.institution = 'hana_bank') > 0 as has_bank_before,
      count(*) filter (where i.institution = 'hana_bank' and b.id <> all (v_targets)) > 0 as has_bank_after
    from public.batches b
    join public.instruments i on i.owner_id = b.owner_id and i.id = b.instrument_id
    where b.owner_id = v_owner and b.active and b.source = 'file' and b.full_range
  ),
  sums as (
    select s.side, count(*) as entry_count,
      sum(case coalesce(s.kind_override, s.kind) when 'purchase' then s.amount_krw when 'refund' then -s.amount_krw end)
        filter (where s.status = 'confirmed' and s.hold_state is null) as spend,
      sum(s.outflow_krw) filter (where s.hold_state is null) as outflow,
      count(s.outflow_krw) filter (where s.hold_state is null) as outflow_count
    from (select 'before' as side, b.* from cur b union all select 'after', a.* from nxt a) s
    group by s.side
  ),
  totals as (
    select x.side, jsonb_build_object(
        'entryCount', coalesce(s.entry_count, 0),
        'spendingKrw', case when coalesce(s.entry_count, 0) > 0
            or case x.side when 'before' then f.has_file_before else f.has_file_after end
          then coalesce(s.spend, 0)::text end,
        'outflowKrw', case when coalesce(s.outflow_count, 0) > 0 then s.outflow::text
          when case x.side when 'before' then f.has_bank_before else f.has_bank_after end then '0' end
      ) as t
    from (values ('before'), ('after')) x (side)
    cross join files f
    left join sums s on s.side = x.side
  )
  select jsonb_build_object(
    'generation', v_generation,
    'jobId', v_job_id,
    'batchIds', to_jsonb(v_targets),
    'removed', coalesce((
      select jsonb_agg(jsonb_build_object('entryId', b.entry_ref::uuid) || b.v order by b.day, b.time_key, b.entry_ref)
      from shown b
      where b.side = 'before' and not exists (select from shown a where a.side = 'after' and a.entry_ref = b.entry_ref)
    ), '[]'),
    'changed', coalesce((
      select jsonb_agg(jsonb_build_object('entryId', b.entry_ref::uuid, 'before', b.v, 'after', a.v)
          order by b.day, b.time_key, b.entry_ref)
      from shown b join shown a on a.side = 'after' and a.entry_ref = b.entry_ref
      where b.side = 'before' and a.v <> b.v
    ), '[]'),
    'totals', (select jsonb_object_agg(t.side, t.t) from totals t),
    'jobStatus', jsonb_build_object(
      'before', case when v_counts.active_before = v_counts.total then 'active'
        when v_counts.active_before = 0 then 'cancelled' else 'partially_cancelled' end,
      'after', case when v_counts.active_after = v_counts.total then 'active'
        when v_counts.active_after = 0 then 'cancelled' else 'partially_cancelled' end
    )
  ) into v_effect;
  return v_effect;
end $$;
revoke all on function private.cancel_effect(uuid, uuid) from public, anon;
grant execute on function private.cancel_effect(uuid, uuid) to authenticated, ledger_writer;

-- 4. 취소 미리보기. 호출자 권한으로 계산만 한다. 쓰기도 잠금도 하지 않는다.
create function public.preview_cancel(p_batch_id uuid, p_job_id uuid) returns jsonb
language sql stable
set search_path = ''
as $$
  select private.cancel_effect(p_batch_id, p_job_id)
$$;
revoke all on function public.preview_cancel(uuid, uuid) from public, anon;
grant execute on function public.preview_cancel(uuid, uuid) to authenticated;

-- 5. 취소. 원장을 잠그고(세대 확인) 같은 계산을 한 뒤, 계산에 쓴 대상 배치만 한 문장으로 비활성화한다.
-- 결과는 미리보기와 같은 값에 status(cancelled 또는 바뀐 것이 없을 때 already_cancelled)를 더한 것이다.
create function private.cancel_targets(p_generation integer, p_batch_id uuid, p_job_id uuid) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  v_owner uuid := private.lock_ledger(p_generation);
  v_effect jsonb := private.cancel_effect(p_batch_id, p_job_id);
begin
  update public.batches b set active = false
  where b.owner_id = v_owner and b.active
    and b.id in (select x::uuid from jsonb_array_elements_text(v_effect -> 'batchIds') x);
  return v_effect || jsonb_build_object('status',
    case when jsonb_array_length(v_effect -> 'batchIds') > 0 then 'cancelled' else 'already_cancelled' end);
end $$;
revoke all on function private.cancel_targets(integer, uuid, uuid) from public, anon, authenticated;
grant execute on function private.cancel_targets(integer, uuid, uuid) to ledger_writer;

create function private.cancel_batch(p_generation integer, p_batch_id uuid) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
begin
  -- 대상이 없으면 잠금 뒤 계산에서 MF001이다.
  return private.cancel_targets(p_generation, p_batch_id, null);
end $$;
revoke all on function private.cancel_batch(integer, uuid) from public, anon;
grant execute on function private.cancel_batch(integer, uuid) to authenticated;
alter function private.cancel_batch(integer, uuid) owner to ledger_writer;

create function private.cancel_import_job(p_generation integer, p_job_id uuid) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
begin
  return private.cancel_targets(p_generation, null, p_job_id);
end $$;
revoke all on function private.cancel_import_job(integer, uuid) from public, anon;
grant execute on function private.cancel_import_job(integer, uuid) to authenticated;
alter function private.cancel_import_job(integer, uuid) owner to ledger_writer;

-- 공개 래퍼. 보안 경계가 아니며 비공개 함수를 부르기만 한다.
create function public.cancel_batch(p_generation integer, p_batch_id uuid) returns jsonb
language sql
set search_path = ''
as $$
  select private.cancel_batch(p_generation, p_batch_id)
$$;
revoke all on function public.cancel_batch(integer, uuid) from public, anon;
grant execute on function public.cancel_batch(integer, uuid) to authenticated;

create function public.cancel_import_job(p_generation integer, p_job_id uuid) returns jsonb
language sql
set search_path = ''
as $$
  select private.cancel_import_job(p_generation, p_job_id)
$$;
revoke all on function public.cancel_import_job(integer, uuid) from public, anon;
grant execute on function public.cancel_import_job(integer, uuid) to authenticated;

-- 6. 가져오기 이력. 작업마다 한 행이고 파일은 batches 배열에 저장 순서대로 있다.
-- 건수·금액·월별 값은 저장 당시 결과 그대로다. 취소 여부와 작업 상태만 지금의 배치 활성 표시에서 온다.
--   row_count          — 저장 당시 작업의 행 수(파일 행 수의 합)
--   new/reused_entries — 그 작업이 새로 만든 거래, 되찾은 거래 수. existing_rows는 기존 거래에 붙은 행 수다.
--   *_delta_krw        — 중복을 뺀 실제 반영액(저장 전후 합계의 차이)
--   batches[].amountKrw — 그 파일의 원본 합계(행 금액의 합). 실제 반영액과 다르다.
--   batches[].rangeEnd — 조회 범위의 끝(제외). 화면의 마지막 날은 그 전날이다.
create view public.import_history with (security_invoker = true) as
select j.owner_id, j.id as job_id, j.created_at as saved_at,
  case when f.active_count = f.total then 'active' when f.active_count = 0 then 'cancelled'
    else 'partially_cancelled' end as status,
  f.row_count,
  (j.result #>> '{total,newEntries}')::integer as new_entries,
  (j.result #>> '{total,reusedEntries}')::integer as reused_entries,
  (j.result #>> '{total,existingRows}')::integer as existing_rows,
  j.result #>> '{total,spendingDeltaKrw}' as spending_delta_krw,
  j.result #>> '{total,outflowDeltaKrw}' as outflow_delta_krw,
  j.result -> 'periods' as periods,
  f.batches
from public.import_jobs j
cross join lateral (
  select count(*)::integer as total, (count(*) filter (where b.active))::integer as active_count,
    coalesce(sum((r ->> 'rowCount')::integer), 0)::integer as row_count,
    coalesce(jsonb_agg(jsonb_build_object(
        'batchId', b.id, 'instrumentId', b.instrument_id, 'institution', i.institution, 'alias', i.alias,
        'rangeStart', b.range_start, 'rangeEnd', b.range_end,
        'rowCount', (r ->> 'rowCount')::integer, 'amountKrw', r ->> 'amountKrw',
        'newCount', (r #>> '{summary,new,count}')::integer, 'existingCount', (r #>> '{summary,existing,count}')::integer,
        'cancelled', not b.active
      ) order by n), '[]') as batches
  from jsonb_array_elements(j.result -> 'batches') with ordinality t (r, n)
  join public.batches b on b.owner_id = j.owner_id and b.id = (r ->> 'batchId')::uuid
  join public.instruments i on i.owner_id = b.owner_id and i.id = b.instrument_id
  where b.owner_id = auth.uid() and i.owner_id = auth.uid()
) f
where j.owner_id = auth.uid();

revoke all on table public.import_history from public, anon, authenticated;
grant select on table public.import_history to authenticated;

revoke create on schema private from ledger_writer;
