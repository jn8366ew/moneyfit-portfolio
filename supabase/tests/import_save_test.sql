-- 가져오기 작업 저장(public.save_import). 한 트랜잭션에서 잠금 → 재시도 대조 → 재판정 → 비교 → 저장한다.
-- 2026-12-20 범위 축소(ADR-012): 보류·보류 상대·후보·알림을 저장하지 않는다. 같은 금융수단의 파일은 한 작업에 하나다.
-- 저장은 실제 함수로 한다. 사용자 판단(유형·메모·카테고리)과 비활성 배치처럼 이후 단계가 만드는 상태만 관리자 권한으로 준비한다.
begin;
select plan(45);

-- 시나리오마다 다른 소유자를 쓴다. n은 소유자 번호다.
create function pg_temp.owner(n integer) returns uuid language sql immutable as
$$ select ('a0000000-0000-4000-8000-00000008' || lpad(n::text, 4, '0'))::uuid $$;
create function pg_temp.card(n integer) returns uuid language sql immutable as
$$ select ('c0000000-0000-4000-8000-00000008' || lpad(n::text, 4, '0'))::uuid $$;
create function pg_temp.card2(n integer) returns uuid language sql immutable as
$$ select ('d0000000-0000-4000-8000-00000008' || lpad(n::text, 4, '0'))::uuid $$;
create function pg_temp.bank(n integer) returns uuid language sql immutable as
$$ select ('b0000000-0000-4000-8000-00000008' || lpad(n::text, 4, '0'))::uuid $$;
-- 이름으로 작업·배치의 ID를 만든다.
create function pg_temp.id(p_name text) returns uuid language sql immutable as
$$ select md5('import-save-test:' || p_name)::uuid $$;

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

-- 소유자 40은 원장이 없다.
insert into auth.users (id) select pg_temp.owner(n) from generate_series(1, 40) n;
insert into public.ledgers (owner_id) select pg_temp.owner(n) from generate_series(1, 40) n where n <> 40;
insert into public.instruments (owner_id, id, institution, alias, request_id, request_digest)
select pg_temp.owner(n), i.id, i.institution, '수단', gen_random_uuid(), 'x'
from generate_series(1, 40) n
cross join lateral (values (pg_temp.card(n), 'hyundai_card'), (pg_temp.card2(n), 'hyundai_card'), (pg_temp.bank(n), 'hana_bank'))
  as i (id, institution)
where n <> 40;

-- 현대카드 행 하나. 날짜는 12월 p_day일이다. p_extra로 열을 바꾼다.
create function pg_temp.r(p_day integer, p_amount text, p_extra jsonb default '{}') returns jsonb
language sql immutable as $$
  select jsonb_build_object(
    'rowNo', 0, 'day', (date '2026-11-30' + p_day)::text, 'timeKey', '09:30', 'merchant', 'cafe',
    'kind', 'purchase', 'status', 'confirmed', 'amountKrw', p_amount, 'originalAmount', null,
    'originalCurrency', null, 'bankOutflow', false, 'approvalNo', null
  ) || p_extra
$$;
-- 하나은행 출금 행 하나
create function pg_temp.w(p_day integer, p_amount text, p_extra jsonb default '{}') returns jsonb
language sql immutable as $$
  select pg_temp.r(p_day, p_amount,
    '{"timeKey": "09:30:00", "merchant": "market", "kind": "unresolved", "bankOutflow": true}'::jsonb || p_extra)
$$;

-- 배치 하나. 범위는 12월 p_from일부터 p_until일 전까지이고 행 번호는 순서대로 1부터다.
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
-- 4,500원 같은 행 p_count건짜리 카드 배치(8~21일)
create function pg_temp.same(p_name text, n integer, p_count integer) returns jsonb language sql immutable as $$
  select pg_temp.b(p_name, pg_temp.card(n), 8, 22, variadic array(select pg_temp.r(10, '4500') from generate_series(1, p_count)))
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

-- 저장. 실제로 저장했으면 그 소유자의 배치 시각을 한 시간 앞으로 옮겨 다음 저장이 나중에 일어난 것처럼 만든다.
-- (시험 전체가 한 트랜잭션이라 now()가 모두 같다.)
create function pg_temp.save_with(n integer, p_job jsonb, p_comparison text, p_generation integer default 1) returns jsonb
language plpgsql as $$
declare
  v_result jsonb;
begin
  perform pg_temp.act_as('authenticated', pg_temp.owner(n));
  v_result := public.save_import(p_generation, p_job, p_comparison);
  perform pg_temp.act_as('none', null);
  if v_result ->> 'status' <> 'saved' then
    return v_result;
  end if;
  update public.batches set imported_at = imported_at - interval '1 hour', precedence_at = precedence_at - interval '1 hour'
  where owner_id = pg_temp.owner(n);
  return v_result;
end $$;

-- 미리보기 직후 그 비교값으로 저장한다.
create function pg_temp.save(n integer, p_job jsonb) returns jsonb language sql as
$$ select pg_temp.save_with(n, p_job, pg_temp.preview(n, p_job) ->> 'comparison') $$;

-- 저장을 부른 결과의 SQLSTATE. 성공하면 ok다.
create function pg_temp.error_of(p_sub uuid, p_job jsonb, p_comparison text, p_generation integer default 1) returns text
language plpgsql as $$
begin
  perform pg_temp.act_as('authenticated', p_sub);
  perform public.save_import(p_generation, p_job, p_comparison);
  perform pg_temp.act_as('none', null);
  return 'ok';
exception when others then
  perform pg_temp.act_as('none', null);
  return sqlstate;
end $$;

-- 사용자가 본 원장. "활성 근거 / 유효 거래 / 확인된 소비 / 총출금"
create function pg_temp.state(n integer) returns text
language plpgsql as $$
declare
  v_evidence integer;
  v_row text;
begin
  select count(*) into v_evidence
  from public.evidence e join public.batches b on b.owner_id = e.owner_id and b.id = e.batch_id
  where e.owner_id = pg_temp.owner(n) and b.active;
  perform pg_temp.act_as('authenticated', pg_temp.owner(n));
  select format('%s / %s / %s / %s', v_evidence, t.entry_count, coalesce(t.spend_krw, '-'), coalesce(t.outflow_krw, '-'))
  into v_row from public.spending_totals t;
  perform pg_temp.act_as('none', null);
  return v_row;
end $$;

-- 표별 행 수. "작업 배치 근거 거래"
create function pg_temp.counts(n integer) returns text language sql as $$
  select format('%s %s %s %s',
    (select count(*) from public.import_jobs where owner_id = pg_temp.owner(n)),
    (select count(*) from public.batches where owner_id = pg_temp.owner(n)),
    (select count(*) from public.evidence where owner_id = pg_temp.owner(n)),
    (select count(*) from public.entries where owner_id = pg_temp.owner(n)))
$$;

-- 한 소유자의 모든 원장 표 내용
create function pg_temp.snapshot(n integer) returns text language sql as $$
  select md5(coalesce(string_agg(x, '|' order by x), '')) from (
    select owner_id, t::text as x from public.ledgers t
    union all select owner_id, t::text from public.instruments t
    union all select owner_id, t::text from public.import_jobs t
    union all select owner_id, t::text from public.batches t
    union all select owner_id, t::text from public.entries t
    union all select owner_id, t::text from public.evidence t
  ) s
  where s.owner_id = pg_temp.owner(n)
$$;

-- 7단계 취소 함수를 만들지 않으므로 비활성 상태는 관리자 권한으로 준비한다.
create function pg_temp.cancel(n integer, p_batch text) returns void language sql as $$
  update public.batches set active = false where owner_id = pg_temp.owner(n) and id = pg_temp.id(p_batch);
$$;

create function pg_temp.entry_of(n integer, p_batch text, p_row integer default 1) returns uuid language sql as $$
  select entry_id from public.evidence where owner_id = pg_temp.owner(n) and batch_id = pg_temp.id(p_batch) and row_no = p_row
$$;

-- 저장 결과 한 줄. "상태 신규/기존 | 새 거래 되찾은 거래 변경 거래 기존 행 | 소비 증감 출금 증감"
create function pg_temp.result_line(p jsonb) returns text language sql immutable as $$
  select format('%s %s/%s | %s %s %s %s | %s %s', p ->> 'status', p -> 'summary' -> 'new' ->> 'count',
    p -> 'summary' -> 'existing' ->> 'count', p -> 'total' ->> 'newEntries', p -> 'total' ->> 'reusedEntries',
    p -> 'total' ->> 'changedEntries', p -> 'total' ->> 'existingRows', p -> 'total' ->> 'spendingDeltaKrw',
    p -> 'total' ->> 'outflowDeltaKrw')
