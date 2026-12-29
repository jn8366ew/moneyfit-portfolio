-- 데이터 초기화(구현 순서 10-A): preview_reset, reset_ledger
--   · 범위별 건수와 유지 항목, 본인 자료만 삭제, 확인 문구와 비교값, 완료 기록, 세대 증가, 중간 실패의 전체 되돌리기
begin;
select plan(45);

-- 1은 A, 2는 B, 3은 원장 없이 로그인만 한 사용자다.
create function pg_temp.owner(n integer) returns uuid language sql immutable as
$$ select ('a0000000-0000-4000-8000-0000000f' || lpad(n::text, 4, '0'))::uuid $$;
create function pg_temp.id(p_name text) returns uuid language sql immutable as
$$ select md5('ledger-reset-test:' || p_name)::uuid $$;
create function pg_temp.act_as(p_role text, p_sub uuid) returns void
language plpgsql as $$
begin
  perform set_config('role', p_role, true);
  perform set_config('request.jwt.claims',
    case when p_sub is null then '' else json_build_object('sub', p_sub, 'role', p_role)::text end, true);
end $$;
grant execute on function pg_temp.act_as(text, uuid) to public;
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

insert into auth.users (id) select pg_temp.owner(n) from generate_series(1, 3) n;
insert into public.ledgers (owner_id) select pg_temp.owner(n) from generate_series(1, 2) n;

-- 두 사용자에게 같은 모양의 자료를 넣는다. ID도 같아 소유자 조건이 빠지면 바로 드러난다.
-- 거래 3건: 두 파일이 공유하는 shared, 메모와 직접 분류가 있는 own, 취소한 파일에만 있는 cancelled(유형 직접 지정)
create function pg_temp.seed(n integer) returns void language sql as $$
  insert into public.instruments (owner_id, id, institution, alias, request_id, request_digest) values
    (pg_temp.owner(n), pg_temp.id('card'), 'hyundai_card', '가상 카드', pg_temp.id('card'), 'x'),
    (pg_temp.owner(n), pg_temp.id('bank'), 'hana_bank', '가상 계좌', pg_temp.id('bank'), 'x');
  insert into public.instrument_periods (owner_id, instrument_id, starts_on) values (pg_temp.owner(n), pg_temp.id('bank'), '2026-01-01');
  insert into public.categories (owner_id, id, parent_id, code, name)
    select c.owner_id, pg_temp.id('mine'), c.id, 'custom.mine', '가상 세부' from public.categories c
    where c.owner_id = pg_temp.owner(n) and c.code = 'food';
  insert into public.merchant_rules (owner_id, id, merchant, instrument_id, category_id, kind) values
    (pg_temp.owner(n), pg_temp.id('rule-category'), '가상상점', null, pg_temp.id('mine'), null),
    (pg_temp.owner(n), pg_temp.id('rule-kind'), '가상상점', pg_temp.id('bank'), null, 'own_transfer');
  insert into public.import_jobs (owner_id, id, request_digest, result) values
    (pg_temp.owner(n), pg_temp.id('job1'), '\x01', '{}'), (pg_temp.owner(n), pg_temp.id('job2'), '\x02', '{}');
  insert into public.batches (owner_id, id, source, job_id, instrument_id, content_digest, active) values
    (pg_temp.owner(n), pg_temp.id('file1'), 'file', pg_temp.id('job1'), pg_temp.id('card'), '\x01', true),
    (pg_temp.owner(n), pg_temp.id('file2'), 'file', pg_temp.id('job1'), pg_temp.id('bank'), '\x02', true),
    (pg_temp.owner(n), pg_temp.id('file3'), 'file', pg_temp.id('job2'), pg_temp.id('bank'), '\x03', false);
  insert into public.entries (owner_id, id, kind_override, category_id, category_source, note) values
    (pg_temp.owner(n), pg_temp.id('shared'), null, null, null, null),
    (pg_temp.owner(n), pg_temp.id('own'), null, pg_temp.id('mine'), 'user', '가상 메모'),
    (pg_temp.owner(n), pg_temp.id('cancelled'), 'purchase', pg_temp.id('mine'), 'memory', null);
  insert into public.evidence (owner_id, batch_id, row_no, entry_id, day, merchant, kind, status, amount_krw, occurrence) values
    (pg_temp.owner(n), pg_temp.id('file1'), 1, pg_temp.id('shared'), '2026-12-01', '가상상점', 'purchase', 'confirmed', 1000, 1),
    (pg_temp.owner(n), pg_temp.id('file2'), 1, pg_temp.id('shared'), '2026-12-01', '가상상점', 'purchase', 'confirmed', 1000, 1),
    (pg_temp.owner(n), pg_temp.id('file2'), 2, pg_temp.id('own'), '2026-12-02', '가상상점', 'purchase', 'confirmed', 2000, 1),
    (pg_temp.owner(n), pg_temp.id('file3'), 1, pg_temp.id('cancelled'), '2026-12-03', '가상상점', 'unresolved', 'confirmed', 3000, 1);
