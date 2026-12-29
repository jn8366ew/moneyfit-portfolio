-- A12 권한 구조: 보호된 쓰기 함수, 직접 쓰기 거절, 함수 안의 RLS
begin;
select plan(43);

-- 사용자 a…01·b…01은 원장이 있고 c…01은 로그인만 했다.
insert into auth.users (id) values
  ('aaaaaaaa-0000-4000-8000-000000000001'),
  ('bbbbbbbb-0000-4000-8000-000000000001'),
  ('cccccccc-0000-4000-8000-000000000001');
insert into public.ledgers (owner_id) values
  ('aaaaaaaa-0000-4000-8000-000000000001'),
  ('bbbbbbbb-0000-4000-8000-000000000001');

-- API 요청처럼 역할과 검증된 토큰의 내용을 정한다. p_sub가 null이면 신원이 없는 호출이다.
create function pg_temp.act_as(p_role text, p_sub uuid) returns void
language plpgsql as $$
begin
  perform set_config('role', p_role, true);
  perform set_config(
    'request.jwt.claims',
    case when p_sub is null then '' else json_build_object('sub', p_sub, 'role', p_role)::text end,
    true
  );
end $$;
grant execute on function pg_temp.act_as(text, uuid) to public;

-- ledger_writer 역할로 직접 실행하고 영향받은 행 수를 돌려준다.
create function pg_temp.rows_as_writer(p_sub uuid, p_sql text) returns bigint
language plpgsql as $$
declare
  v_rows bigint;
begin
  perform pg_temp.act_as('ledger_writer', p_sub);
  execute p_sql;
  get diagnostics v_rows = row_count;
  perform set_config('role', 'none', true);
  return v_rows;
end $$;

-- 실제 security definer 경로로 RLS를 확인하는 함수. 소유자는 보호된 쓰기 함수와 같다.
grant create on schema private to ledger_writer;
create function private.probe_visible() returns table (executed_as name, instrument_count bigint)
language sql security definer set search_path = '' as $$
  select current_user, count(*) from public.instruments
$$;
create function private.probe_insert(p_owner_id uuid) returns void
language sql security definer set search_path = '' as $$
  insert into public.instruments (owner_id, institution, alias, request_id, request_digest)
  values (p_owner_id, 'hana_bank', '확인용', gen_random_uuid(), 'probe')
$$;
alter function private.probe_visible() owner to ledger_writer;
alter function private.probe_insert(uuid) owner to ledger_writer;
grant execute on function private.probe_visible(), private.probe_insert(uuid) to authenticated;

-- 등록과 조회
select pg_temp.act_as('authenticated', 'bbbbbbbb-0000-4000-8000-000000000001');
select lives_ok(
  $$select public.register_instrument(1, '11111111-0000-4000-8000-000000000001', 'hyundai_card', '주 카드')$$,
  '사용자 B가 본인 원장에 금융수단을 등록한다'
);

select pg_temp.act_as('authenticated', 'aaaaaaaa-0000-4000-8000-000000000001');
select isnt(
  public.register_instrument(1, '11111111-0000-4000-8000-000000000001', 'hana_bank', '생활비 통장'),
  null,
  'register_instrument로 본인 원장에 등록되고, 다른 사용자가 같은 요청 ID를 이미 썼어도 영향이 없다'
);
select results_eq(
  'select owner_id, institution, alias from public.instruments',
  $$values ('aaaaaaaa-0000-4000-8000-000000000001'::uuid, 'hana_bank', '생활비 통장')$$,
  '등록한 금융수단은 본인만 조회되고 사용자 B의 자료는 보이지 않는다'
);
select results_eq(
  'select owner_id, generation from public.ledgers',
  $$values ('aaaaaaaa-0000-4000-8000-000000000001'::uuid, 1)$$,
  '원장은 본인 행만 조회된다'
);

-- 재전송
select is(
  public.register_instrument(1, '11111111-0000-4000-8000-000000000001', 'hana_bank', '생활비 통장'),
  (select id from public.instruments),
  '같은 요청 ID의 재전송은 처음 만든 ID를 돌려준다'
);
select is((select count(*) from public.instruments), 1::bigint, '재전송으로 행이 늘지 않는다');
select throws_ok(
  $$select public.register_instrument(1, '11111111-0000-4000-8000-000000000001', 'hana_bank', '다른 별칭')$$,
  'MF002', null, '같은 요청 ID를 다른 내용으로 보내면 MF002다'
);

