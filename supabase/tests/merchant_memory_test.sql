-- 자동 분류와 기억(구현 순서 9번): merchant_rules, merchant_memory, forget_rule, 분류 함수의 기억 인자, 가져오기 제안
--   · 분류와 기억은 한 트랜잭션이다. 하나라도 잘못되면 전체 무변경이다.
--   · 제안은 새 거래와 되찾은 거래에만 적용한다. 기억과 다른 제안은 거절하고, 기억이 바뀌었으면 쓰지 않고 stale_rules를 돌려준다.
begin;
select plan(47);

-- 1은 A, 2는 B, 3은 원장 없이 로그인만 한 사용자다.
create function pg_temp.owner(n integer) returns uuid language sql immutable as
$$ select ('a0000000-0000-4000-8000-0000000e' || lpad(n::text, 4, '0'))::uuid $$;
create function pg_temp.id(p_name text) returns uuid language sql immutable as
$$ select md5('merchant-memory-test:' || p_name)::uuid $$;
create function pg_temp.category(n integer, p_code text) returns uuid language sql stable as
$$ select id from public.categories where owner_id = pg_temp.owner(n) and code = p_code $$;
create function pg_temp.act_as(p_role text, p_sub uuid) returns void
language plpgsql as $$
begin
  perform set_config('role', p_role, true);
  perform set_config('request.jwt.claims',
    case when p_sub is null then '' else json_build_object('sub', p_sub, 'role', p_role)::text end, true);
end $$;
grant execute on function pg_temp.act_as(text, uuid) to public;

insert into auth.users (id) select pg_temp.owner(n) from generate_series(1, 3) n;
insert into public.ledgers (owner_id) select pg_temp.owner(n) from generate_series(1, 2) n;
insert into public.instruments (owner_id, id, institution, alias, request_id, request_digest)
select pg_temp.owner(o), pg_temp.id(o || k), i, k, gen_random_uuid(), 'x'
from (values (1, 'bank', 'hana_bank'), (1, 'bank2', 'hana_bank'), (1, 'card', 'hyundai_card'), (2, 'bank', 'hana_bank')) v (o, k, i);

-- 사용자로 SQL을 실행한 결과. 실패하면 SQLSTATE다.
create function pg_temp.try(n integer, p_sql text, p_role text default 'authenticated') returns text
language plpgsql as $$
declare
  v_result text;
begin
  perform pg_temp.act_as(p_role, pg_temp.owner(n));
  execute p_sql into v_result;
  perform pg_temp.act_as('none', null);
  return coalesce(v_result, 'null');
exception when others then
  perform pg_temp.act_as('none', null);
  return sqlstate;
end $$;

-- 거래를 "적요:금액"으로 적은 파일. 행 순서가 시각이다.
create function pg_temp.file(n integer, p_batch text, p_instrument text, p_rows text[], p_end date default '2027-01-01') returns jsonb
language sql stable as $$
  select jsonb_build_object('batchId', pg_temp.id(p_batch), 'instrumentId', pg_temp.id(n || p_instrument),
    'rangeStart', '2026-12-01', 'rangeEnd', p_end, 'fullRange', true, 'parserVersion', 't',
    'rows', (select jsonb_agg(jsonb_build_object('rowNo', o, 'day', '2026-12-05',
        'timeKey', case when p_instrument = 'card' then '09:' || lpad(o::text, 2, '0') else '09:00:' || lpad(o::text, 2, '0') end,
        'merchant', split_part(r, ':', 1), 'kind', case when p_instrument = 'card' then 'purchase' else 'unresolved' end,
        'status', 'confirmed', 'amountKrw', split_part(r, ':', 2), 'originalAmount', null, 'originalCurrency', null,
        'bankOutflow', p_instrument <> 'card', 'approvalNo', null) order by o)
      from unnest(p_rows) with ordinality t (r, o)))
