-- 총출금에는 확정된 은행 출금 근거만 넣는다(오너 결정 2026-12-18).
-- 이전에는 미결 또는 취소로 표시된 은행 근거도 출금으로 셌다. 열은 그대로라 의존하는 뷰와 권한이 유지된다.
create or replace view private.effective_entry_values with (security_invoker = true) as
with active as (
  select e.owner_id, e.entry_id, e.batch_id, e.row_no, e.day, e.time_key, e.merchant, e.kind, e.status,
    e.amount_krw, e.original_amount, e.original_currency, e.bank_outflow,
    b.source, b.instrument_id, b.precedence_at
  from public.evidence e
  join public.batches b on b.owner_id = e.owner_id and b.id = e.batch_id
  where e.owner_id = auth.uid() and b.owner_id = auth.uid() and b.active
),
-- 대표 근거. 활성 파일 근거 중 하나라도 cancelled면 그 근거가 대표라서 유효 상태가 cancelled다.
-- 그다음은 확정 우선이다. 나중에 온 미결 근거가 확정 금액·날짜를 대체하지 못한다.
representative as (
  select distinct on (a.entry_id) a.*
  from active a
  order by a.entry_id, (a.source = 'file' and a.status = 'cancelled') desc,
    (a.status = 'confirmed') desc, (a.source = 'file') desc, a.precedence_at desc, a.batch_id, a.row_no
),
-- 출금은 은행 근거의 원본 값을 쓴다. 대표 근거의 금액을 쓰지 않는다.
-- 은행 근거끼리 대표와 같은 순서로 하나를 고르고, 그것이 확정일 때만 출금이다.
-- 미결이거나 은행 파일이 취소로 표시한 출금은 총출금에 넣지 않는다. 카드 쪽 취소와 환불은 은행 근거가 아니라서 출금을 바꾸지 않는다.
outflow as (
  select o.entry_id, o.amount_krw, o.day, o.instrument_id
  from (
    select distinct on (a.entry_id) a.entry_id, a.amount_krw, a.day, a.instrument_id, a.status
    from active a
    where a.bank_outflow
    order by a.entry_id, (a.source = 'file' and a.status = 'cancelled') desc,
      (a.status = 'confirmed') desc, (a.source = 'file') desc, a.precedence_at desc, a.batch_id, a.row_no
  ) o
  where o.status = 'confirmed'
),
-- 대표 근거에 원래 외화가 없을 때 쓸, 가장 최근 근거의 금액·통화 한 쌍
original as (
  select distinct on (a.entry_id) a.entry_id, a.original_amount, a.original_currency
  from active a
  where a.original_amount is not null
  order by a.entry_id, a.precedence_at desc, a.batch_id, a.row_no
)
select t.owner_id, t.id as entry_id, r.day, r.time_key, r.merchant, r.amount_krw,
  coalesce(r.original_amount, o.original_amount) as original_amount,
  coalesce(r.original_currency, o.original_currency) as original_currency,
  r.status, coalesce(t.kind_override, r.kind) as kind, r.source, r.instrument_id,
  t.category_id, t.category_source, t.note, t.is_fixed, t.hold_state, t.hold_reason,
  f.amount_krw as outflow_krw, f.day as outflow_day, f.instrument_id as outflow_instrument_id
from public.entries t
join representative r on r.entry_id = t.id
left join outflow f on f.entry_id = t.id
left join original o on o.entry_id = t.id
where t.owner_id = auth.uid();
