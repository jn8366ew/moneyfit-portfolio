-- 원장 스키마: 기본 카테고리, 금액 제약, 소유자 복합 참조, 테이블 API 권한(A9)
begin;
select plan(74);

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

-- 관리자 역할이 사용자 JWT 없이 두 사용자의 원장을 발급한다.
insert into auth.users (id) values
  ('aaaaaaaa-0000-4000-8000-000000000003'),
  ('bbbbbbbb-0000-4000-8000-000000000003');
select is(nullif(current_setting('request.jwt.claims', true), ''), null, '준비 - 원장 발급에 사용자 JWT를 쓰지 않는다');
insert into public.ledgers (owner_id) values
  ('aaaaaaaa-0000-4000-8000-000000000003'),
  ('bbbbbbbb-0000-4000-8000-000000000003');

-- 카테고리
create temp table expected_categories (parent text, name text);
insert into expected_categories
select s.parent, s.name
from (values
  ('식비', '식당, 배달, 카페, 베이커리, 간식, 장보기·마트'),
  ('교통', '대중교통, 택시, 주유, 주차, 차량 관리'),
  ('주거', '월세, 관리비, 공과금'),
  ('통신', '휴대폰, 인터넷'),
  ('구독·디지털', 'AI 서비스, OTT, 소프트웨어, 기타 구독'),
  ('쇼핑', '의류, 생활용품, 전자기기, 뷰티'),
  ('의료·건강', '병원, 약국, 운동'),
  ('문화·여가', '영화·공연, 여행, 게임, 취미'),
  ('교육', '도서, 강의, 학원'),
  ('금융·세금', '보험, 세금, 수수료'),
  ('경조사', '경조사비, 선물'),
  ('기타', null)
) t (parent, subs)
cross join lateral (
  select null::text as parent, t.parent as name
  union all
  select t.parent, unnest(string_to_array(t.subs, ', '))
) s;

create function pg_temp.categories_of(p_owner_id uuid) returns table (parent text, name text)
language sql as $$
  select p.name, c.name
  from public.categories c
  left join public.categories p on p.owner_id = c.owner_id and p.id = c.parent_id
  where c.owner_id = p_owner_id
$$;

select is((select count(*) from expected_categories), 51::bigint, '준비 - PRD 5장 표는 대분류 12개와 세부 항목 39개다');
select bag_eq(
  $$select * from pg_temp.categories_of('aaaaaaaa-0000-4000-8000-000000000003')$$,
  'select * from expected_categories',
  '원장을 발급하면 사용자 A에게 대분류 12개와 PRD의 기본 세부 항목이 정확히 생긴다'
);
select bag_eq(
  $$select * from pg_temp.categories_of('bbbbbbbb-0000-4000-8000-000000000003')$$,
  'select * from expected_categories',
  '사용자 B에게도 같은 목록이 따로 생긴다'
);
select is(
  (select count(*) from public.categories c
   where c.owner_id = 'aaaaaaaa-0000-4000-8000-000000000003' and c.parent_id is null),
  12::bigint, '대분류는 12개다'
);
select is_empty(
  $$select 1 from public.categories c join public.categories p on p.owner_id = c.owner_id and p.id = c.parent_id
    where p.name = '기타'$$,
  '"기타"에는 기본 세부 항목이 없다'
);
select is_empty(
  $$select 1 from public.categories where owner_id in
      ('aaaaaaaa-0000-4000-8000-000000000003', 'bbbbbbbb-0000-4000-8000-000000000003')
    group by owner_id, code having count(*) > 1 or bool_or(not is_default)$$,
  '기본 카테고리는 모두 is_default이고 소유자 안에서 코드가 겹치지 않는다'
);
select is(
  (select count(distinct code) from public.categories
   where owner_id in ('aaaaaaaa-0000-4000-8000-000000000003', 'bbbbbbbb-0000-4000-8000-000000000003')),
  51::bigint, '두 소유자의 기본 카테고리는 같은 코드를 쓴다'
);

