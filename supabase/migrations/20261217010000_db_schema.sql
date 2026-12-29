-- db-schema: 원장 표(작업·배치·거래·근거·카테고리)와 유효 거래 뷰.
-- 거래의 금액·날짜·상태는 거래 표에 두지 않고 활성 배치의 근거에서 계산한다(ADR-002).
-- 이 단계에서 표에 쓰는 것은 관리자뿐이다. 로그인 사용자는 조회와 entries(category_id, note) 수정만 한다(A9).
-- 보호된 쓰기 함수와 ledger_writer의 권한·정책은 그 함수를 만드는 단계에서 더한다.

create type public.entry_kind as enum ('purchase', 'refund', 'own_transfer', 'card_payment', 'unresolved');
create type public.evidence_status as enum ('confirmed', 'pending', 'cancelled');
create type public.batch_source as enum ('file', 'manual');

-- 1. 카테고리. 소유자별 행이며 두 단계까지만 둔다.
create table public.categories (
  owner_id uuid not null references public.ledgers (owner_id) on delete restrict,
  id uuid not null default gen_random_uuid(),
  parent_id uuid,
  code text not null check (code !~ '^\s*$'),
  name text not null check (name !~ '^\s*$'),
  is_default boolean not null default false,
  -- 두 단계 제한용 열. 세부 항목은 is_top이 참인 행만 상위로 삼을 수 있다.
  -- 세부 항목이 있는 대분류에 상위를 주면 is_top이 거짓이 되어 같은 외래 키에 걸린다.
  is_top boolean generated always as (parent_id is null) stored,
  parent_is_top boolean generated always as (case when parent_id is not null then true end) stored,
  primary key (owner_id, id),
  unique (owner_id, code),
  unique (owner_id, id, is_top),
  foreign key (owner_id, parent_id, parent_is_top) references public.categories (owner_id, id, is_top)
);

-- 2. 가져오기 작업. 한 번에 저장한 파일들을 묶는다(ADR-010). ID는 호출자가 만든 요청 ID다.
create table public.import_jobs (
  owner_id uuid not null references public.ledgers (owner_id) on delete restrict,
  id uuid not null,
  request_digest bytea not null,
  result jsonb not null,
  created_at timestamptz not null default now(),
  primary key (owner_id, id)
);

-- 3. 배치. 파일 하나 또는 직접 입력 한 번이다.
create table public.batches (
  owner_id uuid not null references public.ledgers (owner_id) on delete restrict,
  id uuid not null,
  source public.batch_source not null,
  job_id uuid,
  instrument_id uuid,
  range_start date,
  range_end date,
  full_range boolean not null default false,
  parser_version text,
  -- 수단·조회 조건·행의 원본 필드로 만든 지문. 자동 분류 제안은 넣지 않는다.
  content_digest bytea,
  imported_at timestamptz not null default now(),
  -- 근거 우선순위용 시각. 보통 imported_at과 같다.
  precedence_at timestamptz not null default now(),
  active boolean not null default true,
  primary key (owner_id, id),
  foreign key (owner_id, job_id) references public.import_jobs (owner_id, id),
  foreign key (owner_id, instrument_id) references public.instruments (owner_id, id),
  constraint batches_file_has_job check ((source = 'file') = (job_id is not null)),
  constraint batches_file_has_instrument check ((source = 'file') = (instrument_id is not null)),
  constraint batches_file_has_digest check (source <> 'file' or content_digest is not null),
  constraint batches_range_pair check ((range_start is null) = (range_end is null) and range_start < range_end),
  constraint batches_full_range_has_range check (not full_range or range_start is not null)
);