$$;
select pg_temp.seed(1), pg_temp.seed(2);

-- 표별 행 수. 순서: 거래 근거 배치 작업 / 수단 기간 세부 기억 / 기본 카테고리 원장 세대
create function pg_temp.rows_of(n integer) returns text language sql volatile as $$
  select concat_ws(' ',
    (select count(*) from public.entries where owner_id = pg_temp.owner(n)),
    (select count(*) from public.evidence where owner_id = pg_temp.owner(n)),
    (select count(*) from public.batches where owner_id = pg_temp.owner(n)),
    (select count(*) from public.import_jobs where owner_id = pg_temp.owner(n)), '/',
    (select count(*) from public.instruments where owner_id = pg_temp.owner(n)),
    (select count(*) from public.instrument_periods where owner_id = pg_temp.owner(n)),
    (select count(*) from public.categories where owner_id = pg_temp.owner(n) and not is_default),
    (select count(*) from public.merchant_rules where owner_id = pg_temp.owner(n)), '/',
    (select count(*) from public.categories where owner_id = pg_temp.owner(n) and is_default),
    (select generation from public.ledgers where owner_id = pg_temp.owner(n)))
$$;
create function pg_temp.preview(n integer, p_scope text) returns jsonb language sql volatile as
$$ select pg_temp.try(n, format('select public.preview_reset() -> %L', p_scope))::jsonb $$;
create function pg_temp.reset(n integer, p_scope text, p_comparison text, p_generation integer default 1, p_phrase text default '초기화',
  p_request uuid default pg_temp.id('request')) returns text
language sql volatile as $$
  select pg_temp.try(n, format('select public.reset_ledger(%L, %L, %L, %L, %L)', p_generation, p_scope, p_phrase, p_comparison, p_request))
$$;
create function pg_temp.comparison(n integer, p_scope text) returns text language sql volatile as
$$ select pg_temp.preview(n, p_scope) ->> 'comparison' $$;

-- 미리보기
select is(pg_temp.preview(1, 'entries') - 'comparison',
  '{"scope": "entries", "generation": 1,
    "deleted": {"entries": 3, "evidence": 4, "files": 3, "jobs": 2, "classified": 2, "notes": 1},
    "kept": {"instruments": 2, "periods": 1, "categories": 1, "categoryRules": 1, "kindRules": 1, "defaultCategories": 51}}'::jsonb,
  '거래 내역 초기화는 취소한 파일까지 세고, 공유 거래는 한 건으로 세며, 남는 설정을 함께 알려 준다');
select is(pg_temp.preview(1, 'all') - 'comparison',
  '{"scope": "all", "generation": 1,
    "deleted": {"entries": 3, "evidence": 4, "files": 3, "jobs": 2, "classified": 2, "notes": 1,
      "instruments": 2, "periods": 1, "categories": 1, "categoryRules": 1, "kindRules": 1},
    "kept": {"defaultCategories": 51}}'::jsonb,
  '전체 초기화는 등록 수단, 사용 기간, 세부 항목과 두 종류의 기억도 지운다');
select is(pg_temp.rows_of(1), '3 4 3 2 / 2 1 1 2 / 51 1', '미리보기는 아무것도 바꾸지 않는다');
select isnt(pg_temp.comparison(1, 'entries'), pg_temp.comparison(1, 'all'), '비교값은 범위에 묶인다');
select isnt(pg_temp.comparison(1, 'entries'), pg_temp.comparison(2, 'entries'), '건수와 ID가 같아도 비교값은 사용자에 묶인다');
select is(pg_temp.try(1, $$select private.reset_review('files')$$), 'MF001', '없는 범위의 미리보기를 거절한다');
select is(pg_temp.try(1, $$select private.reset_review(null)$$), 'MF001', '범위 없는 미리보기를 거절한다');
select is(pg_temp.try(3, $$select public.preview_reset()$$), 'MF006', '승인되지 않은 사용자는 미리볼 수 없다');