create function pg_temp.category(p_owner_id uuid, p_name text) returns uuid language sql as
$$ select id from public.categories where owner_id = p_owner_id and name = p_name $$;

select lives_ok(
  $$insert into public.categories (owner_id, parent_id, code, name)
    values ('aaaaaaaa-0000-4000-8000-000000000003',
      pg_temp.category('aaaaaaaa-0000-4000-8000-000000000003', '기타'), 'test.sub', '가상 세부')$$,
  '대분류 아래 두 번째 단계는 넣을 수 있다'
);
select throws_ok(
  $$insert into public.categories (owner_id, parent_id, code, name)
    values ('aaaaaaaa-0000-4000-8000-000000000003',
      pg_temp.category('aaaaaaaa-0000-4000-8000-000000000003', '카페'), 'test.third', '세 번째 단계')$$,
  '23503', null, '세부 항목 아래 세 번째 단계는 거절된다'
);
select throws_ok(
  $$update public.categories set parent_id = pg_temp.category('aaaaaaaa-0000-4000-8000-000000000003', '교통')
    where owner_id = 'aaaaaaaa-0000-4000-8000-000000000003' and name = '식비'$$,
  '23503', null, '세부 항목이 있는 대분류를 다른 대분류 아래로 옮겨 세 단계를 만들 수 없다'
);

-- 자료 준비(관리자 권한). 사용자마다 금융수단, 작업, 파일 배치, 거래 한 건씩.
insert into public.instruments (owner_id, id, institution, alias, request_id, request_digest) values
  ('aaaaaaaa-0000-4000-8000-000000000003', 'aaaaaaaa-1111-4000-8000-000000000003', 'hyundai_card', '카드', gen_random_uuid(), 'x'),
  ('bbbbbbbb-0000-4000-8000-000000000003', 'bbbbbbbb-1111-4000-8000-000000000003', 'hyundai_card', '카드', gen_random_uuid(), 'x');
insert into public.import_jobs (owner_id, id, request_digest, result) values
  ('aaaaaaaa-0000-4000-8000-000000000003', 'aaaaaaaa-2222-4000-8000-000000000003', '\x00', '{}'),
  ('bbbbbbbb-0000-4000-8000-000000000003', 'bbbbbbbb-2222-4000-8000-000000000003', '\x00', '{}');
insert into public.batches (owner_id, id, source, job_id, instrument_id, content_digest) values
  ('aaaaaaaa-0000-4000-8000-000000000003', 'aaaaaaaa-3333-4000-8000-000000000003', 'file',
   'aaaaaaaa-2222-4000-8000-000000000003', 'aaaaaaaa-1111-4000-8000-000000000003', '\x00'),
  ('bbbbbbbb-0000-4000-8000-000000000003', 'bbbbbbbb-3333-4000-8000-000000000003', 'file',
   'bbbbbbbb-2222-4000-8000-000000000003', 'bbbbbbbb-1111-4000-8000-000000000003', '\x00');
-- a…4444: 일반 거래, a…5555: 자동 분류(rule)된 거래, a…6666: 취소된 파일의 거래(활성 근거 없음)
insert into public.batches (owner_id, id, source, job_id, instrument_id, content_digest, active) values
  ('aaaaaaaa-0000-4000-8000-000000000003', 'aaaaaaaa-3333-4000-8000-0000000000ff', 'file',
   'aaaaaaaa-2222-4000-8000-000000000003', 'aaaaaaaa-1111-4000-8000-000000000003', '\x00', false);
insert into public.entries (owner_id, id) values
  ('aaaaaaaa-0000-4000-8000-000000000003', 'aaaaaaaa-4444-4000-8000-000000000003'),
  ('aaaaaaaa-0000-4000-8000-000000000003', 'aaaaaaaa-6666-4000-8000-000000000003'),
  ('bbbbbbbb-0000-4000-8000-000000000003', 'bbbbbbbb-4444-4000-8000-000000000003');
