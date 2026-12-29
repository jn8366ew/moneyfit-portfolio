-- 유효 거래 뷰(effective_entries)와 전체 기간 합계(spending_totals)
-- 자료는 관리자 권한으로 준비하고, 조회는 authenticated 역할과 사용자 JWT로 한다.
begin;
select plan(42);

-- 시나리오마다 다른 소유자를 쓴다. n은 소유자 번호다.
create function pg_temp.owner(n integer) returns uuid language sql immutable as
$$ select ('a0000000-0000-4000-8000-00000004' || lpad(n::text, 4, '0'))::uuid $$;
create function pg_temp.card(n integer) returns uuid language sql immutable as
$$ select ('c0000000-0000-4000-8000-00000004' || lpad(n::text, 4, '0'))::uuid $$;
create function pg_temp.bank(n integer) returns uuid language sql immutable as
$$ select ('b0000000-0000-4000-8000-00000004' || lpad(n::text, 4, '0'))::uuid $$;
-- 이름으로 배치와 거래의 ID를 만든다.
create function pg_temp.id(p_name text) returns uuid language sql immutable as
$$ select md5('effective-entries-test:' || p_name)::uuid $$;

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

create function pg_temp.setup_owner(n integer) returns void language sql as $$
  insert into auth.users (id) values (pg_temp.owner(n));
  insert into public.ledgers (owner_id) values (pg_temp.owner(n));
  insert into public.instruments (owner_id, id, institution, alias, request_id, request_digest) values
    (pg_temp.owner(n), pg_temp.card(n), 'hyundai_card', '카드', gen_random_uuid(), 'x'),
    (pg_temp.owner(n), pg_temp.bank(n), 'hana_bank', '통장', gen_random_uuid(), 'x');
$$;

-- p_minute가 클수록 나중에 들어온 배치다.
create function pg_temp.add_batch(
  n integer, p_name text, p_source text, p_minute integer, p_bank boolean default false, p_full boolean default false
) returns void language plpgsql as $$
declare
  v_at timestamptz := timestamptz '2026-03-20 00:00+09' + make_interval(mins => p_minute);
begin
  if p_source = 'manual' then
    insert into public.batches (owner_id, id, source, imported_at, precedence_at)
    values (pg_temp.owner(n), pg_temp.id(p_name), 'manual', v_at, v_at);
  else
    insert into public.import_jobs (owner_id, id, request_digest, result)
    values (pg_temp.owner(n), pg_temp.id(p_name), '\x00', '{}');
    insert into public.batches (
      owner_id, id, source, job_id, instrument_id, range_start, range_end, full_range,
      parser_version, content_digest, imported_at, precedence_at
    ) values (
      pg_temp.owner(n), pg_temp.id(p_name), 'file', pg_temp.id(p_name),
      case when p_bank then pg_temp.bank(n) else pg_temp.card(n) end,
      case when p_full then date '2026-03-01' end, case when p_full then date '2026-04-01' end, p_full,
      'test-1', '\x00', v_at, v_at
    );
  end if;
end $$;

create function pg_temp.add_entry(n integer, p_name text, p_hold text default null, p_kind_override text default null)
returns void language sql as $$
  insert into public.entries (owner_id, id, hold_state, hold_reason, kind_override)
  values (pg_temp.owner(n), pg_temp.id(p_name), p_hold, case when p_hold is not null then 'test' end,
    p_kind_override::public.entry_kind);
$$;

create function pg_temp.add_evidence(
  n integer, p_batch text, p_row integer, p_entry text, p_day date, p_amount bigint,
  p_status text default 'confirmed', p_kind text default 'purchase', p_outflow boolean default false,
  p_original numeric default null, p_currency text default null
) returns void language sql as $$
  insert into public.evidence (
    owner_id, batch_id, row_no, entry_id, day, merchant, kind, status,
    amount_krw, original_amount, original_currency, bank_outflow, occurrence
  ) values (
    pg_temp.owner(n), pg_temp.id(p_batch), p_row, pg_temp.id(p_entry), p_day, '가상상점',
    p_kind::public.entry_kind, p_status::public.evidence_status, p_amount, p_original, p_currency, p_outflow, p_row
  );
$$;

