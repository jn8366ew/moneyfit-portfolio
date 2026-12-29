-- 저장 결과 버전과 이력 오류 격리(2026-12-21 오너 결정 Q3, docs/review/claude-supabase-preflight.md 3장 · H1).
--   · 새 저장 결과(import_jobs.result)에 숫자 resultVersion: 1을 기록한다. 버전 키가 없는 기존 결과는 v1으로 읽는다.
--   · 이력 뷰는 결과를 읽을 수 없는 작업(미지원 버전, 필수 키 누락, 잘못된 자료형·범위, 파일 불일치)을 그 작업만 오류로 표시한다.
--     같은 조회의 정상 이력은 그대로이고, 오류 작업도 작업 ID·저장 시각·상태·파일(수단·범위·취소 여부)은 돌려준다.
--     알 수 없는 건수·금액은 0이 아니라 null이다. 정상 결과의 0건·"0"원·자료 없음(null)은 그대로 구분한다.
--   · 같은 저장 요청을 다시 보내면 결과를 다시 계산하거나 고치지 않는다. 읽을 수 없는 결과면 오류 코드만 돌려준다.
-- 결과 JSON은 저장 코드와 독립된 고정 값으로 덮어쓴다(관리자 권한). 일괄 갱신은 하지 않는다.
begin;
select plan(16);

create function pg_temp.owner(n integer) returns uuid language sql immutable as
$$ select ('a0000000-0000-4000-8000-0000000d' || lpad(n::text, 4, '0'))::uuid $$;
create function pg_temp.card(n integer) returns uuid language sql immutable as
$$ select ('c0000000-0000-4000-8000-0000000d' || lpad(n::text, 4, '0'))::uuid $$;
create function pg_temp.id(p_name text) returns uuid language sql immutable as
$$ select md5('import-result-version-test:' || p_name)::uuid $$;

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

insert into auth.users (id) select pg_temp.owner(n) from generate_series(1, 2) n;
insert into public.ledgers (owner_id) select pg_temp.owner(n) from generate_series(1, 2) n;
insert into public.instruments (owner_id, id, institution, alias, request_id, request_digest)
select pg_temp.owner(n), pg_temp.card(n), 'hyundai_card', '카드', gen_random_uuid(), 'x' from generate_series(1, 2) n;
-- 사용자 1의 카드 둘을 더 둔다(파일 셋인 작업과 금융수단 불일치 시험용)
create function pg_temp.card_x(k integer) returns uuid language sql immutable as
$$ select ('e0000000-0000-4000-8000-0000000d' || lpad(k::text, 4, '0'))::uuid $$;
insert into public.instruments (owner_id, id, institution, alias, request_id, request_digest)
select pg_temp.owner(1), pg_temp.card_x(k), 'hyundai_card', '카드' || k, gen_random_uuid(), 'x' from generate_series(2, 3) k;

-- 작업 p_name의 카드 파일 하나(배치 ID는 p_name/b). 12월 p_day일 09:30 cafe 4,500원 한 행, 범위는 12월 전체다.
create function pg_temp.card_job(p_name text, p_day integer) returns jsonb language sql immutable as $$
  select jsonb_build_object('jobId', pg_temp.id(p_name), 'batches', jsonb_build_array(jsonb_build_object(
    'batchId', pg_temp.id(p_name || '/b'), 'instrumentId', pg_temp.card(1), 'rangeStart', '2026-12-01', 'rangeEnd', '2027-01-01',
    'fullRange', true, 'parserVersion', 'fixture-1',
    'rows', jsonb_build_array(jsonb_build_object(
      'rowNo', 1, 'day', (date '2026-11-30' + p_day)::text, 'timeKey', '09:30', 'merchant', 'cafe', 'kind', 'purchase',
      'status', 'confirmed', 'amountKrw', '4500', 'originalAmount', null, 'originalCurrency', null, 'bankOutflow', false,
      'approvalNo', null)))))
