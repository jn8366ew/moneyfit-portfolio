-- 취소한 거래의 사용자 수정 복구(2026-12-21 오너 결정 Q1, docs/review/claude-supabase-preflight.md 2장).
--   · 조회 기간이 달라도 같은 거래가 명확하면(같은 소유자·금융수단·원본 거래 조건에서 활성 근거가 없는 거래가 정확히 하나이고
--     입력에도 그 조건의 미연결 행이 하나이며 승인번호가 충돌하지 않으면) 원래 거래 ID와 사용자 수정을 되찾는다.
--   · 모호하면 미리보기가 대상과 건수를 알리고, 확인 없이 저장하면 작업 전체가 무변경(needs_confirmation)이다.
--     확인하면 그 행을 새 거래로 저장하고 비활성 거래의 수정은 그대로 둔다. 판정이 달라졌으면 확인과 상관없이 needs_review다.
--   · 활성 거래와의 대응(같은 파일, n번째 대응)과 같은 파일 재가져오기의 되찾기는 그대로다. 확인으로 중복 차단을 우회하지 않는다.
-- docs/NEXT_SESSION.md 3·4장의 R1~R6을 따른다. 사용자 수정(유형·메모·카테고리)은 아직 쓰기 기능이 없어 관리자 권한으로 준비한다.
begin;
select plan(31);

create function pg_temp.owner(n integer) returns uuid language sql immutable as
$$ select ('a0000000-0000-4000-8000-0000000c' || lpad(n::text, 4, '0'))::uuid $$;
create function pg_temp.card(n integer) returns uuid language sql immutable as
$$ select ('c0000000-0000-4000-8000-0000000c' || lpad(n::text, 4, '0'))::uuid $$;
create function pg_temp.card2(n integer) returns uuid language sql immutable as
$$ select ('d0000000-0000-4000-8000-0000000c' || lpad(n::text, 4, '0'))::uuid $$;
create function pg_temp.bank(n integer) returns uuid language sql immutable as
$$ select ('b0000000-0000-4000-8000-0000000c' || lpad(n::text, 4, '0'))::uuid $$;
create function pg_temp.id(p_name text) returns uuid language sql immutable as
$$ select md5('import-restore-test:' || p_name)::uuid $$;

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
grant execute on function pg_temp.owner(integer) to public;
grant execute on function pg_temp.id(text) to public;

insert into auth.users (id) select pg_temp.owner(n) from generate_series(1, 30) n;
insert into public.ledgers (owner_id) select pg_temp.owner(n) from generate_series(1, 30) n;
insert into public.instruments (owner_id, id, institution, alias, request_id, request_digest)
select pg_temp.owner(n), i.id, i.institution, i.alias, gen_random_uuid(), 'x'
from generate_series(1, 30) n
cross join lateral (values (pg_temp.card(n), 'hyundai_card', '카드'), (pg_temp.card2(n), 'hyundai_card', '카드2'),
  (pg_temp.bank(n), 'hana_bank', '계좌')) as i (id, institution, alias);

-- 현대카드 행 하나. 날짜는 12월 p_day일이다.
create function pg_temp.r(p_day integer, p_amount text, p_extra jsonb default '{}') returns jsonb
language sql immutable as $$
  select jsonb_build_object(
    'rowNo', 0, 'day', (date '2026-11-30' + p_day)::text, 'timeKey', '09:30', 'merchant', 'cafe',
    'kind', 'purchase', 'status', 'confirmed', 'amountKrw', p_amount, 'originalAmount', null,
    'originalCurrency', null, 'bankOutflow', false, 'approvalNo', null
  ) || p_extra
$$;
-- 하나은행 출금 행 하나(유형 미정, 8일 09:30:00 market이 기본)
create function pg_temp.w(p_day integer, p_amount text, p_extra jsonb default '{}') returns jsonb
language sql immutable as $$
  select pg_temp.r(p_day, p_amount,
    '{"timeKey": "09:30:00", "merchant": "market", "kind": "unresolved", "bankOutflow": true}'::jsonb || p_extra)
$$;
-- 배치 하나. 범위는 12월 p_from일부터 p_until일 전까지(종료일 제외)이고 행 번호는 순서대로 1부터다.
create function pg_temp.b(
  p_name text, p_instrument uuid, p_from integer, p_until integer, variadic p_rows jsonb[] default '{}'
) returns jsonb language sql immutable as $$
  select jsonb_build_object(
    'batchId', pg_temp.id(p_name), 'instrumentId', p_instrument,
    'rangeStart', (date '2026-11-30' + p_from)::text, 'rangeEnd', (date '2026-11-30' + p_until)::text,
    'fullRange', true, 'parserVersion', 'fixture-1',
    'rows', coalesce(
      (select jsonb_agg(u.r || jsonb_build_object('rowNo', u.n) order by u.n) from unnest(p_rows) with ordinality u (r, n)),
      '[]'
    )
  )
$$;
create function pg_temp.job(p_name text, variadic p_batches jsonb[]) returns jsonb
language sql immutable as $$
  select jsonb_build_object('jobId', pg_temp.id(p_name), 'batches', to_jsonb(p_batches))
$$;

create function pg_temp.preview(n integer, p_job jsonb) returns jsonb
language plpgsql as $$
declare
  v_result jsonb;
begin
  perform pg_temp.act_as('authenticated', pg_temp.owner(n));
  v_result := public.preview_import(p_job);
  perform pg_temp.act_as('none', null);
  return v_result;
end $$;

-- 저장. p_confirmed는 사용자가 "기존 수정을 복구하지 않고 새 거래로 등록"을 확인했는지다.
-- 실제로 저장했으면 그 소유자의 배치 시각을 한 시간 앞으로 옮겨 다음 저장이 나중에 일어난 것처럼 만든다.
create function pg_temp.save_with(n integer, p_job jsonb, p_comparison text, p_confirmed boolean default false) returns jsonb
language plpgsql as $$
declare
  v_result jsonb;
