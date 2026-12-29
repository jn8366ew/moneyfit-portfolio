-- 은행 출금의 자동 유형 허용 조건을 넓히고 유효 거래 조회의 시간 초과를 막는다. 기존 거래는 갱신하지 않는다. 함수의 소유자와 실행 권한은 그대로다.
-- paid·used_goods·insurer는 src/domain/classification.ts의 PAID·USED_GOODS·INSURER와 같아야 한다.
create or replace function private.rule_kind_allowed(p_key text, p_kind public.entry_kind, p_category uuid) returns boolean
language sql immutable set search_path = ''
as $$
  select case p_kind
    when 'card_payment' then name ~ '^(현대카드|(현대)?카드(이용|결제)?대금(납부|출금|자동이체)?)$'
    when 'purchase' then
      -- 구매처를 모르는 소비는 결제가 명시된 간편결제만 허용한다.
      name ~ ('^(' || pay || '|토스|toss)(간편)?결제$')
      or (p_category is not null and name !~ '^현대카드' and (
        name ~ ('^중고거래((네이버|' || pay || ')(구매|(간편)?결제)?|(토스|toss)?(구매|(간편)?결제))$')
        or name ~ '^((db|디비)손(보|해보험)?|삼성생명(보험)?)((보험)?료)?(자동이체|자동납부|정기납입|정기납|정기|납입|납부)?(출금)?(펌뱅킹(이체|출금)?)?[0-9]*$'
        or (name !~ '취소|환불|환급|가승|선승인|승인대기|상품권|기프티콘|선불|충전|대출|상환|정산|송금|입금|대금|중고거래|카드값|수수료|인출|결제대행'
          and (name !~ '이체' or name ~ '보험료|통신요금|납부|납입|정기납'))
      ))
    else false end
  from (
    select regexp_replace(regexp_replace(lower(normalize(p_key, NFKC)), '\(주\)|주식회사', '', 'g'), '[][[:space:]()_''’-]', '', 'g') as name,
      '네이버페이|naverpay|카카오페이|kakaopay|토스페이|tosspay|페이코|payco|삼성페이|samsungpay|애플페이|applepay|구글페이|googlepay|'
      || '제로페이|zeropay|쿠팡페이|coupangpay|ssg페이|ssgpay|엘페이|l페이|lpay|스마일페이|smilepay|하나머니' as pay
  ) n
$$;

-- 유효 거래 뷰의 연결 순서를 고정한다. 열, 값과 권한은 그대로다.
-- 이전 연결은 거래마다 근거 전체를 다시 훑는 계획이 될 수 있었다. 통계가 오래된 15,000건 원장의 한 달 조회가 문장 제한(8초)을 넘겼다.
-- 계산한 근거마다 거래 한 건을 기본 키로 찾는다. offset 0은 이 순서가 바뀌지 않게 한다. 저장한 근거의 entry_ref는 항상 거래 ID다.
-- 형 변환을 먼저 끝낸다. 비교 조건에 형 변환이 있으면 행 보안 때문에 기본 키로 찾지 못한다.
create or replace view private.effective_entry_values with (security_invoker = true) as
select t.owner_id, t.id as entry_id, v.day, v.time_key, v.merchant, v.amount_krw, v.original_amount, v.original_currency,
  v.status, coalesce(t.kind_override, t.auto_kind, v.kind) as kind, v.source, v.instrument_id,
  t.category_id, t.category_source, t.note, t.is_fixed, t.hold_state, t.hold_reason,
  v.outflow_krw, v.outflow_day, v.outflow_instrument_id,
  case when t.kind_override is not null then 'user' when t.auto_kind is not null then
    case when t.rule_kind then 'rule' else 'memory' end end as kind_source, t.kind_cleared, t.category_cleared
from private.entry_values('{}'::private.import_evidence[]) v
cross join lateral (select v.entry_ref::uuid as id offset 0) k
cross join lateral (select x.* from public.entries x where x.owner_id = auth.uid() and x.id = k.id offset 0) t;