$$;

create function pg_temp.outcomes_line(p jsonb) returns text language sql immutable as $$
  select string_agg(format('%s:%s', x ->> 'outcome', coalesce(x ->> 'reason', '-')), ',' order by bn, rn)
  from jsonb_array_elements(p -> 'batches') with ordinality bt (b, bn), jsonb_array_elements(b -> 'rows') with ordinality rt (x, rn)
$$;

create temp table saved (name text primary key, p jsonb);
create temp table previews (name text primary key, p jsonb);
create temp table snaps (name text primary key, s text);

-- 4.1 반복 거래와 재시도. 빈 원장에서 같은 카드, 같은 날·시각·가맹점·4,500원 행만 넣는다.
-- 단계마다 "미리보기 신규/기존 > 저장 결과 > 원장"을 적는다.
create function pg_temp.step(n integer, p_job jsonb) returns text language plpgsql as $$
declare
  v_preview jsonb := pg_temp.preview(n, p_job);
  v_saved jsonb := pg_temp.save_with(n, p_job, v_preview ->> 'comparison');
begin
  insert into saved values (p_job ->> 'jobId', v_saved) on conflict (name) do update set p = excluded.p;
  return format('%s/%s > %s > %s', v_preview -> 'summary' -> 'new' ->> 'count', v_preview -> 'summary' -> 'existing' ->> 'count',
    pg_temp.result_line(v_saved), pg_temp.state(n));
end $$;
select is(
  concat_ws(' || ',
    pg_temp.step(1, pg_temp.job('1a', pg_temp.same('1A', 1, 2))),
    pg_temp.step(1, pg_temp.job('1b', pg_temp.same('1B', 1, 3))),
    pg_temp.step(1, pg_temp.job('1c', pg_temp.same('1C', 1, 1))),
    pg_temp.step(1, pg_temp.job('1b2', pg_temp.same('1B2', 1, 3)))),
  '2/0 > saved 2/0 | 2 0 0 0 | 9000 0 > 2 / 2 / 9000 / - || '
    || '1/2 > saved 1/2 | 1 0 0 2 | 4500 0 > 5 / 3 / 13500 / - || '
    || '0/1 > saved 0/1 | 0 0 0 1 | 0 0 > 6 / 3 / 13500 / - || '
    || '0/3 > saved 0/3 | 0 0 0 3 | 0 0 > 9 / 3 / 13500 / -',
  '4.1 반복 거래: A 2건·B 3건·C 1건·B 재업로드를 차례로 저장하면 신규 2·1·0·0, 활성 근거 2→5→6→9, 거래 2→3→3→3, 소비 9,000→13,500원이다'
);
insert into snaps select '1', pg_temp.snapshot(1);
select is(
  (select format('%s | %s | %s', pg_temp.result_line(x), (x - 'status') = (p - 'status'), pg_temp.counts(1))
   from saved, lateral (select pg_temp.save_with(1, pg_temp.job('1b2', pg_temp.same('1B2', 1, 3)), 'stale') as x) y
   where name = pg_temp.id('1b2')::text)
  || ' | ' || (pg_temp.snapshot(1) = (select s from snaps where name = '1')),
  'already_saved 0/3 | 0 0 0 3 | 0 0 | t | 4 4 9 3 | true',
  '4.1 재시도: 직전 요청을 같은 ID로 재전송하면 비교값과 관계없이 저장 당시 결과가 그대로 오고 작업·배치·근거·거래가 그대로다'
);
select is(
  (select string_agg(format('%s:%s', e.row_no, e.occurrence), ',' order by e.row_no)
   from public.evidence e where e.owner_id = pg_temp.owner(1) and e.batch_id = pg_temp.id('1B2'))
  || ' ' ||
  (select count(distinct e.entry_id) from public.evidence e where e.owner_id = pg_temp.owner(1) and e.batch_id = pg_temp.id('1B2')),
  '1:1,2:2,3:3 3',
  '4.1 반복 거래: 한 파일의 같은 행 세 건은 순번 1·2·3으로 서로 다른 거래 세 건에 붙는다'
);

-- 3건 → 2건 역순. 승인번호만 달라도 기존 첫째·둘째 거래 ID와 각 순번이 유지된다.
select pg_temp.save(2, pg_temp.job('2a', pg_temp.b('2A', pg_temp.card(2), 1, 15,
  pg_temp.r(10, '4500', '{"approvalNo": "0011"}'), pg_temp.r(10, '4500', '{"approvalNo": "0012"}'),
  pg_temp.r(10, '4500', '{"approvalNo": "0013"}'))));
insert into saved select '2b', pg_temp.save(2, pg_temp.job('2b', pg_temp.b('2B', pg_temp.card(2), 8, 22,
  pg_temp.r(10, '4500', '{"approvalNo": "0098"}'), pg_temp.r(10, '4500', '{"approvalNo": "0099"}'))));
select is(
  (select pg_temp.result_line(p) from saved where name = '2b') || ' | ' ||
  (select string_agg(format('%s:%s:%s:%s', e.row_no, e.entry_id = pg_temp.entry_of(2, '2A', e.row_no), e.approval_no, e.occurrence),
     ',' order by e.row_no)
   from public.evidence e where e.owner_id = pg_temp.owner(2) and e.batch_id = pg_temp.id('2B'))
  || ' | ' || pg_temp.state(2),
  'saved 0/2 | 0 0 0 2 | 0 0 | 1:t:0098:1,2:t:0099:2 | 5 / 3 / 13500 / -',
  '3건 뒤 2건: 신규 0건·새 근거 2건이고 승인번호만 달라도 첫째·둘째 거래 ID와 순번이 유지되며 승인번호의 앞자리 0을 보존한다'
);

-- 하나은행: 같은 초의 동일 출금 두 건, 같은 분에 초가 다른 출금, 빈 적요
insert into saved select '3a', pg_temp.save(3, pg_temp.job('3a', pg_temp.b('3A', pg_temp.bank(3), 1, 15,
  pg_temp.w(10, '10000', '{"timeKey": "14:22:09", "merchant": ""}'), pg_temp.w(10, '10000', '{"timeKey": "14:22:09", "merchant": ""}'),
  pg_temp.w(10, '8000', '{"timeKey": "12:30:15"}'), pg_temp.w(10, '8000', '{"timeKey": "12:30:48"}'))));
insert into saved select '3b', pg_temp.save(3, pg_temp.job('3b', pg_temp.b('3B', pg_temp.bank(3), 8, 22,
  pg_temp.w(10, '8000', '{"timeKey": "12:30:48"}'), pg_temp.w(10, '10000', '{"timeKey": "14:22:09", "merchant": ""}'),
  pg_temp.w(10, '10000', '{"timeKey": "14:22:09", "merchant": ""}'), pg_temp.w(10, '8000', '{"timeKey": "12:30:15"}'))));
select is(
  concat_ws(' | ', (select pg_temp.result_line(p) from saved where name = '3a'), (select pg_temp.result_line(p) from saved where name = '3b'),
    pg_temp.state(3),
    (select string_agg(format('[%s]', e.merchant), '') from public.evidence e
     where e.owner_id = pg_temp.owner(3) and e.batch_id = pg_temp.id('3A') and e.amount_krw = 10000)),
  'saved 4/0 | 4 0 0 0 | 0 36000 | saved 0/4 | 0 0 0 4 | 0 0 | 8 / 4 / 0 / 36000 | [][]',
  '하나은행: 같은 초의 같은 출금 두 건과 초가 다른 출금이 각각 남고, 겹치는 파일을 다시 넣어도 출금이 늘지 않으며 빈 적요는 빈 문자열이다'
);

-- 서로 다른 수단의 같은 거래는 각각 신규다. 같은 기관의 다른 카드는 한 작업에 넣을 수 있다.
select is(
  pg_temp.result_line(pg_temp.save(4, pg_temp.job('4', pg_temp.b('4A', pg_temp.card(4), 1, 15, pg_temp.r(10, '4500')),
    pg_temp.b('4B', pg_temp.card2(4), 1, 15, pg_temp.r(10, '4500'))))) || ' | ' || pg_temp.state(4),
  'saved 2/0 | 2 0 0 0 | 9000 0 | 2 / 2 / 9000 / -',
  '서로 다른 카드의 같은 거래는 같은 작업에서 각각 신규로 저장된다'
);