-- 권한
select is(pg_temp.try(1, $$select public.preview_reset()$$, 'anon'), '42501', '비로그인은 미리볼 수 없다');
select is(pg_temp.try(1, $$select public.reset_ledger(1, 'all', '초기화', repeat('0', 64), gen_random_uuid())$$, 'anon'), '42501', '비로그인은 초기화할 수 없다');
select is(pg_temp.reset(3, 'all', repeat('0', 64)), 'MF006', '승인되지 않은 사용자는 초기화할 수 없다');
select is(
  (select string_agg(t || ':' || pg_temp.try(1, format('delete from public.%I', t)), ' ' order by t)
   from unnest(array['batches', 'categories', 'entries', 'evidence', 'import_jobs', 'instrument_periods', 'instruments', 'ledgers', 'merchant_rules']) t),
  'batches:42501 categories:42501 entries:42501 evidence:42501 import_jobs:42501 instrument_periods:42501 instruments:42501 ledgers:42501 merchant_rules:42501',
  '로그인 사용자는 어떤 표도 직접 지울 수 없다');
select is(pg_temp.try(1, $$select private.reset_review('all', gen_random_uuid())$$), '42883', '소유자를 인자로 받는 초기화 함수는 없다');
select is(
  (select string_agg(concat_ws(' ', p.pronamespace::regnamespace, p.proname, p.prosecdef, pg_get_userbyid(p.proowner) = 'ledger_writer'), ' | '
    order by p.pronamespace::regnamespace::text, p.proname) from pg_proc p where p.proname in ('reset_ledger', 'preview_reset')),
  'private reset_ledger t t | public preview_reset f f | public reset_ledger f f',
  '삭제는 ledger_writer 소유 비공개 함수만 하고 공개 함수는 호출자 권한으로 실행된다');

-- 확인 실패는 무변경
select is(
  (select string_agg(pg_temp.reset(1, 'entries', pg_temp.comparison(1, 'entries'), 1, p), ' ') from unnest(array['', '초기화 ', ' 초기화', '초기', 'reset', null]) p),
  'MF001 MF001 MF001 MF001 MF001 MF001', '확인 문구가 정확히 일치하지 않으면 거절한다');
select is(pg_temp.reset(1, 'files', pg_temp.comparison(1, 'entries')), 'MF001', '없는 범위의 초기화를 거절한다');
select is(pg_temp.reset(1, 'entries', 'x') || ' ' || pg_temp.reset(1, 'entries', null), 'MF001 MF001', '비교값이 없거나 형식이 틀리면 거절한다');
select is(pg_temp.reset(1, 'entries', pg_temp.comparison(1, 'entries'), 1, '초기화', null), 'MF001', '요청 ID가 없으면 거절한다');
select is(pg_temp.reset(1, 'entries', pg_temp.comparison(1, 'entries'), 2), 'MF003', '다른 세대의 요청을 거절한다');
select is((pg_temp.reset(1, 'all', pg_temp.comparison(1, 'entries')))::jsonb ->> 'status', 'needs_review', '다른 범위의 비교값으로는 지우지 않는다');
select is((pg_temp.reset(1, 'entries', pg_temp.comparison(2, 'entries')))::jsonb ->> 'status', 'needs_review', '다른 사용자의 비교값으로는 지우지 않는다');
select is(pg_temp.rows_of(1), '3 4 3 2 / 2 1 1 2 / 51 1', '거절된 초기화는 아무것도 바꾸지 않는다');

-- 미리본 뒤 대상이 바뀌면 다시 확인받는다. 건수는 그대로 두고 메모가 있는 거래만 바꾼다.
create temp table seen as select pg_temp.comparison(1, 'entries') as comparison;
update public.entries set note = case when id = pg_temp.id('shared') then '옮긴 메모' end where owner_id = pg_temp.owner(1);
create temp table review as select pg_temp.reset(1, 'entries', (select comparison from seen))::jsonb as result;
select is((select result ->> 'status' from review), 'needs_review', '건수가 같아도 대상이 달라지면 지우지 않는다');
select is((select result from review), jsonb_build_object('status', 'needs_review', 'previews', pg_temp.try(1, 'select public.preview_reset()')::jsonb),
  '그때 두 범위의 최신 미리보기와 새 비교값을 함께 돌려준다');
