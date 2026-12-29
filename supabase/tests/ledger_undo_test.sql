-- 가져오기 취소(public.cancel_batch, public.cancel_import_job), 취소 미리보기(public.preview_cancel), 이력(public.import_history).
-- 7단계 ledger-undo, 2026-12-20 MVP 1 범위(ADR-012). 저장은 실제 저장 함수로, 취소는 실제 취소 함수로 한다.
-- 취소는 미리보기에서 받은 비교값을 함께 보낸다(2026-12-21 오너 결정 B안). 도우미는 비교값을 주지 않으면 바로 앞의 미리보기 값을 쓴다.
-- 아직 기능이 없는 사용자 판단(유형·메모·카테고리), 수동 배치, 실패 주입만 관리자 권한으로 준비한다.
begin;
select plan(47);

create function pg_temp.owner(n integer) returns uuid language sql immutable as
$$ select ('a0000000-0000-4000-8000-00000009' || lpad(n::text, 4, '0'))::uuid $$;
create function pg_temp.card(n integer) returns uuid language sql immutable as
$$ select ('c0000000-0000-4000-8000-00000009' || lpad(n::text, 4, '0'))::uuid $$;
create function pg_temp.card2(n integer) returns uuid language sql immutable as
$$ select ('d0000000-0000-4000-8000-00000009' || lpad(n::text, 4, '0'))::uuid $$;
create function pg_temp.bank(n integer) returns uuid language sql immutable as
$$ select ('b0000000-0000-4000-8000-00000009' || lpad(n::text, 4, '0'))::uuid $$;
create function pg_temp.id(p_name text) returns uuid language sql immutable as
$$ select md5('ledger-undo-test:' || p_name)::uuid $$;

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

-- 소유자 40은 원장이 없다.
insert into auth.users (id) select pg_temp.owner(n) from generate_series(1, 40) n;
insert into public.ledgers (owner_id) select pg_temp.owner(n) from generate_series(1, 40) n where n <> 40;
insert into public.instruments (owner_id, id, institution, alias, request_id, request_digest)
select pg_temp.owner(n), i.id, i.institution, i.alias, gen_random_uuid(), 'x'
from generate_series(1, 40) n
cross join lateral (values (pg_temp.card(n), 'hyundai_card', '카드'), (pg_temp.card2(n), 'hyundai_card', '카드2'),
  (pg_temp.bank(n), 'hana_bank', '계좌')) as i (id, institution, alias)
where n <> 40;

-- 현대카드 행 하나. 날짜는 12월 p_day일이다(p_day가 0 이하면 11월).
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
-- 4,500원 같은 행 p_count건짜리 카드 배치. 범위 시작을 바꾸면 같은 건수라도 다른 파일이다.
create function pg_temp.same(p_name text, n integer, p_count integer, p_from integer default 8) returns jsonb
language sql immutable as $$
  select pg_temp.b(p_name, pg_temp.card(n), p_from, 22,
    variadic array(select pg_temp.r(10, '4500') from generate_series(1, p_count)))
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
create function pg_temp.save_with(n integer, p_job jsonb, p_comparison text) returns jsonb
language plpgsql as $$
declare
  v_result jsonb;
begin
  perform pg_temp.act_as('authenticated', pg_temp.owner(n));
  v_result := public.save_import(1, p_job, p_comparison);
  perform pg_temp.act_as('none', null);
  if v_result ->> 'status' = 'saved' then
    update public.batches set imported_at = imported_at - interval '1 hour', precedence_at = precedence_at - interval '1 hour'
    where owner_id = pg_temp.owner(n);
  end if;
  return v_result;
end $$;
create function pg_temp.save(n integer, p_job jsonb) returns jsonb language sql as
$$ select pg_temp.save_with(n, p_job, pg_temp.preview(n, p_job) ->> 'comparison') $$;

-- 취소와 취소 미리보기. 대상은 배치·작업 이름이다.
-- 취소는 사용자가 본 미리보기의 비교값을 보낸다. p_comparison이 없으면 같은 사용자의 바로 앞 미리보기 값을 쓴다.
-- 오래된 값 시나리오는 처음 받은 값을 따로 보관했다가 p_comparison으로 넘긴다.
create function pg_temp.cancel_batch(n integer, p_batch text, p_generation integer default 1, p_comparison text default null)
returns jsonb
language plpgsql as $$
declare
  v jsonb;
begin
  perform pg_temp.act_as('authenticated', pg_temp.owner(n));
  v := public.cancel_batch(p_generation, pg_temp.id(p_batch),
    coalesce(p_comparison, public.preview_cancel(pg_temp.id(p_batch), null) ->> 'comparison'));
  perform pg_temp.act_as('none', null);
  return v;
end $$;
create function pg_temp.cancel_job(n integer, p_job text, p_generation integer default 1, p_comparison text default null)
returns jsonb
language plpgsql as $$
declare
  v jsonb;
begin
  perform pg_temp.act_as('authenticated', pg_temp.owner(n));
  v := public.cancel_import_job(p_generation, pg_temp.id(p_job),
    coalesce(p_comparison, public.preview_cancel(null, pg_temp.id(p_job)) ->> 'comparison'));
  perform pg_temp.act_as('none', null);
  return v;
end $$;
-- 형식만 맞는 비교값. 오류 순서를 확인하는 호출에 쓴다.
create function pg_temp.z() returns text language sql immutable as $$ select repeat('0', 64) $$;
grant execute on function pg_temp.z() to public;
create function pg_temp.preview_batch(n integer, p_batch text) returns jsonb
language plpgsql as $$
declare
  v jsonb;
begin
  perform pg_temp.act_as('authenticated', pg_temp.owner(n));
  v := public.preview_cancel(pg_temp.id(p_batch), null);
  perform pg_temp.act_as('none', null);
  return v;
end $$;
create function pg_temp.preview_job(n integer, p_job text) returns jsonb
language plpgsql as $$
declare
  v jsonb;
begin
  perform pg_temp.act_as('authenticated', pg_temp.owner(n));
  v := public.preview_cancel(null, pg_temp.id(p_job));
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

-- 사용자가 본 원장. "활성 근거 / 유효 거래 / 확인된 소비 / 총출금"(자료 없음은 -)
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

-- 사용자가 본 합계만. 취소 미리보기의 totals와 같은 모양 "거래 수/소비/출금"
create function pg_temp.totals(n integer) returns text
language plpgsql as $$
declare
  v_row text;
begin
  perform pg_temp.act_as('authenticated', pg_temp.owner(n));
  select format('%s/%s/%s', t.entry_count, coalesce(t.spend_krw, '-'), coalesce(t.outflow_krw, '-'))
  into v_row from public.spending_totals t;
  perform pg_temp.act_as('none', null);
  return v_row;
end $$;

create function pg_temp.totals_of(t jsonb) returns text language sql immutable as
$$ select format('%s/%s/%s', t ->> 'entryCount', coalesce(t ->> 'spendingKrw', '-'), coalesce(t ->> 'outflowKrw', '-')) $$;

