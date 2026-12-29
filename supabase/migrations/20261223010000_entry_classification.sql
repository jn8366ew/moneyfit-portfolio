-- 거래 분류(7-A, 2026-12-23 오너 결정). 선택한 거래의 카테고리 또는 은행 출금의 소비 유형 한 항목을 한 트랜잭션에서 바꾼다.
--   · 하나라도 유효하지 않으면 전체를 반영하지 않는다. 기존 지정값도 사용자가 직접 고른 거래면 바꾼다.
--   · 금액·날짜·원본 유형·근거는 바꾸지 않는다. 유형은 entries.kind_override에만 적는다.
--   · 값을 정하는 요청이라 같은 요청을 다시 보내도 결과가 같다. 요청 ID와 수정 이력은 두지 않는다.
--   · 테이블 API의 직접 수정 허용 열(entries의 category_id, note)은 그대로다(A9).

grant create on schema private to ledger_writer;

-- 1. 분류 함수(ledger_writer)가 바꾸는 열과 정책. 기존 수정 정책은 본인의 활성 거래만 허용하므로 그대로 함께 쓴다.
grant update (kind_override, category_id, category_source) on table public.entries to ledger_writer;
alter policy entries_update_own on public.entries to authenticated, ledger_writer;

-- 2. 두 함수의 공통 시작. 원장을 잠그고 선택한 거래가 모두 본인의 활성 거래인지 확인한 뒤 소유자 ID를 돌려준다.
-- 남의 거래, 없는 거래, 취소한 거래를 구분하지 않고 MF004로 거절한다. 잠금 뒤에 확인하므로 취소와 섞이지 않는다.
create function private.lock_entries(p_generation integer, p_entry_ids uuid[]) returns uuid
language plpgsql
set search_path = ''
as $$
declare
  v_owner uuid := private.lock_ledger(p_generation);
begin
  if coalesce(cardinality(p_entry_ids), 0) = 0 or array_position(p_entry_ids, null) is not null then
    raise exception '입력이 잘못됐습니다.' using errcode = 'MF001';
  end if;
  if exists (
    select from unnest(p_entry_ids) x (id)
    where not exists (
      select from public.evidence e
      join public.batches b on b.owner_id = e.owner_id and b.id = e.batch_id
      where e.owner_id = v_owner and b.owner_id = v_owner and e.entry_id = x.id and b.active
    )
  ) then
    raise exception '거래를 찾을 수 없습니다.' using errcode = 'MF004';
  end if;
  return v_owner;
end $$;
revoke all on function private.lock_entries(integer, uuid[]) from public, anon, authenticated;
grant execute on function private.lock_entries(integer, uuid[]) to ledger_writer;

-- 3. 카테고리. null이면 미분류로 되돌린다. 적용한 거래 수를 돌려준다.
-- 남의 카테고리나 없는 카테고리는 복합 외래 키가 23503으로 거절한다(테이블 API의 개별 수정과 같다).
create function private.set_entries_category(p_generation integer, p_entry_ids uuid[], p_category_id uuid) returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_owner uuid := private.lock_entries(p_generation, p_entry_ids);
  v_count integer;
begin
  update public.entries t
  set category_id = p_category_id, category_source = case when p_category_id is not null then 'user' end
  where t.owner_id = v_owner and t.id = any (p_entry_ids);
  get diagnostics v_count = row_count;
  return v_count;
end $$;
revoke all on function private.set_entries_category(integer, uuid[], uuid) from public, anon;
grant execute on function private.set_entries_category(integer, uuid[], uuid) to authenticated;
alter function private.set_entries_category(integer, uuid[], uuid) owner to ledger_writer;

-- 4. 소비 유형. 소비·본인 이체·카드대금만 지정하고 null이면 지정을 해제해 원본 유형으로 돌아간다. 적용한 거래 수를 돌려준다.
-- 총출금에 들어가는 은행 출금만 바꿀 수 있다. 다른 거래가 섞이면 MF005다.
create function private.set_entries_kind(p_generation integer, p_entry_ids uuid[], p_kind public.entry_kind) returns integer
language plpgsql
security definer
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
  update public.entries t set kind_override = p_kind
  where t.owner_id = v_owner and t.id = any (p_entry_ids);
  get diagnostics v_count = row_count;
  return v_count;
end $$;
revoke all on function private.set_entries_kind(integer, uuid[], public.entry_kind) from public, anon;
grant execute on function private.set_entries_kind(integer, uuid[], public.entry_kind) to authenticated;
alter function private.set_entries_kind(integer, uuid[], public.entry_kind) owner to ledger_writer;

-- 공개 래퍼. 보안 경계가 아니며 비공개 함수를 부르기만 한다.
create function public.set_entries_category(p_generation integer, p_entry_ids uuid[], p_category_id uuid) returns integer
language sql
set search_path = ''
as $$
  select private.set_entries_category(p_generation, p_entry_ids, p_category_id)
$$;
revoke all on function public.set_entries_category(integer, uuid[], uuid) from public, anon;
grant execute on function public.set_entries_category(integer, uuid[], uuid) to authenticated;

create function public.set_entries_kind(p_generation integer, p_entry_ids uuid[], p_kind public.entry_kind) returns integer
language sql
set search_path = ''
as $$
  select private.set_entries_kind(p_generation, p_entry_ids, p_kind)
$$;
revoke all on function public.set_entries_kind(integer, uuid[], public.entry_kind) from public, anon;
grant execute on function public.set_entries_kind(integer, uuid[], public.entry_kind) to authenticated;

revoke create on schema private from ledger_writer;