insert into public.entries (owner_id, id, category_id, category_source) values
  ('aaaaaaaa-0000-4000-8000-000000000003', 'aaaaaaaa-5555-4000-8000-000000000003',
   pg_temp.category('aaaaaaaa-0000-4000-8000-000000000003', '카페'), 'rule');

-- 근거 한 건을 넣는다. 금액 제약 사례는 금액과 상태만 바꾼다.
create function pg_temp.add_evidence(
  p_row integer, p_status text, p_amount bigint, p_original numeric default null, p_currency text default null,
  p_owner text default 'a', p_batch uuid default null, p_entry uuid default null
) returns void language sql as $$
  insert into public.evidence (
    owner_id, batch_id, row_no, entry_id, day, merchant, kind, status,
    amount_krw, original_amount, original_currency, bank_outflow, occurrence
  ) values (
    (repeat(p_owner, 8) || '-0000-4000-8000-000000000003')::uuid,
    coalesce(p_batch, (repeat(p_owner, 8) || '-3333-4000-8000-000000000003')::uuid),
    p_row,
    coalesce(p_entry, (repeat(p_owner, 8) || '-4444-4000-8000-000000000003')::uuid),
    '2026-03-05', '가상상점', 'purchase', p_status::public.evidence_status,
    p_amount, p_original, p_currency, false, 1
  );
$$;

select pg_temp.add_evidence(1, 'confirmed', 4500);
select pg_temp.add_evidence(2, 'confirmed', 4500, p_entry => 'aaaaaaaa-5555-4000-8000-000000000003');
select pg_temp.add_evidence(1, 'confirmed', 4500,
  p_batch => 'aaaaaaaa-3333-4000-8000-0000000000ff', p_entry => 'aaaaaaaa-6666-4000-8000-000000000003');
select pg_temp.add_evidence(1, 'confirmed', 4500, p_owner => 'b');

-- 금액 제약
select throws_ok($$select pg_temp.add_evidence(10, 'confirmed', null, 9.50, 'USD')$$, '23514', null, '금액 제약: 원화액이 없는 확정 근거는 거절된다');
select throws_ok($$select pg_temp.add_evidence(10, 'pending', 12000, 9.50, null)$$, '23514', null, '금액 제약: 원래 금액만 있고 통화가 없는 근거는 거절된다');
select throws_ok($$select pg_temp.add_evidence(10, 'pending', 12000, null, 'USD')$$, '23514', null, '금액 제약: 통화만 있고 원래 금액이 없는 근거는 거절된다');
select throws_ok($$select pg_temp.add_evidence(10, 'confirmed', 0)$$, '23514', null, '금액 제약: 0원은 거절된다');
select throws_ok($$select pg_temp.add_evidence(10, 'confirmed', -4500)$$, '23514', null, '금액 제약: 음수는 거절된다');
select throws_ok($$select pg_temp.add_evidence(10, 'pending', null, 12000, 'KRW')$$, '23514', null, '금액 제약: KRW 통화의 원화 미확정 근거는 거절된다');
select throws_ok($$select pg_temp.add_evidence(10, 'pending', null)$$, '23514', null, '금액 제약: 원화액도 원래 금액도 없는 미결 근거는 거절된다');
select lives_ok($$select pg_temp.add_evidence(10, 'pending', null, 9.50, 'USD')$$, '금액 제약: 원화액이 없는 USD 9.50 미결 근거는 저장된다');
select lives_ok($$select pg_temp.add_evidence(11, 'confirmed', 13500, 9.50, 'USD')$$, '금액 제약: 확정 원화액과 원래 외화가 함께 있는 근거는 저장된다');

