-- 머니피트 원장 수동 발급(ADR-006). 관리자가 Supabase 대시보드 SQL Editor에서 실행한다.
-- 마이그레이션이 아니다. supabase/migrations/에 두지 않고 db push로 적용하지 않는다.
--
-- 쓰는 법: 아래 두 곳의 <USER_ID>를 승인 대기 화면에 표시된 사용자 ID로 바꾼 뒤 파일 전체를 실행한다.
-- 바꾸지 않고 실행하면 uuid 형식 오류로 아무것도 발급하지 않는다.
-- 대상 계정 확인 절차는 docs/admin/ledger-issuance.md를 따른다.
--
-- 1) 발급: Auth에 실제로 있는 사용자일 때만 원장을 만든다. 이미 있으면 아무것도 하지 않는다(재실행 안전).
--    기본 대분류 12개와 세부 39개는 ledgers의 삽입 트리거(private.create_default_categories)가 만든다.
insert into public.ledgers (owner_id)
select u.id
from auth.users u
where u.id = '<USER_ID>'::uuid
on conflict (owner_id) do nothing;

-- 2) 검산: 대상 계정과 원장·기본 분류 수를 보여 준다. 기대값은 ledger_issued = true, 12, 39다.
--    없는 사용자 ID면 결과 행이 없다.
select
  u.id as user_id,
  u.email,
  u.raw_app_meta_data ->> 'provider' as provider,
  u.created_at as signed_up_at,
  l.owner_id is not null as ledger_issued,
  l.generation,
  l.created_at as issued_at,
  (select count(*) from public.categories c where c.owner_id = u.id and c.parent_id is null) as major_categories,
  (select count(*) from public.categories c where c.owner_id = u.id and c.parent_id is not null) as minor_categories
from auth.users u
left join public.ledgers l on l.owner_id = u.id
where u.id = '<USER_ID>'::uuid;