-- 같은 수단의 두 파일: 같은 작업에서는 거절하고, 별도 작업에서는 중복 합산을 막는다.
insert into snaps select '5', pg_temp.snapshot(5);
select is(
  pg_temp.error_of(pg_temp.owner(5), pg_temp.job('5', pg_temp.b('5A', pg_temp.card(5), 1, 15, pg_temp.r(10, '4500')),
    pg_temp.b('5B', pg_temp.card(5), 8, 22, pg_temp.r(10, '4500'))), repeat('0', 64))
  || ' ' || (pg_temp.snapshot(5) = (select s from snaps where name = '5')),
  'MF001 true',
  '같은 금융수단의 파일 두 개를 한 작업에 넣으면 MF001이고 아무것도 저장하지 않는다'
);
select is(
  concat_ws(' | ',
    pg_temp.result_line(pg_temp.save(5, pg_temp.job('5a', pg_temp.b('5A', pg_temp.card(5), 1, 15, pg_temp.r(10, '4500'))))),
    pg_temp.result_line(pg_temp.save(5, pg_temp.job('5b', pg_temp.b('5B', pg_temp.card(5), 8, 22, pg_temp.r(10, '4500'))))),
    pg_temp.state(5)),
  'saved 1/0 | 1 0 0 0 | 4500 0 | saved 0/1 | 0 0 0 1 | 0 0 | 2 / 1 / 4500 / -',
  '같은 수단의 겹치는 두 파일을 별도 작업으로 저장하면 공통 거래는 한 건이고 두 번째 작업의 증감은 0원이다'
);

-- 사례 8: 오류 파일이 있으면 전체를 반영하지 않는다. 정상 카드+오류 은행, 정상 은행+오류 카드 모두.
select pg_temp.save(6, pg_temp.job('6p', pg_temp.b('6P', pg_temp.card(6), 1, 15, pg_temp.r(3, '1000'))));
insert into snaps select '6', pg_temp.snapshot(6);
select is(
  concat_ws(' ',
    pg_temp.error_of(pg_temp.owner(6), pg_temp.job('6a', pg_temp.b('6C', pg_temp.card(6), 1, 15, pg_temp.r(10, '4500')),
      pg_temp.b('6W', pg_temp.bank(6), 1, 15, pg_temp.w(20, '3000'))), repeat('0', 64)),
    pg_temp.error_of(pg_temp.owner(6), pg_temp.job('6b', pg_temp.b('6W', pg_temp.bank(6), 1, 15, pg_temp.w(10, '3000')),
      pg_temp.b('6C', pg_temp.card(6), 1, 15, pg_temp.r(10, '4500', '{"timeKey": "09:30:00"}'))), repeat('0', 64)),
    pg_temp.error_of(pg_temp.owner(6), pg_temp.job('6c', pg_temp.b('6C', pg_temp.card(6), 1, 15, pg_temp.r(10, '4500')),
      jsonb_set(pg_temp.b('6W', pg_temp.bank(6), 1, 15, pg_temp.w(10, '3000')), '{rows,0,rowNo}', '1.5')), repeat('0', 64)),
    (pg_temp.snapshot(6) = (select s from snaps where name = '6'))::text, pg_temp.state(6)),
  'MF001 MF001 MF001 true 1 / 1 / 1000 / -',
  '사례 8: 범위 밖 은행 행, 형식이 틀린 카드 행, 소수 행 번호가 있는 파일이 섞이면 MF001이고 작업·배치·근거·거래·합계가 그대로다'
);
select is(
  (select format('%s %s', pg_temp.result_line(x), pg_temp.state(6))
   from (select pg_temp.save(6, pg_temp.job('6d', pg_temp.b('6C', pg_temp.card(6), 1, 15, pg_temp.r(10, '4500')))) as x) s),
  'saved 1/0 | 1 0 0 0 | 4500 0 2 / 2 / 5500 / -',
  '사례 8: 오류 파일을 빼고 정상 파일만 새로 미리본 비교값으로 저장하면 한 번만 반영된다'
);

-- 사례 9(재시도): 같은 ID에 다른 행·다른 범위·빠진 파일, 다른 작업에서 배치 ID를 재사용하면 MF002다.
insert into saved select '7', pg_temp.save(7, pg_temp.job('7', pg_temp.b('7A', pg_temp.card(7), 1, 15,
  pg_temp.r(10, '4500'), pg_temp.r(11, '3000')), pg_temp.b('7B', pg_temp.bank(7), 1, 15, pg_temp.w(12, '7000'))));
insert into snaps select '7', pg_temp.snapshot(7);
select is(
  concat_ws(' ',
    pg_temp.error_of(pg_temp.owner(7), pg_temp.job('7', pg_temp.b('7A', pg_temp.card(7), 1, 15,
      pg_temp.r(10, '4500'), pg_temp.r(11, '3001')), pg_temp.b('7B', pg_temp.bank(7), 1, 15, pg_temp.w(12, '7000'))), 'x'),
    pg_temp.error_of(pg_temp.owner(7), pg_temp.job('7', pg_temp.b('7A', pg_temp.card(7), 1, 16,
      pg_temp.r(10, '4500'), pg_temp.r(11, '3000')), pg_temp.b('7B', pg_temp.bank(7), 1, 15, pg_temp.w(12, '7000'))), 'x'),
    pg_temp.error_of(pg_temp.owner(7), pg_temp.job('7', pg_temp.b('7A', pg_temp.card(7), 1, 15,
      pg_temp.r(10, '4500'), pg_temp.r(11, '3000'))), 'x'),
    pg_temp.error_of(pg_temp.owner(7), pg_temp.job('7x', pg_temp.b('7A', pg_temp.card(7), 1, 15,
      pg_temp.r(10, '4500'), pg_temp.r(11, '3000'))), 'x'),
    (pg_temp.snapshot(7) = (select s from snaps where name = '7'))::text),
  'MF002 MF002 MF002 MF002 true',
  '사례 9: 같은 작업 ID에 다른 행·다른 범위·빠진 파일을 보내거나 배치 ID만 다른 작업에서 재사용하면 MF002이고 변경이 없다'
);
select is(
  (select format('%s %s', pg_temp.result_line(x), (x - 'status') = (p - 'status'))
   from saved, lateral (select pg_temp.save_with(7, jsonb_set(pg_temp.job('7', pg_temp.b('7A', pg_temp.card(7), 1, 15,
     pg_temp.r(10, '4500'), pg_temp.r(11, '3000')), pg_temp.b('7B', pg_temp.bank(7), 1, 15, pg_temp.w(12, '7000'))),
     '{jobId}', to_jsonb(upper(pg_temp.id('7')::text))), null) as x) y
   where name = '7'),
  'already_saved 3/0 | 3 0 0 0 | 7500 7000 t',
  '사례 9: UUID 대소문자만 다른 같은 요청의 재전송도 비교값 없이 저장 당시 결과를 돌려준다'
);

-- 사례 10: 두 사용자가 같은 작업·배치 ID와 같은 행을 저장해도 각자 신규다.
select is(
  (select string_agg(pg_temp.result_line(s), ' || ' order by n)
   from (select n, pg_temp.save(n, pg_temp.job('10', pg_temp.b('10A', pg_temp.card(n), 1, 15, pg_temp.r(10, '4500')))) s
         from generate_series(8, 9) n) x),
  'saved 1/0 | 1 0 0 0 | 4500 0 || saved 1/0 | 1 0 0 0 | 4500 0',
  '사례 10: 두 사용자가 같은 작업·배치 ID와 같은 행을 저장해도 각자 신규로 저장된다'
);

-- A7: 두 파일 미리보기 뒤 다른 작업이 한 파일의 거래를 먼저 저장한다.
insert into previews select '11', pg_temp.preview(11, pg_temp.job('11', pg_temp.b('11A', pg_temp.card(11), 1, 15,
  pg_temp.r(10, '4500')), pg_temp.b('11B', pg_temp.bank(11), 1, 15, pg_temp.w(10, '30000'))));
select pg_temp.save(11, pg_temp.job('11g', pg_temp.b('11G', pg_temp.card(11), 5, 20, pg_temp.r(10, '4500'))));
insert into snaps select '11', pg_temp.snapshot(11);
insert into saved select '11', pg_temp.save_with(11, pg_temp.job('11', pg_temp.b('11A', pg_temp.card(11), 1, 15,
  pg_temp.r(10, '4500')), pg_temp.b('11B', pg_temp.bank(11), 1, 15, pg_temp.w(10, '30000'))),
  (select p ->> 'comparison' from previews where name = '11'));
