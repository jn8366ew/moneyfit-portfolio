-- 사례 12: 표의 소유자에게도 RLS가 적용된다(FORCE)
-- 표의 소유자를 잠시 바꾸므로 다른 테스트와 파일을 나눴다. 끝나면 되돌린다.
begin;
select plan(3);

insert into auth.users (id) values
  ('aaaaaaaa-0000-4000-8000-000000000002'),
  ('bbbbbbbb-0000-4000-8000-000000000002');
insert into public.ledgers (owner_id) values
  ('aaaaaaaa-0000-4000-8000-000000000002'),
  ('bbbbbbbb-0000-4000-8000-000000000002');
insert into public.instruments (owner_id, institution, alias, request_id, request_digest) values
  ('aaaaaaaa-0000-4000-8000-000000000002', 'hana_bank', '통장', gen_random_uuid(), 'x'),
  ('bbbbbbbb-0000-4000-8000-000000000002', 'hana_bank', '통장', gen_random_uuid(), 'x');

-- ledger_writer 역할이 본 instruments의 소유자 목록
create function pg_temp.owners_seen_by_writer(p_sub uuid) returns setof uuid
language plpgsql as $$
begin
  perform set_config('role', 'ledger_writer', true);
  perform set_config('request.jwt.claims', json_build_object('sub', p_sub)::text, true);
  return query select owner_id from public.instruments
    where owner_id in ('aaaaaaaa-0000-4000-8000-000000000002', 'bbbbbbbb-0000-4000-8000-000000000002')
    order by owner_id;
  perform set_config('role', 'none', true);
end $$;

-- BYPASSRLS가 없는 역할을 표의 소유자로 만든다.
grant create on schema public to ledger_writer;
alter table public.instruments owner to ledger_writer;

select results_eq(
  $$select tableowner from pg_tables where schemaname = 'public' and tablename = 'instruments'$$,
  $$values ('ledger_writer'::name)$$,
  '사례 12: 준비 - BYPASSRLS가 없는 역할이 표의 소유자다'
);
select results_eq(
  $$select * from pg_temp.owners_seen_by_writer('aaaaaaaa-0000-4000-8000-000000000002')$$,
  $$values ('aaaaaaaa-0000-4000-8000-000000000002'::uuid)$$,
  '사례 12: BYPASSRLS가 없는 역할이 표의 소유자여도 다른 사용자의 행이 걸러진다'
);

-- FORCE가 이 결과를 만든다는 것을 확인한다. FORCE를 풀면 소유자에게 모든 행이 보인다.
alter table public.instruments no force row level security;
select results_eq(
  $$select * from pg_temp.owners_seen_by_writer('aaaaaaaa-0000-4000-8000-000000000002')$$,
  $$values ('aaaaaaaa-0000-4000-8000-000000000002'::uuid), ('bbbbbbbb-0000-4000-8000-000000000002'::uuid)$$,
  '사례 12: FORCE를 풀면 소유자에게 다른 사용자의 행이 보인다(FORCE가 필요한 이유)'
);

select * from finish();
rollback;