select is((select concat_ws(' ', reset_request_id, reset_scope) from public.ledgers where owner_id = pg_temp.owner(1)), '', '지우지 않은 요청은 완료로 남기지 않는다');

-- 행 수와 ID가 그대로여도 지워질 내용이 달라지면 비교값이 다르다. 하나씩 바꾸고 되돌린다.
create function pg_temp.changed(p_scope text, p_sql text) returns boolean language plpgsql as $$
declare
  v_before text := pg_temp.comparison(1, p_scope);
  v_after text;
begin
  begin
    execute replace(p_sql, '$1', quote_literal(pg_temp.owner(1)));
    v_after := pg_temp.comparison(1, p_scope);
    raise exception 'undo' using errcode = 'ZZ001';
  exception when sqlstate 'ZZ001' then null;
  end;
  return v_before <> v_after;
end $$;
select ok(pg_temp.changed('entries', $$update public.entries set note = note || '.' where owner_id = $1 and note is not null$$), '메모 내용이 바뀌면 비교값이 다르다');
select ok(pg_temp.changed('entries', $$update public.entries set kind_override = 'own_transfer' where owner_id = $1 and kind_override is not null$$), '직접 지정한 유형이 바뀌면 비교값이 다르다');
select ok(pg_temp.changed('entries', $$update public.entries set auto_kind = (case auto_kind when 'own_transfer' then 'purchase' else 'own_transfer' end)::public.entry_kind where owner_id = $1 and kind_override is null and not kind_cleared$$), '자동 유형이 바뀌면 비교값이 다르다');
select ok(pg_temp.changed('entries', $$update public.entries set is_fixed = true where owner_id = $1$$)
  and pg_temp.changed('entries', $$update public.entries set hold_state = 'open', hold_reason = 'x' where owner_id = $1$$), '거래의 나머지 사용자 판단이 바뀌어도 비교값이 다르다');
select ok(pg_temp.changed('entries', $$update public.batches set active = not active where owner_id = $1$$), '파일의 취소 여부가 바뀌면 비교값이 다르다');
select is(
  (select string_agg(concat_ws(' ', name, pg_temp.changed('all', q), pg_temp.changed('entries', q)), ' | ' order by name) from (values
    ('category', $$update public.categories set name = name || '.' where owner_id = $1 and not is_default$$),
    ('instrument', $$update public.instruments set alias = alias || '.' where owner_id = $1$$),
    ('period', $$update public.instrument_periods set ends_on = '2027-01-01' where owner_id = $1$$),
    ('rule-category', $$update public.merchant_rules r set category_id = c.id from public.categories c where r.owner_id = $1 and r.kind is null and c.owner_id = $1 and c.code = 'food'$$),
    ('rule-kind', $$update public.merchant_rules set kind = 'card_payment' where owner_id = $1 and kind is not null$$)) v (name, q)),
  'category t f | instrument t f | period t f | rule-category t f | rule-kind t f',
  '설정의 내용은 설정을 지우는 전체 초기화의 비교값만 바꾼다');

-- 중간 실패. 세대가 최댓값이면 모든 삭제가 끝난 뒤 세대를 올리다 실패한다.
-- 공용 표에 트리거를 달지 않는다. 함께 도는 API 시험과 표 잠금이 엇갈려 교착된다.
update public.ledgers set generation = 2147483647 where owner_id = pg_temp.owner(1);
select is(pg_temp.reset(1, 'entries', pg_temp.comparison(1, 'entries'), 2147483647), '22003', '삭제 도중 실패하면 오류를 돌려준다');
select is(pg_temp.rows_of(1), '3 4 3 2 / 2 1 1 2 / 51 2147483647', '중간 실패는 앞선 삭제를 모두 되돌린다');
update public.ledgers set generation = 1 where owner_id = pg_temp.owner(1);

-- 거래 내역 초기화
create temp table confirmed as select pg_temp.comparison(1, 'entries') as comparison;
create temp table done as select pg_temp.reset(1, 'entries', (select comparison from confirmed))::jsonb as result;
select is((select result - 'comparison' from done),
  '{"status": "reset", "scope": "entries", "generation": 2,
    "deleted": {"entries": 3, "evidence": 4, "files": 3, "jobs": 2, "classified": 2, "notes": 1},
    "kept": {"instruments": 2, "periods": 1, "categories": 1, "categoryRules": 1, "kindRules": 1, "defaultCategories": 51}}'::jsonb,
  '초기화 결과는 지운 건수, 남은 항목과 새 세대다');