select is(
  (select format('%s %s %s %s %s', p ->> 'status', pg_temp.snapshot(11) = (select s from snaps where name = '11'),
    o.outcomes, p ->> 'comparison' <> (select p ->> 'comparison' from previews where name = '11'),
    (select count(*) from public.import_jobs where owner_id = pg_temp.owner(11) and id = pg_temp.id('11')))
   from saved, lateral (select string_agg(x ->> 'outcome', ',') as outcomes
     from jsonb_array_elements(p -> 'batches') b, jsonb_array_elements(b -> 'rows') x) o
   where name = '11'),
  'needs_review t existing,new t 0',
  'A7: 한 파일의 판정만 달라져도 needs_review와 최신 판정을 돌려주고 두 파일 모두 반영하지 않는다'
);
select is(
  (select format('%s | %s', pg_temp.result_line(x), pg_temp.state(11))
   from saved, lateral (select pg_temp.save_with(11, pg_temp.job('11', pg_temp.b('11A', pg_temp.card(11), 1, 15,
     pg_temp.r(10, '4500')), pg_temp.b('11B', pg_temp.bank(11), 1, 15, pg_temp.w(10, '30000'))), p ->> 'comparison') as x) y
   where name = '11'),
  'saved 1/1 | 1 0 0 1 | 0 30000 | 3 / 2 / 4500 / 30000',
  'A7: 돌려받은 새 비교값으로 다시 보내면 최신 판정대로 한 번에 저장되고 카드 거래는 한 번만 반영된다'
);

-- 건수·금액이 같아도 연결될 거래가 바뀌면 needs_review다.
-- 2026-12-21 오너 결정 Q1 이후 12A를 취소하고 기간만 다른 12G를 저장하면 12A의 거래를 되찾아 연결 대상이 그대로다.
-- 그래서 12G를 승인번호가 다른(다른 결제로 볼 수 있는) 행으로 두고, 모호함을 사용자가 확인해 새 거래로 저장한다.
-- 12F의 연결 대상이 12A의 거래에서 12G의 새 거래로 바뀌는 상황은 이전과 같다.
create function pg_temp.save_confirmed(n integer, p_job jsonb) returns jsonb
language plpgsql as $$
declare
  v_comparison text := pg_temp.preview(n, p_job) ->> 'comparison';
  v jsonb;
begin
  perform pg_temp.act_as('authenticated', pg_temp.owner(n));
  v := public.save_import(1, p_job, v_comparison, true);
  perform pg_temp.act_as('none', null);
  return v;
end $$;
select pg_temp.save(12, pg_temp.job('12a', pg_temp.b('12A', pg_temp.card(12), 1, 15,
  pg_temp.r(10, '4500', '{"approvalNo": "0001"}'))));
insert into previews select '12', pg_temp.preview(12, pg_temp.job('12f', pg_temp.b('12F', pg_temp.card(12), 5, 20,
  pg_temp.r(10, '4500', '{"approvalNo": "0001"}'))));
select pg_temp.cancel(12, '12A');
select pg_temp.save_confirmed(12, pg_temp.job('12g', pg_temp.b('12G', pg_temp.card(12), 8, 22,
  pg_temp.r(10, '4500', '{"approvalNo": "0002"}'))));
select is(
  (select format('%s %s %s', x ->> 'status', x -> 'summary' = p -> 'summary', x -> 'totals' = p -> 'totals')
   from previews, lateral (select pg_temp.save_with(12, pg_temp.job('12f', pg_temp.b('12F', pg_temp.card(12), 5, 20,
     pg_temp.r(10, '4500', '{"approvalNo": "0001"}'))), p ->> 'comparison') as x) y
   where name = '12'),
  'needs_review t t',
  '건수·금액 합계가 같아도 연결될 거래가 바뀌면 needs_review다'
);

-- 미리보기 뒤 무관한 거래의 메모를 고치거나 다른 수단의 파일을 저장해도 그대로 저장된다.
select pg_temp.save(13, pg_temp.job('13a', pg_temp.b('13A', pg_temp.bank(13), 1, 15, pg_temp.w(3, '9000'))));
insert into previews select '13', pg_temp.preview(13, pg_temp.job('13f', pg_temp.b('13F', pg_temp.card(13), 1, 15,
  pg_temp.r(10, '4500'))));
select pg_temp.act_as('authenticated', pg_temp.owner(13));
update public.entries set note = '무관한 메모' where owner_id = pg_temp.owner(13);
select pg_temp.act_as('none', null);
select pg_temp.save(13, pg_temp.job('13g', pg_temp.b('13G', pg_temp.bank(13), 1, 15, pg_temp.w(4, '7000'))));
select is(
  (select format('%s %s', x ->> 'status', pg_temp.state(13))
   from previews, lateral (select pg_temp.save_with(13, pg_temp.job('13f', pg_temp.b('13F', pg_temp.card(13), 1, 15,
     pg_temp.r(10, '4500'))), p ->> 'comparison') as x) y
   where name = '13'),
  'saved 3 / 3 / 4500 / 16000',
  '미리보기 뒤 무관한 거래의 메모를 고치거나 다른 수단의 파일을 저장해도 그대로 저장된다'
);

-- 저장 결과(Q19)와 이력 보존
insert into saved select '14', pg_temp.save(14, pg_temp.job('14', pg_temp.b('14A', pg_temp.card(14), 1, 15,
  pg_temp.r(10, '4500'), pg_temp.r(11, '12000')), pg_temp.b('14B', pg_temp.bank(14), 1, 15, pg_temp.w(10, '30000'),
  pg_temp.w(11, '3500', '{"merchant": ""}'))));
select is(
  (select p - 'status' from saved where name = '14'),
  jsonb_build_object(
    -- 결과 형식 버전(2026-12-21 오너 결정 Q3). 새 저장 결과는 숫자 1이다.
    'resultVersion', 1,
    'jobId', pg_temp.id('14'), 'generation', 1,
    'batches', jsonb_build_array(
      jsonb_build_object('batchId', pg_temp.id('14A'), 'instrumentId', pg_temp.card(14), 'rowCount', 2, 'amountKrw', '16500',
        'summary', '{"new": {"count": 2, "amountKrw": "16500"}, "existing": {"count": 0, "amountKrw": "0"},
          "error": {"count": 0}}'::jsonb),
      jsonb_build_object('batchId', pg_temp.id('14B'), 'instrumentId', pg_temp.bank(14), 'rowCount', 2, 'amountKrw', '33500',
        'summary', '{"new": {"count": 2, "amountKrw": "33500"}, "existing": {"count": 0, "amountKrw": "0"},
          "error": {"count": 0}}'::jsonb)),
    'summary', '{"new": {"count": 4, "amountKrw": "50000"}, "existing": {"count": 0, "amountKrw": "0"},
      "error": {"count": 0}}'::jsonb,
    'total', '{"spendingDeltaKrw": "16500", "outflowDeltaKrw": "33500", "newEntries": 4, "reusedEntries": 0,
      "changedEntries": 0, "existingRows": 0, "unresolvedEntries": 2}'::jsonb,
    'periods', '[{"month": "2026-12", "spendingBeforeKrw": null, "spendingAfterKrw": "16500"}]'::jsonb),
  '저장 결과는 결과 버전 1, 파일별 행 수·원본 금액(은행은 출금 기준)·신규·기존 건수, 작업 전체 소비·출금 증감과 원인, 영향받은 달의 전후 소비를 담는다'
);
select is(
  (select format('%s | %s', i.result = (p - 'status'), i.result ? 'status')
   from saved, public.import_jobs i where name = '14' and i.owner_id = pg_temp.owner(14) and i.id = pg_temp.id('14')),
  't | f',
  '저장 당시 결과를 작업에 보존하고 상태는 저장하지 않는다'
);
-- 이후 저장과 사용자 수정이 있어도 이전 작업의 결과는 다시 계산하지 않는다.
update public.entries set kind_override = 'purchase', note = '나중 메모' where owner_id = pg_temp.owner(14);
select pg_temp.save(14, pg_temp.job('14c', pg_temp.b('14C', pg_temp.card(14), 1, 32, pg_temp.r(20, '50000'))));
select pg_temp.cancel(14, '14A');
select is(
  (select i.result = (p - 'status') from saved, public.import_jobs i
   where name = '14' and i.owner_id = pg_temp.owner(14) and i.id = pg_temp.id('14')),
  true,
  '후속 작업·사용자 수정·배치 비활성화 뒤에도 이전 작업의 저장 당시 금액과 월별 전후 값은 그대로다'
);