$$;
create function pg_temp.job(p_name text, variadic p_files jsonb[]) returns jsonb language sql stable as
$$ select jsonb_build_object('jobId', pg_temp.id('job-' || p_name), 'batches', to_jsonb(p_files)) $$;
create function pg_temp.digest(n integer) returns text language sql volatile as
$$ select pg_temp.try(n, $q$select public.merchant_memory() ->> 'digest'$q$) $$;
-- 제안. p_rows는 배치 이름, 행 번호와 값이다.
create function pg_temp.suggest(p_digest text, p_rows jsonb) returns jsonb language sql stable as $$
  select jsonb_build_object('rulesDigest', p_digest, 'rows', coalesce((
    select jsonb_agg((r - 'b') || jsonb_build_object('batchId', pg_temp.id(r ->> 'b'))) from jsonb_array_elements(p_rows) r), '[]'))
$$;
create function pg_temp.preview(n integer, p_job jsonb, p_suggestions jsonb) returns jsonb language plpgsql as $$
declare
  v jsonb;
begin
  perform pg_temp.act_as('authenticated', pg_temp.owner(n));
  v := public.preview_import(p_job, p_suggestions);
  perform pg_temp.act_as('none', null);
  return v;
end $$;
create function pg_temp.save(n integer, p_job jsonb, p_suggestions jsonb, p_comparison text default null, p_generation integer default 1) returns jsonb
language plpgsql as $$
declare
  v jsonb;
  v_comparison text := coalesce(p_comparison, pg_temp.preview(n, p_job, p_suggestions) ->> 'comparison', repeat('0', 64));
begin
  perform pg_temp.act_as('authenticated', pg_temp.owner(n));
  v := public.save_import(p_generation, p_job, v_comparison, false, p_suggestions);
  perform pg_temp.act_as('none', null);
  return v;
end $$;
create function pg_temp.save_error(n integer, p_job jsonb, p_suggestions jsonb) returns text language sql volatile as $$
  select pg_temp.try(n, format('select public.save_import(1, %L::jsonb, repeat(''0'', 64), false, %L::jsonb) ->> ''status''', p_job, p_suggestions))
$$;
create function pg_temp.cancel(n integer, p_batch text) returns text language sql volatile as $$
  select pg_temp.try(n, format('select public.cancel_batch(1, %1$L, public.preview_cancel(%1$L, null) ->> ''comparison'') ->> ''status''', pg_temp.id(p_batch)))
$$;
create function pg_temp.entry(p_batch text, p_row integer) returns uuid language sql volatile as
$$ select entry_id from public.evidence where batch_id = pg_temp.id(p_batch) and row_no = p_row $$;
-- 화면이 보는 값. "유효 유형/유형 출처/카테고리/카테고리 출처/메모"
create function pg_temp.seen(n integer, p_batch text, p_row integer) returns text language sql volatile as $$
  select pg_temp.try(n, format($q$select concat_ws('/', e.kind, coalesce(e.kind_source, '-'), coalesce(c.code, '-'), coalesce(e.category_source, '-'), coalesce(e.note, '-'))
    from public.effective_entries e left join public.categories c on c.owner_id = e.owner_id and c.id = e.category_id where e.entry_id = %L$q$, pg_temp.entry(p_batch, p_row)))
$$;
create function pg_temp.totals(n integer) returns text language sql volatile as
$$ select pg_temp.try(n, $q$select concat_ws(' ', spend_krw, outflow_krw) from public.spending_totals$q$) $$;
create function pg_temp.set_category(n integer, p_ids uuid[], p_category uuid, p_remember boolean default false, p_generation integer default 1) returns text
language sql volatile as $$
  select pg_temp.try(n, format('select public.set_entries_category(%L, %L::uuid[], %L, %L)', p_generation, p_ids, p_category, p_remember))
$$;
create function pg_temp.set_kind(n integer, p_ids uuid[], p_kind text, p_remember boolean default false) returns text
language sql volatile as $$
  select pg_temp.try(n, format('select public.set_entries_kind(1, %L::uuid[], %L, %L)', p_ids, p_kind, p_remember))