create function pg_temp.deactivate(n integer, p_batch text) returns void language sql as $$
  update public.batches set active = false where owner_id = pg_temp.owner(n) and id = pg_temp.id(p_batch);
$$;

-- 사용자가 본 유효 거래 한 건. 없는 값은 -로 적는다.
-- "날짜 원화액 상태 유형 출처 금융수단 | 원래금액 통화 | 출금액 출금일 출금계좌"
create function pg_temp.entry_row(n integer, p_entry text) returns text
language plpgsql as $$
declare
  v_entry_id uuid := pg_temp.id(p_entry);
  v_card uuid := pg_temp.card(n);
  v_bank uuid := pg_temp.bank(n);
  v_row text;
begin
  perform pg_temp.act_as('authenticated', pg_temp.owner(n));
  select format(
    '%s %s %s %s %s %s | %s %s | %s %s %s',
    v.day, coalesce(v.amount_krw, '-'), v.status, v.kind, v.source,
    case v.instrument_id when v_card then 'card' when v_bank then 'bank' else '-' end,
    coalesce(v.original_amount, '-'), coalesce(v.original_currency, '-'),
    coalesce(v.outflow_krw, '-'), coalesce(v.outflow_day::text, '-'),
    case v.outflow_instrument_id when v_card then 'card' when v_bank then 'bank' else '-' end
  ) into v_row
  from public.effective_entries v where v.entry_id = v_entry_id;
  perform pg_temp.act_as('none', null);
  return v_row;
end $$;

-- 사용자가 본 합계. "소비 출금 거래수"
create function pg_temp.totals(n integer) returns text
language plpgsql as $$
declare
  v_row text;
begin
  perform pg_temp.act_as('authenticated', pg_temp.owner(n));
  select string_agg(format('%s %s %s', coalesce(t.spend_krw, 'null'), coalesce(t.outflow_krw, 'null'), t.entry_count), ' / ')
  into v_row from public.spending_totals t;
  perform pg_temp.act_as('none', null);
  return v_row;
end $$;

select pg_temp.setup_owner(n) from generate_series(1, 16) n;

-- 1. 사례 2: 확정 근거 뒤에 미결 근거가 더 늦게 들어온다.
select pg_temp.add_entry(1, 'e');
select pg_temp.add_batch(1, 'confirmed', 'file', 1);
select pg_temp.add_batch(1, 'pending', 'file', 2);
select pg_temp.add_evidence(1, 'confirmed', 1, 'e', '2026-03-09', 12300);
select pg_temp.add_evidence(1, 'pending', 1, 'e', '2026-03-08', 12000, 'pending');
select is(
  pg_temp.entry_row(1, 'e'), '2026-03-09 12300 confirmed purchase file card | - - | - - -',
  '사례 2: 미결 근거가 더 늦게 들어와도 유효값은 확정 근거의 9일 12,300원이다'
);
select is(pg_temp.totals(1), '12300 null 1', '사례 2: 확정 금액만 소비에 한 번 들어간다');
select pg_temp.deactivate(1, 'confirmed');
select is(
  pg_temp.entry_row(1, 'e'), '2026-03-08 12000 pending purchase file card | - - | - - -',
  '사례 2: 확정 근거의 배치를 비활성화하면 8일 12,000원 미결이 된다'
);
select is(pg_temp.totals(1), '0 null 1', '사례 2: 미결만 남으면 소비 "0", 출금 null, 거래 1건이다');

-- 2. 수동과 파일이 같은 거래를 가리킨다. 파일은 수동보다 먼저 들어왔다.
select pg_temp.add_entry(2, 'both-confirmed');
select pg_temp.add_entry(2, 'file-pending');
select pg_temp.add_batch(2, 'file', 'file', 1);
select pg_temp.add_batch(2, 'manual', 'manual', 2);
select pg_temp.add_batch(2, 'late-file', 'file', 3);
select pg_temp.add_evidence(2, 'file', 1, 'both-confirmed', '2026-03-05', 5000);
select pg_temp.add_evidence(2, 'manual', 1, 'both-confirmed', '2026-03-05', 5000);
select pg_temp.add_evidence(2, 'manual', 2, 'file-pending', '2026-03-06', 7000);
select pg_temp.add_evidence(2, 'late-file', 1, 'file-pending', '2026-03-06', 7000, 'pending');
select is(
  pg_temp.entry_row(2, 'both-confirmed'), '2026-03-05 5000 confirmed purchase file card | - - | - - -',
  '수동 확정과 파일 확정이 같은 거래면 파일 근거가 유효하다'
);
select is(
  pg_temp.entry_row(2, 'file-pending'), '2026-03-06 7000 confirmed purchase manual - | - - | - - -',
  '파일이 미결이고 수동이 확정이면 확정 근거가 유효하다'
);
select is(pg_temp.totals(2), '12000 null 2', '근거가 두 건인 거래도 소비에는 한 번만 들어간다');

