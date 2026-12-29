-- 자동 분류와 기억(MVP 1 구현 순서 9번, PRD 5장).
--   · 판단은 서버 TypeScript(src/domain/classification.ts)가 하고, DB는 본인의 기억·일치 조건·허용 분류를 다시 확인해 기록한다(A2).
--   · 자동 유형은 사용자 지정(kind_override)과 원본(evidence.kind)에 쓰지 않고 entries.auto_kind에 둔다.
--     유효 유형은 직접 지정 → 자동 → 원본 순이다. 직접 해제는 최초 미지정과 구분해 되찾을 때도 지킨다.
--   · 제안은 새 거래와 취소 후 확실히 되찾은 거래에만 적용한다. 활성 거래와 과거 거래는 바꾸지 않는다.
--   · 제안과 기억 지문은 작업·파일 지문에 넣지 않는다. 같은 작업의 재전송은 기억이 바뀌어도 최초 결과를 돌려준다.
-- 시그니처가 바뀌는 함수는 여기서 지우고 다시 만든다. 새 인자에는 기본값이 있어 이전 이름 인수 호출도 같은 뜻으로 동작한다.

grant create on schema private to ledger_writer;

-- 1. 거래의 자동 유형과 직접 해제 표시. 기존 거래는 해제 여부를 알 수 없어 모두 최초 미지정으로 본다.
alter table public.entries
  add column auto_kind public.entry_kind check (auto_kind in ('purchase', 'own_transfer', 'card_payment')),
  add column kind_cleared boolean not null default false,
  add column category_cleared boolean not null default false,
  add constraint entries_one_kind_source check (num_nonnulls(kind_override, auto_kind) + kind_cleared::integer <= 1),
  add constraint entries_cleared_category check (not (category_cleared and category_id is not null));

grant select (auto_kind, kind_cleared, category_id, category_source, category_cleared) on table public.entries to ledger_writer;
grant insert (auto_kind, category_id, category_source) on table public.entries to ledger_writer;
grant update (auto_kind, kind_cleared, category_cleared) on table public.entries to ledger_writer;

-- 테이블 API로 카테고리를 바꿀 때도 직접 해제를 남긴다.
create or replace function private.set_entry_category_source() returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.category_source := case when new.category_id is not null then 'user' end;
  new.category_cleared := new.category_id is null;
  return new;
end $$;

-- 2. 기억. 거래와 잇지 않아 원거래를 취소해도 남고 해제할 수 있다.
-- 카테고리 기억은 거래처만, 유형 기억은 금융수단까지 같아야 맞는다. 같은 조건의 기억은 하나다.
create table public.merchant_rules (
  owner_id uuid not null references public.ledgers (owner_id) on delete restrict,
  id uuid not null default gen_random_uuid(),
  merchant text not null,
  instrument_id uuid,
  category_id uuid,
  kind public.entry_kind check (kind in ('purchase', 'own_transfer', 'card_payment')),
  primary key (owner_id, id),
  unique nulls not distinct (owner_id, merchant, instrument_id),
  foreign key (owner_id, instrument_id) references public.instruments (owner_id, id),
  foreign key (owner_id, category_id) references public.categories (owner_id, id),
  constraint merchant_rules_one_value check (
    (category_id is not null and kind is null and instrument_id is null)
    or (category_id is null and kind is not null and instrument_id is not null)
  )
);
alter table public.merchant_rules enable row level security;
alter table public.merchant_rules force row level security;
revoke all on table public.merchant_rules from public, anon, authenticated;
grant select on table public.merchant_rules to authenticated, ledger_writer;
grant insert (owner_id, merchant, instrument_id, category_id, kind) on table public.merchant_rules to ledger_writer;
grant update (category_id, kind) on table public.merchant_rules to ledger_writer;
grant delete on table public.merchant_rules to ledger_writer;
create policy merchant_rules_select_own on public.merchant_rules
  for select to authenticated, ledger_writer using (owner_id = (select auth.uid()));