$$;
-- 기억. "거래처=값"을 이어 적는다.
create function pg_temp.memory(n integer) returns text language sql volatile as $$
  select coalesce(string_agg(r.merchant || '=' || coalesce(c.code, r.kind::text), ' ' order by r.merchant collate "C", r.instrument_id nulls first), '')
  from public.merchant_rules r left join public.categories c on c.owner_id = r.owner_id and c.id = r.category_id
  where r.owner_id = pg_temp.owner(n)
$$;
create function pg_temp.rule(n integer, p_merchant text, p_kind boolean default false) returns uuid language sql volatile as
$$ select id from public.merchant_rules where owner_id = pg_temp.owner(n) and merchant = p_merchant and (kind is not null) = p_kind $$;
-- 이 시험 사용자들의 자료 지문
create function pg_temp.fingerprint() returns text language sql volatile as $$
  select md5(string_agg(x, '|' order by x)) from (
    select owner_id, t::text as x from public.entries t
    union all select owner_id, t::text from public.evidence t
    union all select owner_id, t::text from public.batches t
    union all select owner_id, t::text from public.import_jobs t
    union all select owner_id, t::text from public.merchant_rules t
  ) s where owner_id::text like 'a0000000-0000-4000-8000-0000000e%'
$$;

-- 1. 거래처 키. src/domain/classification.ts의 merchantKey와 같다(전체 비교는 tests/api/merchant-memory.test.ts).
select is(
  (select array_agg(private.merchant_key(m) order by o) from unnest(array[E'  Cafe\u3000 \t가상  1호점 ', normalize('카페', nfd), 'É', '', E'\u3000', '카카오 페이', '(주)카카오페이', '네이버페이 가상상점'])
    with ordinality t (m, o)),
  array['cafe 가상 1호점', '카페', 'É', null, null, null, null, '네이버페이 가상상점'],
  '거래처 키는 유니코드·공백·영문 대소문자만 맞추고, 빈 적요와 간편결제명뿐이면 없다'
);

-- 2. 기억 저장과 교체
select pg_temp.save(1, pg_temp.job('first', pg_temp.file(1, 'first', 'bank', array['Cafe A:1000', ' cafe  a :2000', '적금:4000', ':8000', '토스:16000', '미지정:32000']),
  pg_temp.file(1, 'first-card', 'card', array['가상카드상점:64000'])), null);
select pg_temp.save(2, pg_temp.job('theirs', pg_temp.file(2, 'theirs', 'bank', array['Cafe A:1000'])), null);
select set_config('test.empty', pg_temp.digest(1), true);

select is(pg_temp.set_category(1, array[pg_temp.entry('first', 1)], pg_temp.category(1, 'food.cafe')) || ' [' || pg_temp.memory(1) || ']', '1 []',
  '기억을 선택하지 않으면 기억이 생기지 않는다');
select is(pg_temp.seen(1, 'first', 1), 'purchase/user/food.cafe/user/-', '카테고리 직접 지정은 용도 미확인 출금을 소비로 확정하고 유형 기억은 만들지 않는다');
select is(pg_temp.set_category(1, array[pg_temp.entry('first', 1), pg_temp.entry('first', 2)], pg_temp.category(1, 'food'), true) || ' ' || pg_temp.memory(1),
  '2 cafe a=food', '같은 거래처 두 건을 기억해도 키마다 한 번만 저장한다');
select is(pg_temp.set_kind(1, array[pg_temp.entry('first', 3)], 'own_transfer', true) || ' ' || pg_temp.memory(1), '1 cafe a=food 적금=own_transfer',
  '유형 기억은 카테고리 기억과 따로 저장한다');
select is(pg_temp.set_category(1, array[pg_temp.entry('first', 1)], pg_temp.category(1, 'food.cafe')) || ' ' || pg_temp.memory(1), '1 cafe a=food 적금=own_transfer',
  '이번 거래만 바꾸면 기존 기억을 유지한다');
select is(pg_temp.set_category(1, array[pg_temp.entry('first', 1)], pg_temp.category(1, 'food.cafe'), true) || ' ' || pg_temp.memory(1), '1 cafe a=food.cafe 적금=own_transfer',
  '명시하면 같은 키의 기억을 교체한다');