-- 월별 전후 소비. 하나은행 505,000원 출금을 사용자가 소비로 바꾼 상태에서 현대카드 300,000원을 저장한다.
select pg_temp.save(15, pg_temp.job('15a', pg_temp.b('15A', pg_temp.bank(15), 1, 32, pg_temp.w(5, '505000'))));
update public.entries set kind_override = 'purchase' where owner_id = pg_temp.owner(15);
select is(
  (select x -> 'periods' from (select pg_temp.save(15, pg_temp.job('15b', pg_temp.b('15B', pg_temp.card(15), 1, 46,
    pg_temp.r(9, '300000', '{"merchant": "shop"}'), pg_temp.r(40, '20000', '{"merchant": "shop"}')))) as x) s),
  '[{"month": "2026-12", "spendingBeforeKrw": "505000", "spendingAfterKrw": "805000"},
    {"month": "2027-01", "spendingBeforeKrw": null, "spendingAfterKrw": "20000"}]'::jsonb,
  '영향받은 달마다 저장 전후 확인된 소비를 담고, 전에 자료가 없던 달은 0원이 아니라 null이다(505,000 → 805,000원)'
);
select is(
  (select x -> 'periods' from (select pg_temp.save(16, pg_temp.job('16a', pg_temp.b('16A', pg_temp.bank(16), 1, 32,
    pg_temp.w(5, '50000')))) as x) s),
  '[{"month": "2026-12", "spendingBeforeKrw": null, "spendingAfterKrw": "0"}]'::jsonb,
  '은행 출금만 저장한 달은 소비가 0원이고 저장 전 자료 없음(null)과 구분한다'
);

-- 사용자 판단을 넣은 뒤 재업로드: 거래 ID·메모·카테고리·유형이 유지되고 소비·출금이 늘지 않는다.
select pg_temp.save(17, pg_temp.job('17a', pg_temp.b('17A', pg_temp.card(17), 1, 15, pg_temp.r(10, '4500')),
  pg_temp.b('17B', pg_temp.bank(17), 1, 15, pg_temp.w(10, '30000'))));
select pg_temp.act_as('authenticated', pg_temp.owner(17));
update public.entries set note = '사용자 메모',
  category_id = (select id from public.categories where owner_id = pg_temp.owner(17) and code = 'food.cafe')
where owner_id = pg_temp.owner(17);
select pg_temp.act_as('none', null);
-- 유형 변경은 entry-edit(9단계)의 기능이라 시험 준비로만 넣는다.
update public.entries set kind_override = 'purchase' where owner_id = pg_temp.owner(17) and id = pg_temp.entry_of(17, '17B');
insert into snaps select '17', pg_temp.state(17);
insert into saved select '17', pg_temp.save(17, pg_temp.job('17r', pg_temp.b('17C', pg_temp.card(17), 1, 15, pg_temp.r(10, '4500')),
  pg_temp.b('17D', pg_temp.bank(17), 1, 15, pg_temp.w(10, '30000'))));
select is(
  (select format('%s | %s → %s | %s %s', pg_temp.result_line(p), (select s from snaps where name = '17'), pg_temp.state(17),
     pg_temp.entry_of(17, '17C') = pg_temp.entry_of(17, '17A') and pg_temp.entry_of(17, '17D') = pg_temp.entry_of(17, '17B'),
     (select string_agg(format('%s:%s:%s:%s', coalesce(t.kind_override::text, '-'), t.note, c.code, t.category_source), ','
        order by t.kind_override nulls first)
      from public.entries t join public.categories c on c.owner_id = t.owner_id and c.id = t.category_id
      where t.owner_id = pg_temp.owner(17)))
   from saved where name = '17'),
  'saved 0/2 | 0 0 0 2 | 0 0 | 2 / 2 / 34500 / 30000 → 4 / 2 / 34500 / 30000 | t -:사용자 메모:food.cafe:user,purchase:사용자 메모:food.cafe:user',
  '사용자 판단 뒤 재업로드: 거래 ID·메모·카테고리·유형이 유지되고 소비로 바꾼 출금도 출금 원금이 그대로이며 소비가 다시 늘지 않는다'
);

-- 다른 활성 근거가 남거나 모든 근거가 비활성인 상태
select pg_temp.save(18, pg_temp.job('18a', pg_temp.b('18A', pg_temp.card(18), 1, 15, pg_temp.r(10, '4500'))));
select pg_temp.save(18, pg_temp.job('18b', pg_temp.b('18B', pg_temp.card(18), 8, 22, pg_temp.r(10, '4500'))));
select pg_temp.cancel(18, '18A');
select is(pg_temp.state(18), '1 / 1 / 4500 / -', '다른 활성 근거가 남으면 거래는 한 건으로 유지된다');
select pg_temp.cancel(18, '18B');
insert into snaps select '18', pg_temp.snapshot(18);
select is(
  pg_temp.result_line(pg_temp.save_with(18, pg_temp.job('18a', pg_temp.b('18A', pg_temp.card(18), 1, 15, pg_temp.r(10, '4500'))),
    'stale'))
  || ' ' || (pg_temp.snapshot(18) = (select s from snaps where name = '18')) || ' ' || pg_temp.state(18),
  'already_saved 1/0 | 1 0 0 0 | 4500 0 true 0 / 0 / - / -',
  '모든 근거가 비활성이면 원래 요청의 재전송은 아무것도 되살리지 않는다'
);
update public.entries set note = '되찾을 메모' where owner_id = pg_temp.owner(18);
insert into saved select '18', pg_temp.save(18, pg_temp.job('18c', jsonb_set(pg_temp.b('18A', pg_temp.card(18), 1, 15,
  pg_temp.r(10, '4500')), '{batchId}', to_jsonb(pg_temp.id('18C')))));
select is(
  (select format('%s | %s | %s %s %s', pg_temp.result_line(p), p -> 'batches' -> 0 -> 'summary' -> 'new' ->> 'count',
     pg_temp.entry_of(18, '18C') = pg_temp.entry_of(18, '18A'), t.note, pg_temp.state(18))
   from saved, public.entries t where name = '18' and t.owner_id = pg_temp.owner(18)),
  'saved 1/0 | 0 1 0 0 | 4500 0 | 1 | t 되찾을 메모 1 / 1 / 4500 / -',
  '같은 파일을 새 작업으로 저장하면 기존 거래 ID와 사용자 판단을 되찾고 새 배치에만 활성 근거가 붙는다'
);

-- 순번과 우선순위: 같은 내용을 새 작업으로 다시 저장하면 그 파일의 최초 우선순위를 이어받는다.
select pg_temp.save(19, pg_temp.job('19a', pg_temp.b('19A', pg_temp.card(19), 1, 15,
  pg_temp.r(10, '4500', '{"approvalNo": "0012"}'), pg_temp.r(10, '4500', '{"approvalNo": "0013"}'))));
select pg_temp.save(19, pg_temp.job('19b', pg_temp.b('19B', pg_temp.card(19), 8, 22,
  pg_temp.r(10, '4500', '{"approvalNo": "0098"}'), pg_temp.r(10, '4500', '{"approvalNo": "0099"}'))));
select pg_temp.save(19, pg_temp.job('19r', jsonb_set(pg_temp.b('19A', pg_temp.card(19), 1, 15,
  pg_temp.r(10, '4500', '{"approvalNo": "0012"}'), pg_temp.r(10, '4500', '{"approvalNo": "0013"}')), '{batchId}',
  to_jsonb(pg_temp.id('19R')))));
select pg_temp.cancel(19, '19B');
select is(
  (select format('%s %s %s', r.precedence_at = a.precedence_at, b.precedence_at > a.precedence_at, pg_temp.state(19))
   from public.batches a, public.batches b, public.batches r
   where a.owner_id = pg_temp.owner(19) and a.id = pg_temp.id('19A') and b.owner_id = a.owner_id and b.id = pg_temp.id('19B')
     and r.owner_id = a.owner_id and r.id = pg_temp.id('19R')),
  't t 4 / 2 / 9000 / -',
  '같은 파일을 새 작업으로 다시 저장하면 최초 우선순위를 이어받고, 다른 파일을 비활성화해도 거래 두 건·소비 9,000원이다'
);