-- 배치와 거래의 제약
select throws_ok(
  $$insert into public.batches (owner_id, id, source, instrument_id, content_digest)
    values ('aaaaaaaa-0000-4000-8000-000000000003', gen_random_uuid(), 'file', 'aaaaaaaa-1111-4000-8000-000000000003', '\x00')$$,
  '23514', null, '파일 배치에는 작업이 있어야 한다'
);
select throws_ok(
  $$insert into public.batches (owner_id, id, source, job_id, content_digest)
    values ('aaaaaaaa-0000-4000-8000-000000000003', gen_random_uuid(), 'file', 'aaaaaaaa-2222-4000-8000-000000000003', '\x00')$$,
  '23514', null, '파일 배치에는 금융수단이 있어야 한다'
);
select throws_ok(
  $$insert into public.batches (owner_id, id, source, job_id, instrument_id)
    values ('aaaaaaaa-0000-4000-8000-000000000003', gen_random_uuid(), 'file',
      'aaaaaaaa-2222-4000-8000-000000000003', 'aaaaaaaa-1111-4000-8000-000000000003')$$,
  '23514', null, '파일 배치에는 내용 지문이 있어야 한다'
);
select throws_ok(
  $$insert into public.batches (owner_id, id, source, instrument_id)
    values ('aaaaaaaa-0000-4000-8000-000000000003', gen_random_uuid(), 'manual', 'aaaaaaaa-1111-4000-8000-000000000003')$$,
  '23514', null, '수동 배치에는 금융수단을 둘 수 없다'
);
select throws_ok(
  $$insert into public.batches (owner_id, id, source, range_start)
    values ('aaaaaaaa-0000-4000-8000-000000000003', gen_random_uuid(), 'manual', '2026-03-01')$$,
  '23514', null, '조회 범위는 시작과 끝이 함께 있어야 한다'
);
select throws_ok(
  $$insert into public.batches (owner_id, id, source, range_start, range_end)
    values ('aaaaaaaa-0000-4000-8000-000000000003', gen_random_uuid(), 'manual', '2026-03-01', '2026-03-01')$$,
  '23514', null, '조회 범위의 시작은 끝보다 앞이어야 한다'
);
select throws_ok(
  $$insert into public.batches (owner_id, id, source, full_range)
    values ('aaaaaaaa-0000-4000-8000-000000000003', gen_random_uuid(), 'manual', true)$$,
  '23514', null, '전체 조회 확인에는 범위가 있어야 한다'
);
select throws_ok(
  $$insert into public.entries (owner_id, category_id)
    values ('aaaaaaaa-0000-4000-8000-000000000003', pg_temp.category('aaaaaaaa-0000-4000-8000-000000000003', '카페'))$$,
  '23514', null, '카테고리와 출처는 함께 있어야 한다'
);
select throws_ok(
  $$insert into public.entries (owner_id, hold_state) values ('aaaaaaaa-0000-4000-8000-000000000003', 'open')$$,
  '23514', null, '보류 상태와 사유는 함께 있어야 한다'
);
select is_empty(
  $$select column_name from information_schema.columns
    where table_schema = 'public' and table_name = 'entries' and column_name ~ 'amount|krw|day|date|status'$$,
  '거래 표에는 금액·날짜·상태 열이 없다'
);

