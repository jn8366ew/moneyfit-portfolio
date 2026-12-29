-- 가져오기 미리보기 판정(private.judge_import, public.preview_import).
-- 2026-12-20 범위 축소(ADR-012)로 정밀도 보류·순번 충돌 보류·승인·매입 후보·시각 차이 알림을 걷어 냈다.
-- 기관별 시각 형식(현대카드 HH:MM, 하나은행 HH:MM:SS)과 행 모양은 DB가 실제 금융수단의 기관으로 확인한다.
-- 기존 활성 근거는 관리자 권한으로 넣는다. pg_temp.apply는 판정 결과대로 저장한 것처럼 표에 넣는 시험용 도우미다.
begin;
select plan(37);

-- 시나리오마다 다른 소유자를 쓴다. n은 소유자 번호다.
create function pg_temp.owner(n integer) returns uuid language sql immutable as
$$ select ('a0000000-0000-4000-8000-00000007' || lpad(n::text, 4, '0'))::uuid $$;
create function pg_temp.card(n integer) returns uuid language sql immutable as
$$ select ('c0000000-0000-4000-8000-00000007' || lpad(n::text, 4, '0'))::uuid $$;
create function pg_temp.card2(n integer) returns uuid language sql immutable as
$$ select ('d0000000-0000-4000-8000-00000007' || lpad(n::text, 4, '0'))::uuid $$;
create function pg_temp.bank(n integer) returns uuid language sql immutable as
$$ select ('b0000000-0000-4000-8000-00000007' || lpad(n::text, 4, '0'))::uuid $$;
-- 이름으로 작업과 배치의 ID를 만든다.
create function pg_temp.id(p_name text) returns uuid language sql immutable as
$$ select md5('import-preview-test:' || p_name)::uuid $$;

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

-- 소유자 21은 원장이 없다.
insert into auth.users (id) select pg_temp.owner(n) from generate_series(1, 45) n;
insert into public.ledgers (owner_id) select pg_temp.owner(n) from generate_series(1, 45) n where n <> 21;
insert into public.instruments (owner_id, id, institution, alias, request_id, request_digest)
select pg_temp.owner(n), i.id, i.institution, '수단', gen_random_uuid(), 'x'
from generate_series(1, 45) n
cross join lateral (values (pg_temp.card(n), 'hyundai_card'), (pg_temp.card2(n), 'hyundai_card'), (pg_temp.bank(n), 'hana_bank'))
  as i (id, institution)
where n <> 21;