-- 4. 거래. ID와 사용자 판단만 둔다. 금액·날짜·상태 열을 두지 않는다.
create table public.entries (
  owner_id uuid not null references public.ledgers (owner_id) on delete restrict,
  id uuid not null default gen_random_uuid(),
  kind_override public.entry_kind,
  category_id uuid,
  category_source text check (category_source in ('user', 'memory', 'rule')),
  note text,
  is_fixed boolean not null default false,
  hold_state text check (hold_state in ('open', 'excluded')),
  hold_reason text,
  -- 직접 만든 거래만 가진다.
  request_id uuid,
  request_digest text,
  primary key (owner_id, id),
  unique (owner_id, request_id),
  foreign key (owner_id, category_id) references public.categories (owner_id, id),
  constraint entries_category_with_source check ((category_id is null) = (category_source is null)),
  constraint entries_hold_with_reason check ((hold_state is null) = (hold_reason is null)),
  constraint entries_request_pair check ((request_id is null) = (request_digest is null))
);

-- 5. 근거. 배치의 정규화한 행 하나다.
create table public.evidence (
  owner_id uuid not null,
  batch_id uuid not null,
  row_no integer not null check (row_no > 0),
  entry_id uuid not null,
  day date not null,
  time_key text not null default '',
  merchant text not null,
  kind public.entry_kind not null,
  status public.evidence_status not null,
  amount_krw bigint check (amount_krw > 0),
  original_amount numeric check (original_amount > 0),
  original_currency text check (original_currency ~ '^[A-Z]{3}$'),
  bank_outflow boolean not null default false,
  occurrence integer not null check (occurrence > 0),
  -- 이 행 자신의 안정적인 ID와, 환불 행이 가리키는 원결제의 안정적인 ID
  source_tx_id text,
  refund_of_tx_id text,
  approval_no text,
  primary key (owner_id, batch_id, row_no),
  foreign key (owner_id, batch_id) references public.batches (owner_id, id),
  foreign key (owner_id, entry_id) references public.entries (owner_id, id),
  constraint evidence_confirmed_has_krw check (status <> 'confirmed' or amount_krw is not null),
  constraint evidence_original_pair check ((original_amount is null) = (original_currency is null)),
  -- 원화액이 없으면 원래 금액과 통화가 있어야 하고 그 통화는 KRW가 아니다. coalesce는 둘 다 없는 행을 거절한다.
  constraint evidence_has_amount check (amount_krw is not null or coalesce(original_currency <> 'KRW', false))
);
create index evidence_entry on public.evidence (owner_id, entry_id);

-- 6. 강제 RLS와 권한. 로그인 사용자는 본인 행 조회와 entries(category_id, note) 수정만 한다.
alter table public.categories enable row level security;
alter table public.categories force row level security;
alter table public.import_jobs enable row level security;
alter table public.import_jobs force row level security;
alter table public.batches enable row level security;
alter table public.batches force row level security;
alter table public.entries enable row level security;
alter table public.entries force row level security;
alter table public.evidence enable row level security;
alter table public.evidence force row level security;

revoke all on table public.categories, public.import_jobs, public.batches, public.entries, public.evidence
  from public, anon, authenticated;
grant select on table public.categories, public.import_jobs, public.batches, public.entries, public.evidence
  to authenticated;
grant update (category_id, note) on table public.entries to authenticated;

create policy categories_select_own on public.categories
  for select to authenticated using (owner_id = (select auth.uid()));
create policy import_jobs_select_own on public.import_jobs
  for select to authenticated using (owner_id = (select auth.uid()));
create policy batches_select_own on public.batches
  for select to authenticated using (owner_id = (select auth.uid()));
create policy entries_select_own on public.entries
  for select to authenticated using (owner_id = (select auth.uid()));
create policy evidence_select_own on public.evidence
  for select to authenticated using (owner_id = (select auth.uid()));

-- 활성 근거가 없는 거래(취소된 파일의 거래)는 화면에 없으므로 수정 대상에서도 걸러진다.
create policy entries_update_own on public.entries
  for update to authenticated
  using (
    owner_id = (select auth.uid())
    and exists (
      select from public.evidence e
      join public.batches b on b.owner_id = e.owner_id and b.id = e.batch_id
      where e.owner_id = entries.owner_id and e.entry_id = entries.id and b.active
    )
  )
  with check (owner_id = (select auth.uid()));