-- 사례 20: 다른 소유자의 행을 참조할 수 없다.
select throws_ok(
  $$select pg_temp.add_evidence(20, 'confirmed', 4500, p_entry => 'bbbbbbbb-4444-4000-8000-000000000003')$$,
  '23503', null, '사례 20: 근거가 다른 소유자의 거래를 참조하면 23503이다'
);
select throws_ok(
  $$select pg_temp.add_evidence(20, 'confirmed', 4500, p_batch => 'bbbbbbbb-3333-4000-8000-000000000003')$$,
  '23503', null, '사례 20: 근거가 다른 소유자의 배치를 참조하면 23503이다'
);
select throws_ok(
  $$insert into public.batches (owner_id, id, source, job_id, instrument_id, content_digest)
    values ('aaaaaaaa-0000-4000-8000-000000000003', gen_random_uuid(), 'file',
      'aaaaaaaa-2222-4000-8000-000000000003', 'bbbbbbbb-1111-4000-8000-000000000003', '\x00')$$,
  '23503', null, '사례 20: 배치가 다른 소유자의 금융수단을 참조하면 23503이다'
);
select throws_ok(
  $$insert into public.batches (owner_id, id, source, job_id, instrument_id, content_digest)
    values ('aaaaaaaa-0000-4000-8000-000000000003', gen_random_uuid(), 'file',
      'bbbbbbbb-2222-4000-8000-000000000003', 'aaaaaaaa-1111-4000-8000-000000000003', '\x00')$$,
  '23503', null, '사례 20: 배치가 다른 소유자의 작업을 참조하면 23503이다'
);
select throws_ok(
  $$insert into public.entries (owner_id, category_id, category_source)
    values ('aaaaaaaa-0000-4000-8000-000000000003', pg_temp.category('bbbbbbbb-0000-4000-8000-000000000003', '카페'), 'user')$$,
  '23503', null, '사례 20: 거래가 다른 소유자의 카테고리를 참조하면 23503이다'
);
select throws_ok(
  $$insert into public.categories (owner_id, parent_id, code, name)
    values ('aaaaaaaa-0000-4000-8000-000000000003', pg_temp.category('bbbbbbbb-0000-4000-8000-000000000003', '식비'), 'test.other', '남의 대분류 아래')$$,
  '23503', null, '사례 20: 카테고리가 다른 소유자의 대분류를 상위로 삼으면 23503이다'
);

