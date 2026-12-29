-- 금융수단 관리: 별칭 변경, 사용 기간(instrument_periods), 사용 전환, 날짜 기준 상태 조회
begin;
select plan(38);

-- 사용자 a…05·b…05는 원장이 있다.
insert into auth.users (id) values
  ('aaaaaaaa-0000-4000-8000-000000000005'),
  ('bbbbbbbb-0000-4000-8000-000000000005');
insert into public.ledgers (owner_id) values
  ('aaaaaaaa-0000-4000-8000-000000000005'),
  ('bbbbbbbb-0000-4000-8000-000000000005');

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

-- 사용자 a의 수단 하나의 날짜 기준 상태
create function pg_temp.status_on(p_id uuid, p_day date) returns table (in_use boolean, period_start date, period_end date)
language sql as $$
  select s.in_use, s.period_start, s.period_end from public.instrument_status(p_day) s where s.instrument_id = p_id
$$;
grant execute on function pg_temp.status_on(uuid, date) to public;

-- 사용자 b의 수단
select pg_temp.act_as('authenticated', 'bbbbbbbb-0000-4000-8000-000000000005');
create temp table theirs on commit drop as
select public.register_instrument(1, '55555555-0000-4000-8000-000000000009', 'hana_bank', '남의 통장') as id;
grant select on theirs to public;

select pg_temp.act_as('authenticated', 'aaaaaaaa-0000-4000-8000-000000000005');
create temp table mine on commit drop as
select
  public.register_instrument(1, '55555555-0000-4000-8000-000000000001', 'hyundai_card', '현대카드') as first,
  public.register_instrument(1, '55555555-0000-4000-8000-000000000002', 'hyundai_card', '현대카드') as second;
grant select on mine to public;

-- 같은 기관·같은 별칭
select isnt((select first from mine), (select second from mine), '현대카드 두 장을 같은 별칭으로 등록하면 ID가 다르다');
select results_eq(
  $$select alias, in_use from public.instrument_status('2026-12-01') where institution = 'hyundai_card' order by instrument_id$$,
  $$values ('현대카드', true), ('현대카드', true)$$,
  '같은 별칭의 두 수단이 모두 남고 새로 등록한 수단은 사용 중이다'
);
select is_empty(
  'select 1 from public.instrument_periods',
  '새로 등록한 수단은 사용 기간 행이 없다'
);

-- 사용 전환: 12월 6일부터 사용 안 함, 20일부터 다시 사용
select lives_ok(
  $$select public.set_instrument_usage(1, (select first from mine), false, '2026-12-06')$$,
  '12월 6일부터 사용 안 함으로 바꾼다'
);
select results_eq(
  $$select * from pg_temp.status_on((select first from mine), '2026-12-25')$$,
  $$values (false, date '2026-12-06', null::date)$$,
  '다시 사용하기 전에는 6일부터 계속 사용 안 함이다'
);
select lives_ok(
  $$select public.set_instrument_usage(1, (select first from mine), true, '2026-12-20')$$,
  '12월 20일부터 다시 사용한다'
);
select results_eq(
  $$select starts_on, ends_on, ends_on - starts_on from public.instrument_periods where instrument_id = (select first from mine)$$,
  $$values (date '2026-12-06', date '2026-12-20', 14)$$,
  '사용 안 함 기간은 6일부터 19일까지 14일이다(종료일 제외)'
);
select results_eq(
  $$select * from pg_temp.status_on((select first from mine), '2026-12-05')$$,
  $$values (true, null::date, date '2026-12-06')$$,
  '5일에는 사용 중이고 그 기간은 6일 전에 끝난다'
);
select results_eq(
  $$select * from pg_temp.status_on((select first from mine), '2026-12-06')$$,
  $$values (false, date '2026-12-06', date '2026-12-20')$$,
  '6일에는 사용 안 함이다'
);
select results_eq(
  $$select * from pg_temp.status_on((select first from mine), '2026-12-19')$$,
  $$values (false, date '2026-12-06', date '2026-12-20')$$,
  '19일에는 사용 안 함이다'
);
select results_eq(
  $$select * from pg_temp.status_on((select first from mine), '2026-12-20')$$,
  $$values (true, date '2026-12-20', null::date)$$,
  '20일부터 다시 사용 중이다'
);
select results_eq(
  $$select * from pg_temp.status_on((select second from mine), '2026-12-10')$$,
  $$values (true, null::date, null::date)$$,
  '다른 수단의 상태는 바뀌지 않는다'
);