begin
  perform pg_temp.act_as('authenticated', pg_temp.owner(n));
  v_result := public.save_import(1, p_job, p_comparison, p_confirmed);
  perform pg_temp.act_as('none', null);
  if v_result ->> 'status' = 'saved' then
    update public.batches set imported_at = imported_at - interval '1 hour', precedence_at = precedence_at - interval '1 hour'
    where owner_id = pg_temp.owner(n);
  end if;
  return v_result;
end $$;
create function pg_temp.save(n integer, p_job jsonb, p_confirmed boolean default false) returns jsonb language sql as
$$ select pg_temp.save_with(n, p_job, pg_temp.preview(n, p_job) ->> 'comparison', p_confirmed) $$;

-- 파일 하나 취소. 바로 앞의 취소 미리보기 비교값을 쓴다.
create function pg_temp.cancel(n integer, p_batch text) returns jsonb
language plpgsql as $$
declare
  v jsonb;
begin
  perform pg_temp.act_as('authenticated', pg_temp.owner(n));
  v := public.cancel_batch(1, pg_temp.id(p_batch), public.preview_cancel(pg_temp.id(p_batch), null) ->> 'comparison');
  perform pg_temp.act_as('none', null);
  return v;
end $$;

-- 역할과 신원을 바꿔 SQL을 실행한 결과의 SQLSTATE. 성공하면 ok다.
create function pg_temp.try(p_role text, p_sub uuid, p_sql text) returns text
language plpgsql as $$
begin
  perform pg_temp.act_as(p_role, p_sub);
  execute p_sql;
  perform pg_temp.act_as('none', null);
  return 'ok';
exception when others then
  perform pg_temp.act_as('none', null);
  return sqlstate;
end $$;

-- 배치의 p_row행이 가리키는 거래 ID
create function pg_temp.entry_of(n integer, p_batch text, p_row integer default 1) returns uuid language sql as $$
  select e.entry_id from public.evidence e
  where e.owner_id = pg_temp.owner(n) and e.batch_id = pg_temp.id(p_batch) and e.row_no = p_row
$$;

-- 사용자 수정. 유형을 소비로, 메모와 카테고리(food.cafe)를 지정한다. 카테고리 출처는 트리거가 user로 채운다.
create function pg_temp.mark(n integer, p_entry uuid, p_note text) returns void language sql as $$
  update public.entries t
  set kind_override = 'purchase', note = p_note,
    category_id = (select c.id from public.categories c where c.owner_id = pg_temp.owner(n) and c.code = 'food.cafe')
  where t.owner_id = pg_temp.owner(n) and t.id = p_entry
$$;
-- 거래의 사용자 수정 "유형 메모 카테고리 출처"
create function pg_temp.user_of(n integer, p_entry uuid) returns text language sql as $$
  select format('%s %s %s %s', coalesce(t.kind_override::text, '-'), coalesce(t.note, '-'), coalesce(c.code, '-'),
    coalesce(t.category_source, '-'))
  from public.entries t left join public.categories c on c.owner_id = t.owner_id and c.id = t.category_id
  where t.owner_id = pg_temp.owner(n) and t.id = p_entry
$$;

-- 사용자가 본 원장. "활성 근거 / 유효 거래 / 원장의 거래 행 / 확인된 소비 / 총출금"(자료 없음은 -)
create function pg_temp.state(n integer) returns text
language plpgsql as $$
declare
  v_evidence integer;
  v_entries integer;
  v_row text;
begin
  select count(*) into v_evidence
  from public.evidence e join public.batches b on b.owner_id = e.owner_id and b.id = e.batch_id
  where e.owner_id = pg_temp.owner(n) and b.active;
  select count(*) into v_entries from public.entries t where t.owner_id = pg_temp.owner(n);
  perform pg_temp.act_as('authenticated', pg_temp.owner(n));
  select format('%s / %s / %s / %s / %s', v_evidence, t.entry_count, v_entries, coalesce(t.spend_krw, '-'),
    coalesce(t.outflow_krw, '-'))
  into v_row from public.spending_totals t;
  perform pg_temp.act_as('none', null);
  return v_row;
end $$;

-- 한 소유자의 모든 원장 표 내용
create function pg_temp.snapshot(n integer) returns text language sql as $$
  select md5(coalesce(string_agg(x, '|' order by x), '')) from (
    select owner_id, t::text as x from public.ledgers t
    union all select owner_id, t::text from public.import_jobs t
    union all select owner_id, t::text from public.batches t
    union all select owner_id, t::text from public.entries t
    union all select owner_id, t::text from public.evidence t
  ) s
  where s.owner_id = pg_temp.owner(n)
$$;

-- 판정의 행별 "판정:이유". 배치 순서, 행 순서대로 이어 붙인다.
create function pg_temp.rows_of(p jsonb) returns text language sql immutable as $$
  select string_agg(format('%s:%s', r ->> 'outcome', coalesce(r ->> 'reason', '-')), ',' order by bn, rn)
  from jsonb_array_elements(p -> 'batches') with ordinality bt (b, bn)
  cross join lateral jsonb_array_elements(b -> 'rows') with ordinality rt (r, rn)