-- 권한 구조
-- ledger_writer는 표 단위 쓰기 권한이 없고, 가져오기 저장(import-save)이 새로 쓰는 열에만 insert 권한이 있다.
-- 거래를 만들 때는 ID만 넣는다. 보류·메모 열과 근거의 외화·환불 열은 쓸 수 없다.
-- 수정 권한은 가져오기 취소가 바꾸는 배치의 활성 표시와 거래 분류(7-A)가 바꾸는 유형·카테고리·출처뿐이다.
-- 삭제 권한은 초기화(10-A)만 쓴다. 본인 행과 기본이 아닌 카테고리로 제한하는 정책은 db_security_test와 아래에서 본다.
select ok(
  not has_table_privilege('ledger_writer', 'public.import_jobs', 'insert, update')
    and not has_table_privilege('ledger_writer', 'public.batches', 'insert, update')
    and not has_table_privilege('ledger_writer', 'public.entries', 'insert, update')
    and not has_table_privilege('ledger_writer', 'public.evidence', 'insert, update')
    and not has_table_privilege('ledger_writer', 'public.categories', 'insert, update'),
  'ledger_writer에는 새 표의 표 단위 추가·수정 권한이 없다'
);
select is(
  (select string_agg(format('%s %s %s', tablename, roles, qual), ' | ' order by tablename) from pg_policies
    where schemaname = 'public' and cmd in ('DELETE', 'ALL')
      and tablename in ('import_jobs', 'batches', 'entries', 'evidence', 'categories')
      and (roles <> '{ledger_writer}' or qual not like '%owner_id = ( SELECT auth.uid()%')),
  null, '새 표의 행은 ledger_writer가 본인 것만 지울 수 있다'
);
select bag_eq(
  $$select table_name::text, column_name::text, privilege_type::text from information_schema.column_privileges
    where grantee = 'ledger_writer' and table_schema = 'public' and privilege_type <> 'SELECT'
      and table_name in ('import_jobs', 'batches', 'entries', 'evidence', 'categories')$$,
  $$values
    ('import_jobs', 'owner_id', 'INSERT'), ('import_jobs', 'id', 'INSERT'), ('import_jobs', 'request_digest', 'INSERT'),
    ('import_jobs', 'result', 'INSERT'),
    ('batches', 'owner_id', 'INSERT'), ('batches', 'id', 'INSERT'), ('batches', 'source', 'INSERT'), ('batches', 'job_id', 'INSERT'),
    ('batches', 'instrument_id', 'INSERT'), ('batches', 'range_start', 'INSERT'), ('batches', 'range_end', 'INSERT'),
    ('batches', 'full_range', 'INSERT'), ('batches', 'parser_version', 'INSERT'), ('batches', 'content_digest', 'INSERT'),
    ('batches', 'precedence_at', 'INSERT'),
    ('entries', 'owner_id', 'INSERT'), ('entries', 'id', 'INSERT'),
    ('entries', 'auto_kind', 'INSERT'), ('entries', 'rule_kind', 'INSERT'), ('entries', 'category_id', 'INSERT'), ('entries', 'category_source', 'INSERT'),
    ('evidence', 'owner_id', 'INSERT'), ('evidence', 'batch_id', 'INSERT'), ('evidence', 'row_no', 'INSERT'),
    ('evidence', 'entry_id', 'INSERT'), ('evidence', 'day', 'INSERT'), ('evidence', 'time_key', 'INSERT'),
    ('evidence', 'merchant', 'INSERT'), ('evidence', 'kind', 'INSERT'), ('evidence', 'status', 'INSERT'),
    ('evidence', 'amount_krw', 'INSERT'), ('evidence', 'bank_outflow', 'INSERT'), ('evidence', 'occurrence', 'INSERT'),
    ('evidence', 'approval_no', 'INSERT'),
    ('batches', 'active', 'UPDATE'),
    ('entries', 'kind_override', 'UPDATE'), ('entries', 'category_id', 'UPDATE'), ('entries', 'category_source', 'UPDATE'),
    ('entries', 'auto_kind', 'UPDATE'), ('entries', 'rule_kind', 'UPDATE'), ('entries', 'kind_cleared', 'UPDATE'), ('entries', 'category_cleared', 'UPDATE')$$,
  'ledger_writer가 쓸 수 있는 열은 저장 함수가 넣는 작업·배치·근거 열과 거래 ID·자동 분류, 취소가 바꾸는 배치 활성 표시, 분류가 바꾸는 유형·카테고리·출처·직접 해제 표시뿐이다'
);
-- 저장 함수가 읽는 배치 열. 조회 범위(range_start, range_end, full_range)는 저장 결과의 월별 이전 소비(M2)에 쓴다.
-- 작업 ID(job_id)는 작업 전체 취소(ledger-undo)가 그 작업의 배치를 찾는 데 쓴다.
select bag_eq(
  $$select column_name::text from information_schema.column_privileges
    where grantee = 'ledger_writer' and table_schema = 'public' and table_name = 'batches' and privilege_type = 'SELECT'$$,
  $$values ('owner_id'), ('id'), ('source'), ('instrument_id'), ('content_digest'), ('imported_at'), ('precedence_at'),
    ('active'), ('range_start'), ('range_end'), ('full_range'), ('job_id')$$,
  'ledger_writer가 읽는 배치 열은 판정·저장·취소에 쓰는 열과 조회 범위뿐이다(파서 버전은 읽지 않는다)'
);
select bag_eq(
  $$select table_name::text, column_name::text from information_schema.column_privileges
    where grantee = 'authenticated' and table_schema = 'public' and privilege_type <> 'SELECT'
      and table_name in ('import_jobs', 'batches', 'entries', 'evidence', 'categories')$$,
  $$values ('entries', 'category_id'), ('entries', 'note')$$,
  'authenticated가 새 표에 쓸 수 있는 열은 entries의 category_id와 note뿐이다(A9)'
);
select is_empty(
  $$select column_name from information_schema.columns
    where table_schema = 'public' and table_name in ('effective_entries', 'spending_totals')
      and (column_name ~ 'amount|krw') and data_type <> 'text'$$,
  '뷰의 금액 열은 모두 문자열이다'
);

-- 영향받은 행 수를 돌려준다.
create function pg_temp.updated_rows(p_sql text) returns bigint language plpgsql as $$
declare
  v_rows bigint;
begin
  execute p_sql;
  get diagnostics v_rows = row_count;
  return v_rows;
end $$;
grant execute on function pg_temp.updated_rows(text) to public;