-- 현대카드 행 하나. 날짜는 12월 p_day일이다(32는 1월 1일). p_extra로 열을 바꾼다.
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
  p_name text, p_instrument uuid, p_from integer, p_until integer, p_full boolean, variadic p_rows jsonb[] default '{}'
) returns jsonb language sql immutable as $$
  select jsonb_build_object(
    'batchId', pg_temp.id(p_name), 'instrumentId', p_instrument,
    'rangeStart', (date '2026-11-30' + p_from)::text, 'rangeEnd', (date '2026-11-30' + p_until)::text,
    'fullRange', p_full, 'parserVersion', 'fixture-1',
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

-- 미리보기를 부른 결과의 SQLSTATE. 성공하면 ok다.
create function pg_temp.error_of(p_sub uuid, p_job jsonb) returns text
language plpgsql as $$
begin
  perform pg_temp.act_as('authenticated', p_sub);
  perform public.preview_import(p_job);
  perform pg_temp.act_as('none', null);
  return 'ok';
exception when others then
  perform pg_temp.act_as('none', null);
  return sqlstate;
end $$;

-- ledger_writer 역할로 판정 함수를 직접 부른다(저장 함수 안에서 불리는 경우).
create function pg_temp.judge_as_writer(n integer, p_job jsonb) returns jsonb
language plpgsql as $$
declare
  v_result jsonb;
begin
  perform pg_temp.act_as('ledger_writer', pg_temp.owner(n));
  v_result := private.judge_import(p_job);
  perform set_config('role', 'none', true);
  return v_result;
end $$;

create function pg_temp.outcomes(p jsonb, p_batch integer default 0) returns text
language sql immutable as $$
  select string_agg(x ->> 'outcome', ',' order by n)
  from jsonb_array_elements(p -> 'batches' -> p_batch -> 'rows') with ordinality t (x, n)
$$;

create function pg_temp.reasons(p jsonb, p_batch integer default 0) returns text
language sql immutable as $$
  select string_agg(coalesce(x ->> 'reason', '-'), ',' order by n)
  from jsonb_array_elements(p -> 'batches' -> p_batch -> 'rows') with ordinality t (x, n)
$$;

create function pg_temp.ref(p jsonb, p_batch integer, p_row integer) returns text
language sql immutable as $$
  select p -> 'batches' -> p_batch -> 'rows' -> (p_row - 1) ->> 'entryRef'
$$;

-- 판정별 행 수(모든 배치)
create function pg_temp.count_of(p jsonb, p_outcome text) returns integer language sql immutable as $$
  select count(*)::integer
  from jsonb_array_elements(p -> 'batches') b, jsonb_array_elements(b -> 'rows') x
  where x ->> 'outcome' = p_outcome
$$;

-- 배치 하나짜리 작업의 "상태 사유". 정상이면 "ok -"다.
create function pg_temp.status_of(n integer, p_batch jsonb) returns text language sql as $$
  select format('%s %s', p -> 'batches' -> 0 ->> 'status', coalesce(p -> 'batches' -> 0 ->> 'reason', '-'))
  from (select pg_temp.preview(n, pg_temp.job(p_batch ->> 'batchId', p_batch)) as p) s
$$;

-- 새 거래의 참조(배치/행)는 시험 안에서 정한 UUID로 저장한다.
create function pg_temp.ref_id(p_ref text) returns uuid language sql immutable as
$$ select case when p_ref ~ '^[0-9a-f-]{36}$' then p_ref::uuid else md5(p_ref)::uuid end $$;

create temp table applied (row_no integer, ref text, outcome text);

-- 판정 결과대로 저장한 것처럼 관리자 권한으로 넣는다. p_minute가 클수록 나중에 저장한 것이다.
-- 같은 내용의 배치가 전에 있었으면 우선순위 시각을 이어받는다.
-- p_force_new이면 판정과 관계없이 모든 행을 새 거래로 넣는다(정상 경로로는 생기지 않는 원장 상태를 흉내 낸다).
create function pg_temp.apply(n integer, p_job jsonb, p_minute integer, p_force_new boolean default false) returns jsonb
language plpgsql as $$
declare
  v_result jsonb := pg_temp.preview(n, p_job);
  v_owner uuid := pg_temp.owner(n);
  v_at timestamptz := timestamptz '2026-12-01 00:00+09' + make_interval(mins => p_minute);
  v_batch jsonb;
  v_out jsonb;
  v_digest bytea;
  i integer;
begin
  insert into public.import_jobs (owner_id, id, request_digest, result)
  values (v_owner, (p_job ->> 'jobId')::uuid, '\x00', '{}');

  for i in 0 .. jsonb_array_length(p_job -> 'batches') - 1 loop
    v_batch := p_job -> 'batches' -> i;
    v_out := v_result -> 'batches' -> i;
    continue when v_out ->> 'status' = 'error';
    v_digest := private.import_batch_digest(v_batch);
    delete from applied;
    insert into applied
    select (o ->> 'rowNo')::integer,
      case when p_force_new then lower(v_batch ->> 'batchId') || '/' || (o ->> 'rowNo') else o ->> 'entryRef' end,
      case when p_force_new then 'new' else o ->> 'outcome' end
    from jsonb_array_elements(v_out -> 'rows') o;

    insert into public.entries (owner_id, id)
    select v_owner, pg_temp.ref_id(a.ref)
    from applied a
    where not exists (select from public.entries t where t.owner_id = v_owner and t.id = pg_temp.ref_id(a.ref));

    insert into public.batches (
      owner_id, id, source, job_id, instrument_id, range_start, range_end, full_range,
      parser_version, content_digest, imported_at, precedence_at
    ) values (
      v_owner, (v_batch ->> 'batchId')::uuid, 'file', (p_job ->> 'jobId')::uuid, (v_batch ->> 'instrumentId')::uuid,
      (v_batch ->> 'rangeStart')::date, (v_batch ->> 'rangeEnd')::date, (v_batch ->> 'fullRange')::boolean,
      v_batch ->> 'parserVersion', v_digest, v_at,
      coalesce((select min(b.precedence_at) from public.batches b where b.owner_id = v_owner and b.content_digest = v_digest), v_at)
    );
    insert into public.evidence (
      owner_id, batch_id, row_no, entry_id, day, time_key, merchant, kind, status, amount_krw,
      original_amount, original_currency, bank_outflow, occurrence, approval_no
    )
    select v_owner, (v_batch ->> 'batchId')::uuid, r."rowNo", pg_temp.ref_id(a.ref), r.day, r."timeKey", r.merchant,
      r.kind, r.status, r."amountKrw", r."originalAmount", r."originalCurrency", r."bankOutflow",
      row_number() over (
        partition by r.day, r."timeKey", r.merchant, r."amountKrw", r."originalAmount", r."originalCurrency",
          r.kind, r.status, r."bankOutflow"
        order by r."rowNo"
      ),
      r."approvalNo"
    from jsonb_to_recordset(v_batch -> 'rows') as r (
      "rowNo" integer, day date, "timeKey" text, merchant text, kind public.entry_kind, status public.evidence_status,
      "amountKrw" bigint, "originalAmount" numeric, "originalCurrency" text, "bankOutflow" boolean, "approvalNo" text
    )
    join applied a on a.row_no = r."rowNo";
  end loop;
  return v_result;
end $$;

create function pg_temp.cancel(n integer, p_batch text) returns void language sql as $$
  update public.batches set active = false where owner_id = pg_temp.owner(n) and id = pg_temp.id(p_batch);
$$;

create function pg_temp.entry_of(p_batch text, p_row integer default 1) returns text language sql as $$
  select entry_id::text from public.evidence where batch_id = pg_temp.id(p_batch) and row_no = p_row
$$;

-- 사용자가 본 원장. "확인된 소비 / 총출금 / 유효 거래 수"
create function pg_temp.totals(n integer) returns text
language plpgsql as $$
declare
  v_row text;
begin
  perform pg_temp.act_as('authenticated', pg_temp.owner(n));
  select format('%s / %s / %s', coalesce(t.spend_krw, '-'), coalesce(t.outflow_krw, '-'), t.entry_count)
  into v_row from public.spending_totals t;
  perform pg_temp.act_as('none', null);
  return v_row;
end $$;

-- 모든 원장 표의 행 내용. 이 파일의 소유자 행만 본다. API 테스트가 동시에 돌며 다른 사용자 자료를 커밋하기 때문이다.
create function pg_temp.snapshot() returns text language sql as $$
  select md5(string_agg(x, '|' order by x)) from (
    select owner_id, t::text as x from public.ledgers t
    union all select owner_id, t::text from public.instruments t
    union all select owner_id, t::text from public.instrument_periods t
    union all select owner_id, t::text from public.import_jobs t
    union all select owner_id, t::text from public.batches t
    union all select owner_id, t::text from public.entries t
    union all select owner_id, t::text from public.evidence t
    union all select owner_id, t::text from public.categories t
  ) s
  where s.owner_id in (select pg_temp.owner(n) from generate_series(1, 45) n)
$$;

create temp table results (name text primary key, p jsonb);

-- 사례 3 ㉠: 4,500원 같은 행만. A 2건(1~14일), B 3건(8~21일), C 1건
select is(
  pg_temp.outcomes(pg_temp.apply(1, pg_temp.job('1a', pg_temp.b('1A', pg_temp.card(1), 1, 15, true,
    pg_temp.r(10, '4500'), pg_temp.r(10, '4500'))), 1)),
  'new,new',
  '사례 3 ㉠: 빈 원장에서 A의 두 행은 신규다'
);
insert into results
select '1b', pg_temp.preview(1, pg_temp.job('1b', pg_temp.b('1B', pg_temp.card(1), 8, 22, true,
  pg_temp.r(10, '4500'), pg_temp.r(10, '4500'), pg_temp.r(10, '4500'))));
select is(
  (select pg_temp.outcomes(p) || ' ' || pg_temp.reasons(p) from results where name = '1b'),
  'existing,existing,new occurrence,occurrence,-',
  '사례 3 ㉠: A 반영 상태에서 B는 신규 1·기존 2이고 기존 행은 n번째 대응이다(신규 = max(0, k − m))'
);
select is(
  (select p -> 'batches' -> 0 -> 'summary' from results where name = '1b'),
  '{"new": {"count": 1, "amountKrw": "4500"}, "existing": {"count": 2, "amountKrw": "9000"}, "error": {"count": 0}}'::jsonb,
  '배치별 건수와 금액을 판정별로 돌려준다(철회한 보류의 review 칸은 없다)'
);
select is(
  (select format('%s %s %s %s', p -> 'summary' = p -> 'batches' -> 0 -> 'summary', p ->> 'generation',
    p ->> 'comparison' ~ '^[0-9a-f]{64}$', (select array_agg(k order by k) from jsonb_object_keys(p) k))
   from results where name = '1b'),
  -- restore(모호한 복구 대상)는 2026-12-21 오너 결정 Q1로 더했다. 철회한 후보·알림·보류 키는 여전히 없다.
  't 1 t {batches,comparison,entries,generation,restore,summary,totals}',
  '작업 전체 건수, 원장의 generation, 비교 지문을 돌려주고 철회한 후보·알림·보류 목록은 없다'
);
select is(
  (select p -> 'batches' -> 0 -> 'rows' -> 2 from results where name = '1b'),
  jsonb_build_object('rowNo', 3, 'outcome', 'new', 'entryRef', pg_temp.id('1B') || '/3', 'reason', null),
  '새 거래의 entryRef는 배치·행 참조다'
);
select is(
  (select jsonb_agg(e order by e ->> 'entryRef') from results, jsonb_array_elements(p -> 'entries') e where name = '1b'),
  (select jsonb_agg(x order by x ->> 'entryRef') from (
    select jsonb_build_object('entryRef', ev.entry_id::text, 'changed', false,
      'before', '{"day": "2026-12-10", "amountKrw": "4500", "status": "confirmed", "kind": "purchase",
        "originalAmount": null, "originalCurrency": null,
        "outflowKrw": null, "outflowDay": null, "outflowInstrumentId": null}'::jsonb,
      'after', '{"day": "2026-12-10", "amountKrw": "4500", "status": "confirmed", "kind": "purchase",
        "originalAmount": null, "originalCurrency": null,
        "outflowKrw": null, "outflowDay": null, "outflowInstrumentId": null}'::jsonb) as x
    from public.evidence ev where ev.owner_id = pg_temp.owner(1)
    union all
    select jsonb_build_object('entryRef', pg_temp.id('1B') || '/3', 'changed', false, 'before', null,
      'after', '{"day": "2026-12-10", "amountKrw": "4500", "status": "confirmed", "kind": "purchase",
        "originalAmount": null, "originalCurrency": null,
        "outflowKrw": null, "outflowDay": null, "outflowInstrumentId": null}'::jsonb)
  ) s),
  '거래별 적용 전후 값을 돌려준다. 새 거래는 적용 전이 null이다'
);
select is(
  (select p -> 'totals' from results where name = '1b'),
  '{"before": {"spendingKrw": "9000", "outflowKrw": "0", "pendingKrw": null, "pendingForeign": {}},
    "after": {"spendingKrw": "13500", "outflowKrw": "0", "pendingKrw": null, "pendingForeign": {}}}'::jsonb,
  'totals는 entries에 나온 거래의 적용 전후 소비·출금 합계다(철회한 holdKrw는 없다)'
);
select pg_temp.apply(1, pg_temp.job('1b', pg_temp.b('1B', pg_temp.card(1), 8, 22, true,
  pg_temp.r(10, '4500'), pg_temp.r(10, '4500'), pg_temp.r(10, '4500'))), 2);