-- 3. 확정된 카드 근거에 취소 근거가 나중에 더해진다.
select pg_temp.add_entry(3, 'e');
select pg_temp.add_batch(3, 'confirmed', 'file', 1);
select pg_temp.add_batch(3, 'cancelled', 'file', 2);
select pg_temp.add_evidence(3, 'confirmed', 1, 'e', '2026-03-07', 8000);
select is(pg_temp.totals(3), '8000 null 1', '취소 근거가 오기 전에는 확정 금액이 소비에 들어간다');
select pg_temp.add_evidence(3, 'cancelled', 1, 'e', '2026-03-07', 8000, 'cancelled');
select is(
  (select split_part(pg_temp.entry_row(3, 'e'), ' ', 3)), 'cancelled',
  '활성 파일 근거 중 하나라도 cancelled면 확정 근거가 있어도 유효 상태는 cancelled다'
);
select is(pg_temp.totals(3), '0 null 1', '취소된 거래는 소비에서 빠진다');
select pg_temp.deactivate(3, 'cancelled');
select is(pg_temp.totals(3), '8000 null 1', '취소 근거의 배치를 비활성화하면 소비에 다시 들어간다');

-- 4. 대표 근거와 은행 근거의 값이 다르다. 은행 근거가 먼저 들어왔다.
select pg_temp.add_entry(4, 'e');
select pg_temp.add_batch(4, 'bank', 'file', 1, p_bank => true);
select pg_temp.add_batch(4, 'card', 'file', 2);
select pg_temp.add_evidence(4, 'bank', 1, 'e', '2026-03-10', 5000, p_outflow => true);
select pg_temp.add_evidence(4, 'card', 1, 'e', '2026-03-09', 4900);
select is(
  pg_temp.entry_row(4, 'e'), '2026-03-09 4900 confirmed purchase file card | - - | 5000 2026-03-10 bank',
  '거래의 유효값은 나중에 들어온 9일 4,900원이고 출금은 은행 근거의 10일 5,000원과 은행 계좌다'
);
select is(pg_temp.totals(4), '4900 5000 1', '소비는 대표 근거의 금액, 출금은 은행 근거의 금액으로 센다');

-- 5. 전체 조회가 확인된 활성 은행 파일에 행이 없다.
select pg_temp.add_batch(5, 'empty', 'file', 1, p_bank => true, p_full => true);
select is(pg_temp.totals(5), '0 0 0', '전체 조회가 확인된 활성 은행 파일에 행이 0건이면 소비와 출금이 모두 "0"이다');
select pg_temp.deactivate(5, 'empty');
select is(pg_temp.totals(5), 'null null 0', '그 배치를 비활성화하면 소비와 출금이 모두 null이다');

-- 6. 전체 조회가 확인된 카드 파일만 있으면 출금은 알 수 없다. 전체 조회가 아닌 파일은 0을 보증하지 않는다.
select pg_temp.add_batch(6, 'empty-card', 'file', 1, p_full => true);
select is(pg_temp.totals(6), '0 null 0', '전체 조회가 확인된 카드 파일만 있으면 소비는 "0"이고 출금은 null이다');
select pg_temp.add_batch(12, 'partial-bank', 'file', 1, p_bank => true);
select is(pg_temp.totals(12), 'null null 0', '전체 조회가 확인되지 않은 빈 파일만 있으면 소비와 출금이 모두 null이다');

