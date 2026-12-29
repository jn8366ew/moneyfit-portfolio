-- 머니피트 계정 자료 확인. 관리자가 Supabase 대시보드 SQL Editor에서 실행한다. 읽기만 한다.
-- 계정 삭제(delete-account.sql) 전과 후에 같은 파일을 실행해 비교한다. 절차는 docs/admin/account-deletion.md를 따른다.
-- 쓰는 법: <USER_ID> 한 곳을 대상 사용자 ID로 바꾼다. 바꾸지 않으면 uuid 형식 오류다. 없는 계정이어도 결과 한 행이 나온다.
with t as (select '<USER_ID>'::uuid as id)
select
  t.id as user_id,
  exists (select from auth.users u where u.id = t.id) as target_exists,
  (select u.email from auth.users u where u.id = t.id) as email,
  (select u.raw_app_meta_data ->> 'provider' from auth.users u where u.id = t.id) as provider,
  (select count(*)::int from public.ledgers x where x.owner_id = t.id) as ledgers,
  (select count(*)::int from public.entries x where x.owner_id = t.id) as entries,
  (select count(*)::int from public.evidence x where x.owner_id = t.id) as evidence,
  (select count(*)::int from public.batches x where x.owner_id = t.id) as files,
  (select count(*)::int from public.import_jobs x where x.owner_id = t.id) as jobs,
  (select count(*)::int from public.merchant_rules x where x.owner_id = t.id) as rules,
  (select count(*)::int from public.instrument_periods x where x.owner_id = t.id) as periods,
  (select count(*)::int from public.instruments x where x.owner_id = t.id) as instruments,
  (select count(*)::int from public.categories x where x.owner_id = t.id) as categories,
  (select count(*)::int from auth.sessions x where x.user_id = t.id) as sessions,
  (select count(*)::int from auth.refresh_tokens x where x.user_id = t.id::text) as refresh_tokens,
  (select count(*)::int from auth.identities x where x.user_id = t.id) as identities,
  -- Supabase가 관리하는 로그인 기록. 삭제 SQL이 지우지 않으므로 남을 수 있다.
  (select count(*)::int from auth.audit_log_entries x where x.payload::text like '%' || t.id || '%') as auth_audit_logs,
  -- 다른 사용자의 자료. 삭제 전후가 같아야 한다.
  (select count(*)::int from auth.users u where u.id <> t.id) as other_users,
  (select count(*)::int from public.entries x where x.owner_id <> t.id) as other_entries
from t;