create policy merchant_rules_insert_own on public.merchant_rules
  for insert to ledger_writer with check (owner_id = (select auth.uid()));
create policy merchant_rules_update_own on public.merchant_rules
  for update to ledger_writer using (owner_id = (select auth.uid())) with check (owner_id = (select auth.uid()));
create policy merchant_rules_delete_own on public.merchant_rules
  for delete to ledger_writer using (owner_id = (select auth.uid()));

-- 기억과 제안의 카테고리가 본인의 것이고 기타가 아닌지 확인한다.
grant select (owner_id, id, parent_id, code) on table public.categories to ledger_writer;
alter policy categories_select_own on public.categories to authenticated, ledger_writer;

-- 3. 거래처 키. 규칙과 간편결제명 목록은 src/domain/classification.ts의 merchantKey와 같아야 한다.
create function private.merchant_key(p_merchant text) returns text
language sql immutable
set search_path = ''
as $$
  select case when n.name = '' or n.name = any (array[
      '네이버페이', 'naverpay', '카카오페이', 'kakaopay', '토스', 'toss', '토스페이', 'tosspay', '페이코', 'payco', '삼성페이', 'samsungpay',
      '애플페이', 'applepay', '구글페이', 'googlepay', '제로페이', 'zeropay', '쿠팡페이', 'coupangpay', 'ssg페이', 'ssgpay', '엘페이', 'l페이', 'lpay',
      '스마일페이', 'smilepay', '간편결제'
    ]) then null else k.key end
  from (
    select translate(btrim(regexp_replace(normalize(p_merchant, nfc),
      E'[\t\n\u000b\f\r \u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]+', ' ', 'g'), ' '),
      'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz') as key
  ) k
  cross join lateral (select regexp_replace(replace(k.key, ' ', ''), '\(주\)|㈜|주식회사', '', 'g') as name) n
$$;
revoke all on function private.merchant_key(text) from public, anon;
grant execute on function private.merchant_key(text) to authenticated, ledger_writer;

create function private.is_other_category(p_owner uuid, p_category_id uuid) returns boolean
language sql stable
set search_path = ''
as $$
  select exists (
    select from public.categories c
    left join public.categories p on p.owner_id = c.owner_id and p.id = c.parent_id
    where c.owner_id = p_owner and c.id = p_category_id and 'other' in (c.code, p.code)
  )
$$;
revoke all on function private.is_other_category(uuid, uuid) from public, anon;
grant execute on function private.is_other_category(uuid, uuid) to authenticated, ledger_writer;

-- 4. 기억 전체의 지문과 조회. 지문은 값으로만 만든다. 같은 내용으로 되돌아오면 지문도 같다.
create function private.rules_digest(p_owner uuid) returns text
language sql stable
set search_path = ''
as $$
  select encode(sha256(convert_to(coalesce(jsonb_agg(jsonb_build_array(r.merchant, r.instrument_id, r.category_id, r.kind)
    order by r.merchant collate "C", r.instrument_id nulls first), '[]')::text, 'UTF8')), 'hex')
  from public.merchant_rules r where r.owner_id = p_owner
$$;
revoke all on function private.rules_digest(uuid) from public, anon;
grant execute on function private.rules_digest(uuid) to authenticated, ledger_writer;

-- 한 문장으로 읽어 지문과 목록이 어긋나지 않는다.
create function public.merchant_memory() returns jsonb
language sql stable
set search_path = ''
as $$
  select jsonb_build_object(
    'digest', private.rules_digest(auth.uid()),
    'rules', coalesce((
      select jsonb_agg(jsonb_build_object('id', r.id, 'merchant', r.merchant, 'instrumentId', r.instrument_id,
        'categoryId', r.category_id, 'kind', r.kind) order by r.merchant collate "C", r.instrument_id nulls first)
      from public.merchant_rules r where r.owner_id = auth.uid()
    ), '[]')
  )