select is(pg_temp.seen(1, 'first', 2), 'purchase/user/food/user/-', '기억을 교체해도 과거 활성 거래는 그대로다');

-- 3. 기억의 거절. 부적격 행이 섞이면 분류까지 전체 무변경이다.
select set_config('test.before', pg_temp.fingerprint(), true);
select is(
  array[pg_temp.set_category(1, array[pg_temp.entry('first', 6), pg_temp.entry('first', 4)], pg_temp.category(1, 'food'), true),
    pg_temp.set_category(1, array[pg_temp.entry('first', 6), pg_temp.entry('first', 5)], pg_temp.category(1, 'food'), true),
    pg_temp.set_kind(1, array[pg_temp.entry('first', 6), pg_temp.entry('first', 4)], 'purchase', true)],
  array['MF005', 'MF005', 'MF005'], '빈 적요나 간편결제명뿐인 거래가 섞이면 기억을 거절한다'
);
select is(pg_temp.set_category(1, array[pg_temp.entry('first', 6)], pg_temp.category(1, 'other'), true), 'MF005', '기타는 기억할 수 없다');
select is(array[pg_temp.set_category(1, array[pg_temp.entry('first', 6)], null, true), pg_temp.set_kind(1, array[pg_temp.entry('first', 6)], null, true)],
  array['MF001', 'MF001'], '해제는 기억할 수 없다');
select is(pg_temp.set_kind(1, array[pg_temp.entry('first', 6), pg_temp.entry('first-card', 1)], 'purchase', true), 'MF005', '카드 거래가 섞이면 유형 기억을 거절한다');
select is(array[pg_temp.set_category(1, array[pg_temp.entry('first', 6), pg_temp.entry('theirs', 1)], pg_temp.category(1, 'food'), true),
    pg_temp.set_category(1, array[pg_temp.entry('first', 6)], pg_temp.category(2, 'food'), true),
    pg_temp.set_category(1, array[pg_temp.entry('first', 6)], pg_temp.category(1, 'food'), true, 2)],
  array['MF004', '23503', 'MF003'], '남의 거래, 남의 카테고리, 잘못된 세대는 기억과 함께 거절한다');
select is(pg_temp.fingerprint(), current_setting('test.before'), '거절된 요청은 거래와 기억을 하나도 바꾸지 않는다');
select is(pg_temp.set_category(1, array[pg_temp.entry('first', 4)], pg_temp.category(1, 'other')) || ' ' || pg_temp.seen(1, 'first', 4), '1 purchase/user/other/user/-',
  '기억하지 않으면 빈 적요에 기타를 직접 지정할 수 있다');

-- 4. 격리와 권한
select is(pg_temp.try(2, $$select public.merchant_memory() ->> 'rules'$$), '[]', '다른 사용자의 기억은 조회되지 않는다');
select is(pg_temp.try(2, $$select count(*)::text from public.merchant_rules$$), '0', 'RLS: 표에서도 다른 사용자의 기억은 보이지 않는다');
select is(pg_temp.try(2, format('select public.forget_rule(1, %L)::text', pg_temp.rule(1, 'cafe a'))), 'MF004', '다른 사용자의 기억은 해제할 수 없다');
select is(
  array[pg_temp.try(1, 'delete from public.merchant_rules'), pg_temp.try(1, $$update public.merchant_rules set merchant = 'x'$$),
    pg_temp.try(1, 'insert into public.merchant_rules (owner_id) values (null)'), pg_temp.try(1, 'select public.merchant_memory()::text', 'anon'),
    pg_temp.try(1, $$select public.forget_rule(1, null)::text$$, 'anon'), pg_temp.try(1, $$update public.entries set auto_kind = 'purchase'$$)],
  array_fill('42501'::text, array[6]), '기억과 자동 유형은 직접 쓸 수 없고 익명은 부를 수 없다'
);
select is(pg_temp.try(3, $$select public.forget_rule(1, gen_random_uuid())::text$$), 'MF006', '원장이 없으면 해제할 수 없다');