select is(
  (select concat_ws(' ', reset_request_id = pg_temp.id('request'), reset_scope) from public.ledgers where owner_id = pg_temp.owner(1))
    || (select concat_ws(' ', reset_request_id, reset_scope) from public.ledgers where owner_id = pg_temp.owner(2)),
  't entries', '지운 요청의 ID와 범위를 본인 원장에만 남긴다');
select is(pg_temp.try(1, $$update public.ledgers set reset_scope = 'all'$$), '42501', '로그인 사용자는 완료 기록을 고칠 수 없다');
select is(pg_temp.rows_of(1), '0 0 0 0 / 2 1 1 2 / 51 2', '거래 내역만 지우고 설정은 남기며 세대를 올린다');
select is(pg_temp.rows_of(2), '3 4 3 2 / 2 1 1 2 / 51 1', '다른 사용자의 자료와 세대는 그대로다');
select is(pg_temp.reset(1, 'entries', (select comparison from confirmed)), 'MF003', '같은 요청을 다시 보내면 두 번 지우지 않고 거절한다');

-- 초기화 전 세대의 쓰기는 새 원장에 반영되지 않는다.
select is(
  concat_ws(' ',
    pg_temp.try(1, format('select public.register_instrument(1, %L, ''hana_bank'', ''늦은 요청'')', pg_temp.id('late'))),
    pg_temp.try(1, format('select public.save_import(1, ''{}'', %L, false)', repeat('0', 64))),
    pg_temp.try(1, format('select public.cancel_batch(1, %L, %L)', pg_temp.id('file1'), repeat('0', 64))),
    pg_temp.try(1, format('select public.set_entries_category(1, array[%L]::uuid[], null)', pg_temp.id('own'))),
    pg_temp.try(1, format('select public.set_entries_kind(1, array[%L]::uuid[], null)', pg_temp.id('own'))),
    pg_temp.try(1, format('select public.forget_rule(1, %L)', pg_temp.id('rule-kind'))),
    pg_temp.try(1, format('with u as (update public.entries set note = ''늦은 메모'' where id = %L returning 1) select count(*) from u', pg_temp.id('own')))),
  'MF003 MF003 MF003 MF003 MF003 MF003 0', '초기화 전 화면의 등록, 저장, 취소, 수정, 기억 변경은 새 원장에 반영되지 않는다');
select is(pg_temp.rows_of(1), '0 0 0 0 / 2 1 1 2 / 51 2', '늦은 요청 뒤에도 원장은 그대로다');

-- 전체 초기화. 비교값에 설정도 들어가 있어 설정이 바뀌면 다시 확인한다.
create temp table all_seen as select pg_temp.comparison(2, 'all') as comparison;
update public.merchant_rules set id = pg_temp.id('rule-new') where owner_id = pg_temp.owner(2) and kind is not null;
select is((pg_temp.reset(2, 'all', (select comparison from all_seen)))::jsonb ->> 'status', 'needs_review', '전체 초기화는 기억이 바뀌어도 다시 확인받는다');
select is((pg_temp.reset(2, 'all', pg_temp.comparison(2, 'all')))::jsonb - 'comparison',
  '{"status": "reset", "scope": "all", "generation": 2,
    "deleted": {"entries": 3, "evidence": 4, "files": 3, "jobs": 2, "classified": 2, "notes": 1,
      "instruments": 2, "periods": 1, "categories": 1, "categoryRules": 1, "kindRules": 1},
    "kept": {"defaultCategories": 51}}'::jsonb, '전체 초기화도 지운 건수를 돌려준다');
select is(pg_temp.rows_of(2), '0 0 0 0 / 0 0 0 0 / 51 2', '전체 초기화는 기본 카테고리와 빈 원장만 남긴다');
select is(pg_temp.rows_of(1) || ' ' || (select count(*) from auth.users where id in (pg_temp.owner(1), pg_temp.owner(2))),
  '0 0 0 0 / 2 1 1 2 / 51 2 2', '전체 초기화도 다른 사용자의 설정과 로그인 계정을 지우지 않는다');

select * from finish();
rollback;