select is(
  pg_temp.outcomes(pg_temp.preview(1, pg_temp.job('1c', pg_temp.b('1C', pg_temp.card(1), 1, 32, true, pg_temp.r(10, '4500')))))
  || ' | ' ||
  pg_temp.outcomes(pg_temp.preview(1, pg_temp.job('1d', pg_temp.b('1D', pg_temp.card(1), 8, 22, true,
    pg_temp.r(10, '4500'), pg_temp.r(10, '4500'), pg_temp.r(10, '4500'))))),
  'existing | existing,existing,existing',
  '사례 3 ㉠: A·B 반영 상태(근거 5건, 거래 3건)에서 C는 신규 0이고 B를 다른 배치로 다시 올려도 신규 0이다'
);

-- 사례 3 ㉡: 8,000원 행을 섞은 순서
create temp table steps (step integer primary key, new_count integer);
insert into steps select 1, pg_temp.count_of(pg_temp.apply(2, pg_temp.job('2a', pg_temp.b('2A', pg_temp.card(2), 1, 15, true,
  pg_temp.r(10, '4500'), pg_temp.r(10, '8000'), pg_temp.r(10, '4500'))), 1), 'new');
insert into steps select 2, pg_temp.count_of(pg_temp.apply(2, pg_temp.job('2b', pg_temp.b('2B', pg_temp.card(2), 8, 22, true,
  pg_temp.r(10, '8000'), pg_temp.r(10, '4500'), pg_temp.r(10, '4500'), pg_temp.r(10, '4500'))), 2), 'new');
insert into steps select 3, pg_temp.count_of(pg_temp.preview(2, pg_temp.job('2c', pg_temp.b('2C', pg_temp.card(2), 1, 32, true,
  pg_temp.r(10, '4500')))), 'new');
select is(
  (select string_agg(new_count::text, ',' order by step) from steps),
  '3,1,0',
  '사례 3 ㉡: A [4500, 8000, 4500], B [8000, 4500, 4500, 4500], C [4500]의 신규는 3, 1, 0건이다'
);

-- 같은 분 두 건. 같은 날·같은 분·같은 가맹점 4,500원 두 건(승인번호만 다름)이 두 파일에 모두 있다.
select pg_temp.apply(4, pg_temp.job('4a', pg_temp.b('4A', pg_temp.card(4), 1, 15, true,
  pg_temp.r(10, '4500', '{"approvalNo": "0012"}'), pg_temp.r(10, '4500', '{"approvalNo": "0013"}'))), 1);
select is(
  concat_ws(' | ',
    pg_temp.outcomes(pg_temp.preview(4, pg_temp.job('4b', pg_temp.b('4B', pg_temp.card(4), 8, 22, true,
      pg_temp.r(10, '4500', '{"approvalNo": "0098"}'), pg_temp.r(10, '4500', '{"approvalNo": "0099"}'))))),
    (select pg_temp.outcomes(p) || ' ' || pg_temp.reasons(p) from (select pg_temp.preview(4, pg_temp.job('4a2',
      pg_temp.b('4A2', pg_temp.card(4), 1, 15, true,
        pg_temp.r(10, '4500', '{"approvalNo": "0012"}'), pg_temp.r(10, '4500', '{"approvalNo": "0013"}')))) as p) s),
    pg_temp.outcomes(pg_temp.preview(4, pg_temp.job('4c', pg_temp.b('4C', pg_temp.card(4), 1, 32, true,
      pg_temp.r(10, '4500'), pg_temp.r(10, '4500'), pg_temp.r(10, '4500')))))),
  'existing,existing | existing,existing same_file,same_file | existing,existing,new',
  '같은 분 두 건: 승인번호만 다른 다른 파일과 같은 파일 재업로드는 신규 0건이고, 2건이 3건이 되면 신규는 1건이다'
);
select pg_temp.apply(4, pg_temp.job('4b', pg_temp.b('4B', pg_temp.card(4), 8, 22, true,
  pg_temp.r(10, '4500', '{"approvalNo": "0098"}'), pg_temp.r(10, '4500', '{"approvalNo": "0099"}'))), 2);
select pg_temp.apply(4, pg_temp.job('4a2', pg_temp.b('4A2', pg_temp.card(4), 1, 15, true,
  pg_temp.r(10, '4500', '{"approvalNo": "0012"}'), pg_temp.r(10, '4500', '{"approvalNo": "0013"}'))), 3);