-- 7. 외화 미결 근거와 원화만 있는 확정 근거가 같은 거래다. 외화 근거가 더 늦게 들어왔다.
select pg_temp.add_entry(7, 'both');
select pg_temp.add_entry(7, 'usd-only');
select pg_temp.add_batch(7, 'krw', 'file', 1);
select pg_temp.add_batch(7, 'usd', 'file', 2);
select pg_temp.add_evidence(7, 'krw', 1, 'both', '2026-03-11', 13500);
select pg_temp.add_evidence(7, 'usd', 1, 'both', '2026-03-11', null, 'pending', p_original => 9.50, p_currency => 'USD');
select pg_temp.add_evidence(7, 'usd', 2, 'usd-only', '2026-03-12', null, 'pending', p_original => 9.50, p_currency => 'USD');
select is(
  pg_temp.entry_row(7, 'both'), '2026-03-11 13500 confirmed purchase file card | 9.50 USD | - - -',
  '확정 원화 13,500원과 다른 근거의 USD 9.50이 한 쌍으로 함께 나온다'
);
select is(
  pg_temp.entry_row(7, 'usd-only'), '2026-03-12 - pending purchase file card | 9.50 USD | - - -',
  'USD 9.50 미결은 원화액 없이 저장되고 통화와 금액이 조회된다'
);
select is(pg_temp.totals(7), '13500 null 2', '원화 미확정 외화는 소비에서 빠지고 확정 원화액만 들어간다');

-- 8. 보류와 제외
select pg_temp.add_entry(8, 'normal');
select pg_temp.add_entry(8, 'open', p_hold => 'open');
select pg_temp.add_entry(8, 'excluded', p_hold => 'excluded');
select pg_temp.add_batch(8, 'bank', 'file', 1, p_bank => true);
select pg_temp.add_evidence(8, 'bank', 1, 'normal', '2026-03-13', 1000, p_outflow => true);
select pg_temp.add_evidence(8, 'bank', 2, 'open', '2026-03-13', 2000, p_outflow => true);
select pg_temp.add_evidence(8, 'bank', 3, 'excluded', '2026-03-13', 4000, p_outflow => true);
select is(pg_temp.totals(8), '1000 1000 3', '보류(open)와 제외(excluded) 거래는 소비와 출금에 들어가지 않는다');

-- 9. 사례 17: 같은 날 같은 거래처 같은 금액 두 건
select pg_temp.add_entry(9, 'first');
select pg_temp.add_entry(9, 'second');
select pg_temp.add_batch(9, 'file', 'file', 1);
select pg_temp.add_evidence(9, 'file', 1, 'first', '2026-03-14', 4500);
select pg_temp.add_evidence(9, 'file', 2, 'second', '2026-03-14', 4500);
select is(pg_temp.totals(9), '9000 null 2', '사례 17: 같은 날 같은 거래처 4,500원 두 건은 별개 두 거래로 9,000원이다');
select throws_ok(
  $$select pg_temp.add_evidence(9, 'file', 2, 'second', '2026-03-14', 4500)$$,
  '23505', null, '사례 17: 같은 배치의 같은 행 번호를 다시 넣으면 23505다'
);

-- 10. 사례 21: JS number로 표현할 수 없는 큰 금액
select pg_temp.add_entry(10, 'big');
select pg_temp.add_entry(10, 'small');
select pg_temp.add_batch(10, 'bank', 'file', 1, p_bank => true);
select pg_temp.add_evidence(10, 'bank', 1, 'big', '2026-03-15', 9007199254740993, p_outflow => true);
select pg_temp.add_evidence(10, 'bank', 2, 'small', '2026-03-15', 2, p_outflow => true);
select is(
  pg_temp.entry_row(10, 'big'),
  '2026-03-15 9007199254740993 confirmed purchase file bank | - - | 9007199254740993 2026-03-15 bank',
  '사례 21: 9,007,199,254,740,993원이 뷰에서 정확한 문자열로 나온다'
);
select is(
  pg_temp.totals(10), '9007199254740995 9007199254740995 2',
  '사례 21: 큰 금액의 합계도 소비와 출금에서 정확한 문자열로 나온다'
);