-- generation과 입력 검증
select throws_ok(
  $$select public.register_instrument(2, '11111111-0000-4000-8000-000000000002', 'hana_bank', '비상금')$$,
  'MF003', null, 'generation이 다르면 MF003이다'
);
select throws_ok(
  $$select public.register_instrument(null, '11111111-0000-4000-8000-000000000002', 'hana_bank', '비상금')$$,
  'MF001', null, 'generation이 null이면 MF001이다'
);
select throws_ok(
  $$select public.register_instrument(1, null, 'hana_bank', '비상금')$$,
  'MF001', null, '요청 ID가 없으면 MF001이다'
);
select throws_ok(
  $$select public.register_instrument(1, '11111111-0000-4000-8000-000000000002', 'other_bank', '비상금')$$,
  'MF001', null, '모르는 기관이면 MF001이다'
);
select throws_ok(
  $$select public.register_instrument(1, '11111111-0000-4000-8000-000000000002', 'hana_bank', E' \t\n')$$,
  'MF001', null, '별칭이 공백뿐이면 MF001이다'
);
select is((select count(*) from public.instruments), 1::bigint, '거절된 호출은 변경을 남기지 않는다');

-- 직접 쓰기 거절
select throws_ok(
  $$insert into public.instruments (owner_id, institution, alias, request_id, request_digest)
    values ('aaaaaaaa-0000-4000-8000-000000000001', 'hana_bank', '직접', gen_random_uuid(), 'x')$$,
  '42501', null, '로그인 사용자가 instruments에 직접 insert하면 거절된다'
);
select throws_ok($$update public.instruments set alias = '직접'$$, '42501', null, '로그인 사용자가 instruments를 직접 update하면 거절된다');
select throws_ok($$delete from public.instruments$$, '42501', null, '로그인 사용자가 instruments를 직접 delete하면 거절된다');
select throws_ok(
  $$insert into public.ledgers (owner_id) values ('cccccccc-0000-4000-8000-000000000001')$$,
  '42501', null, '로그인 사용자가 ledgers에 직접 insert하면 거절된다'
);
select throws_ok($$update public.ledgers set generation = 2$$, '42501', null, '로그인 사용자가 ledgers를 직접 update하면 거절된다');
select throws_ok($$delete from public.ledgers$$, '42501', null, '로그인 사용자가 ledgers를 직접 delete하면 거절된다');
select throws_ok(
  $$select private.lock_ledger(1)$$,
  '42501', null, '로그인 사용자가 private.lock_ledger를 SQL로 직접 부르면 거절된다'
);

-- 함수 안의 RLS
select results_eq(
  'select * from private.probe_visible()',
  $$values ('ledger_writer'::name, 1::bigint)$$,
  '함수 안의 RLS: ledger_writer로 실행되는 security definer 함수가 조회해도 다른 소유자의 행은 0건이다'
);
select throws_ok(
  $$select private.probe_insert('bbbbbbbb-0000-4000-8000-000000000001')$$,
  '42501', null, '함수 안의 RLS: security definer 함수가 다른 owner_id로 넣으려 하면 거절된다'
);
select lives_ok(
  $$select private.probe_insert('aaaaaaaa-0000-4000-8000-000000000001')$$,
  '함수 안의 RLS: 같은 함수가 본인 owner_id로는 넣는다'
);

-- 원장이 없는 사용자, 신원이 없는 호출
select pg_temp.act_as('authenticated', 'cccccccc-0000-4000-8000-000000000001');
select throws_ok(
  $$select public.register_instrument(1, '11111111-0000-4000-8000-000000000003', 'hana_bank', '통장')$$,
  'MF006', null, '원장이 발급되지 않은 로그인 사용자의 호출은 MF006이다'
);
select is_empty('select * from public.instruments', '원장이 없는 사용자에게는 다른 사용자의 금융수단이 보이지 않는다');

select pg_temp.act_as('authenticated', null);
select throws_ok(
  $$select public.register_instrument(1, '11111111-0000-4000-8000-000000000004', 'hana_bank', '통장')$$,
  '42501', null, '사례 13: 신원이 없는 호출은 거절된다'
);
select is_empty('select * from public.ledgers', '사례 13: 신원이 없으면 원장이 조회되지 않는다');

select pg_temp.act_as('anon', null);
select throws_ok(
  $$select public.register_instrument(1, '11111111-0000-4000-8000-000000000004', 'hana_bank', '통장')$$,
  '42501', null, '사례 13: anon 역할의 호출은 거절된다'
);
select throws_ok('select * from public.instruments', '42501', null, '사례 13: anon 역할은 instruments를 조회할 수 없다');
select throws_ok('select * from public.ledgers', '42501', null, '사례 13: anon 역할은 ledgers를 조회할 수 없다');

select pg_temp.act_as('none', null);
select is_empty(
  $$select * from public.ledgers where owner_id = 'cccccccc-0000-4000-8000-000000000001'$$,
  '거절된 호출로 원장이 생기지 않는다'
);