select is(pg_temp.totals(4), '9000 / - / 2', '같은 분 두 건: 두 파일과 재업로드를 저장해도 거래 2건, 확정 소비 9,000원이다');

-- 하나은행: 같은 초의 같은 출금 두 건은 두 건이고, 같은 분에 초가 다른 출금은 각각 남는다. 빈 적요는 그대로다.
select pg_temp.apply(5, pg_temp.job('5a', pg_temp.b('5A', pg_temp.bank(5), 1, 15, true,
  pg_temp.w(10, '10000', '{"timeKey": "14:22:09", "merchant": ""}'), pg_temp.w(10, '10000', '{"timeKey": "14:22:09", "merchant": ""}'),
  pg_temp.w(10, '8000', '{"timeKey": "12:30:15"}'))), 1);
select is(
  concat_ws(' | ',
    pg_temp.outcomes(pg_temp.preview(5, pg_temp.job('5b', pg_temp.b('5B', pg_temp.bank(5), 8, 22, true,
      pg_temp.w(10, '10000', '{"timeKey": "14:22:09", "merchant": ""}'), pg_temp.w(10, '8000', '{"timeKey": "12:30:48"}'),
      pg_temp.w(10, '10000', '{"timeKey": "14:22:09", "merchant": ""}'), pg_temp.w(10, '8000', '{"timeKey": "12:30:15"}'))))),
    pg_temp.totals(5),
    (select string_agg(merchant, ',') from public.evidence where owner_id = pg_temp.owner(5) and amount_krw = 10000)),
  'existing,new,existing,existing | 0 / 28000 / 3 | ,',
  '하나은행: 같은 초의 같은 출금 두 건은 각각 남고 다시 와도 늘지 않으며, 같은 분이라도 초가 다르면 별개 출금이다'
);

-- 시각이 다른 같은 내용의 카드 결제(09:30과 10:15)는 별개 거래이고 알림이나 확인 대기를 만들지 않는다.
select pg_temp.apply(6, pg_temp.job('6a', pg_temp.b('6A', pg_temp.card(6), 1, 32, true, pg_temp.r(10, '4500'))), 1);
select is(
  (select format('%s %s %s', pg_temp.outcomes(p), p -> 'totals' -> 'after' ->> 'spendingKrw', p ? 'notices')
   from (select pg_temp.apply(6, pg_temp.job('6b', pg_temp.b('6B', pg_temp.card(6), 1, 32, true,
     pg_temp.r(10, '4500', '{"timeKey": "10:15"}'))), 2) as p) s) || ' / ' || pg_temp.totals(6),
  'new 4500 f / 9000 / - / 2',
  '시각이 다른 같은 내용의 결제는 별개 거래로 합산하고 알림 목록을 돌려주지 않는다'
);

-- 기관별 시각 형식과 행 모양(기존 major 1 대체). DB가 본인 금융수단의 기관으로 확인한다.
select is(
  concat_ws(' | ',
    pg_temp.status_of(7, pg_temp.b('7c1', pg_temp.card(7), 1, 32, true, pg_temp.r(10, '4500', '{"timeKey": "09:30"}'))),
    pg_temp.status_of(7, pg_temp.b('7c2', pg_temp.card(7), 1, 32, true, pg_temp.r(10, '4500', '{"timeKey": "09:30:42"}'))),
    pg_temp.status_of(7, pg_temp.b('7c3', pg_temp.card(7), 1, 32, true, pg_temp.r(10, '4500', '{"timeKey": ""}'))),
    pg_temp.status_of(7, pg_temp.b('7c4', pg_temp.card(7), 1, 32, true, pg_temp.r(10, '4500', '{"timeKey": "9:30"}'))),
    pg_temp.status_of(7, pg_temp.b('7c5', pg_temp.card(7), 1, 32, true, pg_temp.r(10, '4500', '{"timeKey": "24:00"}'))),
    pg_temp.status_of(7, pg_temp.b('7c6', pg_temp.card(7), 1, 32, true, pg_temp.r(10, '4500', '{"timeKey": "09:30x"}'))),
    pg_temp.status_of(7, pg_temp.b('7w1', pg_temp.bank(7), 1, 32, true, pg_temp.w(10, '4500', '{"timeKey": "09:30:42"}'))),
    pg_temp.status_of(7, pg_temp.b('7w2', pg_temp.bank(7), 1, 32, true, pg_temp.w(10, '4500', '{"timeKey": "09:30"}'))),
    pg_temp.status_of(7, pg_temp.b('7w3', pg_temp.bank(7), 1, 32, true, pg_temp.w(10, '4500', '{"timeKey": ""}'))),
    pg_temp.status_of(7, pg_temp.b('7w4', pg_temp.bank(7), 1, 32, true, pg_temp.w(10, '4500', '{"timeKey": "09:30:60"}'))),
    pg_temp.status_of(7, pg_temp.b('7w5', pg_temp.bank(7), 1, 32, true, pg_temp.w(10, '4500', '{"timeKey": "09:30:42 "}')))),
  'ok - | error invalid_row | error invalid_row | error invalid_row | error invalid_row | error invalid_row | '
    || 'ok - | error invalid_row | error invalid_row | error invalid_row | error invalid_row',
  '현대카드는 HH:MM, 하나은행은 HH:MM:SS만 받고 시각 없음·다른 정밀도·범위 밖 시각·뒤에 붙은 문자는 그 배치의 오류다'
);
select is(
  concat_ws(' | ',
    -- 기관의 행 모양을 다른 수단에 보내면 오류다(클라이언트가 말하는 기관을 믿지 않는다).
    pg_temp.status_of(8, pg_temp.b('8c1', pg_temp.card(8), 1, 32, true, pg_temp.w(10, '4500'))),
    pg_temp.status_of(8, pg_temp.b('8w1', pg_temp.bank(8), 1, 32, true, pg_temp.r(10, '4500'))),
    pg_temp.status_of(8, pg_temp.b('8c2', pg_temp.card(8), 1, 32, true, pg_temp.r(10, '4500', '{"kind": "refund"}'))),
    pg_temp.status_of(8, pg_temp.b('8c3', pg_temp.card(8), 1, 32, true, pg_temp.r(10, '4500', '{"status": "pending"}'))),
    pg_temp.status_of(8, pg_temp.b('8c4', pg_temp.card(8), 1, 32, true, pg_temp.r(10, '4500', '{"bankOutflow": true}'))),
    pg_temp.status_of(8, pg_temp.b('8c5', pg_temp.card(8), 1, 32, true, pg_temp.r(10, '4500', '{"merchant": " "}'))),
    pg_temp.status_of(8, pg_temp.b('8c6', pg_temp.card(8), 1, 32, true,
      pg_temp.r(10, '4500', '{"originalAmount": "3.5", "originalCurrency": "USD"}'))),
    pg_temp.status_of(8, pg_temp.b('8c7', pg_temp.card(8), 1, 32, true, pg_temp.r(10, null))),
    pg_temp.status_of(8, pg_temp.b('8w2', pg_temp.bank(8), 1, 32, true, pg_temp.w(10, '4500', '{"kind": "purchase"}'))),
    pg_temp.status_of(8, pg_temp.b('8w3', pg_temp.bank(8), 1, 32, true, pg_temp.w(10, '4500', '{"bankOutflow": false}'))),
    pg_temp.status_of(8, pg_temp.b('8w4', pg_temp.bank(8), 1, 32, true, pg_temp.w(10, '4500', '{"approvalNo": "0041"}'))),
    pg_temp.status_of(8, pg_temp.b('8w5', pg_temp.bank(8), 1, 32, true, pg_temp.w(10, '4500', '{"status": "pending"}'))),
    pg_temp.status_of(8, pg_temp.b('8w6', pg_temp.bank(8), 1, 32, true, pg_temp.w(10, '4500', '{"merchant": ""}'))),
    pg_temp.status_of(8, pg_temp.b('8c8', pg_temp.card(8), 1, 32, true, pg_temp.r(10, '4500', '{"approvalNo": "00412873"}')))),
  'error invalid_row | error invalid_row | error invalid_row | error invalid_row | error invalid_row | error invalid_row | '
    || 'error invalid_row | error invalid_row | error invalid_row | error invalid_row | error invalid_row | error invalid_row | '
    || 'ok - | ok -',
  '현대카드 행은 purchase·confirmed·출금 아님·가맹점 있음·원화만, 하나은행 행은 unresolved·confirmed·출금·승인번호 없음이고 빈 적요는 받는다'
);
-- 두 기관의 정상·오류 조합(직접 RPC). 한 작업의 카드와 은행 배치는 각자 기관의 형식으로 판정된다.
insert into results
select '9', pg_temp.preview(9, pg_temp.job('9',
  pg_temp.b('9C', pg_temp.card(9), 1, 32, true, pg_temp.r(10, '4500')),
  pg_temp.b('9W', pg_temp.bank(9), 1, 32, true, pg_temp.w(10, '4500', '{"timeKey": "09:30"}'))));