$$;

-- 저장. p_comparison이 없으면 바로 앞의 미리보기 값을 쓴다(재전송은 비교 전에 끝나므로 아무 값이나 된다).
create function pg_temp.save(p_job jsonb, p_comparison text default null) returns jsonb
language plpgsql as $$
declare
  v jsonb;
begin
  perform pg_temp.act_as('authenticated', pg_temp.owner(1));
  v := public.save_import(1, p_job, coalesce(p_comparison, public.preview_import(p_job) ->> 'comparison'));
  perform pg_temp.act_as('none', null);
  return v;
end $$;

-- v1 결과 고정 값. 배치 ID만 실제 배치를 가리킨다.
create function pg_temp.v1(p_name text, p_new integer, p_existing integer, p_delta text, p_before text, p_after text)
returns jsonb language sql immutable as $$
  select jsonb_build_object(
    'resultVersion', 1,
    'jobId', pg_temp.id(p_name), 'generation', 1,
    'batches', jsonb_build_array(jsonb_build_object('batchId', pg_temp.id(p_name || '/b'), 'instrumentId', pg_temp.card(1),
      'rowCount', 1, 'amountKrw', '4500',
      'summary', jsonb_build_object(
        'new', jsonb_build_object('count', p_new, 'amountKrw', case when p_new > 0 then '4500' else '0' end),
        'existing', jsonb_build_object('count', p_existing, 'amountKrw', case when p_existing > 0 then '4500' else '0' end),
        'error', jsonb_build_object('count', 0)))),
    'summary', jsonb_build_object('new', jsonb_build_object('count', p_new), 'existing', jsonb_build_object('count', p_existing),
      'error', jsonb_build_object('count', 0)),
    'total', jsonb_build_object('spendingDeltaKrw', p_delta, 'outflowDeltaKrw', '0', 'newEntries', p_new, 'reusedEntries', 0,
      'changedEntries', 0, 'existingRows', p_existing),
    'periods', jsonb_build_array(jsonb_build_object('month', '2026-12', 'spendingBeforeKrw', p_before, 'spendingAfterKrw', p_after)))
$$;
-- 결과 JSON을 고정 값으로 바꾼다. 저장 시각은 p_minute분 뒤로 정해 이력 순서를 고정한다.
create function pg_temp.set_result(p_name text, p_result jsonb, p_minute integer) returns void language sql as $$
  update public.import_jobs set result = p_result, created_at = timestamptz '2026-12-21 10:00+09' + make_interval(mins => p_minute)
  where owner_id = pg_temp.owner(1) and id = pg_temp.id(p_name)
$$;

-- 사용자 토큰으로 본 이력. 작업마다 한 줄, 저장 시각 순서다.
-- "작업 버전 오류 | 상태 | 건수 신규 되찾음 기존행 | 소비 출금 | 월별 | 파일(배치 일치:별칭:범위:건수:원본합계:신규/기존:취소)"
create function pg_temp.history(n integer default 1) returns text
language plpgsql as $$
declare
  v text;
