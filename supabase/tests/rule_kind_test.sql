-- 상호 규칙으로 정한 유형의 DB 허용 조건. 서버의 판단과 같은지는 tests/api/merchant-memory.test.ts가 견준다.
begin;
select plan(7);

create function pg_temp.allowed(p_kind text, p_category boolean, variadic p_names text[]) returns text[] language sql as $$
  select coalesce(array_agg(n order by o) filter (where private.rule_kind_allowed(private.merchant_key(n), p_kind::public.entry_kind,
    case when p_category then gen_random_uuid() end)), '{}')
  from unnest(p_names) with ordinality t (n, o)
$$;

select is(
  pg_temp.allowed('purchase', false, '하나머니 결제', '카카오페이-간편결제', '하나머니', '하나머니 충전', '하나머니 송금', '하나머니 결제취소', '하나머니 결제대행',
    '하나머니 결제 - 가상마을', '이마트', 'DB손', '중고거래 결제', '현대카드', '간편결제', ''),
  array['하나머니 결제', '카카오페이-간편결제'], '카테고리가 없는 소비는 결제가 명시된 간편결제만 허용한다'
);
select is(
  pg_temp.allowed('purchase', true, '중고거래_네이버', '중고거래 구매', '중고거래_토스 결제', '중고거래 TOSS 구매', '중고거래', '중고거래_토스', '중고거래_토스 송금', '중고거래_네이버 취소', '중고거래 환불', '중고거래_네이버페이 수수료', '중고거래 정산'),
  array['중고거래_네이버', '중고거래 구매', '중고거래_토스 결제', '중고거래 TOSS 구매'], '중고거래는 구매·결제나 결제 경로가 있어야 소비다'
);
select is(
  pg_temp.allowed('purchase', true, 'DB손 자동이체', '삼성생명보험(주) 정기_펌뱅킹이체', 'DB손 대출', '삼성생명 환급', '삼성생명 이체', '삼성생명보험 수수료', '이마트 이체'),
  array['DB손 자동이체', '삼성생명보험(주) 정기_펌뱅킹이체'], '보험사는 통상적인 납부 표기만 이체라는 말이 있어도 소비다'
);
select is(
  pg_temp.allowed('purchase', true, '네이버페이 결제대행 - 가상식당', '결제대행 가상식당', '네이버페이 결제 - 가상식당'),
  array['네이버페이 결제 - 가상식당'], '결제대행은 구매처가 있어도 소비로 정하지 않는다'
);
select is(
  pg_temp.allowed('purchase', true, '현대카드', '현대카드 - 가상식당', '현대카드 이용대금', '체크카드 가상식당'),
  array['체크카드 가상식당'], '현대카드로 시작하는 출금은 카테고리가 있어도 소비로 정하지 않는다'
);
select is(
  pg_temp.allowed('card_payment', false, '현대카드', '현대카드(주)', '현대카드 이용대금', '카드대금', '현대카드론', '현대카드 결제', '현대카드 환불', '삼성카드', '하나머니 결제'),
  array['현대카드', '현대카드(주)', '현대카드 이용대금', '카드대금'], '카드대금은 현대카드 단독과 명시된 대금만 허용한다'
);
select ok(
  not has_function_privilege('anon', 'private.rule_kind_allowed(text, public.entry_kind, uuid)', 'execute')
    and has_function_privilege('authenticated', 'private.rule_kind_allowed(text, public.entry_kind, uuid)', 'execute')
    and has_function_privilege('ledger_writer', 'private.rule_kind_allowed(text, public.entry_kind, uuid)', 'execute')
    and pg_temp.allowed('own_transfer', true, '현대카드', '하나머니 결제') = '{}',
  '실행 권한을 유지하고 본인 이체는 규칙으로 정하지 않는다'
);

select * from finish();
rollback;