insert into results
select '9r', pg_temp.preview(9, pg_temp.job('9r',
  pg_temp.b('9W', pg_temp.bank(9), 1, 32, true, pg_temp.w(10, '4500')),
  pg_temp.b('9C', pg_temp.card(9), 1, 32, true, pg_temp.r(10, '4500', '{"timeKey": "09:30:00"}'))));
select is(
  (select string_agg(format('%s %s %s', pg_temp.outcomes(p, 0), pg_temp.outcomes(p, 1),
     p -> 'summary' -> 'new' ->> 'amountKrw'), ' | ' order by name)
   from results where name in ('9', '9r')),
  'new error 4500 | new error 4500',
  '정상 카드와 오류 은행, 정상 은행과 오류 카드를 함께 판정하면 정상 배치만 판정되고 오류 배치는 error다'
);

-- 기간 없음·부분 조회는 그 배치만 오류다.
insert into results
select '18', pg_temp.preview(18, pg_temp.job('18',
  jsonb_set(jsonb_set(pg_temp.b('18A', pg_temp.card(18), 1, 15, true, pg_temp.r(10, '4500')), '{rangeStart}', 'null'),
    '{rangeEnd}', 'null'),
  pg_temp.b('18B', pg_temp.card2(18), 1, 15, false, pg_temp.r(10, '4500')),
  pg_temp.b('18C', pg_temp.bank(18), 1, 15, true, pg_temp.w(10, '4500'))));
select is(
  (select string_agg(format('%s %s', b ->> 'status', coalesce(b ->> 'reason', '-')), ', ' order by n)
   from results, jsonb_array_elements(p -> 'batches') with ordinality t (b, n) where name = '18'),
  'error missing_range, error partial_range, ok -',
  '기간이 없는 배치는 missing_range, 부분 조회 배치는 partial_range이고 다른 배치는 정상 판정된다'
);

-- 오류 배치의 잘못된 행 번호는 그대로 돌려주지 않는다(기존 minor 2). 정상 행 번호는 정수 그대로다.
insert into results
select '10', pg_temp.preview(10, pg_temp.job('10',
  pg_temp.b('10C', pg_temp.card(10), 1, 32, true, pg_temp.r(10, '4500')),
  jsonb_set(jsonb_set(jsonb_set(jsonb_set(pg_temp.b('10W', pg_temp.bank(10), 1, 32, true,
    pg_temp.w(10, '4500'), pg_temp.w(10, '4500'), pg_temp.w(10, '4500'), pg_temp.w(10, '4500'), pg_temp.w(10, '4500')),
    '{rows,0,rowNo}', '1.5'), '{rows,1,rowNo}', '"2"'), '{rows,2,rowNo}', '0'), '{rows,3,rowNo}', '2147483648')));
select is(
  (select format('%s | %s %s | %s', pg_temp.outcomes(p, 0),
     p -> 'batches' -> 1 ->> 'status', p -> 'batches' -> 1 ->> 'reason',
     (select jsonb_agg(x -> 'rowNo' order by n) from jsonb_array_elements(p -> 'batches' -> 1 -> 'rows') with ordinality t (x, n)))
   from results where name = '10'),
  'new | error invalid_row | [null, null, null, null, 5]',
  '오류 배치의 소수·문자열·0·범위 밖 행 번호는 null로, 정상 번호는 그대로 돌려주고 다른 배치는 정상 판정된다'
);

-- 결정성과 무변경
select pg_temp.apply(19, pg_temp.job('19a', pg_temp.b('19A', pg_temp.card(19), 1, 15, true,
  pg_temp.r(10, '4500'), pg_temp.r(10, '4500'))), 1);
insert into public.instrument_periods (owner_id, instrument_id, starts_on) values (pg_temp.owner(19), pg_temp.card2(19), '2026-12-01');
create temp table snapshots as select 'before' as at, pg_temp.snapshot() as digest;
insert into results
select '19b1', pg_temp.preview(19, pg_temp.job('19b', pg_temp.b('19B', pg_temp.card(19), 8, 22, true,
  pg_temp.r(10, '4500'), pg_temp.r(10, '4500'), pg_temp.r(10, '4500', '{"timeKey": "10:30"}'))));
insert into results
select '19b2', pg_temp.preview(19, pg_temp.job('19b', pg_temp.b('19B', pg_temp.card(19), 8, 22, true,
  pg_temp.r(10, '4500'), pg_temp.r(10, '4500'), pg_temp.r(10, '4500', '{"timeKey": "10:30"}'))));