begin
  perform pg_temp.act_as('authenticated', pg_temp.owner(n));
  select coalesce(string_agg(format('%s %s %s | %s | %s %s %s %s | %s %s | %s | %s', j.name,
      coalesce(h.result_version::text, '-'), coalesce(h.result_error, '-'), h.status,
      coalesce(h.row_count::text, '-'), coalesce(h.new_entries::text, '-'), coalesce(h.reused_entries::text, '-'),
      coalesce(h.existing_rows::text, '-'), coalesce(h.spending_delta_krw, '-'), coalesce(h.outflow_delta_krw, '-'),
      coalesce((select string_agg(format('%s:%s>%s', p ->> 'month', coalesce(p ->> 'spendingBeforeKrw', 'null'),
          p ->> 'spendingAfterKrw'), ',') from jsonb_array_elements(h.periods) p), '-'),
      (select string_agg(format('%s:%s:%s~%s:%s:%s:%s/%s:%s', (f ->> 'batchId')::uuid = pg_temp.id(j.name || '/b'),
          f ->> 'alias', f ->> 'rangeStart', f ->> 'rangeEnd', coalesce(f ->> 'rowCount', '-'), coalesce(f ->> 'amountKrw', '-'),
          coalesce(f ->> 'newCount', '-'), coalesce(f ->> 'existingCount', '-'),
          case when (f ->> 'cancelled')::boolean then '취소' else '활성' end), ', ')
       from jsonb_array_elements(h.batches) f)), E'\n' order by h.saved_at), '없음')
  into v
  from public.import_history h
  join (select pg_temp.id(x) as id, x as name from unnest(array['j01', 'j02', 'j03', 'j04', 'j05', 'j06', 'j07', 'j08', 'j09',
    'j10', 'j11']) x) j on j.id = h.job_id;
  perform pg_temp.act_as('none', null);
  return v;
end $$;

create function pg_temp.snapshot() returns text language sql as $$
  select md5(coalesce(string_agg(x, '|' order by x), '')) from (
    select t::text as x from public.import_jobs t where owner_id = pg_temp.owner(1)
    union all select t::text from public.batches t where owner_id = pg_temp.owner(1)
    union all select t::text from public.entries t where owner_id = pg_temp.owner(1)
    union all select t::text from public.evidence t where owner_id = pg_temp.owner(1)
  ) s
$$;

-- 작업 11개를 실제 저장 함수로 저장한다. j02는 j01과 같은 파일을 새 작업으로 다시 가져온 것이다.
create temp table saved (name text primary key, p jsonb);
insert into saved select 'j01', pg_temp.save(pg_temp.card_job('j01', 10));
insert into saved
select 'j02', pg_temp.save(jsonb_set(jsonb_set(pg_temp.card_job('j01', 10), '{jobId}', to_jsonb(pg_temp.id('j02'))),
  '{batches,0,batchId}', to_jsonb(pg_temp.id('j02/b'))));
insert into saved select x, pg_temp.save(pg_temp.card_job(x, (8 + n)::integer))
from unnest(array['j03', 'j04', 'j05', 'j06', 'j07', 'j08', 'j09', 'j10', 'j11']) with ordinality t (x, n);

select is(
  (select format('%s %s %s | %s %s', count(*), min(jsonb_typeof(i.result -> 'resultVersion')), min(i.result ->> 'resultVersion'),
     min(jsonb_typeof(s.p -> 'resultVersion')), min(s.p ->> 'resultVersion'))
   from public.import_jobs i join saved s on pg_temp.id(s.name) = i.id
   where i.owner_id = pg_temp.owner(1) and s.p ->> 'status' = 'saved'),
  '11 number 1 | number 1',
  '새 저장 결과와 응답에 숫자 resultVersion 1을 기록한다'
);
create function pg_temp.versions() returns text
language plpgsql as $$
declare
  v text;
begin
  perform pg_temp.act_as('authenticated', pg_temp.owner(1));
  select format('%s %s', count(*) filter (where h.result_version = 1 and h.result_error is null), count(*)) into v
  from public.import_history h;
  perform pg_temp.act_as('none', null);
  return v;
end $$;
select is(pg_temp.versions(), '11 11', '새로 저장한 작업은 모두 v1으로 읽힌다');