-- 11. 소비 유형별 합계
select pg_temp.add_entry(11, 'purchase');
select pg_temp.add_entry(11, 'refund');
select pg_temp.add_entry(11, 'own-transfer');
select pg_temp.add_entry(11, 'card-payment');
select pg_temp.add_entry(11, 'unresolved');
select pg_temp.add_entry(11, 'bank-purchase');
select pg_temp.add_entry(11, 'override', p_kind_override => 'purchase');
select pg_temp.add_batch(11, 'card', 'file', 1);
select pg_temp.add_batch(11, 'bank', 'file', 2, p_bank => true);
select pg_temp.add_evidence(11, 'card', 1, 'purchase', '2026-03-16', 10000);
select pg_temp.add_evidence(11, 'card', 2, 'refund', '2026-03-16', 3000, p_kind => 'refund');
select pg_temp.add_evidence(11, 'bank', 1, 'own-transfer', '2026-03-16', 20000, p_kind => 'own_transfer', p_outflow => true);
select pg_temp.add_evidence(11, 'bank', 2, 'card-payment', '2026-03-16', 40000, p_kind => 'card_payment', p_outflow => true);
select pg_temp.add_evidence(11, 'bank', 3, 'unresolved', '2026-03-16', 80000, p_kind => 'unresolved', p_outflow => true);
select pg_temp.add_evidence(11, 'bank', 4, 'bank-purchase', '2026-03-16', 500, p_outflow => true);
select pg_temp.add_evidence(11, 'card', 3, 'override', '2026-03-16', 600, p_kind => 'unresolved');
select is(
  pg_temp.totals(11), '8100 140500 7',
  '구매(+)와 환불(−)만 소비에 반영되고 본인 이체·카드대금·미결정은 빠진다. bank_outflow는 유형과 관계없이 출금에 들어간다'
);
select is(
  (select split_part(pg_temp.entry_row(11, 'override'), ' ', 4)), 'purchase',
  '유효 유형은 근거의 유형보다 kind_override가 우선한다'
);

-- 13. 총출금에는 확정된 은행 출금 근거만 들어간다(오너 결정 2026-12-18).
select pg_temp.add_entry(13, 'later-confirmed');
select pg_temp.add_entry(13, 'cancelled-bank');
select pg_temp.add_batch(13, 'pending-bank', 'file', 1, p_bank => true);
select pg_temp.add_evidence(13, 'pending-bank', 1, 'later-confirmed', '2026-03-17', 7000, 'pending', p_outflow => true);
select is(
  pg_temp.entry_row(13, 'later-confirmed'), '2026-03-17 7000 pending purchase file bank | - - | - - -',
  '미결 은행 출금은 거래로 보이지만 출금액·출금일·출금 계좌가 없다'
);
select is(pg_temp.totals(13), '0 null 1', '미결 은행 출금만 있으면 소비와 총출금 어디에도 들어가지 않는다');
select pg_temp.add_batch(13, 'confirmed-bank', 'file', 2, p_bank => true);
select pg_temp.add_evidence(13, 'confirmed-bank', 1, 'later-confirmed', '2026-03-17', 7000, p_outflow => true);
select is(pg_temp.totals(13), '7000 7000 1', '같은 출금이 확정 근거로 들어오면 소비와 총출금에 들어간다');
select pg_temp.add_batch(13, 'cancel-bank', 'file', 3, p_bank => true);
select pg_temp.add_evidence(13, 'confirmed-bank', 2, 'cancelled-bank', '2026-03-18', 3000, p_outflow => true);
select pg_temp.add_evidence(13, 'cancel-bank', 1, 'cancelled-bank', '2026-03-18', 3000, 'cancelled', p_outflow => true);
select is(
  pg_temp.totals(13), '7000 7000 2',
  '확정 은행 근거가 있어도 활성 은행 파일이 그 출금을 취소로 표시하면 총출금에서 빠진다'
);
select pg_temp.deactivate(13, 'cancel-bank');
select is(pg_temp.totals(13), '10000 10000 2', '취소 표시 배치를 비활성화하면 확정 출금이 총출금에 돌아온다');