-- 소유자와 권한
select is(
  concat_ws(' ',
    pg_temp.error_of(pg_temp.owner(20), pg_temp.job('20a', pg_temp.b('20A', pg_temp.card(21), 1, 15, pg_temp.r(10, '4500'))), 'x'),
    pg_temp.error_of(pg_temp.owner(20), pg_temp.job('20b', pg_temp.b('20B', pg_temp.id('없는 수단'), 1, 15, pg_temp.r(10, '4500'))), 'x'),
    pg_temp.error_of(pg_temp.owner(40), pg_temp.job('20c', pg_temp.b('20C', pg_temp.card(20), 1, 15, pg_temp.r(10, '4500'))), 'x'),
    pg_temp.error_of(null, pg_temp.job('20d', pg_temp.b('20D', pg_temp.card(20), 1, 15, pg_temp.r(10, '4500'))), 'x'),
    pg_temp.error_of(pg_temp.owner(20), pg_temp.job('20e', pg_temp.b('20E', pg_temp.card(20), 1, 15, pg_temp.r(10, '4500'))), 'x', 2),
    pg_temp.error_of(pg_temp.owner(20), pg_temp.job('20f', pg_temp.b('20F', pg_temp.card(20), 1, 15, pg_temp.r(10, '4500'))), 'x', null),
    pg_temp.error_of(pg_temp.owner(20), pg_temp.job('20g', pg_temp.b('20G', pg_temp.card(20), 1, 15, pg_temp.r(10, '4500'))), null),
    pg_temp.counts(20), pg_temp.counts(21)),
  'MF004 MF004 MF006 42501 MF003 MF001 MF001 0 0 0 0 0 0 0 0',
  '남의 수단·없는 수단은 같은 MF004, 원장이 없으면 MF006, 로그인하지 않으면 42501, 낡은 generation은 MF003, generation·비교값이 없으면 MF001이고 아무것도 저장하지 않는다'
);
select pg_temp.save(22, pg_temp.job('22a', pg_temp.b('22A', pg_temp.card(22), 1, 15, pg_temp.r(10, '4500'))));
update public.ledgers set generation = 2 where owner_id = pg_temp.owner(22);
select is(
  pg_temp.error_of(pg_temp.owner(22), pg_temp.job('22a', pg_temp.b('22A', pg_temp.card(22), 1, 15, pg_temp.r(10, '4500'))), 'x', 1)
  || ' ' || pg_temp.error_of(pg_temp.owner(22), pg_temp.job('22a', pg_temp.b('22A', pg_temp.card(22), 1, 15, pg_temp.r(10, '4500'))), 'x', 2),
  'MF003 ok',
  '원장이 초기화돼 generation이 바뀌면 이미 저장한 요청의 재전송도 MF003이고 저장 이력을 먼저 돌려주지 않는다'
);

-- 익명 호출, 직접 표 쓰기, 내부 쓰기 도우미 무단 호출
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
select is(
  concat_ws(' ',
    pg_temp.try('anon', null, $$select public.save_import(1, '{}'::jsonb, 'x')$$),
    pg_temp.try('anon', null, $$select public.preview_import('{}'::jsonb)$$),
    pg_temp.try('authenticated', pg_temp.owner(23),
      format($$insert into public.import_jobs (owner_id, id, request_digest, result) values (%L, gen_random_uuid(), '\x00', '{}')$$,
        pg_temp.owner(23))),
    pg_temp.try('authenticated', pg_temp.owner(23),
      format($$insert into public.entries (owner_id) values (%L)$$, pg_temp.owner(23))),
    pg_temp.try('authenticated', pg_temp.owner(23), $$select private.lock_ledger(1)$$),
    pg_temp.try('authenticated', pg_temp.owner(23), $$select private.import_job_digest('{}'::jsonb)$$),
    pg_temp.try('ledger_writer', pg_temp.owner(23), $$select public.save_import(1, '{}'::jsonb, 'x')$$),
    pg_temp.counts(23)),
  '42501 42501 42501 42501 42501 42501 42501 0 0 0 0',
  '익명 호출, 앱 역할의 작업·거래 직접 쓰기, 내부 도우미 호출, ledger_writer의 공개 래퍼 호출은 모두 거절된다'
);

select is(
  (select format('%s %s %s', p.prosecdef, pg_get_userbyid(p.proowner), p.proconfig = array['search_path=""'])
   from pg_proc p join pg_namespace s on s.oid = p.pronamespace
   where s.nspname = 'private' and p.proname = 'save_import')
  || ' | ' ||
  (select format('%s %s', p.prosecdef, p.proconfig = array['search_path=""'])
   from pg_proc p join pg_namespace s on s.oid = p.pronamespace
   where s.nspname = 'public' and p.proname = 'save_import'),
  't ledger_writer t | f t',
  '실제 쓰기는 ledger_writer 소유 security definer, 공개 래퍼는 security invoker이고 둘 다 search_path가 비어 있다'
);

-- 거래 표에 금액·날짜를 저장하지 않고 보류 상태를 만들지 않는다.
select is(
  (select count(*)::integer from public.entries
   where owner_id in (select pg_temp.owner(n) from generate_series(1, 39) n) and hold_state is not null),
  0,
  '저장 함수는 보류 거래를 만들지 않는다'
);

-- 큰 원화 금액은 정수 문자열로 정확히 저장하고 돌려준다.
select is(
  (select format('%s %s', x -> 'total' ->> 'spendingDeltaKrw', x -> 'batches' -> 0 ->> 'amountKrw')
   from (select pg_temp.save(24, pg_temp.job('24', pg_temp.b('24A', pg_temp.card(24), 1, 15,
     pg_temp.r(10, '9007199254740993')))) as x) s),
  '9007199254740993 9007199254740993',
  '원화 응답은 큰 금액도 정수 문자열 그대로다'
);


-- M2: 조회가 확보된 무지출 월. 이전 소비는 저장 직전 본인 원장의 활성 근거와 활성 전체 조회 파일의 범위로만 정한다.
-- 월 목록은 이번 작업의 거래가 있는 달과 이번 작업 파일의 조회 범위가 걸친 달이다(시작 포함·종료 제외).
create function pg_temp.periods(p jsonb) returns text language sql immutable as $$
  select format('%s | %s', coalesce(string_agg(format('%s %s→%s', x ->> 'month',
      case jsonb_typeof(x -> 'spendingBeforeKrw') when 'string' then x ->> 'spendingBeforeKrw' else jsonb_typeof(x -> 'spendingBeforeKrw') end,
      case jsonb_typeof(x -> 'spendingAfterKrw') when 'string' then x ->> 'spendingAfterKrw' else jsonb_typeof(x -> 'spendingAfterKrw') end),
      ', ' order by n), '-'), p -> 'total' ->> 'spendingDeltaKrw')
  from jsonb_array_elements(p -> 'periods') with ordinality t (x, n)
$$;
-- 은행 파일(행 없음 또는 출금만)과 그 뒤의 현대카드 12월 10일 4,500원 한 건
create function pg_temp.card_4500(n integer, p_name text) returns jsonb language sql as $$
  select pg_temp.save(n, pg_temp.job(p_name, pg_temp.b(p_name || 'C', pg_temp.card(n), 1, 15, pg_temp.r(10, '4500'))))
$$;

