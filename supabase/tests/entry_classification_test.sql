-- 일괄 분류와 소비 유형 변경(7-A): set_entries_category, set_entries_kind
--   · 선택한 거래에 고른 값을 지정한다. 카테고리를 지정한 용도 미확인 은행 출금만 소비로 함께 바뀐다. 하나라도 유효하지 않으면 전체를 반영하지 않는다.
--   · 남의 거래, 없는 거래, 활성 근거가 없는 거래는 같은 MF004다. 은행 출금이 아닌 거래의 유형 변경은 MF005다.
-- 자료는 관리자 권한으로 준비하고, 함수는 authenticated 역할과 사용자 JWT로 부른다.
begin;
select plan(31);

-- 1은 A, 2는 B, 3은 원장 없이 로그인만 한 사용자다.
create function pg_temp.owner(n integer) returns uuid language sql immutable as
$$ select ('a0000000-0000-4000-8000-0000000d' || lpad(n::text, 4, '0'))::uuid $$;
create function pg_temp.id(p_name text) returns uuid language sql immutable as
$$ select md5('entry-classification-test:' || p_name)::uuid $$;
create function pg_temp.ids(variadic p_names text[]) returns uuid[] language sql immutable as
$$ select array_agg(pg_temp.id(n) order by o) from unnest(p_names) with ordinality t (n, o) $$;
create function pg_temp.category(n integer, p_code text) returns uuid language sql stable as
$$ select id from public.categories where owner_id = pg_temp.owner(n) and code = p_code $$;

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

insert into auth.users (id) select pg_temp.owner(n) from generate_series(1, 3) n;
insert into public.ledgers (owner_id) select pg_temp.owner(n) from generate_series(1, 2) n;

create function pg_temp.add_file(n integer, p_name text, p_institution text, p_active boolean default true) returns void
language sql as $$
  insert into public.instruments (owner_id, id, institution, alias, request_id, request_digest)
  values (pg_temp.owner(n), pg_temp.id(p_name), p_institution, '가상 수단', gen_random_uuid(), 'x');
  insert into public.import_jobs (owner_id, id, request_digest, result)
  values (pg_temp.owner(n), pg_temp.id(p_name), '\x00', '{}');
  insert into public.batches (owner_id, id, source, job_id, instrument_id, content_digest, active)
  values (pg_temp.owner(n), pg_temp.id(p_name), 'file', pg_temp.id(p_name), pg_temp.id(p_name), '\x00', p_active);
$$;
create function pg_temp.add_entry(n integer, p_file text, p_row integer, p_entry text, p_amount bigint, p_bank boolean)
returns void language sql as $$
  insert into public.entries (owner_id, id) values (pg_temp.owner(n), pg_temp.id(p_entry));
  insert into public.evidence (owner_id, batch_id, row_no, entry_id, day, merchant, kind, status, amount_krw, bank_outflow, occurrence)
  values (pg_temp.owner(n), pg_temp.id(p_file), p_row, pg_temp.id(p_entry), '2026-03-09', '가상상점',
    case when p_bank then 'unresolved' else 'purchase' end::public.entry_kind, 'confirmed', p_amount, p_bank, 1);
$$;

select pg_temp.add_file(1, 'bank', 'hana_bank'), pg_temp.add_file(1, 'card', 'hyundai_card'),
  pg_temp.add_file(1, 'cancelled-bank', 'hana_bank', false), pg_temp.add_file(2, 'their-bank', 'hana_bank');
select pg_temp.add_entry(1, 'bank', 1, 'w1', 1000, true), pg_temp.add_entry(1, 'bank', 2, 'w2', 2000, true),
  pg_temp.add_entry(1, 'bank', 3, 'w3', 4000, true), pg_temp.add_entry(1, 'card', 1, 'c1', 8000, false),
  pg_temp.add_entry(1, 'cancelled-bank', 1, 'gone', 16000, true), pg_temp.add_entry(2, 'their-bank', 1, 'theirs', 32000, true);
update public.entries set note = '메모', is_fixed = true, category_id = pg_temp.category(1, 'food') where id = pg_temp.id('w1');
-- 출처 트리거는 카테고리를 바꿀 때 user로 적는다. 자동 분류된 거래처럼 출처만 따로 바꾼다.
update public.entries set category_source = 'memory' where id = pg_temp.id('w1');

-- 함수를 부른 결과. 성공하면 적용 건수, 실패하면 SQLSTATE다.
create function pg_temp.try(p_role text, n integer, p_sql text) returns text
language plpgsql as $$
declare
  v_result text;