-- category_source는 사용자가 직접 쓸 수 없고 DB가 정한다. 테이블 API로 카테고리를 지정하면 user,
-- 해제하면 함께 null이다. 메모만 바꾸면 발동하지 않는다.
-- 보호된 쓰기 함수(ledger_writer)는 memory·rule 같은 출처를 직접 적으므로 건드리지 않는다.
create function private.set_entry_category_source() returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.category_source := case when new.category_id is not null then 'user' end;
  return new;
end $$;
revoke all on function private.set_entry_category_source() from public, anon, authenticated;

create trigger entries_set_category_source
  before update of category_id on public.entries
  for each row when (current_user <> 'ledger_writer')
  execute function private.set_entry_category_source();

-- 7. 기본 카테고리(PRD 5장). "기타"에는 기본 세부 항목이 없다.
create function private.default_categories() returns table (code text, parent_code text, name text)
language sql immutable
set search_path = ''
as $$
  values
    ('food', null, '식비'),
    ('food.restaurant', 'food', '식당'),
    ('food.delivery', 'food', '배달'),
    ('food.cafe', 'food', '카페'),
    ('food.bakery', 'food', '베이커리'),
    ('food.snack', 'food', '간식'),
    ('food.grocery', 'food', '장보기·마트'),
    ('transport', null, '교통'),
    ('transport.transit', 'transport', '대중교통'),
    ('transport.taxi', 'transport', '택시'),
    ('transport.fuel', 'transport', '주유'),
    ('transport.parking', 'transport', '주차'),
    ('transport.car_care', 'transport', '차량 관리'),
    ('housing', null, '주거'),
    ('housing.rent', 'housing', '월세'),
    ('housing.maintenance', 'housing', '관리비'),
    ('housing.utilities', 'housing', '공과금'),
    ('telecom', null, '통신'),
    ('telecom.mobile', 'telecom', '휴대폰'),
    ('telecom.internet', 'telecom', '인터넷'),
    ('subscription', null, '구독·디지털'),
    ('subscription.ai', 'subscription', 'AI 서비스'),
    ('subscription.ott', 'subscription', 'OTT'),
    ('subscription.software', 'subscription', '소프트웨어'),
    ('subscription.other', 'subscription', '기타 구독'),
    ('shopping', null, '쇼핑'),
    ('shopping.clothing', 'shopping', '의류'),
    ('shopping.household', 'shopping', '생활용품'),
    ('shopping.electronics', 'shopping', '전자기기'),
    ('shopping.beauty', 'shopping', '뷰티'),
    ('health', null, '의료·건강'),
    ('health.clinic', 'health', '병원'),
    ('health.pharmacy', 'health', '약국'),
    ('health.fitness', 'health', '운동'),
    ('leisure', null, '문화·여가'),
    ('leisure.shows', 'leisure', '영화·공연'),
    ('leisure.travel', 'leisure', '여행'),
    ('leisure.games', 'leisure', '게임'),
    ('leisure.hobby', 'leisure', '취미'),
    ('education', null, '교육'),
    ('education.books', 'education', '도서'),
    ('education.courses', 'education', '강의'),
    ('education.academy', 'education', '학원'),
    ('finance', null, '금융·세금'),
    ('finance.insurance', 'finance', '보험'),
    ('finance.tax', 'finance', '세금'),
    ('finance.fees', 'finance', '수수료'),
    ('events', null, '경조사'),
    ('events.occasions', 'events', '경조사비'),
    ('events.gifts', 'events', '선물'),
    ('other', null, '기타')
$$;
revoke all on function private.default_categories() from public, anon, authenticated;

-- 원장을 발급하면 같은 트랜잭션에서 기본 카테고리가 생긴다.
-- security definer가 아니므로 발급하는 관리자 역할의 권한으로 넣는다. 다른 역할의 권한을 넓히지 않는다.
create function private.create_default_categories() returns trigger
language plpgsql
set search_path = ''
as $$
begin
  insert into public.categories (owner_id, code, name, is_default)
  select new.owner_id, d.code, d.name, true
  from private.default_categories() d
  where d.parent_code is null;

  insert into public.categories (owner_id, parent_id, code, name, is_default)
  select new.owner_id, p.id, d.code, d.name, true
  from private.default_categories() d
  join public.categories p on p.owner_id = new.owner_id and p.code = d.parent_code;
  return null;