-- 무변경과 앞선 날짜
select lives_ok(
  $$select public.set_instrument_usage(1, (select first from mine), true, '2026-12-25')$$,
  '이미 사용 중인 날짜에 다시 사용하면 오류가 없다'
);
select lives_ok(
  $$select public.set_instrument_usage(1, (select first from mine), false, '2026-12-10')$$,
  '마지막 전환일보다 앞서도 이미 사용 안 함인 날짜(10일)에 다시 사용 안 함으로 바꾸면 오류가 없다'
);
select results_eq(
  $$select starts_on, ends_on from public.instrument_periods where instrument_id = (select first from mine)$$,
  $$values (date '2026-12-06', date '2026-12-20')$$,
  '같은 상태로 다시 전환하면 기간이 그대로다'
);
select throws_ok(
  $$select public.set_instrument_usage(1, (select first from mine), false, '2026-12-03')$$,
  'MF005', null,
  '마지막 전환일(20일)보다 앞선 날짜로 사용 안 함으로 바꾸면 MF005다'
);
select throws_ok(
  $$select public.set_instrument_usage(1, (select first from mine), true, '2026-12-19')$$,
  'MF005', null,
  '사용 안 함 기간 안의 날짜(19일)부터 다시 사용하는 것도 마지막 전환일(20일)보다 앞서면 MF005다'
);
select lives_ok(
  $$select public.set_instrument_usage(1, (select first from mine), false, '2027-01-10')$$,
  '미래 날짜부터 사용 안 함으로 바꿀 수 있다'
);
select throws_ok(
  $$select public.set_instrument_usage(1, (select first from mine), false, '2027-01-09')$$,
  'MF005', null,
  '열린 기간의 시작일(1월 10일)보다 앞선 날짜로 사용 안 함으로 바꾸면 MF005다'
);
select results_eq(
  $$select starts_on, ends_on from public.instrument_periods where instrument_id = (select first from mine) order by starts_on$$,
  $$values (date '2026-12-06', date '2026-12-20'), (date '2027-01-10', null::date)$$,
  '거절된 전환은 기간을 바꾸지 않는다'
);

-- 같은 날 중지와 재사용
select lives_ok(
  $$select public.set_instrument_usage(1, (select second from mine), false, '2026-12-06')$$,
  '두 번째 수단을 6일부터 사용 안 함으로 바꾼다'
);
select lives_ok(
  $$select public.set_instrument_usage(1, (select second from mine), true, '2026-12-06')$$,
  '같은 6일부터 다시 사용한다'
);
select is_empty(
  $$select 1 from public.instrument_periods where instrument_id = (select second from mine)$$,
  '6일에 중지하고 6일에 다시 사용하면 사용 안 함 기간이 남지 않는다'
);
select results_eq(
  $$select * from pg_temp.status_on((select second from mine), '2026-12-06')$$,
  $$values (true, null::date, null::date)$$,
  '중지를 취소한 수단은 6일에도 사용 중이다'
);

-- 입력 오류
select throws_ok(
  $$select public.set_instrument_usage(1, (select second from mine), null, '2026-12-06')$$,
  'MF001', null, '사용 여부가 없으면 MF001이다'
);
select throws_ok(
  $$select public.set_instrument_usage(1, (select second from mine), false, null)$$,
  'MF001', null, '적용일이 없으면 MF001이다'
);
select throws_ok(
  $$select public.rename_instrument(1, (select first from mine), '  ')$$,
  'MF001', null, '빈 별칭으로 바꾸면 MF001이다'
);
select throws_ok(
  $$select public.set_instrument_usage(2, (select second from mine), false, '2026-12-06')$$,
  'MF003', null, '낡은 generation으로 전환하면 MF003이다'
);

-- 별칭 변경과 최초 등록 요청 재전송
select lives_ok(
  $$select public.rename_instrument(1, (select first from mine), '생활 카드')$$,
  '별칭을 바꾼다'
);
select is(
  public.register_instrument(1, '55555555-0000-4000-8000-000000000001', 'hyundai_card', '현대카드'),
  (select first from mine),
  '별칭을 바꾼 뒤 최초 등록 요청을 다시 보내면 처음 ID가 돌아온다'
);
select results_eq(
  $$select alias from public.instruments where id = (select first from mine)$$,
  $$values ('생활 카드')$$,
  '재전송 뒤에도 바꾼 별칭이 유지된다'
);

-- 남의 수단
select throws_ok(
  $$select public.rename_instrument(1, (select id from theirs), '가로채기')$$,
  'MF004', null, '남의 수단의 별칭을 바꾸면 MF004다'
);
select throws_ok(
  $$select public.set_instrument_usage(1, (select id from theirs), false, '2026-12-06')$$,
  'MF004', null, '남의 수단을 전환하면 MF004다'
);
select is_empty(
  $$select 1 from public.instrument_status('2026-12-06') where instrument_id = (select id from theirs)$$,
  '남의 수단은 상태 목록에 나오지 않는다'
);

-- 표 직접 쓰기
select throws_ok(
  $$insert into public.instrument_periods (owner_id, instrument_id, starts_on)
    values ('aaaaaaaa-0000-4000-8000-000000000005', (select second from mine), '2026-12-01')$$,
  '42501', null, '로그인 사용자가 instrument_periods에 직접 insert하면 거절된다'
);
select throws_ok(
  $$update public.instrument_periods set ends_on = null$$,
  '42501', null, '로그인 사용자가 instrument_periods를 직접 update하면 거절된다'
);
select throws_ok(
  $$delete from public.instrument_periods$$,
  '42501', null, '로그인 사용자가 instrument_periods를 직접 delete하면 거절된다'
);

-- 기간 겹침은 DB 제약이 막는다.
select pg_temp.act_as('postgres', null);
select throws_ok(
  $$insert into public.instrument_periods (owner_id, instrument_id, starts_on, ends_on)
    values ('aaaaaaaa-0000-4000-8000-000000000005', (select first from mine), '2026-12-15', '2026-12-25')$$,
  '23P01', null, '같은 수단의 사용 안 함 기간은 겹칠 수 없다'
);

select * from finish();
rollback;