begin
  perform pg_temp.act_as(p_role, pg_temp.owner(n));
  execute p_sql into v_result;
  perform pg_temp.act_as('none', null);
  return v_result;
exception when others then
  perform pg_temp.act_as('none', null);
  return sqlstate;
end $$;
create function pg_temp.set_kind(n integer, p_ids uuid[], p_kind text, p_generation integer default 1) returns text
language sql as $$
  select pg_temp.try('authenticated', n, format('select public.set_entries_kind(%L, %L::uuid[], %L)', p_generation, p_ids, p_kind))
$$;
create function pg_temp.set_category(n integer, p_ids uuid[], p_category uuid, p_generation integer default 1) returns text
language sql as $$
  select pg_temp.try('authenticated', n, format('select public.set_entries_category(%L, %L::uuid[], %L)', p_generation, p_ids, p_category))
$$;
-- 거래의 사용자 판단 값. "유형 카테고리 출처 메모 고정비". 같은 문장에서 바꾼 값도 읽도록 volatile로 둔다.
create function pg_temp.judged(p_entry text) returns text language sql volatile as $$
  select format('%s %s %s %s %s', coalesce(e.kind_override::text, '-'), coalesce(c.code, '-'), coalesce(e.category_source, '-'),
    coalesce(e.note, '-'), e.is_fixed)
  from public.entries e left join public.categories c on c.owner_id = e.owner_id and c.id = e.category_id
  where e.id = pg_temp.id(p_entry)
$$;
-- 이 시험 사용자들의 표 내용 지문. 거절된 요청이 아무것도 바꾸지 않았는지 본다.
-- API 시험이 같은 DB에 동시에 저장하므로 다른 사용자의 행은 넣지 않는다.
create function pg_temp.fingerprint() returns text language sql stable as $$
  select md5(string_agg(x, '|' order by x)) from (
    select owner_id, t::text as x from public.entries t
    union all select owner_id, t::text from public.evidence t
    union all select owner_id, t::text from public.batches t
  ) s
  where owner_id::text like 'a0000000-0000-4000-8000-0000000d%'
$$;
create function pg_temp.totals(n integer) returns text language plpgsql as $$
declare
  v text;
begin
  perform pg_temp.act_as('authenticated', pg_temp.owner(n));
  select format('%s %s', t.spend_krw, t.outflow_krw) into v from public.spending_totals t;
  perform pg_temp.act_as('none', null);
  return v;
end $$;

-- 1. 소비 유형
select is(pg_temp.totals(1), '8000 7000', '준비: 소비는 카드 8,000원, 출금은 은행 7,000원이다');
select is(pg_temp.set_kind(1, pg_temp.ids('w1', 'w2'), 'purchase') || ' ' || pg_temp.totals(1), '2 11000 7000',
  '은행 출금 두 건을 소비로 지정하면 두 금액만 소비에 더해지고 총출금은 그대로다');
select is(pg_temp.judged('w1') || ' / ' || pg_temp.judged('w3'), 'purchase food memory 메모 t / - - - - f',
  '유형만 바뀌고 카테고리·출처·메모·고정비와 선택하지 않은 거래는 그대로다');
select is(pg_temp.set_kind(1, pg_temp.ids('w1'), 'own_transfer') || ' ' || pg_temp.totals(1), '1 10000 7000',
  '이미 지정한 유형도 본인 이체로 다시 바꿀 수 있다');
select is(pg_temp.set_kind(1, pg_temp.ids('w2'), 'card_payment') || ' ' || pg_temp.totals(1), '1 8000 7000',
  '카드대금으로 바꾸면 소비에서 빠진다');
select is(pg_temp.set_kind(1, pg_temp.ids('w1', 'w2'), null) || ' ' || pg_temp.judged('w2') || ' ' || pg_temp.totals(1), '2 - - - - f 8000 7000',
  '지정을 해제하면 원본 유형(미확인)으로 돌아간다');
select is(pg_temp.judged('w1'), '- food memory 메모 t', '유형을 해제해도 카테고리와 출처는 그대로다');

-- 2. 카테고리
select is(pg_temp.set_category(1, pg_temp.ids('w1', 'c1', 'w1'), pg_temp.category(1, 'food.cafe')), '2',
  '은행과 카드 거래를 함께 분류하고 같은 ID를 두 번 보내도 거래 수로 센다');
select is(pg_temp.judged('w1') || ' / ' || pg_temp.judged('c1') || ' / ' || pg_temp.judged('w2'),
  'purchase food.cafe user 메모 t / - food.cafe user - f / - - - - f',
  '용도 미확인 출금만 소비가 되고 카드 거래의 유형, 메모·고정비와 선택하지 않은 거래는 그대로다');