-- 14. 소비 분류 보류(판단 보류 유형)와 출금 미확정은 다르다.
select pg_temp.add_entry(14, 'unresolved-confirmed');
select pg_temp.add_entry(14, 'unresolved-pending');
select pg_temp.add_batch(14, 'bank', 'file', 1, p_bank => true);
select pg_temp.add_evidence(14, 'bank', 1, 'unresolved-confirmed', '2026-03-19', 30000, p_kind => 'unresolved', p_outflow => true);
select pg_temp.add_evidence(14, 'bank', 2, 'unresolved-pending', '2026-03-19', 40000, 'pending', p_kind => 'unresolved', p_outflow => true);
select is(
  pg_temp.totals(14), '0 30000 2',
  '용도를 정하지 못한 확정 출금은 소비에서 빠지고 총출금에 남는다. 미결 출금은 유형과 관계없이 빠진다'
);

-- 15. 환불 이후에도 확정된 은행 출금은 그대로다(Q4).
select pg_temp.add_entry(15, 'partial');
select pg_temp.add_entry(15, 'partial-refund');
select pg_temp.add_entry(15, 'full');
select pg_temp.add_batch(15, 'bank', 'file', 1, p_bank => true);
select pg_temp.add_batch(15, 'card', 'file', 2);
select pg_temp.add_evidence(15, 'bank', 1, 'partial', '2026-03-20', 50000, p_outflow => true);
select pg_temp.add_evidence(15, 'card', 1, 'partial-refund', '2026-03-22', 20000, p_kind => 'refund');
select is(pg_temp.totals(15), '30000 50000 2', '체크카드 50,000원에 부분 환불 20,000원이면 소비 30,000원, 총출금 50,000원이다');
select pg_temp.add_evidence(15, 'bank', 2, 'full', '2026-03-21', 40000, p_outflow => true);
select pg_temp.add_evidence(15, 'card', 2, 'full', '2026-03-21', 40000, 'cancelled');
select is(
  pg_temp.entry_row(15, 'full'), '2026-03-21 40000 cancelled purchase file card | - - | 40000 2026-03-21 bank',
  '카드 파일이 전액 취소로 표시한 결제도 확정된 은행 출금액·출금일·계좌를 유지한다'
);
select is(pg_temp.totals(15), '30000 90000 3', '전액 취소된 결제는 소비에서 빠지고 총출금은 유지한다');

-- 16. 미결 근거가 나중에 와도 확정 출금을 대체하지 않는다.
select pg_temp.add_entry(16, 'e');
select pg_temp.add_batch(16, 'confirmed', 'file', 1, p_bank => true);
select pg_temp.add_batch(16, 'pending', 'file', 2, p_bank => true);
select pg_temp.add_evidence(16, 'confirmed', 1, 'e', '2026-03-23', 9000, p_outflow => true);
select pg_temp.add_evidence(16, 'pending', 1, 'e', '2026-03-24', 9100, 'pending', p_outflow => true);
select is(pg_temp.totals(16), '9000 9000 1', '나중에 온 미결 은행 근거가 확정 출금 9,000원을 바꾸지 않는다');

-- 활성 근거가 없는 거래
select pg_temp.deactivate(9, 'file');
select is(pg_temp.entry_row(9, 'first'), null, '활성 근거가 없는 거래는 effective_entries에 나오지 않는다');

-- 사례 11: RLS를 우회하는 역할로 조회해도 뷰의 소유자 조건이 걸러 낸다.
select pg_temp.act_as('none', null);
select set_config('request.jwt.claims', json_build_object('sub', pg_temp.owner(99))::text, true);
select ok(
  (select rolbypassrls from pg_roles where rolname = current_user)
    and (select count(*) from public.evidence where owner_id = pg_temp.owner(11)) = 7,
  '사례 11: 준비 - 지금 역할은 RLS를 우회해 다른 소유자의 표 자료를 읽는다'
);
select is_empty('select * from public.effective_entries', '사례 11: JWT가 다른 사용자면 RLS를 우회하는 역할에게도 effective_entries가 비어 있다');
select is_empty('select * from public.spending_totals', '사례 11: JWT가 다른 사용자면 RLS를 우회하는 역할에게도 spending_totals가 비어 있다');
select set_config('request.jwt.claims', json_build_object('sub', pg_temp.owner(11))::text, true);
select is(
  (select count(*) from public.effective_entries), 7::bigint,
  '사례 11: 같은 역할도 JWT의 사용자 본인 자료만 본다'
);

select * from finish();
rollback;