-- 사례 19: ledger_writer 역할의 수정·삽입 정책
-- 첫 수정은 기존 열을 읽지 않는다. 열을 읽으면 조회 정책도 함께 걸려서
-- 수정 정책이 열려 있어도 결과가 같아지기 때문이다.
select is(
  pg_temp.rows_as_writer('aaaaaaaa-0000-4000-8000-000000000001', 'update public.ledgers set generation = 2'),
  1::bigint, '사례 19: ledger_writer로 조건 없이 수정해도 본인 원장 한 건만 수정된다'
);
select is(
  pg_temp.rows_as_writer(
    'aaaaaaaa-0000-4000-8000-000000000001',
    $$update public.ledgers set generation = 3 where owner_id = 'bbbbbbbb-0000-4000-8000-000000000001'$$
  ),
  0::bigint, '사례 19: ledger_writer로 다른 소유자의 행을 수정하면 0건이다'
);
select results_eq(
  $$select owner_id, generation from public.ledgers
    where owner_id in ('aaaaaaaa-0000-4000-8000-000000000001', 'bbbbbbbb-0000-4000-8000-000000000001') order by owner_id$$,
  $$values ('aaaaaaaa-0000-4000-8000-000000000001'::uuid, 2), ('bbbbbbbb-0000-4000-8000-000000000001'::uuid, 1)$$,
  '사례 19: 본인 원장만 바뀌고 다른 소유자의 원장은 그대로다'
);
select throws_ok(
  $$select pg_temp.rows_as_writer(
    'aaaaaaaa-0000-4000-8000-000000000001',
    'insert into public.instruments (owner_id, institution, alias, request_id, request_digest)
     values (''bbbbbbbb-0000-4000-8000-000000000001'', ''hana_bank'', ''남의 것'', gen_random_uuid(), ''x'')'
  )$$,
  '42501', null, '사례 19: ledger_writer가 다른 owner_id로 삽입하면 거절된다'
);
select throws_ok(
  $$select pg_temp.rows_as_writer(
    'aaaaaaaa-0000-4000-8000-000000000001',
    'update public.ledgers set owner_id = ''cccccccc-0000-4000-8000-000000000001'''
  )$$,
  '42501', null, '사례 19: ledger_writer는 원장의 소유자를 바꿀 수 없다'
);
-- 초기화(10-A)가 조건 없이 지우더라도 본인 행만, 카테고리는 기본이 아닌 행만 지워진다. 원장은 지울 수 없다.
savepoint before_delete;
-- 동시에 도는 API 시험도 금융수단을 등록한다. 표 전체의 건수 대신 이 시험의 사용자 A·B 자료만 비교한다.
create temp table instruments_before as select owner_id, id from public.instruments
  where owner_id in ('aaaaaaaa-0000-4000-8000-000000000001', 'bbbbbbbb-0000-4000-8000-000000000001');
select ok(
  exists (select from instruments_before where owner_id = 'aaaaaaaa-0000-4000-8000-000000000001')
    and exists (select from instruments_before where owner_id = 'bbbbbbbb-0000-4000-8000-000000000001'),
  '사례 19: 삭제 전에 사용자 A와 B 모두 금융수단이 있다'
);
select is(
  pg_temp.rows_as_writer('aaaaaaaa-0000-4000-8000-000000000001', 'delete from public.instruments'),
  (select count(*) from instruments_before where owner_id = 'aaaaaaaa-0000-4000-8000-000000000001'),
  '사례 19: ledger_writer가 조건 없이 금융수단을 지우면 본인 수단 수만큼만 지워진다'
);
select is_empty(
  $$select id from public.instruments where owner_id = 'aaaaaaaa-0000-4000-8000-000000000001'$$,
  '사례 19: 조건 없는 삭제 뒤 본인의 금융수단은 남지 않는다'
);
select results_eq(
  $$select id from public.instruments where owner_id = 'bbbbbbbb-0000-4000-8000-000000000001' order by id$$,
  $$select id from instruments_before where owner_id = 'bbbbbbbb-0000-4000-8000-000000000001' order by id$$,
  '사례 19: 조건 없는 삭제 뒤에도 다른 소유자의 금융수단은 그대로다'
);
rollback to savepoint before_delete;
select is(
  pg_temp.rows_as_writer('aaaaaaaa-0000-4000-8000-000000000001', 'delete from public.categories'),
  0::bigint, '사례 19: ledger_writer도 기본 카테고리는 지울 수 없다'
);
select throws_ok(
  $$select pg_temp.rows_as_writer('aaaaaaaa-0000-4000-8000-000000000001', 'delete from public.ledgers')$$,
  '42501', null, '사례 19: ledger_writer는 원장을 지울 수 없다'
);

-- 초기화로 generation이 오른 뒤에는 이전 값으로 보낸 요청이 반영되지 않는다.
select pg_temp.act_as('authenticated', 'aaaaaaaa-0000-4000-8000-000000000001');
select throws_ok(
  $$select public.register_instrument(1, '11111111-0000-4000-8000-000000000005', 'hana_bank', '늦은 요청')$$,
  'MF003', null, 'generation이 오른 뒤 이전 값으로 보낸 요청은 MF003이다'
);

select pg_temp.act_as('none', null);
select * from finish();
rollback;