insert into snapshots select 'after', pg_temp.snapshot();
select is(
  (select format('%s %s', a.p = b.p, (select count(distinct digest) from snapshots))
   from results a, results b where a.name = '19b1' and b.name = '19b2'),
  't 1',
  '같은 입력으로 두 번 부르면 출력이 완전히 같고 모든 원장 표(instrument_periods 포함)의 행 수와 내용이 그대로다'
);
select is(
  pg_temp.judge_as_writer(19, pg_temp.job('19b', pg_temp.b('19B', pg_temp.card(19), 8, 22, true,
    pg_temp.r(10, '4500'), pg_temp.r(10, '4500'), pg_temp.r(10, '4500', '{"timeKey": "10:30"}')))),
  (select p from results where name = '19b1'),
  'ledger_writer가 판정 함수를 실행해도 같은 본인 자료로 같은 결과를 낸다'
);
update public.entries set note = '가상 메모', category_id = (
  select c.id from public.categories c where c.owner_id = pg_temp.owner(19) and c.code = 'food.cafe'
), category_source = 'user'
where owner_id = pg_temp.owner(19);
select is(
  pg_temp.preview(19, pg_temp.job('19b', pg_temp.b('19B', pg_temp.card(19), 8, 22, true,
    pg_temp.r(10, '4500'), pg_temp.r(10, '4500'), pg_temp.r(10, '4500', '{"timeKey": "10:30"}')))) ->> 'comparison',
  (select p ->> 'comparison' from results where name = '19b1'),
  '거래의 메모와 카테고리를 바꿔도 comparison이 같다'
);
update public.entries set kind_override = 'refund' where owner_id = pg_temp.owner(19);
select isnt(
  pg_temp.preview(19, pg_temp.job('19b', pg_temp.b('19B', pg_temp.card(19), 8, 22, true,
    pg_temp.r(10, '4500'), pg_temp.r(10, '4500'), pg_temp.r(10, '4500', '{"timeKey": "10:30"}')))) ->> 'comparison',
  (select p ->> 'comparison' from results where name = '19b1'),
  '연결될 거래의 사용자 유형이 바뀌면 반영 값이 달라져 comparison도 달라진다'
);

-- 사례 6: 하나씩 다른 행은 모두 신규다. 서로 다른 수단의 같은 거래도 각각 신규다.
select pg_temp.apply(20, pg_temp.job('20a', pg_temp.b('20A', pg_temp.card(20), 1, 32, true,
  pg_temp.r(10, '4500', '{"approvalNo": "001"}'))), 1);
insert into results
select '20b', pg_temp.preview(20, pg_temp.job('20b',
  pg_temp.b('20B', pg_temp.card(20), 1, 32, true,
    pg_temp.r(11, '4500'),
    pg_temp.r(10, '4500', '{"merchant": "bakery"}'),
    pg_temp.r(10, '4500', '{"timeKey": "10:15"}'),
    pg_temp.r(10, '4600')),
  pg_temp.b('20C', pg_temp.card2(20), 1, 32, true, pg_temp.r(10, '4500')),
  pg_temp.b('20W', pg_temp.bank(20), 1, 32, true, pg_temp.w(10, '4500', '{"merchant": "cafe", "timeKey": "09:30:00"}'))));
select is(
  (select format('%s %s %s', pg_temp.outcomes(p, 0), pg_temp.outcomes(p, 1), pg_temp.outcomes(p, 2)) from results where name = '20b'),
  'new,new,new,new new new',
  '사례 6: 날짜·거래처·시각·금액이 각각 다른 행과 다른 카드·계좌의 같은 거래는 모두 신규다'
);
select is(
  pg_temp.outcomes(pg_temp.preview(20, pg_temp.job('20d', pg_temp.b('20D', pg_temp.card(20), 1, 31, true,
    pg_temp.r(10, '4500', '{"approvalNo": "002"}')))))
  || ' ' ||
  pg_temp.outcomes(pg_temp.preview(20, pg_temp.job('20e', pg_temp.b('20E', pg_temp.card(20), 1, 31, true,
    pg_temp.r(10, '4500', '{"approvalNo": "002"}'),
    pg_temp.r(10, '4500', '{"approvalNo": "001"}'))))),
  'existing existing,new',
  '사례 6: 승인번호만 다른 같은 키의 행은 승인번호로 나누지 않고 n번째 대응을 따른다'
);

-- 한 작업에 같은 금융수단의 파일은 하나만 받는다(같은 작업에서 거절, 별도 작업에서 중복 방지는 저장 시험).
select is(
  concat_ws(',',
    pg_temp.error_of(pg_temp.owner(22), pg_temp.job('22a',
      pg_temp.b('22F1', pg_temp.card(22), 1, 15, true, pg_temp.r(10, '4500')),
      pg_temp.b('22F2', pg_temp.card(22), 8, 22, true, pg_temp.r(10, '4500')))),
    pg_temp.error_of(pg_temp.owner(22), pg_temp.job('22b',
      pg_temp.b('22F1', pg_temp.card(22), 1, 15, true, pg_temp.r(10, '4500')),
      jsonb_set(pg_temp.b('22F2', pg_temp.card(22), 8, 22, false, pg_temp.r(10, '4500')), '{instrumentId}',
        to_jsonb(upper(pg_temp.card(22)::text))))),
    pg_temp.error_of(pg_temp.owner(22), pg_temp.job('22c',
      pg_temp.b('22F1', pg_temp.card(22), 1, 15, true, pg_temp.r(10, '4500')),
      pg_temp.b('22F2', pg_temp.card2(22), 8, 22, true, pg_temp.r(10, '4500'))))),
  'MF001,MF001,ok',
  '같은 금융수단의 파일 두 개는 대소문자·내용과 관계없이 작업 전체를 MF001로 거절하고, 같은 기관의 다른 카드는 받는다'
);

-- 비교 지문: 금액은 같고 날짜만 12월에서 1월로 바뀌어도 달라진다.
select is(
  (select format('%s %s %s', d.p -> 'entries' -> 0 -> 'after' ->> 'day', j.p -> 'entries' -> 0 -> 'after' ->> 'day',
    d.p ->> 'comparison' = j.p ->> 'comparison')
   from (select pg_temp.preview(24, pg_temp.job('24y', pg_temp.b('24Y', pg_temp.card(24), 1, 46, true,
     pg_temp.r(31, '4500')))) as p) d,
   (select pg_temp.preview(24, pg_temp.job('24y', pg_temp.b('24Y', pg_temp.card(24), 1, 46, true,
     pg_temp.r(32, '4500')))) as p) j),
  '2026-12-31 2027-01-01 f',
  '금액은 같고 날짜만 12월에서 1월로 바뀌어도 comparison이 달라진다'
);
select is(
  (select format('%s %s %s', p -> 'entries' -> 0 -> 'after' ->> 'outflowKrw', p -> 'entries' -> 0 -> 'after' ->> 'outflowDay',
    p -> 'entries' -> 0 -> 'after' ->> 'outflowInstrumentId' = pg_temp.bank(24)::text)
   from (select pg_temp.preview(24, pg_temp.job('24w', pg_temp.b('24W', pg_temp.bank(24), 1, 46, true,
     pg_temp.w(10, '30000')))) as p) s),
  '30000 2026-12-10 t',
  '은행 출금 행은 출금액·출금일·출금 계좌를 거래별 적용 후 값으로 돌려준다'
);