$$;
-- 복구 확인 요약 "필요여부 행수 [배치:행번호들:후보수:원인, ...]"
create function pg_temp.restore_of(p jsonb) returns text language sql immutable as $$
  select format('%s %s [%s]', p #>> '{restore,required}', p #>> '{restore,rowCount}',
    (select string_agg(format('%s:%s:%s:%s',
        case when g ->> 'batchId' = (p -> 'batches' -> 0 ->> 'batchId') then 0 else 1 end,
        (select string_agg(x, '+' order by x::integer) from jsonb_array_elements_text(g -> 'rowNos') x),
        jsonb_array_length(g -> 'candidateEntryIds'), g ->> 'cause'), ', ' order by o)
     from jsonb_array_elements(p #> '{restore,groups}') with ordinality t (g, o)))
$$;

create temp table kept (name text primary key, v text);

-- ── R1 · A 취소 → 기간이 다른 B 저장. 원래 거래와 사용자 수정을 되찾는다 ──
select pg_temp.save(1, pg_temp.job('1a', pg_temp.b('1A', pg_temp.bank(1), 1, 11, pg_temp.w(8, '4500'))));
select pg_temp.mark(1, pg_temp.entry_of(1, '1A'), 'memo');
select pg_temp.cancel(1, '1A');
select is(
  (select format('%s | %s | %s | %s', pg_temp.rows_of(p), (p #>> '{batches,0,rows,0,entryRef}')::uuid = pg_temp.entry_of(1, '1A'),
     p #>> '{entries,0,after,kind}', pg_temp.restore_of(p))
   from (select pg_temp.preview(1, pg_temp.job('1b', pg_temp.b('1B', pg_temp.bank(1), 1, 16, pg_temp.w(8, '4500')))) as p) s),
  'new:reused | t | purchase | false 0 []',
  'R1 미리보기: 조회 기간이 달라도 같은 거래가 하나뿐이면 원래 거래 ID를 가리키고 사용자 유형(소비)이 반영된다. 확인은 필요 없다'
);
select is(
  (select format('%s | %s | %s', p ->> 'status', p #>> '{total,newEntries}', p #>> '{total,reusedEntries}')
   from (select pg_temp.save(1, pg_temp.job('1b', pg_temp.b('1B', pg_temp.bank(1), 1, 16, pg_temp.w(8, '4500')))) as p) s),
  'saved | 0 | 1',
  'R1 저장: 새 거래를 만들지 않고 되찾은 거래 1건으로 기록한다'
);
select is(
  format('%s | %s | %s', pg_temp.entry_of(1, '1B') = pg_temp.entry_of(1, '1A'), pg_temp.user_of(1, pg_temp.entry_of(1, '1B')),
    pg_temp.state(1)),
  't | purchase memo food.cafe user | 1 / 1 / 1 / 4500 / 4500',
  'R1 결과: 원래 ID와 사용자 수정, 유효 거래 1건, 활성 근거 1건, 소비와 출금 각 4,500원'
);

-- ── R2 · B 저장 → A 취소. 저장 시점에 A가 활성이라 같은 거래를 공유한다(기존 동작 유지) ──
select pg_temp.save(2, pg_temp.job('2a', pg_temp.b('2A', pg_temp.bank(2), 1, 11, pg_temp.w(8, '4500'))));
select pg_temp.mark(2, pg_temp.entry_of(2, '2A'), 'memo');
select pg_temp.save(2, pg_temp.job('2b', pg_temp.b('2B', pg_temp.bank(2), 1, 16, pg_temp.w(8, '4500'))));
select pg_temp.cancel(2, '2A');
select is(
  format('%s | %s | %s', pg_temp.entry_of(2, '2B') = pg_temp.entry_of(2, '2A'), pg_temp.user_of(2, pg_temp.entry_of(2, '2B')),
    pg_temp.state(2)),
  't | purchase memo food.cafe user | 1 / 1 / 1 / 4500 / 4500',
  'R2 결과: 원래 ID와 사용자 수정, 유효 거래 1건, 활성 근거 1건, 소비와 출금 각 4,500원'
);

-- ── R3 · A 취소 → A와 같은 내용 재저장(같은 파일 되찾기, 기존 동작 유지) ──
select pg_temp.save(3, pg_temp.job('3a', pg_temp.b('3A', pg_temp.bank(3), 1, 11, pg_temp.w(8, '4500'))));
select pg_temp.mark(3, pg_temp.entry_of(3, '3A'), 'memo');
select pg_temp.cancel(3, '3A');
select pg_temp.save(3, pg_temp.job('3b', pg_temp.b('3B', pg_temp.bank(3), 1, 11, pg_temp.w(8, '4500'))));
select is(
  format('%s | %s | %s', pg_temp.entry_of(3, '3B') = pg_temp.entry_of(3, '3A'), pg_temp.user_of(3, pg_temp.entry_of(3, '3B')),
    pg_temp.state(3)),
  't | purchase memo food.cafe user | 1 / 1 / 1 / 4500 / 4500',
  'R3 결과: 원래 ID와 사용자 수정, 유효 거래 1건, 활성 근거 1건, 소비와 출금 각 4,500원'
);

-- ── R4 · 같은 시각·거래처·금액의 두 결제(서로 다른 메모)를 취소한 뒤 한 행만 다른 기간으로 가져온다 ──
-- 함께 가져오는 계좌 파일은 후보가 없는 일반 신규다. 확인 전 저장은 두 파일 모두 무변경이어야 한다.
select pg_temp.save(4, pg_temp.job('4a', pg_temp.b('4A', pg_temp.card(4), 1, 32, pg_temp.r(10, '4500'), pg_temp.r(10, '4500'))));
select pg_temp.mark(4, pg_temp.entry_of(4, '4A', 1), 'm1');
select pg_temp.mark(4, pg_temp.entry_of(4, '4A', 2), 'm2');
select pg_temp.cancel(4, '4A');
insert into kept
select '4p', pg_temp.preview(4, pg_temp.job('4b', pg_temp.b('4B', pg_temp.card(4), 2, 32, pg_temp.r(10, '4500')),
  pg_temp.b('4W', pg_temp.bank(4), 1, 32, pg_temp.w(20, '7000'))))::text;
select is(
  (select format('%s | %s | %s', pg_temp.rows_of(p), p #>> '{batches,0,rows,0,entryRef}' = pg_temp.id('4B') || '/1',
     pg_temp.restore_of(p))
   from (select v::jsonb as p from kept where name = '4p') s),
  'new:ambiguous,new:- | t | true 1 [0:1:2:multiple_candidates]',
  'R4 미리보기: 같은 조건의 비활성 거래가 둘이면 모호하다. 새 거래로 판정하고 대상 행·후보 수·원인을 알린다'
);
insert into kept select '4s', pg_temp.snapshot(4);
select is(
  (select format('%s %s', p ->> 'status', p ->> 'comparison' = (select v::jsonb ->> 'comparison' from kept where name = '4p'))
   from (select pg_temp.save_with(4, (select pg_temp.job('4b', pg_temp.b('4B', pg_temp.card(4), 2, 32, pg_temp.r(10, '4500')),
     pg_temp.b('4W', pg_temp.bank(4), 1, 32, pg_temp.w(20, '7000')))),
     (select v::jsonb ->> 'comparison' from kept where name = '4p')) as p) s),
  'needs_confirmation t',
  'R4 확인 없이 저장하면 needs_confirmation과 같은 판정을 돌려준다'
);
select is(pg_temp.snapshot(4), (select v from kept where name = '4s'), 'R4 확인 없는 저장은 두 파일 모두 아무것도 쓰지 않는다');
select is(
  (select p ->> 'status'
   from (select pg_temp.save_with(4, (select pg_temp.job('4b', pg_temp.b('4B', pg_temp.card(4), 2, 32, pg_temp.r(10, '4500')),
     pg_temp.b('4W', pg_temp.bank(4), 1, 32, pg_temp.w(20, '7000')))),
     (select v::jsonb ->> 'comparison' from kept where name = '4p'), true) as p) s),
  'saved',
  'R4 확인하고 저장하면 저장한다'
);
select is(
  format('%s %s | %s | %s | %s', pg_temp.entry_of(4, '4B') <> pg_temp.entry_of(4, '4A', 1),
    pg_temp.entry_of(4, '4B') <> pg_temp.entry_of(4, '4A', 2), pg_temp.user_of(4, pg_temp.entry_of(4, '4B')),
    pg_temp.user_of(4, pg_temp.entry_of(4, '4A', 1)) || ', ' || pg_temp.user_of(4, pg_temp.entry_of(4, '4A', 2)),
    pg_temp.state(4)),
  't t | - - - - | purchase m1 food.cafe user, purchase m2 food.cafe user | 2 / 2 / 4 / 4500 / 7000',
  'R4 확인 뒤에는 새 거래로 저장하고 비활성 두 거래의 수정은 옮기지 않고 그대로 둔다'
);
select is(
  (select p ->> 'status'
   from (select pg_temp.save_with(4, (select pg_temp.job('4b', pg_temp.b('4B', pg_temp.card(4), 2, 32, pg_temp.r(10, '4500')),
     pg_temp.b('4W', pg_temp.bank(4), 1, 32, pg_temp.w(20, '7000')))), 'x') as p) s),
  'already_saved',
  'R4 같은 저장 요청의 재전송은 확인 여부와 관계없이 already_saved다'
);

-- R4 · 순서 변경. 시각이 다른 두 결제는 각각 하나뿐이라 행 순서가 바뀌어도 원래 거래로 정확히 돌아간다(행 번호로 잇지 않는다).
select pg_temp.save(5, pg_temp.job('5a', pg_temp.b('5A', pg_temp.card(5), 1, 32,
  pg_temp.r(10, '4500'), pg_temp.r(10, '4500', '{"timeKey": "09:31"}'))));
select pg_temp.mark(5, pg_temp.entry_of(5, '5A', 1), 'x');
select pg_temp.mark(5, pg_temp.entry_of(5, '5A', 2), 'y');
select pg_temp.cancel(5, '5A');
select pg_temp.save(5, pg_temp.job('5b', pg_temp.b('5B', pg_temp.card(5), 2, 32,
  pg_temp.r(10, '4500', '{"timeKey": "09:31"}'), pg_temp.r(10, '4500'))));
select is(
  format('%s %s | %s, %s | %s', pg_temp.entry_of(5, '5B', 1) = pg_temp.entry_of(5, '5A', 2),
    pg_temp.entry_of(5, '5B', 2) = pg_temp.entry_of(5, '5A', 1),
    pg_temp.user_of(5, pg_temp.entry_of(5, '5B', 1)), pg_temp.user_of(5, pg_temp.entry_of(5, '5B', 2)), pg_temp.state(5)),
  't t | purchase y food.cafe user, purchase x food.cafe user | 2 / 2 / 2 / 9000 / -',
  'R4 순서를 바꿔 가져와도 각 행이 원래 거래와 사용자 수정으로 돌아간다'
);

-- R4 · 과거 한 건, 입력 두 건. 두 행 중 어느 쪽이 원래 거래인지 정할 수 없어 모호하다. 한 ID를 두 행이 나눠 갖지 않는다.
select pg_temp.save(6, pg_temp.job('6a', pg_temp.b('6A', pg_temp.card(6), 1, 32, pg_temp.r(10, '4500'))));
select pg_temp.mark(6, pg_temp.entry_of(6, '6A'), 'one');
select pg_temp.cancel(6, '6A');
select is(
  (select format('%s | %s', pg_temp.rows_of(p), pg_temp.restore_of(p))
   from (select pg_temp.preview(6, pg_temp.job('6b', pg_temp.b('6B', pg_temp.card(6), 2, 32,
     pg_temp.r(10, '4500'), pg_temp.r(10, '4500')))) as p) s),
  'new:ambiguous,new:ambiguous | true 2 [0:1+2:1:repeated_rows]',
  'R4 입력에 같은 조건의 행이 둘이고 후보가 하나면 두 행 모두 모호하다'
);
select pg_temp.save(6, pg_temp.job('6b', pg_temp.b('6B', pg_temp.card(6), 2, 32, pg_temp.r(10, '4500'), pg_temp.r(10, '4500'))), true);
select is(
  format('%s %s %s | %s | %s', pg_temp.entry_of(6, '6B', 1) <> pg_temp.entry_of(6, '6B', 2),
    pg_temp.entry_of(6, '6B', 1) <> pg_temp.entry_of(6, '6A'), pg_temp.entry_of(6, '6B', 2) <> pg_temp.entry_of(6, '6A'),
    pg_temp.user_of(6, pg_temp.entry_of(6, '6A')), pg_temp.state(6)),
  't t t | purchase one food.cafe user | 2 / 2 / 3 / 9000 / -',
  'R4 확인 뒤 두 행은 서로 다른 새 거래이고 반복 결제 수(2건)가 유지된다. 비활성 거래의 수정은 그대로다'
);

-- ── R5 · 후보 수와 경계 ──
-- 비활성 근거 여러 개가 한 거래를 가리키면 후보는 그 거래 하나다.
select pg_temp.save(7, pg_temp.job('7a', pg_temp.b('7A', pg_temp.bank(7), 1, 11, pg_temp.w(8, '4500'))));
select pg_temp.mark(7, pg_temp.entry_of(7, '7A'), 'memo');
select pg_temp.cancel(7, '7A');
select pg_temp.save(7, pg_temp.job('7b', pg_temp.b('7B', pg_temp.bank(7), 1, 16, pg_temp.w(8, '4500'))));
select pg_temp.cancel(7, '7B');
select is(
  (select format('%s | %s | %s', (select count(*) from public.evidence e where e.owner_id = pg_temp.owner(7)
       and e.entry_id = pg_temp.entry_of(7, '7A')),
     pg_temp.rows_of(p), (p #>> '{batches,0,rows,0,entryRef}')::uuid = pg_temp.entry_of(7, '7A'))
   from (select pg_temp.preview(7, pg_temp.job('7c', pg_temp.b('7C', pg_temp.bank(7), 1, 21, pg_temp.w(8, '4500')))) as p) s),
  '2 | new:reused | t',
  'R5 비활성 근거 두 개가 같은 거래를 가리키면 후보는 하나라 그 거래를 되찾는다'
);

-- 서로 다른 거래 셋이 같은 조건이면 모호하다.
select pg_temp.save(8, pg_temp.job('8a', pg_temp.b('8A', pg_temp.bank(8), 1, 11, pg_temp.w(8, '4500'))));
select pg_temp.cancel(8, '8A');
select pg_temp.save(8, pg_temp.job('8b', pg_temp.b('8B', pg_temp.bank(8), 1, 16, pg_temp.w(8, '4500'), pg_temp.w(8, '4500'))), true);
select pg_temp.cancel(8, '8B');
select is(
  (select format('%s | %s', pg_temp.rows_of(p), pg_temp.restore_of(p))
   from (select pg_temp.preview(8, pg_temp.job('8c', pg_temp.b('8C', pg_temp.bank(8), 1, 21, pg_temp.w(8, '4500')))) as p) s),
  'new:ambiguous | true 1 [0:1:3:multiple_candidates]',
  'R5 비활성 근거가 서로 다른 거래 셋을 가리키면 자동으로 되찾지 않는다'
);

-- 다른 사용자와 다른 금융수단의 비활성 거래는 후보가 아니다.
select pg_temp.save(9, pg_temp.job('9a', pg_temp.b('9A', pg_temp.card(9), 1, 32, pg_temp.r(10, '4500'))));
select pg_temp.mark(9, pg_temp.entry_of(9, '9A'), 'mine');
select pg_temp.cancel(9, '9A');
select is(
  concat_ws(' | ',
    (select format('%s %s', pg_temp.rows_of(p), pg_temp.restore_of(p))
     from (select pg_temp.preview(10, pg_temp.job('9b', pg_temp.b('9B', pg_temp.card(10), 2, 32, pg_temp.r(10, '4500')))) as p) s),
    (select format('%s %s', pg_temp.rows_of(p), pg_temp.restore_of(p))
     from (select pg_temp.preview(9, pg_temp.job('9c', pg_temp.b('9C', pg_temp.card2(9), 2, 32, pg_temp.r(10, '4500')))) as p) s)),
  'new:- false 0 [] | new:- false 0 []',
  'R5 다른 사용자의 같은 거래와 같은 사용자의 다른 금융수단 거래는 되찾지 않고 확인도 요구하지 않는다'
);

-- 승인번호. 둘 다 있고 다르면(앞자리 0도 구분) 자동으로 되찾지 않는다. 같거나 한쪽이 없으면 승인번호만으로 막지 않는다.
select pg_temp.save(11, pg_temp.job('11a', pg_temp.b('11A', pg_temp.card(11), 1, 32, pg_temp.r(10, '4500', '{"approvalNo": "0012"}'))));
select pg_temp.mark(11, pg_temp.entry_of(11, '11A'), 'approved');
select pg_temp.cancel(11, '11A');
select is(
  concat_ws(' | ',
    (select format('%s %s', pg_temp.rows_of(p), pg_temp.restore_of(p)) from (select pg_temp.preview(11, pg_temp.job('11b',
      pg_temp.b('11B', pg_temp.card(11), 2, 32, pg_temp.r(10, '4500', '{"approvalNo": "0099"}')))) as p) s),
    (select format('%s %s', pg_temp.rows_of(p), pg_temp.restore_of(p)) from (select pg_temp.preview(11, pg_temp.job('11c',
      pg_temp.b('11C', pg_temp.card(11), 2, 32, pg_temp.r(10, '4500', '{"approvalNo": "12"}')))) as p) s),
    (select format('%s %s', pg_temp.rows_of(p), pg_temp.restore_of(p)) from (select pg_temp.preview(11, pg_temp.job('11d',
      pg_temp.b('11D', pg_temp.card(11), 2, 32, pg_temp.r(10, '4500', '{"approvalNo": "0012"}')))) as p) s),
    (select format('%s %s', pg_temp.rows_of(p), pg_temp.restore_of(p)) from (select pg_temp.preview(11, pg_temp.job('11e',
      pg_temp.b('11E', pg_temp.card(11), 2, 32, pg_temp.r(10, '4500')))) as p) s)),
  'new:ambiguous true 1 [0:1:1:approval_conflict] | new:ambiguous true 1 [0:1:1:approval_conflict] | '
    || 'new:reused false 0 [] | new:reused false 0 []',
  'R5 승인번호가 다르면(0012와 12 포함) 모호하고, 같거나 입력에 없으면 되찾는다'
);

-- 한 거래가 서로 다른 두 조건의 후보가 되면(정상 경로로는 생기지 않는 상태를 관리자 권한으로 만든다) 두 행 모두 모호하다.
select pg_temp.save(12, pg_temp.job('12a', pg_temp.b('12A', pg_temp.card(12), 1, 32, pg_temp.r(10, '4500'))));
select pg_temp.cancel(12, '12A');
insert into public.import_jobs (owner_id, id, request_digest, result) values (pg_temp.owner(12), pg_temp.id('12x'), '\x00', '{}');
insert into public.batches (owner_id, id, source, job_id, instrument_id, range_start, range_end, full_range,
  parser_version, content_digest, active)
values (pg_temp.owner(12), pg_temp.id('12X'), 'file', pg_temp.id('12x'), pg_temp.card(12), '2026-12-01', '2026-12-31', true,
  'fixture-1', '\x01', false);
insert into public.evidence (owner_id, batch_id, row_no, entry_id, day, time_key, merchant, kind, status, amount_krw, occurrence)
values (pg_temp.owner(12), pg_temp.id('12X'), 1, pg_temp.entry_of(12, '12A'), '2026-12-10', '09:31', 'cafe', 'purchase',
  'confirmed', 4500, 1);
select is(
  (select format('%s | %s', pg_temp.rows_of(p), pg_temp.restore_of(p))
   from (select pg_temp.preview(12, pg_temp.job('12b', pg_temp.b('12B', pg_temp.card(12), 2, 32,
     pg_temp.r(10, '4500'), pg_temp.r(10, '4500', '{"timeKey": "09:31"}')))) as p) s),
  'new:ambiguous,new:ambiguous | true 2 [0:1:1:shared_candidate, 0:2:1:shared_candidate]',
  'R5 한 거래를 서로 다른 두 행에 배정하지 않는다'
);

-- ── R6 · 미리보기 뒤 후보가 바뀜, 오래된 확인, 취소한 작업의 재전송 ──
-- 미리보기 뒤 다른 작업이 같은 거래를 먼저 되찾으면 판정이 달라져 needs_review이고 아무것도 쓰지 않는다.
select pg_temp.save(14, pg_temp.job('14a', pg_temp.b('14A', pg_temp.bank(14), 1, 11, pg_temp.w(8, '4500'))));
select pg_temp.mark(14, pg_temp.entry_of(14, '14A'), 'memo');
select pg_temp.cancel(14, '14A');
insert into kept select '14p', pg_temp.preview(14, pg_temp.job('14b', pg_temp.b('14B', pg_temp.bank(14), 1, 16,
  pg_temp.w(8, '4500'))))::text;
select pg_temp.save(14, pg_temp.job('14c', pg_temp.b('14C', pg_temp.bank(14), 1, 21, pg_temp.w(8, '4500'))));
insert into kept select '14s', pg_temp.snapshot(14);
select is(
  (select format('%s %s', p ->> 'status', pg_temp.rows_of(p))
   from (select pg_temp.save_with(14, pg_temp.job('14b', pg_temp.b('14B', pg_temp.bank(14), 1, 16, pg_temp.w(8, '4500'))),
     (select v::jsonb ->> 'comparison' from kept where name = '14p')) as p) s),
  'needs_review existing:occurrence',
  'R6 미리보기 뒤 후보가 다른 작업에 되찾아지면 needs_review와 최신 판정이다'
);
select is(
  format('%s | %s | %s', pg_temp.snapshot(14) = (select v from kept where name = '14s'),
    pg_temp.entry_of(14, '14C') = pg_temp.entry_of(14, '14A'), pg_temp.state(14)),
  't | t | 1 / 1 / 1 / 4500 / 4500',
  'R6 needs_review는 무변경이고 먼저 저장한 작업이 원래 거래를 되찾았다'
);

-- 오래된 확인. 모호한 미리보기를 확인했지만 그사이 같은 조건의 거래가 활성이 되면 확인과 상관없이 needs_review다.
select pg_temp.save(15, pg_temp.job('15a', pg_temp.b('15A', pg_temp.card(15), 1, 32, pg_temp.r(10, '4500'), pg_temp.r(10, '4500'))));
select pg_temp.cancel(15, '15A');
insert into kept select '15p', pg_temp.preview(15, pg_temp.job('15b', pg_temp.b('15B', pg_temp.card(15), 2, 32,
  pg_temp.r(10, '4500'))))::text;
select pg_temp.save(15, pg_temp.job('15c', pg_temp.b('15C', pg_temp.card(15), 3, 32, pg_temp.r(10, '4500'), pg_temp.r(10, '4500'))), true);
insert into kept select '15s', pg_temp.snapshot(15);
select is(
  (select format('%s %s %s', (select pg_temp.restore_of(v::jsonb) from kept where name = '15p'), p ->> 'status', pg_temp.rows_of(p))
   from (select pg_temp.save_with(15, pg_temp.job('15b', pg_temp.b('15B', pg_temp.card(15), 2, 32, pg_temp.r(10, '4500'))),
     (select v::jsonb ->> 'comparison' from kept where name = '15p'), true) as p) s),
  'true 1 [0:1:2:multiple_candidates] needs_review existing:occurrence',
  'R6 오래된 확인으로는 저장하지 않고 최신 판정을 돌려준다'
);
select is(pg_temp.snapshot(15), (select v from kept where name = '15s'), 'R6 오래된 확인의 저장 요청은 아무것도 쓰지 않는다');

-- 취소한 작업의 원래 저장 요청 재전송은 already_saved이고 되살리지 않는다. 새 작업에서만 되찾는다.
insert into kept select '16p', pg_temp.preview(16, pg_temp.job('16a', pg_temp.b('16A', pg_temp.bank(16), 1, 11,
  pg_temp.w(8, '4500'))))::text;
select pg_temp.save_with(16, pg_temp.job('16a', pg_temp.b('16A', pg_temp.bank(16), 1, 11, pg_temp.w(8, '4500'))),
  (select v::jsonb ->> 'comparison' from kept where name = '16p'));
select pg_temp.mark(16, pg_temp.entry_of(16, '16A'), 'memo');
select pg_temp.cancel(16, '16A');
insert into kept select '16s', pg_temp.snapshot(16);
select is(
  (select format('%s | %s | %s', p ->> 'status', pg_temp.snapshot(16) = (select v from kept where name = '16s'), pg_temp.state(16))
   from (select pg_temp.save_with(16, pg_temp.job('16a', pg_temp.b('16A', pg_temp.bank(16), 1, 11, pg_temp.w(8, '4500'))),
     (select v::jsonb ->> 'comparison' from kept where name = '16p')) as p) s),
  'already_saved | t | 0 / 0 / 1 / - / -',
  'R6 취소한 작업의 원래 저장 요청을 다시 보내면 already_saved이고 아무것도 되살리지 않는다'
);
select pg_temp.save(16, pg_temp.job('16b', pg_temp.b('16B', pg_temp.bank(16), 1, 16, pg_temp.w(8, '4500'))));
select is(
  format('%s | %s | %s', pg_temp.entry_of(16, '16B') = pg_temp.entry_of(16, '16A'), pg_temp.user_of(16, pg_temp.entry_of(16, '16B')),
    pg_temp.state(16)),
  't | purchase memo food.cafe user | 1 / 1 / 1 / 4500 / 4500',
  'R6 같은 자료를 새 작업으로 저장하면 그때 되찾는다'
);

-- 확인으로 활성 거래와의 중복 차단(occurrence_conflict)을 우회할 수 없다. 같은 순번의 근거가 서로 다른 활성 거래를 가리키는
-- 상태는 정상 경로로 생기지 않아 관리자 권한으로 만든다.
select pg_temp.save(17, pg_temp.job('17a', pg_temp.b('17A', pg_temp.card(17), 1, 32, pg_temp.r(10, '4500'))));
insert into public.import_jobs (owner_id, id, request_digest, result) values (pg_temp.owner(17), pg_temp.id('17x'), '\x00', '{}');
insert into public.batches (owner_id, id, source, job_id, instrument_id, range_start, range_end, full_range,
  parser_version, content_digest)
values (pg_temp.owner(17), pg_temp.id('17X'), 'file', pg_temp.id('17x'), pg_temp.card(17), '2026-12-01', '2026-12-31', true,
  'fixture-1', '\x02');
insert into public.entries (owner_id, id) values (pg_temp.owner(17), pg_temp.id('17e'));
insert into public.evidence (owner_id, batch_id, row_no, entry_id, day, time_key, merchant, kind, status, amount_krw, occurrence)
values (pg_temp.owner(17), pg_temp.id('17X'), 1, pg_temp.id('17e'), '2026-12-10', '09:30', 'cafe', 'purchase', 'confirmed', 4500, 1);
insert into kept select '17s', pg_temp.snapshot(17);
select is(
  format('%s | %s | %s',
    pg_temp.preview(17, pg_temp.job('17b', pg_temp.b('17B', pg_temp.card(17), 2, 30, pg_temp.r(10, '4500')))) #>> '{batches,0,reason}',
    pg_temp.try('authenticated', pg_temp.owner(17), format('select public.save_import(1, %L::jsonb, %L, true)',
      pg_temp.job('17b', pg_temp.b('17B', pg_temp.card(17), 2, 30, pg_temp.r(10, '4500'))), repeat('0', 64))),
    pg_temp.snapshot(17) = (select v from kept where name = '17s')),
  'occurrence_conflict | MF001 | t',
  'R6 확인을 보내도 활성 거래와의 대응이 모호한 파일은 MF001로 거절하고 아무것도 쓰지 않는다'
);

-- 저장하되 오류면 {"status": SQLSTATE}를 돌려준다(실패하는 회귀 시험이 파일 전체를 멈추지 않게 한다).
create function pg_temp.try_save(n integer, p_job jsonb, p_comparison text, p_confirmed boolean) returns jsonb
language plpgsql as $$
begin
  return pg_temp.save_with(n, p_job, p_comparison, p_confirmed);
exception when others then
  perform pg_temp.act_as('none', null);
  return jsonb_build_object('status', sqlstate);
end $$;

-- 확인은 확인한 입력에만 유효하다(Codex 검토 M1). 승인번호 0001을 취소하고 0002로 미리보기·확인한 뒤 0003으로 저장하거나,
-- 조회 기간을 바꿔 저장하면 판정·대상이 같아도 needs_review이고 아무것도 쓰지 않는다. 확인한 입력 그대로면 저장한다.
select pg_temp.save(19, pg_temp.job('19a', pg_temp.b('19A', pg_temp.card(19), 1, 32, pg_temp.r(10, '4500', '{"approvalNo": "0001"}'))));
select pg_temp.mark(19, pg_temp.entry_of(19, '19A'), 'approved');
select pg_temp.cancel(19, '19A');
insert into kept select '19p', pg_temp.preview(19, pg_temp.job('19b', pg_temp.b('19B', pg_temp.card(19), 2, 32,
  pg_temp.r(10, '4500', '{"approvalNo": "0002"}'))))::text;
insert into kept select '19s', pg_temp.snapshot(19);
select is(
  concat_ws(' | ',
    (select pg_temp.restore_of(v::jsonb) from kept where name = '19p'),
    (select format('%s %s', p ->> 'status', pg_temp.restore_of(p))
     from (select pg_temp.try_save(19, pg_temp.job('19b', pg_temp.b('19B', pg_temp.card(19), 2, 32,
       pg_temp.r(10, '4500', '{"approvalNo": "0003"}'))), (select v::jsonb ->> 'comparison' from kept where name = '19p'), true) as p) s),
    (select p ->> 'status'
     from (select pg_temp.try_save(19, pg_temp.job('19b', pg_temp.b('19B', pg_temp.card(19), 3, 32,
       pg_temp.r(10, '4500', '{"approvalNo": "0002"}'))), (select v::jsonb ->> 'comparison' from kept where name = '19p'), true) as p) s),
    (pg_temp.snapshot(19) = (select v from kept where name = '19s'))::text),
  'true 1 [0:1:1:approval_conflict] | needs_review true 1 [0:1:1:approval_conflict] | needs_review | true',
  'M1 확인한 미리보기와 승인번호나 조회 기간이 다른 입력은 같은 판정이어도 needs_review이고 아무것도 쓰지 않는다'
);
select is(
  (select format('%s | %s | %s | %s', p ->> 'status', pg_temp.entry_of(19, '19B') = pg_temp.entry_of(19, '19A'),
     pg_temp.user_of(19, pg_temp.entry_of(19, '19A')), pg_temp.state(19))
   from (select pg_temp.try_save(19, pg_temp.job('19b', pg_temp.b('19B', pg_temp.card(19), 2, 32,
     pg_temp.r(10, '4500', '{"approvalNo": "0002"}'))), (select v::jsonb ->> 'comparison' from kept where name = '19p'), true) as p) s),
  'saved | f | purchase approved food.cafe user | 1 / 1 / 2 / 4500 / -',
  'M1 확인한 입력 그대로 저장하면 새 거래로 저장하고 비활성 거래의 수정은 그대로 둔다'
);
-- 무관한 원장 변경(같은 카드의 다른 거래 저장)은 확인을 무효로 만들지 않는다(A7 유지).
select pg_temp.save(20, pg_temp.job('20a', pg_temp.b('20A', pg_temp.card(20), 1, 32, pg_temp.r(10, '4500', '{"approvalNo": "0001"}'))));
select pg_temp.cancel(20, '20A');
insert into kept select '20p', pg_temp.preview(20, pg_temp.job('20b', pg_temp.b('20B', pg_temp.card(20), 2, 32,
  pg_temp.r(10, '4500', '{"approvalNo": "0002"}'))))::text;
select pg_temp.save(20, pg_temp.job('20c', pg_temp.b('20C', pg_temp.card(20), 1, 32, pg_temp.r(20, '7000', '{"merchant": "book"}'))));
select is(
  (select format('%s %s', p ->> 'status', p #>> '{total,newEntries}')
   from (select pg_temp.try_save(20, pg_temp.job('20b', pg_temp.b('20B', pg_temp.card(20), 2, 32,
     pg_temp.r(10, '4500', '{"approvalNo": "0002"}'))), (select v::jsonb ->> 'comparison' from kept where name = '20p'), true) as p) s),
  'saved 1',
  'M1 확인한 입력이 같으면 무관한 원장 변경 뒤에도 다시 확인하지 않고 저장한다'
);

-- ── 계약 ──
-- 확인 인자를 주지 않는 3인자 호출은 확인하지 않은 것과 같다. 모호하지 않은 작업은 그대로 저장한다.
select pg_temp.save(18, pg_temp.job('18a', pg_temp.b('18A', pg_temp.card(18), 1, 32, pg_temp.r(10, '4500'), pg_temp.r(10, '4500'))));
select pg_temp.cancel(18, '18A');
create function pg_temp.save3(n integer, p_job jsonb) returns text
language plpgsql as $$
declare
  v_comparison text := pg_temp.preview(n, p_job) ->> 'comparison';
  v text;
begin
  perform pg_temp.act_as('authenticated', pg_temp.owner(n));
  v := public.save_import(1, p_job, v_comparison) ->> 'status';
  perform pg_temp.act_as('none', null);
  return v;
end $$;
select is(
  concat_ws(' / ',
    pg_temp.save3(18, pg_temp.job('18b', pg_temp.b('18B', pg_temp.card(18), 2, 32, pg_temp.r(10, '4500')))),
    pg_temp.save3(18, pg_temp.job('18c', pg_temp.b('18C', pg_temp.card(18), 2, 32, pg_temp.r(11, '6000'))))),
  'needs_confirmation / saved',
  '확인 인자 없이 부르면 확인하지 않은 것이다. 모호한 작업은 needs_confirmation, 모호하지 않은 작업은 saved다'
);
-- 공개 저장 함수는 4인자 하나뿐이다(3인자 호출은 기본값으로 같은 함수를 부른다). 비공개 함수는 ledger_writer 소유다.
select is(
  (select string_agg(format('%s.%s(%s) %s %s', s.nspname, p.proname, pg_get_function_identity_arguments(p.oid),
      pg_get_userbyid(p.proowner), p.prosecdef), ' | ' order by s.nspname)
   from pg_proc p join pg_namespace s on s.oid = p.pronamespace
   where p.proname = 'save_import' and s.nspname in ('public', 'private')),
  'private.save_import(p_generation integer, p_job jsonb, p_comparison text, p_confirmed boolean, p_suggestions jsonb) ledger_writer t | '
    || 'public.save_import(p_generation integer, p_job jsonb, p_comparison text, p_confirmed boolean, p_suggestions jsonb) postgres f',
  '저장 함수는 공개·비공개 각각 확인 인자가 있는 하나뿐이고 비공개 함수만 ledger_writer 권한으로 실행된다'
);

select * from finish();
rollback;