$$;
revoke all on function public.merchant_memory() from public, anon;
grant execute on function public.merchant_memory() to authenticated;

-- 5. 선택한 거래의 거래처를 기억한다. 분류 함수가 잠금과 검사를 마친 뒤 같은 트랜잭션에서 부른다.
-- 거래처를 알 수 없거나 조건에 맞지 않는 거래가 하나라도 섞이면 MF005로 분류까지 되돌린다.
create function private.remember_merchants(p_owner uuid, p_entry_ids uuid[], p_category_id uuid, p_kind public.entry_kind) returns void
language plpgsql
set search_path = ''
as $$
declare
  v_keys text[];
  v_instruments uuid[];
begin
  if (p_category_id is null) = (p_kind is null) then
    raise exception '해제는 기억할 수 없습니다.' using errcode = 'MF001';
  end if;
  if p_category_id is not null and private.is_other_category(p_owner, p_category_id) then
    raise exception '기타는 기억할 수 없습니다.' using errcode = 'MF005';
  end if;
  -- entry_values의 kind는 원본 유형이다.
  if exists (
    select from private.entry_values('{}'::private.import_evidence[]) v
    where v.entry_ref = any (p_entry_ids::text[])
      and (private.merchant_key(v.merchant) is null
        or (p_kind is not null and (v.outflow_krw is null or v.kind <> 'unresolved' or v.instrument_id is null)))
  ) then
    raise exception '기억할 수 없는 거래가 있습니다.' using errcode = 'MF005';
  end if;
  select array_agg(d.key), array_agg(d.instrument_id) into v_keys, v_instruments
  from (
    select distinct private.merchant_key(v.merchant) as key, case when p_kind is not null then v.instrument_id end as instrument_id
    from private.entry_values('{}'::private.import_evidence[]) v
    where v.entry_ref = any (p_entry_ids::text[])
  ) d;
  insert into public.merchant_rules (owner_id, merchant, instrument_id, category_id, kind)
  select p_owner, k.key, k.instrument_id, p_category_id, p_kind from unnest(v_keys, v_instruments) k (key, instrument_id)
  on conflict (owner_id, merchant, instrument_id) do update set category_id = excluded.category_id, kind = excluded.kind;
end $$;
revoke all on function private.remember_merchants(uuid, uuid[], uuid, public.entry_kind) from public, anon, authenticated;
grant execute on function private.remember_merchants(uuid, uuid[], uuid, public.entry_kind) to ledger_writer;

-- 6. 분류 함수. 기억 인자(p_remember)를 더한다. 나머지 규칙은 20261223010000, 20261224000000과 같다.
drop function public.set_entries_category(integer, uuid[], uuid);
drop function private.set_entries_category(integer, uuid[], uuid);
drop function public.set_entries_kind(integer, uuid[], public.entry_kind);
drop function private.set_entries_kind(integer, uuid[], public.entry_kind);

-- 카테고리. 유효 유형이 용도 미확인인 은행 출금에 지정할 때만 소비를 함께 확정한다. 유형 기억은 만들지 않는다.
create function private.set_entries_category(p_generation integer, p_entry_ids uuid[], p_category_id uuid, p_remember boolean default false)
returns integer
language plpgsql security definer
set search_path = ''
as $$
declare
  v_owner uuid := private.lock_entries(p_generation, p_entry_ids);
  v_confirmed uuid[] := '{}';
  v_count integer;