-- 5. 가져오기에 적용. 배치 next: 1 기억 카테고리, 2 기억 유형, 3 기본 규칙, 4 근거 없음 / 배치 other: 다른 계좌의 같은 적요
create function pg_temp.next_job(p_name text) returns jsonb language sql stable as $$
  select pg_temp.job(p_name, pg_temp.file(1, p_name, 'bank', array['적금:100', 'CAFE a:200', '가상약국:400', '처음 보는 곳:800'], '2027-01-02'),
    pg_temp.file(1, p_name || '-2', 'bank2', array['적금:1600']))
$$;
create function pg_temp.next_rows(p_name text) returns jsonb language sql stable as $$
  select jsonb_build_array(
    jsonb_build_object('b', p_name, 'rowNo', 1, 'kind', 'own_transfer', 'kindSource', 'memory'),
    jsonb_build_object('b', p_name, 'rowNo', 2, 'categoryId', pg_temp.category(1, 'food.cafe'), 'categorySource', 'memory'),
    jsonb_build_object('b', p_name, 'rowNo', 3, 'categoryId', pg_temp.category(1, 'health.pharmacy'), 'categorySource', 'rule'))
$$;
select set_config('test.digest', pg_temp.digest(1), true);
select set_config('test.before', pg_temp.fingerprint(), true);
create function pg_temp.reject(p_row jsonb) returns text language sql volatile as $$
  select pg_temp.save_error(1, pg_temp.next_job('next'), pg_temp.suggest(current_setting('test.digest'), jsonb_build_array(p_row)))
$$;
select is(
  array[
    pg_temp.reject(jsonb_build_object('b', 'next', 'rowNo', 1, 'kind', 'purchase', 'kindSource', 'memory')),
    pg_temp.reject(jsonb_build_object('b', 'next-2', 'rowNo', 1, 'kind', 'own_transfer', 'kindSource', 'memory')),
    pg_temp.reject(jsonb_build_object('b', 'next', 'rowNo', 1, 'kind', 'own_transfer', 'kindSource', 'rule')),
    pg_temp.reject(jsonb_build_object('b', 'next', 'rowNo', 4, 'categoryId', pg_temp.category(1, 'food.cafe'), 'categorySource', 'memory')),
    pg_temp.reject(jsonb_build_object('b', 'next', 'rowNo', 2, 'categoryId', pg_temp.category(1, 'food'), 'categorySource', 'rule')),
    pg_temp.reject(jsonb_build_object('b', 'next', 'rowNo', 4, 'categoryId', pg_temp.category(1, 'other'), 'categorySource', 'rule')),
    pg_temp.reject(jsonb_build_object('b', 'next', 'rowNo', 4, 'categoryId', pg_temp.category(2, 'food'), 'categorySource', 'rule')),
    pg_temp.reject(jsonb_build_object('b', 'next', 'rowNo', 9, 'categoryId', pg_temp.category(1, 'food'), 'categorySource', 'rule'))],
  array_fill('MF005'::text, array[8]),
  '기억과 다른 값, 다른 계좌, 기본 규칙의 유형, 없는 기억, 기억보다 앞선 규칙, 기타, 남의 카테고리, 없는 행의 제안을 거절한다'
);
select is(
  array[pg_temp.reject('{"b": "next", "rowNo": 1}'), pg_temp.reject('{"b": "next", "rowNo": 1, "kind": "purchase"}'),
    pg_temp.reject('{"b": "next", "rowNo": 1, "kind": "refund", "kindSource": "memory"}'), pg_temp.reject('{"b": "next", "rowNo": "1", "kind": "purchase", "kindSource": "memory"}'),
    pg_temp.reject('{"b": "next", "rowNo": 1, "kind": "purchase", "kindSource": "memory", "extra": 1}'),
    pg_temp.save_error(1, pg_temp.next_job('next'), '[]'), pg_temp.save_error(1, pg_temp.next_job('next'), '{"rows": []}'),
    pg_temp.save_error(1, pg_temp.next_job('next'), pg_temp.suggest(current_setting('test.digest'), pg_temp.next_rows('next') || pg_temp.next_rows('next')))],
  array_fill('MF001'::text, array[8]), '모양이 잘못됐거나 겹친 제안을 거절한다'
);
select is(pg_temp.save_error(1, pg_temp.next_job('next'), pg_temp.suggest(current_setting('test.empty'), '[]')), 'stale_rules',
  '제안을 계산한 뒤 기억이 바뀌었으면 stale_rules다');