grant execute on function pg_temp.add_evidence(integer, text, bigint, numeric, text, text, uuid, uuid) to public;
-- 사용자 A는 B의 카테고리를 조회할 수 없으므로 ID를 미리 적어 둔다.
select set_config('test.b_category', pg_temp.category('bbbbbbbb-0000-4000-8000-000000000003', '카페')::text, true);

-- 여기부터 사용자 A의 JWT와 authenticated 역할
select pg_temp.act_as('authenticated', 'aaaaaaaa-0000-4000-8000-000000000003');
select results_eq(
  $$select (select count(*) from public.import_jobs), (select count(*) from public.batches),
      (select count(*) from public.entries), (select count(*) from public.evidence),
      (select count(*) from public.categories)$$,
  $$values (1::bigint, 2::bigint, 3::bigint, 5::bigint, 52::bigint)$$,
  '새 표는 본인 행만 조회된다'
);

select is(
  pg_temp.updated_rows($$update public.entries set note = '가상 메모' where id = 'aaaaaaaa-4444-4000-8000-000000000003'$$),
  1::bigint, '본인 거래의 메모 수정은 성공한다'
);
select is(
  pg_temp.updated_rows($$update public.entries set category_id = (select id from public.categories where name = '카페')
    where id = 'aaaaaaaa-4444-4000-8000-000000000003'$$),
  1::bigint, '본인 거래의 카테고리 수정은 성공한다'
);
select results_eq(
  $$select c.name, e.category_source, e.note from public.entries e
    join public.categories c on c.owner_id = e.owner_id and c.id = e.category_id
    where e.id = 'aaaaaaaa-4444-4000-8000-000000000003'$$,
  $$values ('카페', 'user', '가상 메모')$$,
  '테이블 API로 카테고리를 지정하면 출처는 user가 된다'
);

select throws_ok(
  $$update public.entries set owner_id = 'bbbbbbbb-0000-4000-8000-000000000003' where id = 'aaaaaaaa-4444-4000-8000-000000000003'$$,
  '42501', null, 'owner_id 수정은 거절된다'
);
select throws_ok(
  $$update public.entries set kind_override = 'own_transfer' where id = 'aaaaaaaa-4444-4000-8000-000000000003'$$,
  '42501', null, 'kind_override 수정은 거절된다'
);
select throws_ok(
  $$update public.entries set is_fixed = true where id = 'aaaaaaaa-4444-4000-8000-000000000003'$$,
  '42501', null, 'is_fixed 수정은 거절된다'
);
select throws_ok(
  $$update public.entries set id = gen_random_uuid() where id = 'aaaaaaaa-4444-4000-8000-000000000003'$$,
  '42501', null, 'id 수정은 거절된다'
);
select throws_ok(
  $$update public.entries set category_source = 'memory' where id = 'aaaaaaaa-4444-4000-8000-000000000003'$$,
  '42501', null, 'category_source 직접 수정은 거절된다'
);
select throws_ok(
  $$update public.entries set hold_state = null, hold_reason = null where id = 'aaaaaaaa-4444-4000-8000-000000000003'$$,
  '42501', null, '보류 상태 수정은 거절된다'
);
select throws_ok(
  $$update public.entries set category_id = current_setting('test.b_category')::uuid where id = 'aaaaaaaa-4444-4000-8000-000000000003'$$,
  '23503', null, '남의 카테고리 지정은 거절된다'
);
select is(
  pg_temp.updated_rows($$update public.entries set note = '남의 거래' where id = 'bbbbbbbb-4444-4000-8000-000000000003'$$),
  0::bigint, '다른 사용자의 거래 수정은 0건이다'
);