begin
  if p_category_id is not null then
    select coalesce(array_agg(t.id), '{}') into v_confirmed
    from private.entry_values('{}'::private.import_evidence[]) v
    join public.entries t on t.owner_id = v_owner and t.id::text = v.entry_ref
    where v.entry_ref = any (p_entry_ids::text[]) and v.outflow_krw is not null
      and coalesce(t.kind_override, t.auto_kind, v.kind) = 'unresolved';
  end if;

  update public.entries t
  set category_id = p_category_id,
      category_source = case when p_category_id is not null then 'user' end,
      category_cleared = p_category_id is null,
      kind_override = case when t.id = any (v_confirmed) then 'purchase' else t.kind_override end,
      kind_cleared = t.kind_cleared and t.id <> all (v_confirmed)
  where t.owner_id = v_owner and t.id = any (p_entry_ids);
  get diagnostics v_count = row_count;
  if p_remember then
    perform private.remember_merchants(v_owner, p_entry_ids, p_category_id, null);
  end if;
  return v_count;
end $$;
revoke all on function private.set_entries_category(integer, uuid[], uuid, boolean) from public, anon;
grant execute on function private.set_entries_category(integer, uuid[], uuid, boolean) to authenticated;
alter function private.set_entries_category(integer, uuid[], uuid, boolean) owner to ledger_writer;

-- 소비 유형. null이면 직접 지정과 자동 유형을 함께 지워 용도 미확인으로 돌린다. 카테고리는 그대로다.
create function private.set_entries_kind(p_generation integer, p_entry_ids uuid[], p_kind public.entry_kind, p_remember boolean default false)
returns integer
language plpgsql security definer
set search_path = ''
as $$
declare
  v_owner uuid := private.lock_entries(p_generation, p_entry_ids);
  v_count integer;
begin
  if p_kind not in ('purchase', 'own_transfer', 'card_payment') then
    raise exception '입력이 잘못됐습니다.' using errcode = 'MF001';
  end if;
  if exists (
    select from private.entry_values('{}'::private.import_evidence[]) v
    where v.entry_ref = any (p_entry_ids::text[]) and v.outflow_krw is null
  ) then
    raise exception '은행 출금만 소비 유형을 바꿀 수 있습니다.' using errcode = 'MF005';
  end if;
  update public.entries t set kind_override = p_kind, auto_kind = null, kind_cleared = p_kind is null
  where t.owner_id = v_owner and t.id = any (p_entry_ids);
  get diagnostics v_count = row_count;
  if p_remember then
    perform private.remember_merchants(v_owner, p_entry_ids, null, p_kind);
  end if;
  return v_count;
end $$;
revoke all on function private.set_entries_kind(integer, uuid[], public.entry_kind, boolean) from public, anon;
grant execute on function private.set_entries_kind(integer, uuid[], public.entry_kind, boolean) to authenticated;
alter function private.set_entries_kind(integer, uuid[], public.entry_kind, boolean) owner to ledger_writer;

-- 7. 기억 해제. 그 규칙만 지운다. 거래의 값은 그대로다. 남의 기억과 없는 기억은 같은 MF004다.
create function private.forget_rule(p_generation integer, p_rule_id uuid) returns void
language plpgsql security definer
set search_path = ''
as $$
declare
  v_owner uuid := private.lock_ledger(p_generation);
begin
  delete from public.merchant_rules r where r.owner_id = v_owner and r.id = p_rule_id;
  if not found then
    raise exception '기억을 찾을 수 없습니다.' using errcode = 'MF004';
  end if;
end $$;
revoke all on function private.forget_rule(integer, uuid) from public, anon;
grant execute on function private.forget_rule(integer, uuid) to authenticated;
alter function private.forget_rule(integer, uuid) owner to ledger_writer;

-- 공개 래퍼. 보안 경계가 아니며 비공개 함수를 부르기만 한다.
create function public.set_entries_category(p_generation integer, p_entry_ids uuid[], p_category_id uuid, p_remember boolean default false)
returns integer
language sql
set search_path = ''
as $$ select private.set_entries_category(p_generation, p_entry_ids, p_category_id, p_remember) $$;
revoke all on function public.set_entries_category(integer, uuid[], uuid, boolean) from public, anon;
grant execute on function public.set_entries_category(integer, uuid[], uuid, boolean) to authenticated;

