-- 머니피트 계정 수동 삭제(PRD Q20). 관리자가 Supabase 대시보드 SQL Editor에서 실행한다. 되돌릴 수 없다.
-- 마이그레이션이 아니다. supabase/migrations/에 두지 않고 db push로 적용하지 않는다. 앱은 이 기능을 부르지 않는다.
--
-- 쓰는 법: docs/admin/account-deletion.md의 확인을 마친 뒤 <USER_ID>와 <USER_EMAIL>을 한 곳씩 바꾸고 파일 전체를 실행한다.
-- ID를 바꾸지 않으면 uuid 형식 오류, ID와 이메일이 한 계정이 아니면 예외로 끝나고 아무것도 지우지 않는다.
-- 도중에 실패하면 전부 되돌아간다. 결과는 check-account.sql로 확인한다.
do $$
declare
  v_user uuid := '<USER_ID>'::uuid;
begin
  perform from auth.users u where u.id = v_user and lower(u.email) = lower('<USER_EMAIL>') for update;
  if not found then
    raise exception '사용자 ID와 이메일이 일치하는 계정이 없습니다. 아무것도 지우지 않았습니다.';
  end if;
  -- 진행 중인 저장·초기화가 끝나기를 기다린다. 기다리던 뒤 요청은 원장이 없어 거절된다.
  perform from public.ledgers l where l.owner_id = v_user for update;

  -- 외래 키가 모두 restrict라 참조하는 쪽부터 지운다.
  delete from public.evidence where owner_id = v_user;
  delete from public.entries where owner_id = v_user;
  delete from public.batches where owner_id = v_user;
  delete from public.import_jobs where owner_id = v_user;
  delete from public.merchant_rules where owner_id = v_user;
  delete from public.instrument_periods where owner_id = v_user;
  delete from public.instruments where owner_id = v_user;
  delete from public.categories where owner_id = v_user;
  delete from public.ledgers where owner_id = v_user;
  -- 세션, 갱신 토큰과 Google 연결 정보는 Auth의 외래 키(on delete cascade)로 함께 지워진다.
  delete from auth.users where id = v_user;
end $$;