-- 고정 결과로 덮어쓴다. j01 v1, j02 버전 없음(기존 결과), 나머지는 각각 한 가지씩 손상됐다.
select pg_temp.set_result('j01', pg_temp.v1('j01', 1, 0, '4500', null, '4500'), 1);
select pg_temp.set_result('j02', pg_temp.v1('j02', 0, 1, '0', '4500', '4500') - 'resultVersion', 2);
select pg_temp.set_result('j03', pg_temp.v1('j03', 1, 0, '4500', '4500', '9000') || '{"resultVersion": 2}', 3);
select pg_temp.set_result('j04', pg_temp.v1('j04', 1, 0, '4500', '4500', '9000') #- '{total,newEntries}', 4);
select pg_temp.set_result('j05', jsonb_set(pg_temp.v1('j05', 1, 0, '4500', '4500', '9000'), '{total,existingRows}', '"0"'), 5);
select pg_temp.set_result('j06', jsonb_set(pg_temp.v1('j06', 1, 0, '4500', '4500', '9000'), '{periods,0,spendingAfterKrw}', '9000'), 6);
select pg_temp.set_result('j07', jsonb_set(pg_temp.v1('j07', 1, 0, '4500', '4500', '9000'), '{batches,0,rowCount}', '1.5'), 7);
select pg_temp.set_result('j08', pg_temp.v1('j08', 1, 0, '4500', '4500', '9000') || '{"resultVersion": "1"}', 8);
select pg_temp.set_result('j09', '[]', 9);
select pg_temp.set_result('j10', jsonb_set(pg_temp.v1('j10', 1, 0, '4500', '4500', '9000'), '{batches,0,batchId}',
  to_jsonb(pg_temp.id('없는 파일'))), 10);
select pg_temp.set_result('j11', jsonb_set(pg_temp.v1('j11', 1, 0, '4500', '4500', '9000'), '{total,newEntries}', '99999999999'), 11);

select is(
  pg_temp.history(),
  concat_ws(E'\n',
    'j01 1 - | active | 1 1 0 0 | 4500 0 | 2026-12:null>4500 | t:카드:2026-12-01~2027-01-01:1:4500:1/0:활성',
    'j02 1 - | active | 1 0 0 1 | 0 0 | 2026-12:4500>4500 | t:카드:2026-12-01~2027-01-01:1:4500:0/1:활성',
    'j03 - unsupported_version | active | - - - - | - - | - | t:카드:2026-12-01~2027-01-01:-:-:-/-:활성',
    'j04 - invalid_result | active | - - - - | - - | - | t:카드:2026-12-01~2027-01-01:-:-:-/-:활성',
    'j05 - invalid_result | active | - - - - | - - | - | t:카드:2026-12-01~2027-01-01:-:-:-/-:활성',
    'j06 - invalid_result | active | - - - - | - - | - | t:카드:2026-12-01~2027-01-01:-:-:-/-:활성',
    'j07 - invalid_result | active | - - - - | - - | - | t:카드:2026-12-01~2027-01-01:-:-:-/-:활성',
    'j08 - unsupported_version | active | - - - - | - - | - | t:카드:2026-12-01~2027-01-01:-:-:-/-:활성',
    'j09 - invalid_result | active | - - - - | - - | - | t:카드:2026-12-01~2027-01-01:-:-:-/-:활성',
    'j10 - invalid_result | active | - - - - | - - | - | t:카드:2026-12-01~2027-01-01:-:-:-/-:활성',
    'j11 - invalid_result | active | - - - - | - - | - | t:카드:2026-12-01~2027-01-01:-:-:-/-:활성'),
  'H1 버전 없음과 v1은 같은 값으로 읽고, 미지원 버전·필수 키 누락·잘못된 형식·범위 초과·파일 불일치는 그 작업만 오류다. '
    || '오류 작업도 식별 정보와 파일은 돌려주고 알 수 없는 값은 0이 아니라 null이다'
);
select is(pg_temp.history(2), '없음', '다른 사용자의 이력은 보이지 않는다(오류 작업 포함)');

-- 재전송. 정상 결과는 저장 당시 수치, 버전 없는 결과는 그대로, 읽을 수 없는 결과는 오류 코드만 돌려준다. 아무것도 쓰지 않는다.
create temp table snaps (name text primary key, s text);
insert into snaps select 'before', pg_temp.snapshot();
select is(
  (select format('%s %s %s %s', p ->> 'status', p ->> 'resultVersion', p #>> '{total,newEntries}', p #>> '{periods,0,spendingBeforeKrw}')
   from (select pg_temp.save(pg_temp.card_job('j01', 10), 'x') as p) s),
  'already_saved 1 1 ',
  '정상 결과의 재전송은 저장 당시 수치를 그대로 돌려준다(자료 없음은 null 그대로)'
);
select is(
  (select format('%s %s %s', p ->> 'status', p ? 'resultVersion', p #>> '{total,newEntries}')
   from (select pg_temp.save(jsonb_set(jsonb_set(pg_temp.card_job('j01', 10), '{jobId}', to_jsonb(pg_temp.id('j02'))),
     '{batches,0,batchId}', to_jsonb(pg_temp.id('j02/b'))), 'x') as p) s),
  'already_saved f 0',
  '버전 없는 기존 결과의 재전송은 결과를 고치지 않고 그대로 돌려준다(0건은 0)'
);
select is(
  (select string_agg(p::text, ' | ' order by n)
   from unnest(array['j03', 'j09', 'j11']) with ordinality t (x, n)
   cross join lateral (select pg_temp.save(pg_temp.card_job(x, case x when 'j03' then 9 when 'j09' then 15 else 17 end), 'x') as p) s),
  format('{"jobId": "%s", "status": "already_saved", "resultError": "unsupported_version"} | '
    || '{"jobId": "%s", "status": "already_saved", "resultError": "invalid_result"} | '
    || '{"jobId": "%s", "status": "already_saved", "resultError": "invalid_result"}', pg_temp.id('j03'), pg_temp.id('j09'), pg_temp.id('j11')),
  '읽을 수 없는 결과의 재전송은 작업 ID와 오류 코드만 돌려주고 다시 저장하지 않는다'
);
select is(pg_temp.snapshot(), (select s from snaps where name = 'before'), '재전송은 결과·원장을 바꾸지 않는다');

-- 오류 작업도 취소할 수 있고 상태는 현재 배치에서 온다. 정상 작업의 수치는 그대로다.
select pg_temp.act_as('authenticated', pg_temp.owner(1));
select public.cancel_import_job(1, pg_temp.id('j03'), public.preview_cancel(null, pg_temp.id('j03')) ->> 'comparison') ->> 'status';
select pg_temp.act_as('none', null);
select is(
  (select string_agg(l, E'\n') from regexp_split_to_table(pg_temp.history(), E'\n') l where l like 'j01%' or l like 'j03%'),
  'j01 1 - | active | 1 1 0 0 | 4500 0 | 2026-12:null>4500 | t:카드:2026-12-01~2027-01-01:1:4500:1/0:활성' || E'\n'
    || 'j03 - unsupported_version | cancelled | - - - - | - - | - | t:카드:2026-12-01~2027-01-01:-:-:-/-:취소',
  '오류 작업을 취소하면 상태와 파일의 취소 여부만 바뀌고 오류 표시는 유지된다'
);

-- 결과 판정 함수는 순수 함수다. 버전 키가 숫자 1이거나 없을 때만 v1이다.
select is(
  (select string_agg(coalesce(private.import_result_error(x), 'ok'), ',' order by n)
   from unnest(array[
     pg_temp.v1('k', 1, 0, '1', null, '1'),
     pg_temp.v1('k', 1, 0, '1', null, '1') - 'resultVersion',
     pg_temp.v1('k', 1, 0, '1', null, '1') || '{"resultVersion": null}',
     jsonb_set(pg_temp.v1('k', 1, 0, '1', null, '1'), '{total,spendingDeltaKrw}', '"-0"'),
     jsonb_set(pg_temp.v1('k', 1, 0, '1', null, '1'), '{periods,0,month}', '"2026-13"'),
     jsonb_set(pg_temp.v1('k', 1, 0, '1', null, '1'), '{batches}', '[]'),
     null]) with ordinality t (x, n)),
  'ok,ok,unsupported_version,invalid_result,invalid_result,invalid_result,invalid_result',
  '버전이 숫자 1이거나 없을 때만 v1이다. 버전 null은 미지원, 음수 0·없는 달·빈 파일 목록·null 결과는 형식 오류다'
);

-- 저장 당시 용도 미확인 건수(total.unresolvedEntries). 없으면 과거 결과라 읽을 수 있고, 있으면 반영한 거래 수를 넘지 않는 건수여야 한다.
select is(
  (select string_agg(coalesce(private.import_result_error(
      jsonb_set(pg_temp.v1('k', 1, 0, '0', null, '0'), '{total,unresolvedEntries}', x)), 'ok'), ',' order by n)
   from unnest(array['0', '1', '2', '-1', '1.5', '"1"', 'null', '99999999999']::jsonb[]) with ordinality t (x, n)),
  'ok,ok' || repeat(',invalid_result', 6),
  '용도 미확인 건수는 0 이상 반영한 거래 수 이하의 정수만 읽는다'
);
create function pg_temp.unresolved_column() returns text
language plpgsql as $$
declare
  v text;
begin
  perform pg_temp.act_as('authenticated', pg_temp.owner(1));
  select string_agg(format('%s:%s/%s', x, coalesce(h.changed_entries::text, '-'), coalesce(h.unresolved_entries::text, '-')), ' ' order by x) into v
  from unnest(array['j01', 'j02', 'j03']) x join public.import_history h on h.job_id = pg_temp.id(x);
  perform pg_temp.act_as('none', null);
  return v;
end $$;
select pg_temp.set_result('j01', jsonb_set(pg_temp.v1('j01', 1, 0, '4500', null, '4500'), '{total,unresolvedEntries}', '0'), 1);
select is(pg_temp.unresolved_column(), 'j01:0/0 j02:0/- j03:-/-',
  '이력은 저장 당시 용도 미확인 건수를 돌려주고, 건수가 없는 과거 결과와 읽을 수 없는 결과는 0이 아니라 null이다');

-- ── Codex 검토 M2·M3 ──
-- 작업 p_name의 카드 파일 셋(카드·카드2·카드3, 배치 ID는 p_name/b1~b3). 각 12월 p_day일 한 행이다.
create function pg_temp.card_job3(p_name text, p_day integer) returns jsonb language sql immutable as $$
  select jsonb_build_object('jobId', pg_temp.id(p_name), 'batches', (
    select jsonb_agg(b order by k) from (
      select k, jsonb_set(jsonb_set(pg_temp.card_job(p_name, p_day) -> 'batches' -> 0, '{batchId}', to_jsonb(pg_temp.id(p_name || '/b' || k))),
        '{instrumentId}', to_jsonb(case k when 1 then pg_temp.card(1) else pg_temp.card_x(k) end)) as b
      from generate_series(1, 3) k) t))
$$;
-- 저장 결과의 한 값을 바꾼다(관리자 권한).
create function pg_temp.patch(p_name text, p_path text[], p_value jsonb) returns void language sql as $$
  update public.import_jobs set result = jsonb_set(result, p_path, p_value)
  where owner_id = pg_temp.owner(1) and id = pg_temp.id(p_name)
$$;
-- 사용자 1의 이력 중 고른 작업들. "작업 버전 오류 건수 신규"(모르는 값은 -). 조회가 실패하면 ERROR와 SQLSTATE다.
create function pg_temp.brief(p_names text[]) returns text
language plpgsql as $$
declare
  v text;
begin
  perform pg_temp.act_as('authenticated', pg_temp.owner(1));
  select string_agg(format('%s %s %s %s %s', x, coalesce(h.result_version::text, '-'), coalesce(h.result_error, '-'),
      coalesce(h.row_count::text, '-'), coalesce(h.new_entries::text, '-')), ' | ' order by n)
  into v
  from unnest(p_names) with ordinality t (x, n)
  left join public.import_history h on h.job_id = pg_temp.id(x);
  perform pg_temp.act_as('none', null);
  return v;
exception when others then
  perform pg_temp.act_as('none', null);
  return 'ERROR ' || sqlstate;
end $$;
-- 재전송하되 오류면 SQLSTATE다.
create function pg_temp.resend(p_job jsonb) returns text
language plpgsql as $$
begin
  return pg_temp.save(p_job, 'x')::text;
exception when others then
  perform pg_temp.act_as('none', null);
  return sqlstate;
end $$;

insert into saved select 'm21', pg_temp.save(pg_temp.card_job3('m21', 20));
insert into saved select 'm22', pg_temp.save(pg_temp.card_job3('m22', 21));
insert into saved select x, pg_temp.save(pg_temp.card_job(x, (21 + n)::integer))
from unnest(array['m31', 'm32', 'm33', 'm34']) with ordinality t (x, n);

-- M2. 파일 셋의 행 수가 각각 800000000이면 합이 integer 범위를 넘는다. 그 작업만 invalid_result이고 조회 전체는 실패하지 않는다.
-- 합이 범위 안이면(700000000 × 3) 그대로 읽는다.
select pg_temp.patch('m21', array['batches', k::text, 'rowCount'], '800000000') from generate_series(0, 2) k;
select pg_temp.patch('m22', array['batches', k::text, 'rowCount'], '700000000') from generate_series(0, 2) k;
select is(
  pg_temp.brief(array['m21', 'm22', 'j01', 'j02']),
  'm21 - invalid_result - - | m22 1 - 2100000000 3 | j01 1 - 1 1 | j02 1 - 1 0',
  'M2 파일 행 수의 합이 integer 범위를 넘는 결과는 그 작업만 invalid_result다. 범위 안의 합과 다른 작업(0건 포함)은 그대로다'
);

-- M3. 결과의 작업 ID·배치 ID·금융수단이 실제 작업·배치와 대응하지 않으면 그 작업은 invalid_result다.
select pg_temp.patch('m31', '{jobId}', to_jsonb(pg_temp.id('j01')));
select pg_temp.patch('m32', '{batches,0,instrumentId}', to_jsonb(pg_temp.card_x(2)));
select pg_temp.patch('m33', '{batches,0,batchId}', to_jsonb(pg_temp.id('없는 파일 2')));
select pg_temp.patch('m34', '{jobId}', '"not-a-uuid"');
select is(
  pg_temp.brief(array['m31', 'm32', 'm33', 'm34', 'j01']),
  'm31 - invalid_result - - | m32 - invalid_result - - | m33 - invalid_result - - | m34 - invalid_result - - | j01 1 - 1 1',
  'M3 다른 작업 ID, 금융수단 불일치, 없는 배치, 잘못된 ID 형식의 결과는 이력에서 그 작업만 invalid_result다'
);

delete from snaps;
insert into snaps select 'm3', pg_temp.snapshot();
select is(
  (select string_agg(pg_temp.resend(case when x like 'm2%' then pg_temp.card_job3(x, 19 + n::integer)
      else pg_temp.card_job(x, 19 + n::integer) end), ' | ' order by n)
   from unnest(array['m21', 'm22', 'm31', 'm32', 'm33', 'm34']) with ordinality t (x, n)
   where x <> 'm22'),
  (select string_agg(format('{"jobId": "%s", "status": "already_saved", "resultError": "invalid_result"}', pg_temp.id(x)), ' | '
     order by x)
   from unnest(array['m21', 'm31', 'm32', 'm33', 'm34']) x),
  'M3 이력에서 읽을 수 없는 결과의 재전송은 실제 요청 작업 ID, already_saved, invalid_result만 돌려준다'
);
select is(pg_temp.snapshot(), (select s from snaps where name = 'm3'), 'M3 손상된 결과의 재전송은 결과·원장을 바꾸지 않는다');

select * from finish();
rollback;