create function public.set_entries_kind(p_generation integer, p_entry_ids uuid[], p_kind public.entry_kind, p_remember boolean default false)
returns integer
language sql
set search_path = ''
as $$ select private.set_entries_kind(p_generation, p_entry_ids, p_kind, p_remember) $$;
revoke all on function public.set_entries_kind(integer, uuid[], public.entry_kind, boolean) from public, anon;
grant execute on function public.set_entries_kind(integer, uuid[], public.entry_kind, boolean) to authenticated;

create function public.forget_rule(p_generation integer, p_rule_id uuid) returns void
language sql
set search_path = ''
as $$ select private.forget_rule(p_generation, p_rule_id) $$;
revoke all on function public.forget_rule(integer, uuid) from public, anon;
grant execute on function public.forget_rule(integer, uuid) to authenticated;

-- 8. 유효 거래 뷰. 유효 유형에 자동 유형을 더하고 유형의 출처(kind_source)를 끝에 붙인다. 원본 그대로면 null이다.
create or replace view private.effective_entry_values with (security_invoker = true) as
select t.owner_id, t.id as entry_id, v.day, v.time_key, v.merchant, v.amount_krw, v.original_amount, v.original_currency,
  v.status, coalesce(t.kind_override, t.auto_kind, v.kind) as kind, v.source, v.instrument_id,
  t.category_id, t.category_source, t.note, t.is_fixed, t.hold_state, t.hold_reason,
  v.outflow_krw, v.outflow_day, v.outflow_instrument_id,
  case when t.kind_override is not null then 'user' when t.auto_kind is not null then 'memory' end as kind_source
from public.entries t
join private.entry_values('{}'::private.import_evidence[]) v on v.entry_ref = t.id::text
where t.owner_id = auth.uid();

create or replace view public.effective_entries with (security_invoker = true) as
select v.owner_id, v.entry_id, v.day, v.time_key, v.merchant,
  v.amount_krw::text as amount_krw, v.original_amount::text as original_amount, v.original_currency,
  v.status, v.kind, v.source, v.instrument_id,
  v.category_id, v.category_source, v.note, v.is_fixed, v.hold_state, v.hold_reason,
  v.outflow_krw::text as outflow_krw, v.outflow_day, v.outflow_instrument_id, v.kind_source
from private.effective_entry_values v
where v.owner_id = auth.uid();

-- 9. 가져오기 제안. {"rulesDigest", "rows": [{"batchId", "rowNo", "categoryId"?, "categorySource"?, "kind"?, "kindSource"?}]}
-- 제안의 행을 읽는다. ref는 판정의 새 거래 참조(배치ID/행번호)와 같다. private.suggested_kinds가 확인한 뒤에만 쓴다.
create function private.suggestion_rows(p_suggestions jsonb)
returns table (ref text, kind public.entry_kind, category_id uuid, category_source text)
language sql immutable
set search_path = ''
as $$
  select format('%s/%s', (r ->> 'batchId')::uuid, r ->> 'rowNo'), (r ->> 'kind')::public.entry_kind, (r ->> 'categoryId')::uuid, r ->> 'categorySource'
  from jsonb_array_elements(p_suggestions -> 'rows') r
$$;
revoke all on function private.suggestion_rows(jsonb) from public, anon;
grant execute on function private.suggestion_rows(jsonb) to authenticated, ledger_writer;

