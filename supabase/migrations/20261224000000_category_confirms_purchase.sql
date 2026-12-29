-- 용도 미확인 은행 출금에 카테고리를 지정하면 소비로 함께 저장한다(2026-12-24 오너 결정, 8-B 후속 P0).
--   · 원장을 잠근 뒤 실제 유효 유형과 은행 출금 여부를 확인한다. 화면이 보낸 유형은 믿지 않는다.
--   · 용도 미확인 은행 출금만 소비가 된다. 이미 정한 소비·본인 이체·카드대금과 카드 거래의 유형은 그대로다.
--   · 해제(null)는 카테고리와 출처만 비운다. 기존 거래는 소급해 바꾸지 않는다.
--   · 인자·결과·거절 조건, 표와 권한은 그대로다. create or replace는 기존 소유자와 실행 권한을 유지한다.

grant create on schema private to ledger_writer;

create or replace function private.set_entries_category(p_generation integer, p_entry_ids uuid[], p_category_id uuid) returns integer
language plpgsql security definer
set search_path = ''
as $$
declare
  v_owner uuid := private.lock_entries(p_generation, p_entry_ids);
  v_confirmed uuid[];
  v_count integer;
begin
  if p_category_id is not null then
    -- entry_values의 kind는 원본 유형이다. 사용자가 정한 유형이 있으면 그 값이 먼저다.
    select array_agg(t.id) into v_confirmed
    from private.entry_values('{}'::private.import_evidence[]) v
    join public.entries t on t.owner_id = v_owner and t.id::text = v.entry_ref
    where v.entry_ref = any (p_entry_ids::text[]) and v.outflow_krw is not null and coalesce(t.kind_override, v.kind) = 'unresolved';
  end if;

  update public.entries t
  set category_id = p_category_id,
      category_source = case when p_category_id is not null then 'user' end,
      kind_override = case when t.id = any (v_confirmed) then 'purchase' else t.kind_override end
  where t.owner_id = v_owner and t.id = any (p_entry_ids);
  get diagnostics v_count = row_count;
  return v_count;
end
$$;

revoke create on schema private from ledger_writer;