-- 파일 내용 오류는 그 배치만 error다. 수단마다 배치 하나씩 판정한다.
select is(
  concat_ws(' | ',
    pg_temp.status_of(25, pg_temp.b('25a', pg_temp.card(25), 1, 15, true, pg_temp.r(20, '4500'))),
    pg_temp.status_of(25, pg_temp.b('25b', pg_temp.card(25), 1, 32, true, pg_temp.r(10, '4500.5'))),
    pg_temp.status_of(25, pg_temp.b('25c', pg_temp.bank(25), 1, 32, true, pg_temp.w(10, '4500', '{"balance": "1000000"}'))),
    pg_temp.status_of(25, pg_temp.b('25d', pg_temp.card(25), 1, 32, true, pg_temp.r(10, '4.5e3'))),
    pg_temp.status_of(25, pg_temp.b('25e', pg_temp.card(25), 1, 32, true, pg_temp.r(10, '9223372036854775808'))),
    pg_temp.status_of(25, jsonb_set(pg_temp.b('25g', pg_temp.card(25), 1, 32, true, pg_temp.r(10, '4500'), pg_temp.r(11, '4500')),
      '{rows,1,rowNo}', '1')),
    pg_temp.status_of(25, pg_temp.b('25h', pg_temp.card(25), 1, 32, true, pg_temp.r(10, '4500')) || '{"fileName": "card.csv"}'),
    pg_temp.status_of(25, pg_temp.b('25i', pg_temp.card(25), 15, 15, true)),
    pg_temp.status_of(25, pg_temp.b('25j', pg_temp.card(25), 1, 32, true, pg_temp.r(10, '4500', '{"sourceTxId": "T1"}'))),
    pg_temp.status_of(25, pg_temp.b('25k', pg_temp.bank(25), 1, 32, true, pg_temp.w(10, '4500', '{"inflowKrw": "0"}'))),
    pg_temp.status_of(25, pg_temp.b('25l', pg_temp.card(25), 1, 32, true, pg_temp.r(10, '4500', '{"approvalNo": "A1"}'))),
    pg_temp.status_of(25, pg_temp.b('25z', pg_temp.card(25), 1, 32, true, pg_temp.r(10, '4500')))),
  'error row_out_of_range | error invalid_row | error invalid_row | error invalid_row | error invalid_row | '
    || 'error duplicate_row_no | error invalid_batch | error invalid_range | error invalid_row | error invalid_row | '
    || 'error invalid_row | ok -',
  '범위 밖 날짜, 소수·지수 원화, 추가 열(잔액·입금액·sourceTxId), DB 범위를 넘는 금액, 잘못된 승인번호, 행 번호 중복, 추가 배치 키, 잘못된 범위는 error다'
);
select is(
  concat_ws(',',
    pg_temp.error_of(pg_temp.owner(25), '{"jobId": "00000000-0000-4000-8000-000000000001", "batches": []}'),
    pg_temp.error_of(pg_temp.owner(25), jsonb_set(pg_temp.job('25s', pg_temp.b('25s', pg_temp.card(25), 1, 32, true)),
      '{batches,0,batchId}', '"not-a-uuid"')),
    pg_temp.error_of(pg_temp.owner(25), pg_temp.job('25t', pg_temp.b('25t', pg_temp.card(25), 1, 32, true),
      pg_temp.b('25t', pg_temp.bank(25), 1, 32, true))),
    pg_temp.error_of(pg_temp.owner(25), pg_temp.job('25u', pg_temp.b('25u', pg_temp.card(25), 1, 32, true),
      jsonb_set(pg_temp.b('25u', pg_temp.bank(25), 1, 32, true), '{batchId}', to_jsonb(upper(pg_temp.id('25u')::text))))),
    pg_temp.error_of(pg_temp.owner(25), pg_temp.job('25v', pg_temp.b('25v', pg_temp.card(25), 1, 32, true)) || '{"note": "x"}'),
    pg_temp.error_of(pg_temp.owner(25), jsonb_set(pg_temp.job('25x', pg_temp.b('25x', pg_temp.card(25), 1, 32, true)),
      '{jobId}', '"not-a-uuid"')),
    pg_temp.error_of(pg_temp.owner(25), null)),
  'MF001,MF001,MF001,MF001,MF001,MF001,MF001',
  '작업 구조(배치 목록, 작업·배치 ID, 대소문자만 다른 것을 포함한 중복 배치, 추가 키)가 잘못되면 작업 전체를 MF001로 거절한다'
);

-- 소유자 격리
select pg_temp.apply(33, pg_temp.job('X', pg_temp.b('X1', pg_temp.card(33), 1, 32, true, pg_temp.r(10, '4500'))), 1);
select is(
  pg_temp.outcomes(pg_temp.preview(26, pg_temp.job('X', pg_temp.b('X1', pg_temp.card(26), 1, 32, true, pg_temp.r(10, '4500'))))),
  'new',
  '다른 사용자의 같은 작업·배치 ID와 같은 행은 판정에 영향을 주지 않는다'
);
select is(
  concat_ws(',',
    pg_temp.error_of(pg_temp.owner(26), pg_temp.job('26z', pg_temp.b('26z', pg_temp.card(33), 1, 32, true, pg_temp.r(10, '4500')))),
    pg_temp.error_of(pg_temp.owner(26), pg_temp.job('26y', pg_temp.b('26y', pg_temp.id('없는 수단'), 1, 32, true))),
    pg_temp.error_of(pg_temp.owner(21), pg_temp.job('26z', pg_temp.b('26z', pg_temp.card(21), 1, 32, true))),
    pg_temp.error_of(null, pg_temp.job('26z', pg_temp.b('26z', pg_temp.card(26), 1, 32, true)))),
  'MF004,MF004,MF006,42501',
  '남의 금융수단과 없는 금융수단은 같은 MF004, 원장이 없으면 MF006, 로그인하지 않으면 42501이다'
);