-- 제안을 확인하고 행 참조별 자동 유형을 돌려준다. 기억이 제안을 계산한 뒤 바뀌었으면 null이다.
-- 사용자가 저장 함수를 직접 부를 수 있어 본인의 현재 기억, 일치 조건과 허용 분류를 여기서 다시 본다. 어긋난 제안이 하나라도 있으면
-- 전체를 거절한다. rule 카테고리가 실제 기본 규칙의 결과인지는 보지 않는다(본인 거래의 출처 표시만 달라지고 금액은 같다).
create function private.suggested_kinds(p_owner uuid, p_job jsonb, p_suggestions jsonb) returns jsonb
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
    select from private.suggestion_rows(p_suggestions) s
    left join input i on i.ref = s.ref
    left join public.merchant_rules c on c.owner_id = p_owner and c.merchant = i.key and c.instrument_id is null
    left join public.merchant_rules k on k.owner_id = p_owner and k.merchant = i.key and k.instrument_id = i.instrument_id
    left join public.categories g on g.owner_id = p_owner and g.id = s.category_id
    where i.key is null
      or (s.kind is not null and not coalesce(i.unresolved and k.kind = s.kind, false))
      or (s.category_id is not null and (g.id is null
        or case s.category_source when 'memory' then c.category_id is distinct from s.category_id else c.id is not null end))
  ) or exists (
    select from jsonb_array_elements(p_suggestions -> 'rows') r where r ->> 'kindSource' = 'rule'
  ) or exists (
    select from (select distinct s.category_id from private.suggestion_rows(p_suggestions) s where s.category_id is not null) d
    where private.is_other_category(p_owner, d.category_id)
  ) then
    raise exception '기억이나 분류 규칙과 맞지 않는 제안입니다.' using errcode = 'MF005';
  end if;

  select coalesce(jsonb_object_agg(s.ref, s.kind), '{}') into v_kinds
  from private.suggestion_rows(p_suggestions) s where s.kind is not null;
  return v_kinds;
end $$;
revoke all on function private.suggested_kinds(uuid, jsonb, jsonb) from public, anon;
grant execute on function private.suggested_kinds(uuid, jsonb, jsonb) to authenticated, ledger_writer;

-- 10. 판정(20261223000000). 제안을 받아 거래별 전후 값에 적용될 자동 유형을 넣는다. 카테고리 제안은 비교값에 넣지 않는다.
drop function public.preview_import(jsonb);
drop function private.judge_import(jsonb);
create function private.judge_import(p_job jsonb, p_suggestions jsonb default null) returns jsonb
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

  -- ⑥ 취소했던 거래의 재사용(같은 파일). 새 거래에 연결된 행이 비활성 배치에 같은 내용 지문·같은 행 번호로 있었고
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
    select u.j, e.entry_id, e.approval_no
    from unresolved u
    join public.evidence e on e.owner_id = v_owner and e.day = u.day and e.time_key = u.time_key and e.merchant = u.merchant
      and e.amount_krw is not distinct from u.amount_krw and e.original_amount is not distinct from u.original_amount
      and e.original_currency is not distinct from u.original_currency and e.kind = u.kind and e.status = u.status
      and e.bank_outflow = u.bank_outflow
    join public.batches b on b.owner_id = e.owner_id and b.id = e.batch_id
    where b.owner_id = v_owner and not b.active and b.source = 'file' and b.instrument_id = u.instrument_id
      and e.entry_id::text <> all (v_reused)
      and not exists (
        select from public.evidence a
        join public.batches ab on ab.owner_id = a.owner_id and ab.id = a.batch_id
        where a.owner_id = v_owner and ab.owner_id = v_owner and a.entry_id = e.entry_id and ab.active
      )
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
        select jsonb_agg(jsonb_build_array(b -> 'batchId', b -> 'status', r -> 'rowNo', r -> 'outcome', r -> 'entryRef')
          order by bn, rn)
        from jsonb_array_elements(v_batches) with ordinality bt (b, bn)
        left join lateral jsonb_array_elements(b -> 'rows') with ordinality rt (r, rn) on true
      ),
      'entries', v_entries,
      'restore', v_restore,
      'inputs', case when cardinality(v_ambiguous) > 0 then v_inputs end
    )::text, 'UTF8')), 'hex')
  );
end $$;
revoke all on function private.judge_import(jsonb, jsonb) from public, anon;
grant execute on function private.judge_import(jsonb, jsonb) to authenticated, ledger_writer;