insert into saved select '25w', pg_temp.save(25, pg_temp.job('25w', pg_temp.b('25W', pg_temp.bank(25), 1, 32)));
insert into saved select '25c', pg_temp.card_4500(25, '25c');
select pg_temp.save(26, pg_temp.job('26w', pg_temp.b('26W', pg_temp.bank(26), -29, 32, pg_temp.w(-10, '7000'))));
insert into saved select '26c', pg_temp.card_4500(26, '26c');
insert into saved select '27c', pg_temp.card_4500(27, '27c');
select pg_temp.save(28, pg_temp.job('28w', pg_temp.b('28W', pg_temp.bank(28), -29, 1, pg_temp.w(-10, '7000'))));
insert into saved select '28c', pg_temp.card_4500(28, '28c');
select pg_temp.save(29, pg_temp.job('29w', pg_temp.b('29W', pg_temp.bank(29), 1, 32)));
select pg_temp.cancel(29, '29W');
insert into saved select '29c', pg_temp.card_4500(29, '29c');
select pg_temp.save(31, pg_temp.job('31w', pg_temp.b('31W', pg_temp.bank(31), 1, 32)));
insert into saved select '30c', pg_temp.card_4500(30, '30c');
select pg_temp.save(32, pg_temp.job('32a', pg_temp.b('32A', pg_temp.card(32), 1, 15, pg_temp.r(3, '2000'))));
insert into saved select '32c', pg_temp.save(32, pg_temp.job('32c', pg_temp.b('32C', pg_temp.card2(32), 1, 15, pg_temp.r(10, '4500'))));
select is(
  (select string_agg(format('%s: %s', name, pg_temp.periods(p)), ' || ' order by name)
   from saved where name in ('25w', '25c', '26c', '27c', '28c', '29c', '30c', '32c')),
  '25c: 2026-12 0→4500 | 4500 || 25w: 2026-12 null→0 | 0 || 26c: 2026-12 0→4500 | 4500 || 27c: 2026-12 null→4500 | 4500 || '
    || '28c: 2026-12 null→4500 | 4500 || 29c: 2026-12 null→4500 | 4500 || 30c: 2026-12 null→4500 | 4500 || '
    || '32c: 2026-12 2000→6500 | 4500',
  'M2: 12월 전체 조회(출금 0건)나 11~12월 조회 뒤 카드 4,500원은 0→4500, 자료 없음·11월까지만·비활성 파일·다른 사용자 자료만 있으면 null→4500, 확정 소비 2,000원이 있으면 2000→6500이다'
);
select is(
  (select p -> 'periods' from saved where name = '25c'),
  '[{"month": "2026-12", "spendingBeforeKrw": "0", "spendingAfterKrw": "4500"}]'::jsonb,
  'M2: 무지출 월의 이전 소비는 원화 문자열 "0"이고 자료 없음(null)과 구분한다'
);
select is(
  (select pg_temp.periods(x) from (select pg_temp.save(26, pg_temp.job('26x', pg_temp.b('26X', pg_temp.bank(26), -29, 32,
     pg_temp.w(-10, '7000')))) as x) s)
  || ' || ' || (select pg_temp.periods(p) from saved where name = '25w'),
  '2026-11 0→0, 2026-12 4500→4500 | 0 || 2026-12 null→0 | 0',
  'M2: 거래일이 없는 달도 이번 파일의 조회 범위에 들면 영향받은 달로 남고, 같은 파일을 다시 저장하면 이미 확보한 달의 전후 값이 같다'
);
-- 연도 경계: 1월 1일을 종료일(제외)로 둔 조회는 1월을 확보하지 않고, 1월 2일까지면 1월도 확보한다.
insert into saved select '25j', pg_temp.save(25, pg_temp.job('25j', pg_temp.b('25J', pg_temp.card(25), 32, 40, pg_temp.r(32, '4500'))));
insert into saved select '33w', pg_temp.save(33, pg_temp.job('33w', pg_temp.b('33W', pg_temp.bank(33), 1, 33)));
insert into saved select '33j', pg_temp.save(33, pg_temp.job('33j', pg_temp.b('33J', pg_temp.card(33), 32, 40, pg_temp.r(32, '4500'))));
select is(
  (select string_agg(format('%s: %s', name, pg_temp.periods(p)), ' || ' order by name) from saved where name in ('25j', '33w', '33j')),
  '25j: 2027-01 null→4500 | 4500 || 33j: 2027-01 0→4500 | 4500 || 33w: 2026-12 null→0, 2027-01 null→0 | 0',
  'M2: 시작 포함·종료 제외와 연도 경계를 지킨다(12월 1일~1월 1일 조회는 1월을 확보하지 않는다)'
);
-- 월 일부만 조회한 파일도 그 달의 조회 자료다(기존 거래가 한 건만 있어도 값이 있는 것과 같은 기준).
select pg_temp.save(34, pg_temp.job('34w', pg_temp.b('34W', pg_temp.bank(34), 1, 16)));
select is(
  pg_temp.periods(pg_temp.save(34, pg_temp.job('34c', pg_temp.b('34C', pg_temp.card(34), 15, 25, pg_temp.r(20, '4500'))))),
  '2026-12 0→4500 | 4500',
  'M2: 12월 1~15일만 조회한 활성 은행 파일이 있으면 12월 20일 카드 4,500원의 이전 소비는 0이다'
);
select is(
  (select format('%s %s %s', i.result = (s.p - 'status'), pg_temp.periods(r), (r - 'status') = (s.p - 'status'))
   from saved s
   join public.import_jobs i on i.owner_id = pg_temp.owner(25) and i.id = pg_temp.id('25c')
   cross join lateral (select pg_temp.save_with(25, pg_temp.job('25c', pg_temp.b('25cC', pg_temp.card(25), 1, 15,
     pg_temp.r(10, '4500'))), 'stale') as r) y
   where s.name = '25c'),
  't 2026-12 0→4500 | 4500 t',
  'M2: 저장 응답, 저장한 이력, 후속 작업 뒤 같은 요청의 already_saved가 같은 월별 값(0→4500)이다'
);

-- m1: 서버(Zod)와 같은 공백·날짜 판정. 공백은 JS의 \s 집합(U+FEFF 포함)이다.
create function pg_temp.status_line(p jsonb) returns text language sql immutable as $$
  select string_agg(format('%s %s', b ->> 'status', coalesce(b ->> 'reason', '-')), ', ' order by n)
  from jsonb_array_elements(p -> 'batches') with ordinality t (b, n)
$$;
select is(
  (select string_agg(pg_temp.status_line(pg_temp.preview(35, pg_temp.job('35' || k, b))), ' | ' order by k)
   from (values
     ('a', pg_temp.b('35A', pg_temp.card(35), 1, 15, pg_temp.r(10, '4500', jsonb_build_object('merchant', chr(65279))))),
     ('b', pg_temp.b('35B', pg_temp.card(35), 1, 15, pg_temp.r(10, '4500', jsonb_build_object('merchant', chr(12288) || chr(8239) || ' ')))),
     ('c', pg_temp.b('35C', pg_temp.card(35), 1, 15, pg_temp.r(10, '4500')) || jsonb_build_object('parserVersion', chr(65279))),
     ('d', pg_temp.b('35D', pg_temp.card(35), 1, 15, pg_temp.r(10, '4500')) || jsonb_build_object('parserVersion', chr(12288) || chr(9))),
     ('e', pg_temp.b('35E', pg_temp.card(35), 1, 15, pg_temp.r(10, '4500')) || '{"rangeStart": "0000-01-01"}'),
     ('f', pg_temp.b('35F', pg_temp.card(35), 1, 15) || '{"rangeStart": "0000-01-01", "rangeEnd": "0000-12-31"}'),
     ('g', pg_temp.b('35G', pg_temp.card(35), 1, 15, pg_temp.r(10, '4500', '{"day": "0000-01-02"}'))),
     ('h', pg_temp.b('35H', pg_temp.card(35), 1, 15, pg_temp.r(10, '4500', jsonb_build_object('merchant', chr(65279) || 'cafe')))),
     ('i', pg_temp.b('35I', pg_temp.card(35), 1, 15, pg_temp.r(10, '4500', '{"day": "2028-02-29", "approvalNo": "0012"}'))
       || '{"rangeStart": "2028-02-01", "rangeEnd": "2028-03-01"}'),
     ('j', pg_temp.b('35J', pg_temp.bank(35), 1, 15, pg_temp.w(10, '4500', '{"merchant": ""}'))),
     ('k', pg_temp.b('35K', pg_temp.card(35), 1, 15) || '{"rangeStart": "0001-01-01", "rangeEnd": "0001-01-02"}')
   ) v (k, b)),
  'error invalid_row | error invalid_row | error invalid_batch | error invalid_batch | error invalid_range | error invalid_range | '
    || 'error invalid_row | ok - | ok - | ok - | ok -',
  'm1: 공백 문자(U+FEFF·U+3000 포함)만 있는 가맹점명과 parserVersion, 0000년 조회 시작·종료일과 거래일은 거절하고, 글자가 있는 가맹점명·윤일·앞자리 0 승인번호·빈 적요·0001년은 받는다'
);
insert into snaps select '35', pg_temp.snapshot(35);
select is(
  concat_ws(' ',
    pg_temp.status_line(pg_temp.preview(35, pg_temp.job('35m', pg_temp.b('35MW', pg_temp.bank(35), 1, 15, pg_temp.w(10, '3000')),
      pg_temp.b('35MC', pg_temp.card(35), 1, 15, pg_temp.r(10, '4500', jsonb_build_object('merchant', chr(65279)))))))
    || ' |',
    pg_temp.error_of(pg_temp.owner(35), pg_temp.job('35m', pg_temp.b('35MW', pg_temp.bank(35), 1, 15, pg_temp.w(10, '3000')),
      pg_temp.b('35MC', pg_temp.card(35), 1, 15, pg_temp.r(10, '4500', jsonb_build_object('merchant', chr(65279))))),
      pg_temp.preview(35, pg_temp.job('35m', pg_temp.b('35MW', pg_temp.bank(35), 1, 15, pg_temp.w(10, '3000')),
        pg_temp.b('35MC', pg_temp.card(35), 1, 15, pg_temp.r(10, '4500', jsonb_build_object('merchant', chr(65279)))))) ->> 'comparison'),
    pg_temp.error_of(pg_temp.owner(35), pg_temp.job('35n', pg_temp.b('35NW', pg_temp.bank(35), 1, 15, pg_temp.w(10, '3000')),
      pg_temp.b('35NC', pg_temp.card(35), 1, 15, pg_temp.r(10, '4500')) || '{"rangeStart": "0000-01-01"}'), repeat('0', 64)),
    (pg_temp.snapshot(35) = (select s from snaps where name = '35'))::text),
  'ok -, error invalid_row | MF001 MF001 true',
  'm1: 정상 은행 파일과 U+FEFF 가맹점명·0000년 조회 시작일 카드 파일을 섞으면 정상 파일만 판정되고 직접 저장은 MF001이며 아무것도 바뀌지 않는다'
);
insert into saved select '35h', pg_temp.save(35, pg_temp.job('35h', pg_temp.b('35H', pg_temp.card(35), 1, 15,
  pg_temp.r(10, '4500', jsonb_build_object('merchant', chr(65279) || 'cafe')))));