select is(pg_temp.preview(1, pg_temp.next_job('next'), pg_temp.suggest(current_setting('test.empty'), '[]')), '{"status": "stale_rules"}'::jsonb,
  '미리보기도 같은 이유로 판정하지 않는다');
select is(pg_temp.fingerprint(), current_setting('test.before'), '거절과 stale_rules는 아무것도 바꾸지 않는다');

select set_config('test.totals', pg_temp.totals(1), true);
select is(
  (select jsonb_object_agg(r ->> 'rowNo', e #>> '{after,kind}') from jsonb_array_elements(p #> '{batches,0,rows}') r
    join jsonb_array_elements(p -> 'entries') e on e ->> 'entryRef' = r ->> 'entryRef'),
  '{"1": "own_transfer", "2": "unresolved", "3": "unresolved", "4": "unresolved"}'::jsonb,
  '미리보기는 적용될 유형을 보여 주고 자동 카테고리는 유형을 바꾸지 않는다'
) from pg_temp.preview(1, pg_temp.next_job('next'), pg_temp.suggest(current_setting('test.digest'), pg_temp.next_rows('next'))) p;
select is(
  pg_temp.preview(1, pg_temp.next_job('next'), pg_temp.suggest(current_setting('test.digest'), pg_temp.next_rows('next'))) ->> 'comparison',
  pg_temp.preview(1, pg_temp.next_job('next'), pg_temp.suggest(current_setting('test.digest'), jsonb_build_array(pg_temp.next_rows('next') -> 0))) ->> 'comparison',
  '카테고리 제안만 다르면 비교값이 같다'
);
select is(
  pg_temp.save(1, pg_temp.next_job('next'), pg_temp.suggest(current_setting('test.digest'), pg_temp.next_rows('next')),
    pg_temp.preview(1, pg_temp.next_job('next'), pg_temp.suggest(current_setting('test.digest'), '[]')) ->> 'comparison') ->> 'status',
  'needs_review', '적용할 유형이 비교와 달라지면 저장하지 않고 needs_review다'
);
select is(pg_temp.fingerprint(), current_setting('test.before'), 'needs_review는 아무것도 바꾸지 않는다');
select set_config('test.saved', pg_temp.save(1, pg_temp.next_job('next'), pg_temp.suggest(current_setting('test.digest'), pg_temp.next_rows('next')))::text, true);
select is(
  array[current_setting('test.saved')::jsonb ->> 'status', current_setting('test.saved')::jsonb #>> '{total,unresolvedEntries}',
    pg_temp.seen(1, 'next', 1), pg_temp.seen(1, 'next', 2), pg_temp.seen(1, 'next', 3), pg_temp.seen(1, 'next', 4), pg_temp.seen(1, 'next-2', 1)],
  array['saved', '4', 'own_transfer/memory/-/-/-', 'unresolved/-/food.cafe/memory/-', 'unresolved/-/health.pharmacy/rule/-', 'unresolved/-/-/-/-', 'unresolved/-/-/-/-'],
  '새 거래에 제안한 값과 출처가 저장되고, 다른 계좌와 근거 없는 행은 그대로다'
);
select is((select array_agg(distinct kind::text) from public.evidence where batch_id = pg_temp.id('next')), array['unresolved'], '원본 유형은 바뀌지 않는다');

-- 6. 재전송과 겹치는 파일
select is(pg_temp.try(1, format('select public.forget_rule(1, %L)::text', pg_temp.rule(1, '적금', true))) || ' ' || pg_temp.memory(1), 'null cafe a=food.cafe', '유형 기억만 해제한다');
select is(pg_temp.seen(1, 'next', 1), 'own_transfer/memory/-/-/-', '기억을 해제해도 거래의 값은 그대로다');
select is(pg_temp.save(1, pg_temp.next_job('next'), pg_temp.suggest('x', '[]'), repeat('0', 64)) - 'status', current_setting('test.saved')::jsonb - 'status',
  '기억이 바뀐 뒤 같은 작업을 다시 보내면 제안을 보지 않고 최초 결과를 돌려준다');
select pg_temp.set_category(1, array[pg_temp.entry('next', 4)], pg_temp.category(1, 'shopping'), true);
select is(
  pg_temp.save(1, pg_temp.job('overlap', pg_temp.file(1, 'overlap', 'bank', array['적금:100', 'CAFE a:200', '가상약국:400', '처음 보는 곳:800'], '2027-01-03')),
    pg_temp.suggest(pg_temp.digest(1), jsonb_build_array(jsonb_build_object('b', 'overlap', 'rowNo', 4, 'categoryId', pg_temp.category(1, 'shopping'), 'categorySource', 'memory')))) #>> '{total,existingRows}'
    || ' ' || pg_temp.seen(1, 'next', 1) || ' ' || pg_temp.seen(1, 'next', 3) || ' ' || pg_temp.seen(1, 'next', 4),
  '4 own_transfer/memory/-/-/- unresolved/-/health.pharmacy/rule/- purchase/user/shopping/user/-',
  '겹치는 파일은 활성 거래의 분류를 바꾸지 않는다');

-- 7. 해제와 직접 확정
select is(pg_temp.set_kind(1, array[pg_temp.entry('next', 1)], 'own_transfer') || ' ' || pg_temp.seen(1, 'next', 1), '1 own_transfer/user/-/-/-', '자동 유형과 같은 값을 직접 지정하면 출처가 바뀐다');
select is(pg_temp.set_category(1, array[pg_temp.entry('next', 3)], pg_temp.category(1, 'health.pharmacy')) || ' ' || pg_temp.seen(1, 'next', 3), '1 purchase/user/health.pharmacy/user/-',
  '자동 카테고리와 같은 값을 직접 지정하면 출처가 바뀌고 소비로 확정된다');
select is(pg_temp.set_kind(1, array[pg_temp.entry('next', 3)], null) || ' ' || pg_temp.seen(1, 'next', 3), '1 unresolved/-/health.pharmacy/user/-', '유형 해제는 카테고리를 유지한다');
select is(pg_temp.set_category(1, array[pg_temp.entry('next', 2)], null) || ' ' || pg_temp.seen(1, 'next', 2), '1 unresolved/-/-/-/-', '자동 카테고리를 직접 해제한다');

-- 8. 취소 후 되찾기. 지금 기억: cafe a=food.cafe, 처음 보는 곳=shopping. 적금 유형 기억을 다시 만든다.
select pg_temp.set_kind(1, array[pg_temp.entry('first', 3)], 'card_payment', true);
update public.entries set note = '남긴 메모' where id = pg_temp.entry('next', 2);
select is(pg_temp.cancel(1, 'overlap') || ' ' || pg_temp.cancel(1, 'next') || ' ' || pg_temp.cancel(1, 'next-2'), 'cancelled cancelled cancelled', '가져온 파일을 취소한다');
select is(pg_temp.memory(1), 'cafe a=food.cafe 적금=card_payment 처음 보는 곳=shopping', '거래를 취소해도 기억은 남는다');
create function pg_temp.again_rows() returns jsonb language sql stable as $$
  select jsonb_build_array(
    jsonb_build_object('b', 'again', 'rowNo', 1, 'kind', 'card_payment', 'kindSource', 'memory'),
    jsonb_build_object('b', 'again', 'rowNo', 2, 'categoryId', pg_temp.category(1, 'food.cafe'), 'categorySource', 'memory'),
    jsonb_build_object('b', 'again', 'rowNo', 3, 'categoryId', pg_temp.category(1, 'health.pharmacy'), 'categorySource', 'rule'),
    jsonb_build_object('b', 'again', 'rowNo', 4, 'categoryId', pg_temp.category(1, 'shopping'), 'categorySource', 'memory'))
$$;
select is(pg_temp.save(1, pg_temp.next_job('again'), pg_temp.suggest(pg_temp.digest(1), pg_temp.again_rows())) #>> '{total,reusedEntries}', '5', '취소한 거래를 모두 되찾는다');
select is(
  array[pg_temp.seen(1, 'again', 1), pg_temp.seen(1, 'again', 2), pg_temp.seen(1, 'again', 3), pg_temp.seen(1, 'again', 4)],
  array['own_transfer/user/-/-/-', 'unresolved/-/-/-/남긴 메모', 'unresolved/-/health.pharmacy/user/-', 'purchase/user/shopping/user/-'],
  '되찾은 거래의 직접 지정, 직접 해제와 메모는 기억보다 먼저다'
);
-- 자동으로 정해진 값만 있던 거래는 최신 기억으로 다시 정한다.
select pg_temp.set_kind(1, array[pg_temp.entry('first', 3)], 'purchase', true);
select pg_temp.save(1, pg_temp.job('auto', pg_temp.file(1, 'auto', 'bank2', array['Cafe A:3', '적금:5'])),
  pg_temp.suggest(pg_temp.digest(1), jsonb_build_array(jsonb_build_object('b', 'auto', 'rowNo', 1, 'categoryId', pg_temp.category(1, 'food.cafe'), 'categorySource', 'memory'))));
select pg_temp.set_kind(1, array[pg_temp.entry('auto', 2)], 'purchase', true), pg_temp.set_kind(1, array[pg_temp.entry('auto', 1)], 'own_transfer', true);
select pg_temp.set_category(1, array[pg_temp.entry('first', 1)], pg_temp.category(1, 'food.bakery'), true);
select pg_temp.cancel(1, 'auto');
select pg_temp.save(1, pg_temp.job('auto2', pg_temp.file(1, 'auto2', 'bank2', array['Cafe A:3', '적금:5'])),
  pg_temp.suggest(pg_temp.digest(1), jsonb_build_array(jsonb_build_object('b', 'auto2', 'rowNo', 1, 'categoryId', pg_temp.category(1, 'food.bakery'), 'categorySource', 'memory'))));
select is(pg_temp.seen(1, 'auto2', 1), 'own_transfer/user/food.bakery/memory/-', '되찾은 거래의 자동 카테고리는 최신 기억으로, 직접 지정한 유형은 그대로다');

-- 9. 취소 영향과 PRD 4장 30,000원 사례. 사용자 2가 카드·은행 합계를 새로 만든다.
select pg_temp.set_kind(2, array[pg_temp.entry('theirs', 1)], 'purchase', true);
select pg_temp.save(2, pg_temp.job('auto-b', pg_temp.file(2, 'auto-b', 'bank', array['Cafe A:30000'])),
  pg_temp.suggest(pg_temp.digest(2), '[{"b": "auto-b", "rowNo": 1, "kind": "purchase", "kindSource": "memory"}]'));
select is(pg_temp.totals(2), '31000 31000', '일치하는 소비 유형 기억은 소비에 더한다');
select is(
  pg_temp.try(2, format($$select concat_ws(' ', p #>> '{totals,before,spendingKrw}', p #>> '{totals,after,spendingKrw}', p #>> '{removed,0,kind}') from public.preview_cancel(%L, null) p$$, pg_temp.id('auto-b'))),
  '31000 1000 purchase', '취소 영향도 자동 유형을 반영한다'
);

-- 10. 구조
select is(
  (select string_agg(format('%s.%s %s %s', p.pronamespace::regnamespace, p.proname, p.prosecdef, p.pronargs), ' | ' order by p.proname, p.pronamespace::regnamespace::text)
    from pg_proc p where p.proname in ('set_entries_category', 'set_entries_kind', 'forget_rule', 'preview_import', 'save_import')),
  'private.forget_rule t 2 | public.forget_rule f 2 | public.preview_import f 2 | private.save_import t 5 | public.save_import f 5 | private.set_entries_category t 4 | public.set_entries_category f 4 | private.set_entries_kind t 4 | public.set_entries_kind f 4',
  '이전 시그니처가 남지 않았다'
);

select * from finish();
rollback;