-- 미리보기. 기억이 바뀌었으면 {"status": "stale_rules"}만 돌려준다.
create function public.preview_import(p_job jsonb, p_suggestions jsonb default null) returns jsonb
language sql stable
set search_path = ''
as $$
  select private.judge_import(p_job, p_suggestions)
$$;
revoke all on function public.preview_import(jsonb, jsonb) from public, anon;
grant execute on function public.preview_import(jsonb, jsonb) to authenticated;

-- 11. 저장(20261223020000). 재시도 대조 뒤에 제안을 확인한다. 새 거래와 되찾은 거래에 자동 분류를 함께 저장한다.
drop function public.save_import(integer, jsonb, text, boolean);
drop function private.save_import(integer, jsonb, text, boolean);
create function private.save_import(p_generation integer, p_job jsonb, p_comparison text, p_confirmed boolean default false,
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
revoke all on function private.save_import(integer, jsonb, text, boolean, jsonb) from public, anon;
grant execute on function private.save_import(integer, jsonb, text, boolean, jsonb) to authenticated;
alter function private.save_import(integer, jsonb, text, boolean, jsonb) owner to ledger_writer;

create function public.save_import(p_generation integer, p_job jsonb, p_comparison text, p_confirmed boolean default false,
  p_suggestions jsonb default null) returns jsonb
language sql
set search_path = ''
as $$
  select private.save_import(p_generation, p_job, p_comparison, p_confirmed, p_suggestions)
$$;
revoke all on function public.save_import(integer, jsonb, text, boolean, jsonb) from public, anon;
grant execute on function public.save_import(integer, jsonb, text, boolean, jsonb) to authenticated;

-- 12. 취소 영향(20261222000000). 유효 유형에 자동 유형을 더한다.
create or replace function private.cancel_effect(p_batch_id uuid, p_job_id uuid) returns jsonb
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
    select v.*, t.kind_override, t.auto_kind, t.hold_state
    from private.entry_values('{}'::private.import_evidence[], '{}'::uuid[]) v
    join public.entries t on t.owner_id = v_owner and t.id::text = v.entry_ref
  ),
  -- 뺄 배치가 없으면 취소 뒤 값은 지금 값과 같다. 다시 계산하지 않는다.
  nxt as materialized (
    select * from cur where cardinality(v_targets) = 0
    union all
    select v.*, t.kind_override, t.auto_kind, t.hold_state
    from private.entry_values('{}'::private.import_evidence[], v_targets) v
    join public.entries t on t.owner_id = v_owner and t.id::text = v.entry_ref
    where cardinality(v_targets) > 0
  ),
  affected as (
    select distinct e.entry_id::text as entry_ref
    from public.evidence e where e.owner_id = v_owner and e.batch_id = any (v_targets)
  ),
  -- 화면이 쓰는 거래 값. 유형은 직접 지정 → 자동 → 원본 순이다. 원화는 정수 문자열이다.
  shown as (
    select 'before' as side, b.entry_ref, b.day, b.time_key, jsonb_build_object(
        'day', b.day, 'timeKey', b.time_key, 'merchant', b.merchant, 'amountKrw', b.amount_krw::text,
        'kind', coalesce(b.kind_override, b.auto_kind, b.kind), 'status', b.status, 'instrumentId', b.instrument_id,
        'outflowKrw', b.outflow_krw::text, 'outflowDay', b.outflow_day) as v
    from cur b join affected x on x.entry_ref = b.entry_ref
    union all
    select 'after', a.entry_ref, a.day, a.time_key, jsonb_build_object(
        'day', a.day, 'timeKey', a.time_key, 'merchant', a.merchant, 'amountKrw', a.amount_krw::text,
        'kind', coalesce(a.kind_override, a.auto_kind, a.kind), 'status', a.status, 'instrumentId', a.instrument_id,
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
      sum(case coalesce(s.kind_override, s.auto_kind, s.kind) when 'purchase' then s.amount_krw when 'refund' then -s.amount_krw end)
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

revoke create on schema private from ledger_writer;