-- 취소 결과 한 줄. "상태 취소배치수 | -사라질거래 ~달라질거래 | 전 → 후 | 작업 상태 전 → 후"
create function pg_temp.effect_line(p jsonb) returns text language sql immutable as $$
  select format('%s %s | -%s ~%s | %s → %s | %s → %s', coalesce(p ->> 'status', 'preview'), jsonb_array_length(p -> 'batchIds'),
    jsonb_array_length(p -> 'removed'), jsonb_array_length(p -> 'changed'),
    pg_temp.totals_of(p #> '{totals,before}'), pg_temp.totals_of(p #> '{totals,after}'),
    p #>> '{jobStatus,before}', p #>> '{jobStatus,after}')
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

-- 표별 행 수. "작업 배치 근거 거래"
create function pg_temp.counts(n integer) returns text language sql as $$
  select format('%s %s %s %s',
    (select count(*) from public.import_jobs where owner_id = pg_temp.owner(n)),
    (select count(*) from public.batches where owner_id = pg_temp.owner(n)),
    (select count(*) from public.evidence where owner_id = pg_temp.owner(n)),
    (select count(*) from public.entries where owner_id = pg_temp.owner(n)))
$$;

-- 사용자 토큰으로 본 이력 한 줄. 파일은 "기관:시작~끝(제외):건수:원본합계:신규/기존:상태"
create function pg_temp.history(n integer, p_job text) returns text
language plpgsql as $$
declare
  v text;
begin
  perform pg_temp.act_as('authenticated', pg_temp.owner(n));
  select format('%s | %s건 신규%s 되찾음%s 기존행%s | 소비 %s 출금 %s | %s', h.status, h.row_count, h.new_entries,
      h.reused_entries, h.existing_rows, h.spending_delta_krw, h.outflow_delta_krw,
      (select string_agg(format('%s:%s~%s:%s건:%s원:%s/%s:%s', f ->> 'institution', f ->> 'rangeStart', f ->> 'rangeEnd',
          f ->> 'rowCount', f ->> 'amountKrw', f ->> 'newCount', f ->> 'existingCount',
          case when (f ->> 'cancelled')::boolean then '취소' else '활성' end), ', ' order by o)
       from jsonb_array_elements(h.batches) with ordinality t (f, o)))
  into v
  from public.import_history h
  where h.job_id = pg_temp.id(p_job);
  perform pg_temp.act_as('none', null);
  return coalesce(v, '없음');
end $$;

create temp table saved (name text primary key, p jsonb);
create temp table snaps (name text primary key, s text);

-- ───────────────────────────────────────────────────────────────
-- 1. 사례 3(취소): 4,500원 같은 행만 있는 A 2건·B 3건·C 1건(같은 카드, 각각 별도 작업)을 여섯 가지 순서로 취소한다.
-- 중간 상태의 기대값은 남은 활성 파일만으로 계산한다: 거래 수 = 남은 파일의 최대 건수, 활성 근거 = 남은 건수의 합.
-- 각 단계에서 미리보기는 원장을 바꾸지 않고, 실제 취소 결과·취소 뒤 합계와 같아야 한다.
create function pg_temp.expected_order(p_order text[]) returns text language plpgsql immutable as $$
declare
  v_counts jsonb := '{"A": 2, "B": 3, "C": 1}';
  v_left text[] := array['A', 'B', 'C'];
  v_name text;
  v_max integer;
  v_sum integer;
  v_line text := '';
begin
  foreach v_name in array p_order loop
    v_left := array_remove(v_left, v_name);
    select coalesce(max((v_counts ->> x)::integer), 0), coalesce(sum((v_counts ->> x)::integer), 0)
    into v_max, v_sum from unnest(v_left) x;
    v_line := v_line || format('%s: %s / %s / %s / -; ', v_name, v_sum, v_max,
      case when v_max > 0 then (v_max * 4500)::text else '-' end);
  end loop;
  return v_line;
end $$;

create function pg_temp.run_order(n integer, p_order text[]) returns jsonb language plpgsql as $$
declare
  v_name text;
  v_line text := '';
  v_checks text := '';
  v_preview jsonb;
  v_result jsonb;
  v_before text;
  v_snap text;
  v_entries_before integer;
  v_entries_after integer;
begin
  perform pg_temp.save(n, pg_temp.job(n || 'ja', pg_temp.same(n || 'A', n, 2)));
  perform pg_temp.save(n, pg_temp.job(n || 'jb', pg_temp.same(n || 'B', n, 3)));
  perform pg_temp.save(n, pg_temp.job(n || 'jc', pg_temp.same(n || 'C', n, 1)));
  foreach v_name in array p_order loop
    v_before := pg_temp.totals(n);
    v_entries_before := split_part(v_before, '/', 1)::integer;
    v_snap := pg_temp.snapshot(n);
    v_preview := pg_temp.preview_batch(n, n || v_name);
    v_checks := v_checks || (pg_temp.snapshot(n) = v_snap)::text;
    v_result := pg_temp.cancel_batch(n, n || v_name);
    v_line := v_line || format('%s: %s; ', v_name, pg_temp.state(n));
    v_entries_after := split_part(pg_temp.totals(n), '/', 1)::integer;
    v_checks := v_checks || (v_result - 'status' = v_preview)::text
      || (pg_temp.totals_of(v_preview #> '{totals,before}') = v_before)::text
      || (pg_temp.totals_of(v_preview #> '{totals,after}') = pg_temp.totals(n))::text
      || (jsonb_array_length(v_preview -> 'removed') = v_entries_before - v_entries_after)::text
      || (v_result ->> 'status' = 'cancelled')::text || ' ';
  end loop;
  return jsonb_build_object('states', v_line, 'checks', v_checks);
end $$;

insert into saved
select 'order' || o.n, jsonb_build_object('order', o.ord) || pg_temp.run_order(o.n, o.ord)
from (values (1, array['A', 'B', 'C']), (2, array['A', 'C', 'B']), (3, array['B', 'A', 'C']),
  (4, array['B', 'C', 'A']), (5, array['C', 'A', 'B']), (6, array['C', 'B', 'A'])) o (n, ord);

select is(
  s.p ->> 'states',
  pg_temp.expected_order(array(select jsonb_array_elements_text(s.p -> 'order'))),
  format('사례 3(취소): %s 순서로 취소한 각 단계의 근거·거래·소비가 남은 활성 파일만으로 계산한 값과 같다',
    array_to_string(array(select jsonb_array_elements_text(s.p -> 'order')), '→'))
)
from saved s where s.name like 'order%' order by s.name;

select is(
  (select string_agg(s.p ->> 'checks', '' order by s.name) from saved s where s.name like 'order%'),
  repeat('truetruetruetruetruetrue truetruetruetruetruetrue truetruetruetruetruetrue ', 6),
  '사례 3(취소): 여섯 순서의 모든 단계에서 미리보기는 원장을 바꾸지 않고 실제 취소 결과·전후 합계·사라진 거래 수와 같다'
);
select is(
  (select s.p ->> 'states' from saved s where s.name = 'order3'),
  'B: 3 / 2 / 9000 / -; A: 1 / 1 / 4500 / -; C: 0 / 0 / - / -; ',
  '사례 3(취소): B 취소 후 2건·9,000원, A 취소 후 1건·4,500원, C 취소 후 0건이고 합계는 자료 없음이다'
);

-- 8,000원 행을 섞은 픽스처: A에 4,500원 두 건과 8,000원 한 건
select pg_temp.save(7, pg_temp.job('7ja', pg_temp.b('7A', pg_temp.card(7), 8, 22,
  pg_temp.r(10, '4500'), pg_temp.r(10, '4500'), pg_temp.r(10, '8000'))));
select pg_temp.save(7, pg_temp.job('7jb', pg_temp.same('7B', 7, 3)));
select pg_temp.save(7, pg_temp.job('7jc', pg_temp.same('7C', 7, 1)));
select is(
  concat_ws(' → ', pg_temp.state(7), pg_temp.effect_line(pg_temp.cancel_batch(7, '7B')), pg_temp.state(7),
    pg_temp.effect_line(pg_temp.cancel_batch(7, '7A')), pg_temp.state(7)),
  '7 / 4 / 21500 / - → cancelled 1 | -1 ~0 | 4/21500/- → 3/17000/- | active → cancelled → 4 / 3 / 17000 / - → '
    || 'cancelled 1 | -2 ~0 | 3/17000/- → 1/4500/- | active → cancelled → 1 / 1 / 4500 / -',
  '사례 3(취소): 8,000원을 섞으면 B 취소 후 3건·17,000원, 이어서 A 취소 후 1건·4,500원이다'
);

-- 사례 4(취소): 3건·2건·2건 파일 저장 뒤 앞의 둘을 취소하면 2건·9,000원이다. 마지막 파일은 신규 0건이었다.
select pg_temp.save(8, pg_temp.job('8j1', pg_temp.same('8F1', 8, 3)));
select pg_temp.save(8, pg_temp.job('8j2', pg_temp.same('8F2', 8, 2)));
insert into saved select '8F3', pg_temp.save(8, pg_temp.job('8j3', pg_temp.same('8F3', 8, 2, 9)));
select pg_temp.cancel_batch(8, '8F1');
select pg_temp.cancel_batch(8, '8F2');
select is(
  (select format('%s | %s', p -> 'summary' -> 'new' ->> 'count', pg_temp.state(8)) from saved where name = '8F3'),
  '0 | 2 / 2 / 9000 / -',
  '사례 4(취소): 3건·2건·2건 저장 뒤 앞의 둘을 취소하면 신규 0건이던 마지막 파일의 근거로 2건·9,000원이 남는다'
);

-- ───────────────────────────────────────────────────────────────
-- 2. 파일별·작업별 취소. 작업 J1에 현대카드(4,500원·8,000원)와 하나은행(30,000원 출금), 다른 작업 J2에 다른 카드 12,000원.
select pg_temp.save(10, pg_temp.job('10j1',
  pg_temp.b('10C', pg_temp.card(10), 1, 15, pg_temp.r(3, '4500'), pg_temp.r(4, '8000')),
  pg_temp.b('10W', pg_temp.bank(10), 1, 15, pg_temp.w(5, '30000'))));
insert into saved select '10j2', pg_temp.save(10, pg_temp.job('10j2', pg_temp.b('10D', pg_temp.card2(10), 1, 15, pg_temp.r(6, '12000'))));
insert into saved select '10j1-result', i.result from public.import_jobs i where i.owner_id = pg_temp.owner(10) and i.id = pg_temp.id('10j1');
insert into snaps select '10-counts', pg_temp.counts(10);

select is(
  concat_ws(' || ', pg_temp.state(10), pg_temp.history(10, '10j1'), pg_temp.history(10, '10j2')),
  '4 / 4 / 24500 / 30000 || active | 3건 신규3 되찾음0 기존행0 | 소비 12500 출금 30000 | '
    || 'hyundai_card:2026-12-01~2026-12-15:2건:12500원:2/0:활성, hana_bank:2026-12-01~2026-12-15:1건:30000원:1/0:활성'
    || ' || active | 1건 신규1 되찾음0 기존행0 | 소비 12000 출금 0 | hyundai_card:2026-12-01~2026-12-15:1건:12000원:1/0:활성',
  '이력: 작업별 저장 시각·상태·건수·실제 반영액과 파일별 수단·조회 범위(끝 제외)·건수·원본 합계·취소 여부를 보여 준다'
);

insert into saved select '10-preview-card', pg_temp.preview_batch(10, '10C');
insert into saved select '10-cancel-card', pg_temp.cancel_batch(10, '10C');
select is(
  (select concat_ws(' || ', pg_temp.effect_line(a.p), (b.p - 'status') = a.p, pg_temp.state(10), pg_temp.history(10, '10j1'),
     pg_temp.history(10, '10j2'))
   from saved a, saved b where a.name = '10-preview-card' and b.name = '10-cancel-card'),
  'preview 1 | -2 ~0 | 4/24500/30000 → 2/12000/30000 | active → partially_cancelled || t || 2 / 2 / 12000 / 30000 || '
    || 'partially_cancelled | 3건 신규3 되찾음0 기존행0 | 소비 12500 출금 30000 | '
    || 'hyundai_card:2026-12-01~2026-12-15:2건:12500원:2/0:취소, hana_bank:2026-12-01~2026-12-15:1건:30000원:1/0:활성'
    || ' || active | 1건 신규1 되찾음0 기존행0 | 소비 12000 출금 0 | hyundai_card:2026-12-01~2026-12-15:1건:12000원:1/0:활성',
  '한 파일만 취소하면 그 파일의 거래만 빠지고 같은 작업의 다른 파일·다른 작업은 그대로이며 작업은 partially_cancelled다'
);
select is(
  (select format('%s | %s', jsonb_path_query_array(p -> 'removed', '$[*].amountKrw'),
     jsonb_path_query_array(p -> 'removed', '$[*].day')) from saved where name = '10-preview-card'),
  '["4500", "8000"] | ["2026-12-03", "2026-12-04"]',
  '취소 미리보기는 사라질 거래의 날짜와 금액을 돌려준다'
);

insert into snaps select '10a', pg_temp.snapshot(10);
select is(
  concat_ws(' || ', pg_temp.effect_line(pg_temp.cancel_batch(10, '10C')), pg_temp.effect_line(pg_temp.preview_batch(10, '10C')),
    pg_temp.snapshot(10) = (select s from snaps where name = '10a')),
  'already_cancelled 0 | -0 ~0 | 2/12000/30000 → 2/12000/30000 | partially_cancelled → partially_cancelled || '
    || 'preview 0 | -0 ~0 | 2/12000/30000 → 2/12000/30000 | partially_cancelled → partially_cancelled || t',
  '이미 취소한 파일을 다시 취소하거나 미리보면 바뀌는 것이 없고 원장도 그대로다'
);

insert into saved select '10-preview-job', pg_temp.preview_job(10, '10j1');
insert into saved select '10-cancel-job', pg_temp.cancel_job(10, '10j1');
select is(
  (select concat_ws(' || ', pg_temp.effect_line(a.p), (b.p - 'status') = a.p, b.p -> 'batchIds' = jsonb_build_array(pg_temp.id('10W')),
     pg_temp.state(10), pg_temp.history(10, '10j1'), pg_temp.history(10, '10j2'))
   from saved a, saved b where a.name = '10-preview-job' and b.name = '10-cancel-job'),
  'preview 1 | -1 ~0 | 2/12000/30000 → 1/12000/- | partially_cancelled → cancelled || t || t || 1 / 1 / 12000 / - || '
    || 'cancelled | 3건 신규3 되찾음0 기존행0 | 소비 12500 출금 30000 | '
    || 'hyundai_card:2026-12-01~2026-12-15:2건:12500원:2/0:취소, hana_bank:2026-12-01~2026-12-15:1건:30000원:1/0:취소'
    || ' || active | 1건 신규1 되찾음0 기존행0 | 소비 12000 출금 0 | hyundai_card:2026-12-01~2026-12-15:1건:12000원:1/0:활성',
  '일부 파일을 먼저 취소한 작업도 전체 취소할 수 있고 남은 활성 파일만 비활성화하며 다른 작업은 그대로다'
);
-- 남은 활성 은행 파일이 없으므로 미리보기의 취소 후 출금과 실제 합계의 출금은 둘 다 자료 없음이어야 한다.
select is(
  (select pg_temp.totals_of(p #> '{totals,after}') from saved where name = '10-preview-job'),
  pg_temp.totals(10),
  '작업 취소 미리보기의 취소 후 합계가 실제 취소 후 합계(자료 없음 포함)와 같다'
);

insert into snaps select '10b', pg_temp.snapshot(10);
select is(
  concat_ws(' || ', pg_temp.effect_line(pg_temp.cancel_job(10, '10j1')), pg_temp.effect_line(pg_temp.cancel_batch(10, '10W')),
    pg_temp.snapshot(10) = (select s from snaps where name = '10b')),
  'already_cancelled 0 | -0 ~0 | 1/12000/- → 1/12000/- | cancelled → cancelled || '
    || 'already_cancelled 0 | -0 ~0 | 1/12000/- → 1/12000/- | cancelled → cancelled || t',
  '취소한 작업을 다시 취소하거나 그 파일을 다시 취소하면 바뀌는 것이 없다'
);
select is(
  concat_ws(' | ', pg_temp.counts(10) = (select s from snaps where name = '10-counts'),
    (select i.result = (select p from saved where name = '10j1-result') from public.import_jobs i
     where i.owner_id = pg_temp.owner(10) and i.id = pg_temp.id('10j1')),
    (select string_agg(id::text || ':' || active, ',' order by id::text) from public.batches where owner_id = pg_temp.owner(10)
       and id in (pg_temp.id('10C'), pg_temp.id('10W'), pg_temp.id('10D')))
      = (select string_agg(x, ',' order by x) from unnest(array[pg_temp.id('10C') || ':false', pg_temp.id('10W') || ':false',
         pg_temp.id('10D') || ':true']) x)),
  't | t | t',
  '취소는 작업·배치·근거·거래 행을 지우지 않고 저장 당시 결과를 바꾸지 않으며 배치의 활성 표시만 바꾼다'
);

-- ───────────────────────────────────────────────────────────────
-- 3. 저장 재시도와 재확인
-- 한 파일만 취소한 뒤, 이어서 작업 전체를 취소한 뒤 최초 저장 요청을 다시 보내도 되살아나지 않는다.
insert into saved select '12-first', pg_temp.save(12, pg_temp.job('12j',
  pg_temp.b('12C', pg_temp.card(12), 1, 15, pg_temp.r(3, '4500')),
  pg_temp.b('12W', pg_temp.bank(12), 1, 15, pg_temp.w(5, '30000'))));
select pg_temp.cancel_batch(12, '12C');
insert into snaps select '12a', pg_temp.snapshot(12);
select is(
  (select concat_ws(' | ', r ->> 'status', (r - 'status') = (f.p - 'status'), pg_temp.snapshot(12) = (select s from snaps where name = '12a'),
     pg_temp.state(12))
   from saved f, lateral (select pg_temp.save_with(12, pg_temp.job('12j',
     pg_temp.b('12C', pg_temp.card(12), 1, 15, pg_temp.r(3, '4500')),
     pg_temp.b('12W', pg_temp.bank(12), 1, 15, pg_temp.w(5, '30000'))), 'stale') as r) x
   where f.name = '12-first'),
  'already_saved | t | t | 1 / 1 / 0 / 30000',
  '한 파일만 취소한 작업의 최초 저장 요청을 다시 보내면 already_saved와 저장 당시 결과이고 취소한 파일은 비활성 그대로다'
);
select pg_temp.cancel_job(12, '12j');
insert into snaps select '12b', pg_temp.snapshot(12);
select is(
  concat_ws(' | ',
    pg_temp.save_with(12, pg_temp.job('12j',
      pg_temp.b('12C', pg_temp.card(12), 1, 15, pg_temp.r(3, '4500')),
      pg_temp.b('12W', pg_temp.bank(12), 1, 15, pg_temp.w(5, '30000'))), 'stale') ->> 'status',
    pg_temp.snapshot(12) = (select s from snaps where name = '12b'), pg_temp.state(12), pg_temp.history(12, '12j')),
  'already_saved | t | 0 / 0 / - / - | cancelled | 2건 신규2 되찾음0 기존행0 | 소비 4500 출금 30000 | '
    || 'hyundai_card:2026-12-01~2026-12-15:1건:4500원:1/0:취소, hana_bank:2026-12-01~2026-12-15:1건:30000원:1/0:취소',
  '작업 전체를 취소한 뒤 최초 저장 요청을 다시 보내도 already_saved이고 작업은 cancelled로 남는다'
);
select is(
  pg_temp.try('authenticated', pg_temp.owner(12), format($$select public.save_import(1, %L::jsonb, 'x')$$,
    pg_temp.job('12j', pg_temp.b('12C', pg_temp.card(12), 1, 15, pg_temp.r(3, '4501'))))),
  'MF002',
  '취소한 작업 ID에 다른 입력을 보내면 MF002다'
);

-- 사례 1(A7 통합): X 저장 뒤 같은 행의 Y는 신규 0건이다. X를 취소하고 이전 미리보기 값으로 Y를 저장하면 needs_review다.
select pg_temp.save(13, pg_temp.job('13x', pg_temp.b('13X', pg_temp.card(13), 1, 15, pg_temp.r(10, '4500'))));
insert into saved select '13y-preview', pg_temp.preview(13, pg_temp.job('13y', pg_temp.b('13Y', pg_temp.card(13), 8, 22, pg_temp.r(10, '4500'))));
select pg_temp.cancel_batch(13, '13X');
insert into saved select '13y-review', pg_temp.save_with(13,
  pg_temp.job('13y', pg_temp.b('13Y', pg_temp.card(13), 8, 22, pg_temp.r(10, '4500'))),
  (select p ->> 'comparison' from saved where name = '13y-preview'));
insert into saved select '13y-saved', pg_temp.save_with(13,
  pg_temp.job('13y', pg_temp.b('13Y', pg_temp.card(13), 8, 22, pg_temp.r(10, '4500'))),
  (select p ->> 'comparison' from saved where name = '13y-review'));
select is(
  (select concat_ws(' | ', p.p -> 'summary' -> 'new' ->> 'count', r.p ->> 'status', r.p -> 'summary' -> 'new' ->> 'count',
     s.p ->> 'status', s.p -> 'total' ->> 'newEntries', pg_temp.state(13))
   from saved p, saved r, saved s where p.name = '13y-preview' and r.name = '13y-review' and s.name = '13y-saved'),
  -- 2026-12-21 오너 결정 Q1로 마지막 저장의 새 거래 수가 1에서 0으로 바뀌었다. Y는 X와 기간만 다른 같은 결제라
  -- 새 거래를 만들지 않고 X의 거래를 되찾는다(판정은 여전히 신규 행 1건, 이유 reused). 반영 결과(거래 1건, 4,500원)는 같다.
  '0 | needs_review | 1 | saved | 0 | 1 / 1 / 4500 / -',
  '사례 1(A7 통합): X 저장 뒤 Y 미리보기는 신규 0건, X 취소 뒤 그 값으로 저장하면 needs_review와 신규 행 1건, 다시 저장하면 X의 거래를 되찾아 한 번만 반영된다'
);

-- ───────────────────────────────────────────────────────────────
-- 4. 사용자 수정 보존. 거래 수정 기능(9단계)은 아직 없어 유형·메모·카테고리를 관리자 권한으로 준비한다.
select pg_temp.save(14, pg_temp.job('14j', pg_temp.b('14W', pg_temp.bank(14), 1, 15, pg_temp.w(5, '30000'), pg_temp.w(6, '7000'))));
update public.entries set kind_override = 'purchase', note = '시장',
  category_id = (select id from public.categories where owner_id = pg_temp.owner(14) and code = 'food.grocery')
where owner_id = pg_temp.owner(14)
  and id = (select entry_id from public.evidence where owner_id = pg_temp.owner(14) and batch_id = pg_temp.id('14W') and row_no = 1);
insert into snaps select '14-entry', (select id::text from public.entries where owner_id = pg_temp.owner(14) and note = '시장');
select is(
  concat_ws(' | ', pg_temp.state(14), pg_temp.effect_line(pg_temp.cancel_batch(14, '14W')), pg_temp.state(14),
    pg_temp.save_with(14, pg_temp.job('14j', pg_temp.b('14W', pg_temp.bank(14), 1, 15, pg_temp.w(5, '30000'), pg_temp.w(6, '7000'))),
      'stale') ->> 'status',
    pg_temp.state(14),
    (select format('%s:%s', t.note, t.kind_override) from public.entries t
     where t.owner_id = pg_temp.owner(14) and t.id::text = (select s from snaps where name = '14-entry'))),
  '2 / 2 / 30000 / 37000 | cancelled 1 | -2 ~0 | 2/30000/37000 → 0/-/- | active → cancelled | 0 / 0 / - / - | already_saved | '
    || '0 / 0 / - / - | 시장:purchase',
  '마지막 활성 근거를 취소해도 거래의 사용자 판단은 지워지지 않고 원래 요청의 재전송으로는 되살아나지 않는다'
);
insert into saved select '14-reimport', pg_temp.save(14, pg_temp.job('14k',
  pg_temp.b('14W2', pg_temp.bank(14), 1, 15, pg_temp.w(5, '30000'), pg_temp.w(6, '7000'))));
select is(
  (select concat_ws(' | ', p ->> 'status', p -> 'total' ->> 'newEntries', p -> 'total' ->> 'reusedEntries', pg_temp.state(14),
     (select count(*) from public.entries where owner_id = pg_temp.owner(14)),
     (select format('%s:%s:%s:%s', t.id::text = (select s from snaps where name = '14-entry'), t.note, t.kind_override, c.code)
      from public.entries t join public.categories c on c.owner_id = t.owner_id and c.id = t.category_id
      where t.owner_id = pg_temp.owner(14) and t.id = (select entry_id from public.evidence
        where owner_id = pg_temp.owner(14) and batch_id = pg_temp.id('14W2') and row_no = 1)))
   from saved where name = '14-reimport'),
  'saved | 0 | 2 | 2 / 2 / 30000 / 37000 | 2 | t:시장:purchase:food.grocery',
  '같은 파일을 새 작업으로 가져오면 기존 거래 ID와 유형·메모·카테고리를 되찾고 거래가 늘지 않는다'
);

-- ───────────────────────────────────────────────────────────────
-- 5. 취소 미리보기의 대상과 일관성
-- 다른 활성 파일에 근거가 남은 거래는 사라질 거래가 아니다(서로 다른 작업 간 겹침).
select pg_temp.save(15, pg_temp.job('15a', pg_temp.b('15A', pg_temp.card(15), 1, 15, pg_temp.r(10, '4500'), pg_temp.r(3, '6000'))));
select pg_temp.save(15, pg_temp.job('15b', pg_temp.b('15B', pg_temp.card(15), 8, 22, pg_temp.r(10, '4500'), pg_temp.r(20, '9000'))));
insert into snaps select '15', pg_temp.snapshot(15);
select is(
  concat_ws(' | ', pg_temp.effect_line(pg_temp.preview_batch(15, '15A')),
    pg_temp.preview_batch(15, '15A') #>> '{removed,0,amountKrw}', pg_temp.effect_line(pg_temp.preview_job(15, '15b')),
    pg_temp.snapshot(15) = (select s from snaps where name = '15')),
  'preview 1 | -1 ~0 | 3/19500/- → 2/13500/- | active → cancelled | 6000 | '
    || 'preview 1 | -1 ~0 | 3/19500/- → 2/10500/- | active → cancelled | t',
  '작업 간 겹침: 다른 활성 파일에 근거가 남은 공통 거래는 사라질 거래로 세지 않고 미리보기는 원장을 바꾸지 않는다'
);
select is(
  concat_ws(' | ', pg_temp.effect_line(pg_temp.cancel_batch(15, '15A')), pg_temp.state(15)),
  'cancelled 1 | -1 ~0 | 3/19500/- → 2/13500/- | active → cancelled | 2 / 2 / 13500 / -',
  '작업 간 겹침: 한 파일을 취소해도 공통 거래와 합계가 유지되고 그 파일에만 있던 거래만 사라진다'
);

-- 잘못된 대상. 수동 배치는 7단계 기능이 아니므로 관리자 권한으로 만든다.
insert into public.batches (owner_id, id, source) values (pg_temp.owner(15), pg_temp.id('15M'), 'manual');
select is(
  concat_ws(' ',
    pg_temp.try('authenticated', pg_temp.owner(15), $$select public.preview_cancel(null, null)$$),
    pg_temp.try('authenticated', pg_temp.owner(15), format($$select public.preview_cancel(%L, %L)$$, pg_temp.id('15B'), pg_temp.id('15b'))),
    pg_temp.try('authenticated', pg_temp.owner(15), format($$select public.preview_cancel(%L, null)$$, pg_temp.id('없는 배치'))),
    pg_temp.try('authenticated', pg_temp.owner(15), format($$select public.preview_cancel(null, %L)$$, pg_temp.id('없는 작업'))),
    pg_temp.try('authenticated', pg_temp.owner(15), format($$select public.preview_cancel(null, %L)$$, pg_temp.id('15B'))),
    pg_temp.try('authenticated', pg_temp.owner(15), format($$select public.preview_cancel(%L, null)$$, pg_temp.id('15M'))),
    pg_temp.try('authenticated', pg_temp.owner(15), format($$select public.cancel_batch(1, %L, pg_temp.z())$$, pg_temp.id('15M'))),
    pg_temp.try('authenticated', pg_temp.owner(15), $$select public.cancel_batch(1, null, pg_temp.z())$$),
    pg_temp.try('authenticated', pg_temp.owner(15), $$select public.cancel_import_job(1, null, pg_temp.z())$$)),
  'MF001 MF001 MF004 MF004 MF004 MF005 MF005 MF001 MF001',
  '대상이 없거나 둘 다이면 MF001, 없는 배치·작업(배치 ID를 작업으로 준 경우 포함)은 MF004, 수동 배치는 MF005다'
);

-- ───────────────────────────────────────────────────────────────
-- 6. 권한·격리·세대·원자성
select pg_temp.save(16, pg_temp.job('16j', pg_temp.b('16C', pg_temp.card(16), 1, 15, pg_temp.r(3, '4500')),
  pg_temp.b('16W', pg_temp.bank(16), 1, 15, pg_temp.w(5, '30000'))));
insert into snaps select '16', pg_temp.snapshot(16);
select is(
  concat_ws(' ',
    pg_temp.try('authenticated', pg_temp.owner(17), format($$select public.cancel_batch(1, %L, %L)$$, pg_temp.id('16C'),
      pg_temp.preview_batch(16, '16C') ->> 'comparison')),
    pg_temp.try('authenticated', pg_temp.owner(17), format($$select public.cancel_import_job(1, %L, %L)$$, pg_temp.id('16j'),
      pg_temp.preview_job(16, '16j') ->> 'comparison')),
    pg_temp.try('authenticated', pg_temp.owner(17), format($$select public.preview_cancel(%L, null)$$, pg_temp.id('16C'))),
    pg_temp.try('authenticated', pg_temp.owner(17), format($$select public.preview_cancel(null, %L)$$, pg_temp.id('16j'))),
    pg_temp.snapshot(16) = (select s from snaps where name = '16')),
  'MF004 MF004 MF004 MF004 t',
  '다른 사용자의 배치·작업은 취소와 취소 미리보기 모두 없는 대상과 같은 MF004이고 원장이 그대로다'
);
select is(pg_temp.history(17, '16j'), '없음', '다른 사용자의 이력은 보이지 않는다');
select is(
  concat_ws(' ',
    pg_temp.try('authenticated', pg_temp.owner(16), format($$select public.cancel_batch(2, %L, %L)$$, pg_temp.id('16C'),
      pg_temp.preview_batch(16, '16C') ->> 'comparison')),
    pg_temp.try('authenticated', pg_temp.owner(16), format($$select public.cancel_import_job(2, %L, %L)$$, pg_temp.id('16j'),
      pg_temp.preview_job(16, '16j') ->> 'comparison')),
    pg_temp.try('authenticated', pg_temp.owner(16), format($$select public.cancel_batch(null, %L, pg_temp.z())$$, pg_temp.id('16C'))),
    pg_temp.try('authenticated', pg_temp.owner(40), format($$select public.cancel_batch(1, %L, pg_temp.z())$$, pg_temp.id('16C'))),
    pg_temp.try('authenticated', pg_temp.owner(40), format($$select public.preview_cancel(%L, null)$$, pg_temp.id('16C'))),
    pg_temp.try('authenticated', null, format($$select public.cancel_batch(1, %L, pg_temp.z())$$, pg_temp.id('16C'))),
    pg_temp.try('authenticated', null, format($$select public.preview_cancel(%L, null)$$, pg_temp.id('16C'))),
    pg_temp.snapshot(16) = (select s from snaps where name = '16')),
  'MF003 MF003 MF001 MF006 MF006 42501 42501 t',
  '낡은 generation은 MF003, generation 없음은 MF001, 원장 없음은 MF006, 신원 없음은 42501이고 원장이 그대로다'
);
select is(
  concat_ws(' ',
    pg_temp.try('anon', null, format($$select public.cancel_batch(1, %L, pg_temp.z())$$, pg_temp.id('16C'))),
    pg_temp.try('anon', null, format($$select public.cancel_import_job(1, %L, pg_temp.z())$$, pg_temp.id('16j'))),
    pg_temp.try('anon', null, format($$select public.preview_cancel(%L, null)$$, pg_temp.id('16C'))),
    pg_temp.try('anon', null, $$select * from public.import_history$$),
    pg_temp.try('authenticated', pg_temp.owner(16),
      format($$update public.batches set active = false where owner_id = %L$$, pg_temp.owner(16))),
    pg_temp.snapshot(16) = (select s from snaps where name = '16')),
  '42501 42501 42501 42501 42501 t',
  '익명은 취소·미리보기·이력을 쓸 수 없고 로그인 사용자는 배치 표를 직접 고칠 수 없다'
);
-- 공개 래퍼가 부르는 비공개 진입 함수는 로그인 사용자가 실행할 수 있다(API에는 노출되지 않는다). 검사는 함수 안에 있다.
select is(
  pg_temp.try('authenticated', pg_temp.owner(16), format($$select private.cancel_batch(1, %L, %L)$$, pg_temp.id('16C'),
    pg_temp.preview_batch(16, '16C') ->> 'comparison'))
    || ' | ' || pg_temp.history(16, '16j'),
  'ok | partially_cancelled | 2건 신규2 되찾음0 기존행0 | 소비 4500 출금 30000 | '
    || 'hyundai_card:2026-12-01~2026-12-15:1건:4500원:1/0:취소, hana_bank:2026-12-01~2026-12-15:1건:30000원:1/0:활성',
  '비공개 진입 함수도 같은 소유자 검사와 잠금을 거쳐 본인 파일만 취소한다'
);
select is(
  concat_ws(' ',
    pg_temp.try('authenticated', pg_temp.owner(16), $$select private.lock_ledger(1)$$),
    (select bool_and(p.prosecdef and pg_get_userbyid(p.proowner) = 'ledger_writer')::text
     from pg_proc p join pg_namespace s on s.oid = p.pronamespace
     where s.nspname = 'private' and p.proname in ('cancel_batch', 'cancel_import_job')),
    (select bool_or(p.prosecdef)::text from pg_proc p join pg_namespace s on s.oid = p.pronamespace
     where (s.nspname = 'public' and p.proname in ('cancel_batch', 'cancel_import_job', 'preview_cancel'))
       or (s.nspname = 'private' and p.proname in ('cancel_effect', 'cancel_review', 'cancel_comparison')))),
  '42501 true false',
  '취소 함수는 ledger_writer 소유 security definer이고 미리보기와 공개 래퍼는 호출자 권한으로 실행된다'
);


-- ───────────────────────────────────────────────────────────────
-- 7. 자료 없음과 0원(6단계 M2 기준의 유지). 취소한 파일의 조회 범위는 이후 저장 판정의 "이전 자료"가 아니다.
-- 소유자 20: 12월 전체 은행 파일(행 없음)을 저장 → 취소 → 12월 카드 저장. 12월 이전 소비는 null이다.
-- 소유자 21: 같은 은행 파일을 취소하지 않으면 "0"이다.
-- 소유자 22: 12월 전체 은행 파일을 취소해도 12월 1~10일 은행 파일이 남으면 "0"이다(월 일부 조회는 "전체 확보"가 아니라
--           확보된 기간의 값이다. 그달의 실제 조회 범위는 이력의 파일 범위로 확인한다).
-- 소유자 23: 다른 사용자(소유자 21)의 활성 파일과 자기 비활성 파일은 세지 않는다.
create function pg_temp.dec_card_save(n integer) returns text language sql as $$
  select (pg_temp.save(n, pg_temp.job(n || 'card', pg_temp.b(n || 'CARD', pg_temp.card(n), 1, 32, pg_temp.r(10, '4500'))))
    -> 'periods')::text
$$;
insert into saved select '20-bank', pg_temp.save(20, pg_temp.job('20bank', pg_temp.b('20W', pg_temp.bank(20), 1, 32)));
select pg_temp.cancel_batch(20, '20W');
select pg_temp.save(21, pg_temp.job('21bank', pg_temp.b('21W', pg_temp.bank(21), 1, 32)));
select pg_temp.save(22, pg_temp.job('22bank', pg_temp.b('22W', pg_temp.bank(22), 1, 32)));
select pg_temp.save(22, pg_temp.job('22part', pg_temp.b('22P', pg_temp.bank(22), 1, 11)));
select pg_temp.cancel_job(22, '22bank');
select pg_temp.save(23, pg_temp.job('23bank', pg_temp.b('23W', pg_temp.bank(23), 1, 32)));
select pg_temp.cancel_job(23, '23bank');
select is(
  concat_ws(' | ', pg_temp.dec_card_save(20), pg_temp.dec_card_save(21), pg_temp.dec_card_save(22), pg_temp.dec_card_save(23)),
  '[{"month": "2026-12", "spendingAfterKrw": "4500", "spendingBeforeKrw": null}] | '
    || '[{"month": "2026-12", "spendingAfterKrw": "4500", "spendingBeforeKrw": "0"}] | '
    || '[{"month": "2026-12", "spendingAfterKrw": "4500", "spendingBeforeKrw": "0"}] | '
    || '[{"month": "2026-12", "spendingAfterKrw": "4500", "spendingBeforeKrw": null}]',
  '그달의 마지막 조회 파일을 취소하면 이후 저장의 이전 소비는 null이고, 다른 활성 파일의 조회가 남으면 "0"이며, 남의 파일과 비활성 파일은 세지 않는다'
);
select is(
  concat_ws(' | ',
    (select i.result = s.p - 'status' from public.import_jobs i, saved s
     where s.name = '20-bank' and i.owner_id = pg_temp.owner(20) and i.id = pg_temp.id('20bank')),
    (select (i.result -> 'periods')::text from public.import_jobs i where i.owner_id = pg_temp.owner(20) and i.id = pg_temp.id('20bank'))),
  't | [{"month": "2026-12", "spendingAfterKrw": "0", "spendingBeforeKrw": null}]',
  '취소해도 저장 당시 periods 이력은 소급해서 바뀌지 않는다'
);
-- 조회가 확보된 무지출(행 없는 은행 파일)만 남은 원장의 취소 전후 합계는 "0" → 자료 없음이다.
select pg_temp.save(24, pg_temp.job('24bank', pg_temp.b('24W', pg_temp.bank(24), 1, 32)));
select is(
  pg_temp.effect_line(pg_temp.preview_job(24, '24bank')),
  'preview 1 | -0 ~0 | 0/0/0 → 0/-/- | active → cancelled',
  '조회만 확보된 무지출 파일을 취소하면 합계가 0원에서 자료 없음으로 바뀐다고 미리보기가 알려 준다'
);

-- ───────────────────────────────────────────────────────────────
-- 9. 취소 직전 재확인(2026-12-21 오너 결정 B안). 사용자가 본 영향(대상, 비활성화할 배치, 사라질 거래와 그 값, 바뀔 거래의
-- 전후 값)이 확정 시점과 다르면 아무것도 쓰지 않고 needs_review와 최신 미리보기·새 비교값을 돌려준다.
-- 9.1 Codex 재현: 같은 카드의 조회 기간이 다른 파일 A·B(각각 별도 작업)에 같은 4,500원 결제 한 건만 있다.
select pg_temp.save(25, pg_temp.job('25ja', pg_temp.same('25A', 25, 1, 8)));
select pg_temp.save(25, pg_temp.job('25jb', pg_temp.same('25B', 25, 1, 9)));
-- 1. A 취소 미리보기: A를 취소해도 B의 근거가 남아 사라질 거래가 없다. 이 값을 따로 보관한다.
insert into saved select '25-a1', pg_temp.preview_batch(25, '25A');
insert into snaps select '25-1', pg_temp.state(25);
-- 2. B를 따로 미리보고 취소한다.
insert into saved select '25-b', pg_temp.cancel_batch(25, '25B');
insert into snaps select '25-2', pg_temp.state(25);
-- 3. 1에서 본 값으로 A 취소를 확정한다.
insert into snaps select '25-3-before', pg_temp.snapshot(25);
insert into snaps select '25-3-history', pg_temp.history(25, '25ja') || ' || ' || pg_temp.history(25, '25jb');
insert into saved select '25-a3', pg_temp.cancel_batch(25, '25A', 1, (select p ->> 'comparison' from saved where name = '25-a1'));
insert into snaps select '25-3-after', pg_temp.snapshot(25);
insert into snaps select '25-3-history-after', pg_temp.history(25, '25ja') || ' || ' || pg_temp.history(25, '25jb');
insert into snaps select '25-3-active', (select active::text from public.batches where owner_id = pg_temp.owner(25) and id = pg_temp.id('25A'));
insert into saved select '25-a3-latest', pg_temp.preview_batch(25, '25A');
insert into snaps select '25-3', pg_temp.state(25);
-- 4. 최신 영향을 확인한 뒤 새 비교값으로 A를 취소한다.
insert into saved select '25-a4', pg_temp.cancel_batch(25, '25A', 1, (select p ->> 'comparison' from saved where name = '25-a3'));
insert into snaps select '25-4', pg_temp.state(25);
-- 5. 응답이 유실됐다고 보고 4와 같은 요청을 다시 보낸다.
insert into snaps select '25-5-before', pg_temp.snapshot(25);
insert into snaps select '25-5-history', pg_temp.history(25, '25ja') || ' || ' || pg_temp.history(25, '25jb');
insert into saved select '25-a5', pg_temp.cancel_batch(25, '25A', 1, (select p ->> 'comparison' from saved where name = '25-a3'));

select is(
  (select concat_ws(' || ', pg_temp.effect_line(a.p), (select s from snaps where name = '25-1'), pg_temp.effect_line(b.p),
     (select s from snaps where name = '25-2'))
   from saved a, saved b where a.name = '25-a1' and b.name = '25-b'),
  'preview 1 | -0 ~0 | 1/4500/- → 1/4500/- | active → cancelled || 2 / 1 / 4500 / - || '
    || 'cancelled 1 | -0 ~0 | 1/4500/- → 1/4500/- | active → cancelled || 1 / 1 / 4500 / -',
  'B안 재현 1·2: A 미리보기는 사라질 거래 0건·4,500원 유지이고, B를 따로 취소하면 거래 1건·활성 근거 1건·4,500원이다'
);
select is(
  (select concat_ws(' || ', pg_temp.effect_line(r.p), (select s from snaps where name = '25-3'),
     (select s from snaps where name = '25-3-before') = (select s from snaps where name = '25-3-after'),
     (select s from snaps where name = '25-3-history') = (select s from snaps where name = '25-3-history-after'),
     (select s from snaps where name = '25-3-active'),
     r.p - 'status' = l.p, r.p ->> 'comparison' <> a.p ->> 'comparison', r.p #>> '{removed,0,amountKrw}')
   from saved r, saved l, saved a where r.name = '25-a3' and l.name = '25-a3-latest' and a.name = '25-a1'),
  'needs_review 1 | -1 ~0 | 1/4500/- → 0/-/- | active → cancelled || 1 / 1 / 4500 / - || t || t || true || t || t || 4500',
  'B안 재현 3: 1에서 본 값으로 A를 취소하면 needs_review이고 원장·이력이 그대로이며 A는 활성이고, 최신 미리보기 전체(사라질 거래 1건·취소 후 자료 없음)와 새 비교값을 돌려준다'
);
select is(
  (select concat_ws(' || ', pg_temp.effect_line(r.p), (select s from snaps where name = '25-4'))
   from saved r where r.name = '25-a4'),
  'cancelled 1 | -1 ~0 | 1/4500/- → 0/-/- | active → cancelled || 0 / 0 / - / -',
  'B안 재현 4: 최신 영향을 확인한 새 비교값으로 A를 취소하면 cancelled이고 유효 거래 0건·활성 근거 0건·소비와 출금은 자료 없음이다'
);
select is(
  (select concat_ws(' || ', pg_temp.effect_line(r.p),
     (select s from snaps where name = '25-5-before') = pg_temp.snapshot(25),
     (select s from snaps where name = '25-5-history') = pg_temp.history(25, '25ja') || ' || ' || pg_temp.history(25, '25jb'),
     pg_temp.state(25))
   from saved r where r.name = '25-a5'),
  'already_cancelled 0 | -0 ~0 | 0/-/- → 0/-/- | cancelled → cancelled || t || t || 0 / 0 / - / -',
  'B안 재현 5: 4와 같은 요청을 다시 보내면 already_cancelled이고 원장과 이력에 추가 변화가 없다'
);

-- 9.2 작업의 일부 파일을 먼저 취소하면 작업 전체 취소의 대상 배치가 줄어 재확인한다. 남은 파일을 임의로 취소하지 않는다.
select pg_temp.save(26, pg_temp.job('26j', pg_temp.b('26C', pg_temp.card(26), 1, 15, pg_temp.r(3, '4500')),
  pg_temp.b('26W', pg_temp.bank(26), 1, 15, pg_temp.w(5, '30000'))));
insert into saved select '26-job1', pg_temp.preview_job(26, '26j');
select pg_temp.cancel_batch(26, '26C');
insert into snaps select '26', pg_temp.snapshot(26);
insert into saved select '26-review', pg_temp.cancel_job(26, '26j', 1, (select p ->> 'comparison' from saved where name = '26-job1'));
insert into snaps select '26-after-review', pg_temp.snapshot(26);
insert into saved select '26-cancel', pg_temp.cancel_job(26, '26j', 1, (select p ->> 'comparison' from saved where name = '26-review'));
insert into snaps select '26-cancelled', pg_temp.snapshot(26);
insert into saved select '26-resend', pg_temp.cancel_job(26, '26j', 1, (select p ->> 'comparison' from saved where name = '26-review'));
select is(
  (select concat_ws(' || ', pg_temp.effect_line(j.p), pg_temp.effect_line(r.p), r.p -> 'batchIds' = jsonb_build_array(pg_temp.id('26W')),
     (select s from snaps where name = '26') = (select s from snaps where name = '26-after-review'),
     pg_temp.effect_line(c.p), pg_temp.effect_line(x.p),
     (select s from snaps where name = '26-cancelled') = pg_temp.snapshot(26), pg_temp.history(26, '26j'))
   from saved j, saved r, saved c, saved x
   where j.name = '26-job1' and r.name = '26-review' and c.name = '26-cancel' and x.name = '26-resend'),
  'preview 2 | -2 ~0 | 2/4500/30000 → 0/-/- | active → cancelled || '
    || 'needs_review 1 | -1 ~0 | 1/0/30000 → 0/-/- | partially_cancelled → cancelled || t || t || '
    || 'cancelled 1 | -1 ~0 | 1/0/30000 → 0/-/- | partially_cancelled → cancelled || '
    || 'already_cancelled 0 | -0 ~0 | 0/-/- → 0/-/- | cancelled → cancelled || t || '
    || 'cancelled | 2건 신규2 되찾음0 기존행0 | 소비 4500 출금 30000 | '
    || 'hyundai_card:2026-12-01~2026-12-15:1건:4500원:1/0:취소, hana_bank:2026-12-01~2026-12-15:1건:30000원:1/0:취소',
  '작업 일부를 먼저 취소한 뒤 처음 본 값으로 작업 전체를 취소하면 남은 파일을 취소하지 않고 needs_review이며, 새 값으로만 취소되고 재전송은 무변경이다'
);

-- 9.3 무관한 파일 추가와 메모·카테고리 수정은 재확인 사유가 아니다. 결과의 전후 합계는 최신 원장 기준이다.
select pg_temp.save(27, pg_temp.job('27a', pg_temp.b('27A', pg_temp.card(27), 1, 15, pg_temp.r(3, '4500'))));
insert into saved select '27-p', pg_temp.preview_batch(27, '27A');
select pg_temp.save(27, pg_temp.job('27b', pg_temp.b('27B', pg_temp.card2(27), 1, 15, pg_temp.r(6, '12000'))));
update public.entries set note = '메모',
  category_id = (select id from public.categories where owner_id = pg_temp.owner(27) and code = 'food.grocery')
where owner_id = pg_temp.owner(27)
  and id = (select entry_id from public.evidence where owner_id = pg_temp.owner(27) and batch_id = pg_temp.id('27A'));
insert into saved select '27-c', pg_temp.cancel_batch(27, '27A', 1, (select p ->> 'comparison' from saved where name = '27-p'));
select is(
  (select concat_ws(' || ', pg_temp.effect_line(p.p), pg_temp.effect_line(c.p), c.p ->> 'comparison' = p.p ->> 'comparison',
     pg_temp.state(27))
   from saved p, saved c where p.name = '27-p' and c.name = '27-c'),
  'preview 1 | -1 ~0 | 1/4500/- → 0/-/- | active → cancelled || cancelled 1 | -1 ~0 | 2/16500/- → 1/12000/- | active → cancelled || '
    || 't || 1 / 1 / 12000 / -',
  '무관한 파일 추가와 메모·카테고리 수정 뒤에도 처음 본 값으로 바로 취소되고 결과의 전후 합계는 최신 원장 기준이다'
);

-- 9.4 건수와 금액이 같아도 대상이나 거래가 다르면 비교값이 다르다.
select pg_temp.save(28, pg_temp.job('28a', pg_temp.b('28A', pg_temp.card(28), 1, 15, pg_temp.r(3, '4500'))));
select pg_temp.save(28, pg_temp.job('28b', pg_temp.b('28B', pg_temp.card2(28), 1, 15, pg_temp.r(3, '4500'))));
insert into saved select '28-pa', pg_temp.preview_batch(28, '28A');
insert into saved select '28-pb', pg_temp.preview_batch(28, '28B');
insert into saved select '28-pja', pg_temp.preview_job(28, '28a');
insert into snaps select '28', pg_temp.snapshot(28);
insert into saved select '28-rb', pg_temp.cancel_batch(28, '28B', 1, (select p ->> 'comparison' from saved where name = '28-pa'));
insert into saved select '28-rja', pg_temp.cancel_job(28, '28a', 1, (select p ->> 'comparison' from saved where name = '28-pa'));
select is(
  (select concat_ws(' || ', pg_temp.effect_line(a.p), pg_temp.effect_line(b.p),
     a.p - 'comparison' - 'jobId' - 'batchIds' - 'removed' = b.p - 'comparison' - 'jobId' - 'batchIds' - 'removed',
     a.p ->> 'comparison' <> b.p ->> 'comparison', a.p - 'comparison' = j.p - 'comparison', a.p ->> 'comparison' <> j.p ->> 'comparison',
     rb.p ->> 'status', rb.p ->> 'comparison' = b.p ->> 'comparison', rj.p ->> 'status', rj.p ->> 'comparison' = j.p ->> 'comparison',
     pg_temp.snapshot(28) = (select s from snaps where name = '28'))
   from saved a, saved b, saved j, saved rb, saved rj
   where a.name = '28-pa' and b.name = '28-pb' and j.name = '28-pja' and rb.name = '28-rb' and rj.name = '28-rja'),
  'preview 1 | -1 ~0 | 2/9000/- → 1/4500/- | active → cancelled || preview 1 | -1 ~0 | 2/9000/- → 1/4500/- | active → cancelled || '
    || 't || t || t || t || needs_review || t || needs_review || t || t',
  '건수·금액이 같은 다른 파일, 영향이 같은 파일 취소와 작업 취소의 비교값은 서로 달라 다른 대상의 값으로는 취소되지 않는다'
);

-- 9.5 비교값은 결과 순서와 원장 전체 합계·작업 상태에 영향받지 않고, 대상·배치·거래 값이 바뀌면 달라진다.
create function pg_temp.cmp(p jsonb) returns text language sql as
$$ select private.cancel_comparison(pg_temp.id('cmp-batch'), null, p) $$;
insert into saved select 'cmp', jsonb_build_object(
  'generation', 1, 'jobId', pg_temp.id('cmp-job'), 'batchIds', jsonb_build_array(pg_temp.id('cmp-1'), pg_temp.id('cmp-2')),
  'removed', jsonb_build_array(
    jsonb_build_object('entryId', pg_temp.id('cmp-e1'), 'day', '2026-12-03', 'amountKrw', '4500'),
    jsonb_build_object('entryId', pg_temp.id('cmp-e2'), 'day', '2026-12-04', 'amountKrw', '8000')),
  'changed', jsonb_build_array(
    jsonb_build_object('entryId', pg_temp.id('cmp-e3'), 'before', jsonb_build_object('amountKrw', '1000'),
      'after', jsonb_build_object('amountKrw', '900')),
    jsonb_build_object('entryId', pg_temp.id('cmp-e4'), 'before', jsonb_build_object('amountKrw', '2000'),
      'after', jsonb_build_object('amountKrw', '1900'))),
  'totals', jsonb_build_object('before', jsonb_build_object('entryCount', 4), 'after', jsonb_build_object('entryCount', 2)),
  'jobStatus', jsonb_build_object('before', 'active', 'after', 'cancelled'));
select is(
  (select concat_ws(' ',
     pg_temp.cmp(c.p) ~ '^[0-9a-f]{64}$',
     pg_temp.cmp(c.p) = pg_temp.cmp(c.p || jsonb_build_object(
       'batchIds', jsonb_build_array(pg_temp.id('cmp-2'), pg_temp.id('cmp-1')),
       'removed', jsonb_build_array(c.p -> 'removed' -> 1, c.p -> 'removed' -> 0),
       'changed', jsonb_build_array(c.p -> 'changed' -> 1, c.p -> 'changed' -> 0))),
     pg_temp.cmp(c.p) = pg_temp.cmp(c.p || jsonb_build_object('totals', '{}'::jsonb, 'jobStatus', '{}'::jsonb)),
     pg_temp.cmp(c.p) = private.cancel_comparison(null, pg_temp.id('cmp-batch'), c.p),
     pg_temp.cmp(c.p) = private.cancel_comparison(pg_temp.id('cmp-other'), null, c.p),
     pg_temp.cmp(c.p) = pg_temp.cmp(c.p || jsonb_build_object('batchIds', jsonb_build_array(pg_temp.id('cmp-1')))),
     pg_temp.cmp(c.p) = pg_temp.cmp(jsonb_set(c.p, '{removed,0,amountKrw}', '"4501"')),
     pg_temp.cmp(c.p) = pg_temp.cmp(jsonb_set(c.p, '{removed,0,entryId}', to_jsonb(pg_temp.id('cmp-e9')))),
     pg_temp.cmp(c.p) = pg_temp.cmp(jsonb_set(c.p, '{changed,1,after,amountKrw}', '"1800"')))
   from saved c where c.name = 'cmp'),
  't t t f f f f f f',
  '비교값은 순서·전체 합계·작업 상태와 무관하고, 대상 종류·ID, 비활성화할 배치, 사라질·바뀔 거래의 ID와 값이 다르면 달라진다'
);

-- 9.6 비교값 없는 이전 경로는 없고, 비교값이 없거나 형식이 틀리면 원장을 바꾸지 않고 MF001이다.
select pg_temp.save(29, pg_temp.job('29j', pg_temp.b('29C', pg_temp.card(29), 1, 15, pg_temp.r(3, '4500'))));
insert into snaps select '29', pg_temp.snapshot(29);
select is(
  concat_ws(' ',
    to_regprocedure('public.cancel_batch(integer, uuid)') is null,
    to_regprocedure('public.cancel_import_job(integer, uuid)') is null,
    to_regprocedure('private.cancel_batch(integer, uuid)') is null,
    to_regprocedure('private.cancel_import_job(integer, uuid)') is null,
    to_regprocedure('private.cancel_targets(integer, uuid, uuid)') is null,
    (select count(*) from pg_proc p join pg_namespace s on s.oid = p.pronamespace
     where s.nspname in ('public', 'private') and p.proname in ('cancel_batch', 'cancel_import_job', 'cancel_targets')
       and not ('text'::regtype = any (p.proargtypes)))),
  't t t t t 0',
  '비교값을 받지 않는 공개·비공개 취소 함수는 남아 있지 않다'
);
select is(
  concat_ws(' ',
    pg_temp.try('authenticated', pg_temp.owner(29), format($$select public.cancel_batch(1, %L, null)$$, pg_temp.id('29C'))),
    pg_temp.try('authenticated', pg_temp.owner(29), format($$select public.cancel_batch(1, %L, 'abc')$$, pg_temp.id('29C'))),
    pg_temp.try('authenticated', pg_temp.owner(29), format($$select public.cancel_batch(1, %L, %L)$$, pg_temp.id('29C'),
      upper(pg_temp.preview_batch(29, '29C') ->> 'comparison'))),
    pg_temp.try('authenticated', pg_temp.owner(29), format($$select public.cancel_import_job(1, %L, null)$$, pg_temp.id('29j'))),
    pg_temp.try('authenticated', pg_temp.owner(29), format($$select public.cancel_import_job(1, %L, '')$$, pg_temp.id('29j'))),
    pg_temp.try('authenticated', pg_temp.owner(29), format($$select private.cancel_batch(1, %L, null)$$, pg_temp.id('29C'))),
    pg_temp.try('authenticated', pg_temp.owner(29), format($$select private.cancel_import_job(1, %L, null)$$, pg_temp.id('29j'))),
    pg_temp.snapshot(29) = (select s from snaps where name = '29')),
  'MF001 MF001 MF001 MF001 MF001 MF001 MF001 t',
  '비교값이 없거나 형식이 틀린 취소는 공개·비공개 경로 모두 MF001이고 원장이 그대로다'
);

-- ───────────────────────────────────────────────────────────────
-- 8. 원자성. 표에 트리거를 만들면 이 트랜잭션이 끝날 때까지 batches에 잠금이 남아 마지막에 둔다(rollback으로 사라진다).
-- 원자성: 작업의 두 번째 파일을 비활성화하는 순간 실패하게 만들면 첫 파일도 활성 그대로다.
select pg_temp.save(18, pg_temp.job('18j', pg_temp.b('18C', pg_temp.card(18), 1, 15, pg_temp.r(3, '4500')),
  pg_temp.b('18W', pg_temp.bank(18), 1, 15, pg_temp.w(5, '30000'))));
create function pg_temp.fail_on_bank() returns trigger language plpgsql as $$
begin
  raise exception '주입한 실패' using errcode = 'P0001';
end $$;
create trigger fail_on_bank before update on public.batches
  for each row when (new.id = md5('ledger-undo-test:18W')::uuid)
  execute function pg_temp.fail_on_bank();
insert into snaps select '18', pg_temp.snapshot(18);
select is(
  concat_ws(' ', pg_temp.try('authenticated', pg_temp.owner(18), format($$select public.cancel_import_job(1, %L, %L)$$, pg_temp.id('18j'),
      pg_temp.preview_job(18, '18j') ->> 'comparison')),
    pg_temp.snapshot(18) = (select s from snaps where name = '18'), pg_temp.state(18)),
  'P0001 t 2 / 2 / 4500 / 30000',
  '취소 도중 실패하면 작업의 어떤 파일도 비활성화되지 않는다'
);

select * from finish();
rollback;