select is(pg_temp.totals(1), '9000 7000', '소비로 바뀐 출금만 소비에 한 번 더해지고 총출금은 그대로다');
select is(pg_temp.set_category(1, pg_temp.ids('w1'), pg_temp.category(1, 'housing')) || ' ' || pg_temp.judged('w1'), '1 purchase housing user 메모 t',
  '대분류만 지정할 수 있다');
select is(pg_temp.set_category(1, pg_temp.ids('w1', 'c1'), null) || ' ' || pg_temp.judged('w1') || ' ' || pg_temp.totals(1),
  '2 purchase - - 메모 t 9000 7000', '해제하면 카테고리와 출처만 비고 유형과 소비는 그대로다');

-- 2-1. 카테고리 지정과 소비 확정(8-B 후속 P0). w1은 용도 미확인, w2는 본인 이체, w3은 카드대금, c1은 카드 거래다.
create function pg_temp.originals() returns text language sql stable as $$
  select md5(string_agg(t::text, '|' order by t.batch_id, t.row_no)) from public.evidence t where t.owner_id = pg_temp.owner(1)
$$;
select set_config('test.originals', pg_temp.originals(), true);
select pg_temp.set_kind(1, pg_temp.ids('w1'), null), pg_temp.set_kind(1, pg_temp.ids('w2'), 'own_transfer'), pg_temp.set_kind(1, pg_temp.ids('w3'), 'card_payment');
select is(pg_temp.set_category(1, pg_temp.ids('w1', 'w2', 'w3', 'c1'), pg_temp.category(1, 'food')), '4', '유형이 다른 거래를 함께 분류한다');
select is(
  array[pg_temp.judged('w1'), pg_temp.judged('w2'), pg_temp.judged('w3'), pg_temp.judged('c1'), pg_temp.totals(1)],
  array['purchase food user 메모 t', 'own_transfer food user - f', 'card_payment food user - f', '- food user - f', '9000 7000'],
  '용도 미확인 출금만 소비로 바뀌고 본인 이체·카드대금·카드 거래의 유형은 그대로다'
);
select is(pg_temp.set_kind(1, pg_temp.ids('w1'), null) || ' ' || pg_temp.judged('w1') || ' ' || pg_temp.totals(1), '1 - food user 메모 t 8000 7000',
  '소비 유형을 해제하면 카테고리가 남은 채 용도 미확인으로 돌아간다');
select is(pg_temp.set_category(1, pg_temp.ids('w1'), pg_temp.category(1, 'food')) || ' ' || pg_temp.judged('w1') || ' ' || pg_temp.totals(1),
  '1 purchase food user 메모 t 9000 7000', '같은 카테고리를 다시 지정하면 소비로 확정된다');
select pg_temp.set_kind(1, pg_temp.ids('w1', 'w2', 'w3'), null);
select is(pg_temp.set_category(1, pg_temp.ids('w1', 'w2', 'w3', 'c1'), null) || ' ' || pg_temp.judged('w1') || ' ' || pg_temp.totals(1), '4 - - - 메모 t 8000 7000',
  '카테고리 해제는 용도 미확인 출금을 소비로 바꾸지 않는다');
select is(pg_temp.originals(), current_setting('test.originals'), '원본 금액과 날짜는 바뀌지 않는다');