select is(
  (select format('%s %s', pg_temp.result_line(p), (select e.merchant = chr(65279) || 'cafe' from public.evidence e
     where e.owner_id = pg_temp.owner(35) and e.batch_id = pg_temp.id('35H')))
   from saved where name = '35h'),
  'saved 1/0 | 1 0 0 0 | 4500 0 t',
  'm1: 글자가 있는 가맹점명은 앞의 U+FEFF까지 원문 그대로 저장한다'
);

-- m2: 철회한 보류 필드를 응답과 저장 이력에서 뺀다. 경로마다 남은 키를 적는다(없으면 빈 문자열).
create function pg_temp.retracted(p jsonb) returns text language sql immutable as $$
  select concat_ws(',',
    case when p -> 'summary' ? 'review' then 'summary.review' end,
    case when exists (select from jsonb_array_elements(p -> 'batches') b where b -> 'summary' ? 'review')
      then 'batches.summary.review' end,
    case when p -> 'totals' -> 'before' ? 'holdKrw' or p -> 'totals' -> 'after' ? 'holdKrw' then 'totals.holdKrw' end,
    case when exists (select from jsonb_array_elements(coalesce(p -> 'entries', '[]')) e
      where e -> 'before' ? 'holdState' or e -> 'after' ? 'holdState') then 'entries.holdState' end,
    case when p ?| array['holds', 'candidates', 'notices'] then 'holds/candidates/notices' end)
$$;
create function pg_temp.keys(p jsonb) returns text language sql immutable as $$
  select array_agg(k order by k)::text from jsonb_object_keys(p) k
$$;
select pg_temp.save(36, pg_temp.job('36a', pg_temp.b('36A', pg_temp.card(36), 1, 15, pg_temp.r(10, '4500'))));
insert into previews select '36', pg_temp.preview(36, pg_temp.job('36f', pg_temp.b('36F', pg_temp.card(36), 5, 20,
  pg_temp.r(10, '4500'), pg_temp.r(11, '3000'))));
select pg_temp.save(36, pg_temp.job('36g', pg_temp.b('36G', pg_temp.card(36), 8, 22, pg_temp.r(11, '3000'))));
insert into saved select '36r', pg_temp.save_with(36, pg_temp.job('36f', pg_temp.b('36F', pg_temp.card(36), 5, 20,
  pg_temp.r(10, '4500'), pg_temp.r(11, '3000'))), (select p ->> 'comparison' from previews where name = '36'));
insert into saved select '36s', pg_temp.save_with(36, pg_temp.job('36f', pg_temp.b('36F', pg_temp.card(36), 5, 20,
  pg_temp.r(10, '4500'), pg_temp.r(11, '3000'))), (select p ->> 'comparison' from saved where name = '36r'));
select pg_temp.save(36, pg_temp.job('36h', pg_temp.b('36H', pg_temp.card(36), 1, 32, pg_temp.r(20, '1000'))));
insert into saved select '36t', pg_temp.save_with(36, pg_temp.job('36f', pg_temp.b('36F', pg_temp.card(36), 5, 20,
  pg_temp.r(10, '4500'), pg_temp.r(11, '3000'))), 'stale');
select is(
  concat_ws(' | ',
    (select format('preview[%s] %s %s %s %s', pg_temp.retracted(p), pg_temp.keys(p -> 'summary'),
       pg_temp.keys(p -> 'batches' -> 0 -> 'summary'), pg_temp.keys(p -> 'totals' -> 'before'),
       pg_temp.keys(p -> 'entries' -> 0 -> 'after'))
     from previews where name = '36'),
    (select format('%s[%s] %s', p ->> 'status', pg_temp.retracted(p), pg_temp.keys(p -> 'totals' -> 'after'))
     from saved where name = '36r'),
    (select format('%s[%s] %s', p ->> 'status', pg_temp.retracted(p), pg_temp.keys(p -> 'batches' -> 0 -> 'summary'))
     from saved where name = '36s'),
    (select format('%s[%s]', p ->> 'status', pg_temp.retracted(p)) from saved where name = '36t'),
    (select format('history[%s] %s', pg_temp.retracted(i.result), i.result = (s.p - 'status'))
     from saved s, public.import_jobs i where s.name = '36s' and i.owner_id = pg_temp.owner(36) and i.id = pg_temp.id('36f'))),
  'preview[] {error,existing,new} {error,existing,new} {outflowKrw,pendingForeign,pendingKrw,spendingKrw} '
    || '{amountKrw,day,kind,originalAmount,originalCurrency,outflowDay,outflowInstrumentId,outflowKrw,status} | '
    || 'needs_review[] {outflowKrw,pendingForeign,pendingKrw,spendingKrw} | saved[] {error,existing,new} | already_saved[] | history[] t',
  'm2: 미리보기·needs_review·saved·저장 이력·already_saved에 summary.review, totals.holdKrw, entries의 holdState와 holds·candidates·notices가 없다'
);
select is(
  (select jsonb_build_object('status', p ->> 'status', 'rows', pg_temp.outcomes_line(p), 'summary', p -> 'summary',
     'totals', p -> 'totals')
   from saved where name = '36r'),
  '{"status": "needs_review", "rows": "existing:occurrence,existing:occurrence",
    "summary": {"new": {"count": 0, "amountKrw": "0"}, "existing": {"count": 2, "amountKrw": "7500"}, "error": {"count": 0}},
    "totals": {"before": {"spendingKrw": "7500", "outflowKrw": "0", "pendingKrw": null, "pendingForeign": {}},
      "after": {"spendingKrw": "7500", "outflowKrw": "0", "pendingKrw": null, "pendingForeign": {}}}}'::jsonb,
  'm2: needs_review는 그대로이고 바뀐 연결 대상과 판정별 건수·금액, 전후 합계(미확정 필드 포함)를 돌려준다'
);

-- 응답에서 보류 필드를 빼도 원장의 제외 규칙은 그대로다. 보류 상태는 정상 경로로 생기지 않아 관리자 권한으로 준비한다.
select pg_temp.save(37, pg_temp.job('37a', pg_temp.b('37A', pg_temp.card(37), 1, 15, pg_temp.r(10, '4500'))));
update public.entries set hold_state = 'excluded', hold_reason = '시험' where owner_id = pg_temp.owner(37);
select is(
  (select format('%s %s→%s [%s] | %s', pg_temp.outcomes_line(p), p #>> '{totals,before,spendingKrw}',
     p #>> '{totals,after,spendingKrw}', pg_temp.retracted(p), pg_temp.periods(x))
   from (select pg_temp.preview(37, pg_temp.job('37b', pg_temp.b('37B', pg_temp.card(37), 1, 20, pg_temp.r(10, '4500'),
     pg_temp.r(15, '3000')))) as p) a,
   lateral (select pg_temp.save(37, pg_temp.job('37b', pg_temp.b('37B', pg_temp.card(37), 1, 20, pg_temp.r(10, '4500'),
     pg_temp.r(15, '3000')))) as x) b),
  'existing:occurrence,new:- 0→3000 [] | 2026-12 0→3000 | 3000',
  'm2: 보류·제외 거래는 응답에 holdState가 없어도 합계·소비 증감·월별 값에서 계속 빠진다'
);

select * from finish();
rollback;