end $$;
revoke all on function private.create_default_categories() from public, anon, authenticated;

create trigger ledgers_create_default_categories
  after insert on public.ledgers
  for each row execute function private.create_default_categories();

-- 앞 단계에서 이미 발급된 원장에도 같은 목록을 채운다. 표를 방금 만들었으므로 겹치는 행이 없다.
insert into public.categories (owner_id, code, name, is_default)
select l.owner_id, d.code, d.name, true
from public.ledgers l
cross join private.default_categories() d
where d.parent_code is null;

insert into public.categories (owner_id, parent_id, code, name, is_default)
select p.owner_id, p.id, d.code, d.name, true
from private.default_categories() d
join public.categories p on p.code = d.parent_code;

-- 8. 유효 거래. 거래마다 활성 배치의 근거 한 건을 대표로 고른다.
-- 계산용 숫자를 가진 내부 조회다. private 스키마는 API에 노출되지 않는다.
create view private.effective_entry_values with (security_invoker = true) as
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
outflow as (
  select distinct on (a.entry_id) a.entry_id, a.amount_krw, a.day, a.instrument_id
  from active a
  where a.bank_outflow
  order by a.entry_id, (a.status = 'confirmed') desc, (a.source = 'file') desc,
    a.precedence_at desc, a.batch_id, a.row_no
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

-- API로 나가는 뷰. 금액은 정수 문자열, 외화 원금액은 십진 문자열이다.
create view public.effective_entries with (security_invoker = true) as
select v.owner_id, v.entry_id, v.day, v.time_key, v.merchant,
  v.amount_krw::text as amount_krw, v.original_amount::text as original_amount, v.original_currency,
  v.status, v.kind, v.source, v.instrument_id,
  v.category_id, v.category_source, v.note, v.is_fixed, v.hold_state, v.hold_reason,
  v.outflow_krw::text as outflow_krw, v.outflow_day, v.outflow_instrument_id
from private.effective_entry_values v
where v.owner_id = auth.uid();

-- 9. 전체 기간 합계. 소유자별 한 행이다. 자료가 없으면 null, 자료가 있고 지출이 없으면 "0"이다.
create view public.spending_totals with (security_invoker = true) as
select l.owner_id,
  case when v.entry_count > 0 or c.has_full_file then coalesce(v.spend, 0)::text end as spend_krw,
  case when v.outflow_count > 0 then v.outflow::text when c.has_full_bank_file then '0' end as outflow_krw,
  v.entry_count
from public.ledgers l
cross join lateral (
  select count(*)::integer as entry_count,
    sum(case v.kind when 'purchase' then v.amount_krw when 'refund' then -v.amount_krw end)
      filter (where v.status = 'confirmed' and v.hold_state is null) as spend,
    sum(v.outflow_krw) filter (where v.hold_state is null) as outflow,
    count(v.outflow_krw) filter (where v.hold_state is null) as outflow_count
  from private.effective_entry_values v
  where v.owner_id = l.owner_id
) v
cross join lateral (
  -- 전체 조회가 확인된 활성 파일은 그 범위에 다른 지출이 없음을 보증한다.
  select count(*) > 0 as has_full_file,
    count(*) filter (where i.institution = 'hana_bank') > 0 as has_full_bank_file
  from public.batches b
  join public.instruments i on i.owner_id = b.owner_id and i.id = b.instrument_id
  where b.owner_id = l.owner_id and b.active and b.source = 'file' and b.full_range
) c
where l.owner_id = auth.uid();

revoke all on table private.effective_entry_values, public.effective_entries, public.spending_totals
  from public, anon, authenticated;
grant select on table private.effective_entry_values, public.effective_entries, public.spending_totals
  to authenticated;