-- 3. 거절. 정상 거래와 섞어 보내고 이 시험의 자료가 그대로인지 본다.
select set_config('test.before', pg_temp.fingerprint(), true);
select is(
  array[pg_temp.set_kind(1, pg_temp.ids('w1', 'theirs'), 'purchase'), pg_temp.set_kind(1, pg_temp.ids('w1', 'none'), 'purchase'),
    pg_temp.set_kind(1, pg_temp.ids('w1', 'gone'), 'purchase')],
  array['MF004', 'MF004', 'MF004'], '유형: 남의 거래, 없는 거래, 취소한 거래가 섞이면 같은 코드로 거절한다'
);
select is(
  array[pg_temp.set_category(1, pg_temp.ids('w1', 'theirs'), pg_temp.category(1, 'food')), pg_temp.set_category(1, pg_temp.ids('w1', 'none'), pg_temp.category(1, 'food')),
    pg_temp.set_category(1, pg_temp.ids('w1', 'gone'), pg_temp.category(1, 'food'))],
  array['MF004', 'MF004', 'MF004'], '카테고리: 남의 거래, 없는 거래, 취소한 거래가 섞이면 같은 코드로 거절한다'
);
select is(pg_temp.set_kind(1, pg_temp.ids('w1', 'c1'), 'own_transfer'), 'MF005', '카드 결제가 섞이면 유형을 바꾸지 않는다');
select is(pg_temp.set_kind(1, pg_temp.ids('w1', 'c1'), null), 'MF005', '유형 해제도 은행 출금에만 허용한다');
select is(
  array[pg_temp.set_kind(1, pg_temp.ids('w1'), 'refund'), pg_temp.set_kind(1, pg_temp.ids('w1'), 'unresolved'),
    pg_temp.set_kind(1, pg_temp.ids('w1'), 'typo')],
  array['MF001', 'MF001', '22P02'], '지정할 수 있는 유형은 소비·본인 이체·카드대금뿐이다'
);
select is(
  array[pg_temp.set_category(1, pg_temp.ids('w1', 'w2'), pg_temp.category(2, 'food')), pg_temp.set_category(1, pg_temp.ids('w1', 'w2'), pg_temp.id('none'))],
  array['23503', '23503'], '남의 카테고리와 없는 카테고리는 외래 키가 같은 코드로 거절한다'
);
select is(
  array[pg_temp.set_kind(1, '{}', 'purchase'), pg_temp.set_kind(1, null, 'purchase'), pg_temp.set_kind(1, array[pg_temp.id('w1'), null], 'purchase'),
    pg_temp.set_category(1, '{}', null), pg_temp.set_category(1, null, null), pg_temp.set_category(1, array[pg_temp.id('w1'), null], null)],
  array_fill('MF001'::text, array[6]), '거래 목록이 비었거나 null이 있으면 거절한다'
);
select is(
  array[pg_temp.set_kind(1, pg_temp.ids('w1'), 'purchase', 2), pg_temp.set_category(1, pg_temp.ids('w1'), pg_temp.category(1, 'food'), 2),
    pg_temp.set_kind(3, pg_temp.ids('w1'), 'purchase'), pg_temp.set_category(3, pg_temp.ids('w1'), null)],
  array['MF003', 'MF003', 'MF006', 'MF006'], '초기화된 원장의 요청과 원장이 없는 사용자를 거절한다'
);
select is(
  array[pg_temp.try('anon', 1, 'select public.set_entries_kind(1, null, null)'), pg_temp.try('anon', 1, 'select public.set_entries_category(1, null, null)'),
    pg_temp.try('authenticated', 1, $$update public.entries set kind_override = 'purchase'$$),
    pg_temp.try('authenticated', 1, $$update public.entries set category_source = 'rule'$$)],
  array_fill('42501'::text, array[4]), '익명 호출과 유형·출처 열의 직접 수정은 거절된다'
);
select is(pg_temp.fingerprint(), current_setting('test.before'), '거절된 요청은 거래·근거·배치를 하나도 바꾸지 않는다');

-- 4. 권한 구조. 함수의 검사가 없어도 RLS가 남의 거래와 취소한 거래를 막는다.
create function pg_temp.writer_updates() returns text language plpgsql as $$
declare
  v_ids uuid[];
begin
  perform pg_temp.act_as('ledger_writer', pg_temp.owner(1));
  with changed as (update public.entries set kind_override = 'purchase', kind_cleared = false returning id) select array_agg(id order by id) into v_ids from changed;
  perform pg_temp.act_as('none', null);
  return v_ids::text;
end $$;
select is(pg_temp.writer_updates(), (select array_agg(x order by x)::text from unnest(pg_temp.ids('w1', 'w2', 'w3', 'c1')) x),
  'ledger_writer가 조건 없이 수정해도 본인의 활성 거래만 바뀐다');
select is(
  (select string_agg(format('%s %s %s', p.pronamespace::regnamespace, p.prosecdef, pg_get_userbyid(p.proowner) = 'ledger_writer'), ' | '
      order by p.proname, p.pronamespace::regnamespace::text)
    from pg_proc p where p.proname in ('set_entries_category', 'set_entries_kind')),
  'private t t | public f f | private t t | public f f',
  '쓰기는 ledger_writer 소유 비공개 함수가 하고 공개 래퍼는 호출자 권한으로 실행된다'
);
select ok(
  not has_function_privilege('authenticated', 'private.lock_entries(integer, uuid[])', 'execute')
    and not has_function_privilege('anon', 'private.lock_entries(integer, uuid[])', 'execute'),
  '공통 검사 함수는 사용자가 부를 수 없다'
);

select * from finish();
rollback;