-- 자동 분류(rule)된 거래
select is(
  pg_temp.updated_rows($$update public.entries set note = '메모만' where id = 'aaaaaaaa-5555-4000-8000-000000000003'$$),
  1::bigint, '자동 분류된 거래의 메모만 바꾼다'
);
select results_eq(
  $$select c.name, e.category_source, e.note from public.entries e
    join public.categories c on c.owner_id = e.owner_id and c.id = e.category_id
    where e.id = 'aaaaaaaa-5555-4000-8000-000000000003'$$,
  $$values ('카페', 'rule', '메모만')$$,
  '메모만 바꾸면 카테고리와 출처(rule)가 그대로다'
);
select lives_ok(
  $$update public.entries set category_id = (select id from public.categories where name = '식당')
    where id = 'aaaaaaaa-5555-4000-8000-000000000003'$$,
  '자동 분류된 거래의 카테고리를 바꾼다'
);
select results_eq(
  $$select c.name, e.category_source from public.entries e
    join public.categories c on c.owner_id = e.owner_id and c.id = e.category_id
    where e.id = 'aaaaaaaa-5555-4000-8000-000000000003'$$,
  $$values ('식당', 'user')$$,
  '자동 분류(rule)된 거래의 카테고리를 바꾸면 출처가 user가 된다'
);
select lives_ok(
  $$update public.entries set category_id = null where id = 'aaaaaaaa-5555-4000-8000-000000000003'$$,
  '카테고리를 해제한다'
);
select results_eq(
  $$select category_id, category_source, note from public.entries where id = 'aaaaaaaa-5555-4000-8000-000000000003'$$,
  $$values (null::uuid, null::text, '메모만')$$,
  '카테고리를 해제하면 출처도 함께 null이 되고 메모는 그대로다'
);

-- 활성 근거가 없는 거래
select is(
  pg_temp.updated_rows($$update public.entries set note = '취소된 거래' where id = 'aaaaaaaa-6666-4000-8000-000000000003'$$),
  0::bigint, '활성 근거가 없는 거래의 수정은 0건이다'
);

-- 직접 쓰기 거절
select throws_ok(
  $$select pg_temp.add_evidence(30, 'confirmed', 4500)$$,
  '42501', null, '로그인 사용자가 evidence에 직접 insert하면 거절된다'
);
select throws_ok($$update public.evidence set amount_krw = 1$$, '42501', null, '로그인 사용자가 evidence를 직접 update하면 거절된다');
select throws_ok($$delete from public.evidence$$, '42501', null, '로그인 사용자가 evidence를 직접 delete하면 거절된다');
select throws_ok(
  $$insert into public.batches (owner_id, id, source) values ('aaaaaaaa-0000-4000-8000-000000000003', gen_random_uuid(), 'manual')$$,
  '42501', null, '로그인 사용자가 batches에 직접 insert하면 거절된다'
);
select throws_ok($$update public.batches set active = false$$, '42501', null, '로그인 사용자가 batches를 직접 update하면 거절된다');
select throws_ok(
  $$insert into public.import_jobs (owner_id, id, request_digest, result)
    values ('aaaaaaaa-0000-4000-8000-000000000003', gen_random_uuid(), '\x00', '{}')$$,
  '42501', null, '로그인 사용자가 import_jobs에 직접 insert하면 거절된다'
);
select throws_ok($$update public.import_jobs set result = '{}'$$, '42501', null, '로그인 사용자가 import_jobs를 직접 update하면 거절된다');
select throws_ok(
  $$insert into public.entries (owner_id) values ('aaaaaaaa-0000-4000-8000-000000000003')$$,
  '42501', null, '로그인 사용자가 entries에 직접 insert하면 거절된다'
);
select throws_ok($$delete from public.entries$$, '42501', null, '로그인 사용자가 entries를 직접 delete하면 거절된다');
select throws_ok($$update public.categories set name = '바꿈'$$, '42501', null, '로그인 사용자가 categories를 직접 update하면 거절된다');

select pg_temp.act_as('anon', null);
select throws_ok('select * from public.entries', '42501', null, 'anon 역할은 entries를 조회할 수 없다');
select throws_ok('select * from public.effective_entries', '42501', null, 'anon 역할은 effective_entries를 조회할 수 없다');
select throws_ok('select * from public.spending_totals', '42501', null, 'anon 역할은 spending_totals를 조회할 수 없다');

select pg_temp.act_as('none', null);
select * from finish();
rollback;