-- 취소한 파일의 거래 재사용(⑥)과 비활성 배치
select pg_temp.apply(27, pg_temp.job('27a', pg_temp.b('27A', pg_temp.bank(27), 1, 32, true, pg_temp.w(10, '4500'))), 1);
update public.entries set kind_override = 'purchase', note = '가상 메모' where owner_id = pg_temp.owner(27);
select pg_temp.cancel(27, '27A');
select is(
  (select format('%s %s %s %s', pg_temp.outcomes(p), pg_temp.reasons(p), pg_temp.ref(p, 0, 1) = pg_temp.entry_of('27A'),
    p -> 'entries' -> 0 -> 'after' ->> 'kind')
   from (select pg_temp.preview(27, pg_temp.job('27b', pg_temp.b('27B', pg_temp.bank(27), 1, 32, true,
     pg_temp.w(10, '4500')))) as p) s),
  'new reused t purchase',
  '유일한 파일을 취소한 뒤 같은 파일을 판정하면 new이면서 이전 거래 ID를 가리키고 그 거래의 사용자 판단이 유지된다'
);
-- 2026-12-21 오너 결정 Q1로 기대값을 바꿨다. 이전에는 조회 기간만 다른 파일(내용 지문이 다름)이면 새 거래('new t')였다.
-- 그러면 취소 뒤 기간이 다른 파일을 가져올 때 사용자 수정이 비활성 거래에 남아 같은 출금의 소비가 처리 순서에 따라
-- 0원 또는 4,500원이 됐다(docs/NEXT_SESSION.md 3장 R1). 이제 같은 수단·원본 거래 조건의 비활성 거래가 하나뿐이면 되찾는다.
-- 비활성 배치의 근거는 여전히 n번째 대응(existing)의 비교 대상이 아니다. 자세한 경우는 import_restore_test.sql에 있다.
select is(
  (select format('%s %s %s %s', pg_temp.outcomes(p), pg_temp.reasons(p), pg_temp.ref(p, 0, 1) = pg_temp.entry_of('27A'),
    p -> 'entries' -> 0 -> 'after' ->> 'kind')
   from (select pg_temp.preview(27, pg_temp.job('27c', pg_temp.b('27C', pg_temp.bank(27), 1, 31, true,
     pg_temp.w(10, '4500')))) as p) s),
  'new reused t purchase',
  '비활성 배치의 근거는 기존 대응의 비교 대상이 아니지만, 조회 기간만 다른 파일도 같은 거래가 하나뿐이면 취소한 거래를 되찾는다'
);

-- 같은 내용의 우선순위와 changed. 거래 E에 12,000원(A, 먼저)과 12,300원(B, 나중) 근거가 있다.
select pg_temp.apply(28, pg_temp.job('28a', pg_temp.b('28A', pg_temp.card(28), 1, 32, true, pg_temp.r(10, '12000'))), 1);
insert into public.import_jobs (owner_id, id, request_digest, result) values (pg_temp.owner(28), pg_temp.id('28jb'), '\x00', '{}');
insert into public.batches (owner_id, id, source, job_id, instrument_id, range_start, range_end, full_range,
  parser_version, content_digest, imported_at, precedence_at)
values (pg_temp.owner(28), pg_temp.id('28B'), 'file', pg_temp.id('28jb'), pg_temp.card(28), '2026-12-01', '2026-12-30', true,
  'fixture-1', '\x01', '2026-12-01 00:02+09', '2026-12-01 00:02+09');
insert into public.evidence (owner_id, batch_id, row_no, entry_id, day, time_key, merchant, kind, status, amount_krw, occurrence)
values (pg_temp.owner(28), pg_temp.id('28B'), 1, pg_temp.entry_of('28A')::uuid, '2026-12-10', '09:31', 'cafe', 'purchase',
  'confirmed', 12300, 1);
select is(
  (select format('%s %s %s %s', pg_temp.outcomes(p), pg_temp.reasons(p), p -> 'entries' -> 0 -> 'after' ->> 'amountKrw',
    p -> 'entries' -> 0 -> 'changed')
   from (select pg_temp.preview(28, pg_temp.job('28c', pg_temp.b('28C', pg_temp.card(28), 1, 32, true,
     pg_temp.r(10, '12000')))) as p) s),
  'existing same_file 12300 false',
  '같은 내용의 배치가 전에 있었으면 그 우선순위를 이어받아 뒤에 온 자료의 금액이 유지된다'
);
select is(
  (select format('%s %s %s %s %s', pg_temp.outcomes(p), pg_temp.reasons(p), p -> 'entries' -> 0 -> 'before' ->> 'amountKrw',
    p -> 'entries' -> 0 -> 'after' ->> 'amountKrw', p -> 'entries' -> 0 -> 'changed')
   from (select pg_temp.preview(28, pg_temp.job('28d', pg_temp.b('28D', pg_temp.card(28), 1, 31, true,
     pg_temp.r(10, '12000')))) as p) s),
  'existing occurrence 12300 12000 true',
  '같은 거래에 연결되고 유효 원본 금액이 바뀌면 changed가 참이다'
);

-- 같은 순번의 근거가 서로 다른 거래를 가리키면 안전하게 대응할 수 없다. 보류하지 않고 그 배치만 중단한다.
-- (정상 경로로는 생기지 않는 상태를 관리자 권한으로 만든다.)
select pg_temp.apply(29, pg_temp.job('29x', pg_temp.b('29X', pg_temp.card(29), 1, 32, true, pg_temp.r(10, '4500'))), 1);
select pg_temp.apply(29, pg_temp.job('29y', pg_temp.b('29Y', pg_temp.card(29), 1, 31, true, pg_temp.r(10, '4500'))), 2, true);
insert into results
select '29', pg_temp.preview(29, pg_temp.job('29z',
  pg_temp.b('29Z', pg_temp.card(29), 1, 30, true, pg_temp.r(10, '4500'), pg_temp.r(10, '4500'), pg_temp.r(10, '4500'),
    pg_temp.r(11, '9000')),
  pg_temp.b('29W', pg_temp.bank(29), 1, 30, true, pg_temp.w(10, '4500'))));
select is(
  (select format('%s %s %s | %s %s | %s', p -> 'batches' -> 0 ->> 'status', p -> 'batches' -> 0 ->> 'reason',
     pg_temp.outcomes(p, 0), p -> 'batches' -> 1 ->> 'status', pg_temp.outcomes(p, 1), pg_temp.count_of(p, 'review'))
   from results where name = '29'),
  'error occurrence_conflict error,error,error,error | ok new | 0',
  '같은 순번의 근거가 서로 다른 거래를 가리키면 그 배치 전체를 occurrence_conflict 오류로 중단하고 다른 수단의 배치는 판정한다'
);

-- 철회한 도우미는 남아 있지 않다.
select is(
  (select count(*)::integer from pg_proc p join pg_namespace s on s.oid = p.pronamespace
   where s.nspname = 'private' and p.proname in ('import_precision_pairs', 'import_precision_match')),
  0,
  '철회한 정밀도 짝짓기 도우미(import_precision_pairs, import_precision_match)를 지웠다'
);

select * from finish();
rollback;
