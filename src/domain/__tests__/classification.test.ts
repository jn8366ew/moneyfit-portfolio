import { describe, expect, it } from 'vitest'
import { type ClassificationRow, type MerchantRule, classify, merchantKey, suggestImport } from '../classification'

const CATEGORIES = [
  ['transport', null], ['transport.taxi', 'transport'], ['transport.fuel', 'transport'], ['transport.parking', 'transport'],
  ['health', null], ['health.pharmacy', 'health'], ['food', null], ['food.cafe', 'food'], ['other', null],
  ['food.bakery', 'food'], ['food.restaurant', 'food'], ['food.delivery', 'food'],
  ['shopping.beauty', 'shopping'], ['subscription.ott', 'subscription'], ['leisure.shows', 'leisure'],
  ['food.grocery', 'food'], ['food.snack', 'food'], ['health.clinic', 'health'],
  ['education.books', 'education'], ['education.academy', 'education'],
  ['education.courses', 'education'], ['transport.transit', 'transport'], ['telecom', null], ['shopping', null],
  ['finance.insurance', 'finance'], ['finance.fees', 'finance'],
].map(([code, parent]) => ({ id: `id:${code}`, code: code!, parent_id: parent ? `id:${parent}` : null }))

const card = (merchant: string): ClassificationRow => ({ merchant, kind: 'purchase', bankOutflow: false, instrumentId: 'card' })
const bank = (merchant: string, instrumentId = 'bank'): ClassificationRow => ({ merchant, kind: 'unresolved', bankOutflow: true, instrumentId })
const remembered = (merchant: string, code: string): MerchantRule => ({ field: 'category', merchant, categoryId: `id:${code}` })
const kindRule = (merchant: string, kind: 'purchase' | 'own_transfer' | 'card_payment', instrumentId = 'bank'): MerchantRule => ({
  field: 'kind', merchant, instrumentId, kind,
})
const category = (merchant: string, rules: MerchantRule[] = []) => classify(card(merchant), rules, CATEGORIES).category

describe('거래처 비교 키', () => {
  it('유니코드 조합, 공백, 영문 대소문자만 맞추고 지점명과 번호는 남긴다', () => {
    expect(merchantKey('  Cafe\u3000 \t가상  1호점 ')).toBe('cafe 가상 1호점')
    expect(merchantKey('카페'.normalize('NFD'))).toBe('카페')
    expect(merchantKey('카페 1호점')).not.toBe(merchantKey('카페 2호점'))
    // 영문 밖의 대소문자는 바꾸지 않는다. DB와 같은 결과를 내기 위해서다.
    expect(merchantKey('É')).toBe('É')
  })

  it.each(['', '   ', '\u3000', '네이버페이', ' 카카오 페이 ', 'NAVER PAY', '(주)카카오페이', '토스', 'toss'])('빈 적요와 간편결제명뿐인 %j는 키가 없다', (merchant) => {
    expect(merchantKey(merchant)).toBeNull()
  })

  it('간편결제명 뒤에 거래처가 있으면 키가 있다', () => {
    expect(merchantKey('네이버페이 가상상점')).toBe('네이버페이 가상상점')
  })
})

describe('카테고리', () => {
  it.each([['가상약국', 'health.pharmacy'], ['가상 주유소 1호점', 'transport.fuel'], ['개인택시', 'transport.taxi'], ['시청 주차장', 'transport.parking']])(
    '분명한 일반 명사: %s',
    (merchant, code) => expect(category(merchant)).toEqual({ id: `id:${code}`, source: 'rule' }),
  )

  it.each([
    '평택시청', '평택시', '평택시 상하수도', '평택시립도서관', '경기도 평택시', '경기도평택시', '경기평택시', '평택시(상하수도)', '(주)평택시민회관',
    '광주유소년축구교실', '전주유소년야구단', '3주차장학금', '가상제약국내영업소',
    '약국앞식당', '가상주유소 편의점', '주차장 매점', '택시기사식당', '개인택시조합', '주유소건설',
  ])('일반 명사가 다른 낱말에 걸치거나 다른 업종을 꾸미는 %s는 미분류다', (merchant) => expect(category(merchant)).toBeNull())

  it.each([
    ['가상택시', 'transport.taxi'], ['콜택시', 'transport.taxi'], ['가상콜택시', 'transport.taxi'], ['카카오T 택시', 'transport.taxi'], ['제주택시', 'transport.taxi'],
    ['평택시 공영주차장', 'transport.parking'], ['평택주유소', 'transport.fuel'], ['평택약국', 'health.pharmacy'],
    ['가상주유소(주)', 'transport.fuel'], ['㈜가상주유소', 'transport.fuel'], ['가상약국 2호점', 'health.pharmacy'], ['가상약국 본점', 'health.pharmacy'], ['가상주차장-2', 'transport.parking'],
  ])('그 업종을 뜻하는 낱말로 끝나는 %s는 분류한다', (merchant, code) => expect(category(merchant)).toEqual({ id: `id:${code}`, source: 'rule' }))

  it('오인하던 거래처도 기억하면 그 값을 쓴다', () => {
    expect(category('평택시청', [remembered('평택시청', 'food')])).toEqual({ id: 'id:food', source: 'memory' })
  })

  it('같은 대분류의 세부 항목이 겹치면 대분류만, 대분류가 충돌하면 미분류다', () => {
    expect(category('가상주유소 주차장')).toEqual({ id: 'id:transport', source: 'rule' })
    expect(category('약국앞 주유소')).toBeNull()
  })

  it.each(['가상편의점', '가상상점', '', '네이버페이'])('근거가 없는 %j는 기타가 아니라 미분류다', (merchant) => expect(category(merchant)).toBeNull())

  it('기억이 기본 규칙보다 먼저이고 정규화한 전체가 같을 때만 적용한다', () => {
    const rules = [remembered('가상약국', 'food.cafe')]
    expect(category(' 가상약국 ', rules)).toEqual({ id: 'id:food.cafe', source: 'memory' })
    expect(category('가상약국 2호점', rules)).toEqual({ id: 'id:health.pharmacy', source: 'rule' })
  })

  it('이 사용자에게 없는 분류와 기타는 자동으로 적용하지 않는다', () => {
    expect(classify(card('가상약국'), [], []).category).toBeNull()
    expect(category('가상상점', [remembered('가상상점', 'other')])).toBeNull()
  })
})

describe('첫 가져오기의 브랜드 분류', () => {
  it.each(['맥도날드_취소', '메가MGC 가상점 환불', '가상마트 가상2취소', '스타벅스 기프티콘'])(
    '은행 적요의 취소·환불·기프티콘을 지점명으로 오인하지 않는다 %s', name => {
      expect(classify(bank(name), [], CATEGORIES)).toEqual({ category: null, kind: null })
      expect(classify(bank(name), [remembered(merchantKey(name)!, 'shopping')], CATEGORIES).category)
        .toEqual({ id: 'id:shopping', source: 'memory' })
    },
  )

  it.each([
    ['중고거래', 'shopping'], ['중고 거래', 'shopping'],
    ['참이맛 뼈다귀 가상점', 'food.restaurant'], ['참이맛뼈다귀 가상역', 'food.restaurant'],
    ['카카오(기프티콘)', 'shopping'], ['카카오톡 기프티콘', 'shopping'], ['카카오페이(기프티콘)', 'shopping'],
  ])('쇼핑과 음식점 표기를 제안하고 개인 기억을 유지한다 %s', (name, code) => {
    expect(category(name)).toEqual({ id: 'id:' + code, source: 'rule' })
    expect(classify(bank(name), [], CATEGORIES).category).toEqual({ id: 'id:' + code, source: 'rule' })
    expect(category(name, [remembered(merchantKey(name)!, 'food')])).toEqual({ id: 'id:food', source: 'memory' })
  })

  it.each(['카카오', '카카오페이', '기프티콘', '카카오(기프티콘) 환불', '중고거래 취소', '중고거래 수수료',
    '가상반려동물뼈다귀', '참이맛뼈다귀 가상점 주차장',
  ])('서비스명이나 다른 용도가 섞인 표기는 보류한다 %s', name => expect(category(name)).toBeNull())

  it.each([
    ['(주)우아한형제들', 'food.delivery'], ['우아한형제들_가상', 'food.delivery'],
    ['01국민건강', 'finance.insurance'], ['123456 국민건강', 'finance.insurance'],
    ['G마켓', 'shopping'], ['지마켓', 'shopping'], ['쇼핑몰', 'shopping'], ['옥션', 'shopping'],
    ['카카오T택시_가승인', 'transport.taxi'], ['카카오 T 택시_가승', 'transport.taxi'],
    ['삼성생명보험(주) 정기납_펌뱅킹', 'finance.insurance'],
    ['삼성생명보험(주) 정기_펌뱅킹이체', 'finance.insurance'],
    ['삼성생명보험(주) (펌뱅킹 출금)', 'finance.insurance'],
    ['쇼핑몰(12)_이니시', 'shopping'], ['애플스토어_가상', 'shopping'], ['Apple Store', 'shopping'],
  ])('사용자가 정한 은행 기본값을 제안하고 기억은 유지한다 %s', (name, code) => {
    expect(classify(bank(name), [], CATEGORIES).category).toEqual({ id: 'id:' + code, source: 'rule' })
    expect(classify(bank(name), [remembered(merchantKey(name)!, 'food')], CATEGORIES).category)
      .toEqual({ id: 'id:food', source: 'memory' })
  })

  it.each(['국민건강', '국민건강검진', '우아한형제들_상품권', '우아한형제들_구독', '우아한형제들_마트',
    '우아한형제들_정기권', '애플스토어_선불', 'G마켓 상품권', '쇼핑몰(상품권)_이니시', '이니시스_간편결제',
    '애플스토어_충전', '우정사업본부(가상', '가상인', '오픈뱅킹', '간편결제',
  ])('상호만으로 단정할 수 없는 적요는 보류한다 %s', name => expect(classify(bank(name), [], CATEGORIES).category).toBeNull())

  it.each([
    ['본죽+비빔밥카', 'food.restaurant'], ['본죽N비빔밥카', 'food.restaurant'],
    ['본죽 AND 비빔밥카', 'food.restaurant'], ['123 - Udemy, Inc.', 'education.courses'],
    ['123 - UDEMY, I', 'education.courses'], ['삼성생명보험 보험료자동납부_펌뱅킹', 'finance.insurance'],
    ['삼성생명보험 자동이체출금_펌뱅킹', 'finance.insurance'],
    ['가상마트가상2호', 'food.grocery'], ['가상마트가상2가', 'food.grocery'],
    ['123 - Udemy Inc', 'education.courses'], ['123 - Udemy US', 'education.courses'],
    ['123 - Udemy In', 'education.courses'], ['123 - Udemy I', 'education.courses'],
    ['123 - Udemy U', 'education.courses'],
    ['KFC KOREA_이니시스', 'food.restaurant'], ['KFC코리아-이니시', 'food.restaurant'],
    ['케이에프씨코리아 가상역', 'food.restaurant'], ['맥도날드_KCP', 'food.restaurant'],
    ['본죽&비빔밥카', 'food.restaurant'], ['본죽앤비빔밥카', 'food.restaurant'],
    ['메가MGC(커피)_ABC', 'food.cafe'], ['컴포즈커피(A)_ABC1', 'food.cafe'],
    ['가상(컴포즈커피 가상', 'food.cafe'], ['더벤티(THE V', 'food.cafe'],
    ['스타벅스 가상이마트', 'food.cafe'], ['세븐일레븐가상로', 'shopping'],
    ['가상마트가상2', 'food.grocery'], ['가상식자재상회', 'food.grocery'],
    ['분식가상', 'food.restaurant'], ['가상삼계탕가상', 'food.restaurant'],
    ['가상만두', 'food.restaurant'], ['스테이크가상', 'food.restaurant'], ['카페가상', 'food.cafe'],
    ['철도승차권가상', 'transport.transit'], ['티머니개인택시123', 'transport.taxi'],
    ['KCP-알라딘커뮤니', 'education.books'], ['가상(알라딘)_KCP', 'education.books'],
    ['1234 - UDEMY_C', 'education.courses'], ['12 - UDEMY.COM', 'education.courses'],
    ['삼성생명보험(주) _펌뱅킹', 'finance.insurance'],
  ])('은행의 축약 상호와 결제대행사 표기를 기본 분류에서만 처리한다 %s', (name, code) => {
    expect(classify(bank(name), [], CATEGORIES).category).toEqual({ id: 'id:' + code, source: 'rule' })
    expect(category(name, [remembered(merchantKey(name)!, 'food')])).toEqual({ id: 'id:food', source: 'memory' })
  })

  it.each([
    '가상인', '가상인_펌뱅킹', '가상인_KCP', 'KCP', '이니시스', 'KFCASH', 'KFC 주차장_이니시스',
    '맥도날드_상품권', '가상약국(컴포즈커피', '컴포즈커피(상품권)_ABC', '본죽&비빔밥카페 주차',
    '삼성생명보험 대출_펌뱅킹', '카카오T대리_가승인', '카카오T택시_취소', '티머니충전', '철도승차권취소',
    '삼성생명보험 약관대출_펌뱅킹', '삼성생명보험 환급금_펌뱅킹', '카카오T_가승인',
    '삼성생명보험(주) 보험계약대출_펌뱅킹이체', '삼성생명보험(주) 펌뱅킹이자',
    '삼성생명보험(주) 펌뱅킹상환', '삼성생명보험(주) 펌뱅킹수수료', '삼성생명보험(주) 연금_펌뱅킹이체',
    '애플스토어_가상약국', '우아한형제들_기프트', '쇼핑몰_상품권', '알라딘_주차장',
    '분식회계', '분식가상약국', '가상삼계탕공장', '가상만두공장', '카페가상주차장', '카페키즈',
    '가상마트 주차2', '가상식자재물류', '가상인(알라딘) 식당', '123 - UDEMY몰',
    '123 - Udemy Invalid', '본죽주차비빔밥카', '가상마트가상2주차', '가상마트가상2세탁',
    '가상_펌뱅킹', '가상인-이니시', '삼성생명보험 약관대출_펌뱅킹',
  ])('사람 이름이나 대행사만 있거나 용도가 충돌하면 보류한다 %s', name => {
    expect(classify(bank(name), [], CATEGORIES)).toEqual({ category: null, kind: null })
  })

  it.each([
    ['맥도날드', 'food.restaurant'], ['한국맥도날드(유) 가상역DT', 'food.restaurant'],
    ['맥도날드가상로D/T', 'food.restaurant'], ['McDonald’s 가상', 'food.restaurant'],
    ['메가MGC(커피)', 'food.cafe'], ['메가MGC', 'food.cafe'], ['메가엠지씨커피 가상', 'food.cafe'],
    ['메가 MGC COFFEE 가상역', 'food.cafe'], ['메가MGC(커피) 가상로', 'food.cafe'],
    ['본죽 가상역', 'food.restaurant'], ['본죽&비빔밥카페 가상', 'food.restaurant'],
    ['본죽&비빔밥cafe 가상역', 'food.restaurant'], ['더벤티 가상', 'food.cafe'], ['THE VENTI 가상', 'food.cafe'],
    ['뉴코아', 'shopping'], ['뉴코아 가상역', 'shopping'], ['뉴코아아울렛 가상중앙역', 'shopping'],
    ['마트', 'food.grocery'], ['가상 마트', 'food.grocery'], ['가상마트', 'food.grocery'],
    ['(주)평택시민마트', 'food.grocery'], ['가상마트 중앙점', 'food.grocery'], ['가상마트 2호점', 'food.grocery'],
    ['롯데마트 가상', 'food.grocery'], ['하이마트', 'shopping'], ['ABC마트 가상점', 'shopping'],
    ['가상 마트(본점)', 'food.grocery'], ['한국맥도날드 유한회사', 'food.restaurant'],
    ['더벤티(The Venti) 가상점', 'food.cafe'], ['메가엠지씨 가상역점', 'food.cafe'],
    ['가상스마트약국', 'health.pharmacy'], ['메가MGC커피 가상역 DT', 'food.cafe'],
    ['Udemy', 'education.courses'], ['UDEMY.COM', 'education.courses'], ['유데미', 'education.courses'],
    ['네이버페이 - Udemy, Inc.', 'education.courses'],
  ])('연간 검산의 브랜드 약칭·지점명·마트 업종을 구분한다 %s', (name, code) => {
    expect(category(name)).toEqual({ id: 'id:' + code, source: 'rule' })
    expect(category(name, [remembered(merchantKey(name)!, 'food')])).toEqual({ id: 'id:food', source: 'memory' })
  })

  it.each([
    'DB손', 'DB손보', 'DB손해보험', '디비손해보험(주)', 'DB손 1234', 'DB손해보험 자동이체',
    '삼성생명', '삼성생명보험(주)', '삼성생명 보험료', '삼성생명 1234', '우정사업본부 보험료',
  ])('보험사 약칭과 보험료 표기를 인식한다 %s', name => {
    expect(classify(bank(name), [], CATEGORIES).category).toEqual({ id: 'id:finance.insurance', source: 'rule' })
  })

  it('우정사업본부는 명시한 용도 또는 개인 기억이 있어야 분류한다', () => {
    expect(category('우정사업본부')).toBeNull()
    expect(category('우정사업본부 수수료')).toEqual({ id: 'id:finance.fees', source: 'rule' })
    expect(category('우정사업본부', [remembered('우정사업본부', 'finance.insurance')]))
      .toEqual({ id: 'id:finance.insurance', source: 'memory' })
  })

  it.each([
    'DB손세차', 'DB손해보험 대출이자', '삼성생명보험계약대출', '삼성생명빌딩 주차', '우정사업본부 이체',
    '우정사업본부 보험대출', '우정사업본부 택배', 'udemy몰', '가상테크노마트', '가상전자마트',
    '가상마트 편의점', '가상마트 주차장', '가상마트 상품권', '스마트 가상점', '가상마트 가상약국점',
    '가상마트 세차점', '가상마트 세탁점', '가상마트 안경점', '가상마트 가구점', '가상택시마트',
    '가상마트 충전소점', '가상카페마트', '롯데마트 안경점', '뉴코아 사진관', '뉴코아 미용실',
    '본죽 상품권', '맥도날드 가상주차장', '메가MGC 선불충전', '뉴코아 식당', '더벤티 가상물류',
  ])('기관의 다른 업무, 전문점과 별도 서비스에 기본 분류를 강제하지 않는다 %s', name => expect(category(name)).toBeNull())

  it.each([
    ['아성다이소 가상점', 'shopping'], ['다이소가상역', 'shopping'], ['유니클로 가상점', 'shopping'],
    ['롯데백화점 가상점', 'shopping'], ['미니스톱 가상점', 'shopping'],
    ['롯데마트 가상점', 'food.grocery'], ['홈플러스 가상점', 'food.grocery'], ['코스트코코리아', 'food.grocery'],
    ['트레이더스 홀세일 클럽 가상점', 'food.grocery'], ['지에스더프레시 가상점', 'food.grocery'],
    ['공차 가상점', 'food.cafe'], ['텐퍼센트커피가상', 'food.cafe'], ['블루샥 가상점', 'food.cafe'],
    ['페이코 - 던킨도너츠 가상점', 'food.bakery'], ['크리스피크림도넛', 'food.bakery'],
    ['노브랜드버거 가상점', 'food.restaurant'], ['동대문엽기떡볶이 가상점', 'food.restaurant'],
    ['홍콩반점0410 가상점', 'food.restaurant'], ['본죽&비빔밥 가상점', 'food.restaurant'],
    ['이삭토스트 가상점', 'food.restaurant'], ['써브웨이 가상역', 'food.restaurant'],
    ['왓챠', 'subscription.ott'], ['웨이브', 'subscription.ott'],
    ['가상분식', 'food.restaurant'], ['가상국밥', 'food.restaurant'], ['가상김밥', 'food.restaurant'],
    ['가상돈까스', 'food.restaurant'], ['가상치킨', 'food.restaurant'], ['가상칼국수', 'food.restaurant'],
    ['가상중화요리', 'food.restaurant'], ['가상횟집', 'food.restaurant'], ['가상삼겹살', 'food.restaurant'],
    ['가상커피', 'food.cafe'], ['가상카페', 'food.cafe'], ['가상빵집', 'food.bakery'],
    ['가상제과점', 'food.bakery'], ['가상청과물', 'food.grocery'], ['가상지하철', 'transport.transit'],
    ['가상이비인후과', 'health.clinic'], ['가상정형외과의원', 'health.clinic'],
  ])('일상적인 브랜드와 업종을 처음부터 제안한다 %s', (name, code) => {
    expect(category(name)).toEqual({ id: 'id:' + code, source: 'rule' })
    expect(category(name, [remembered(merchantKey(name)!, 'shopping')])?.source).toBe('memory')
  })

  it.each([
    '다이소 상품권', '홈플러스 가상점 푸드코트', '롯데마트 가상약국점', '롯데백화점 주차장',
    '가상 국밥 공장', '가상치킨물류', '가상치킨약국', '가상김밥 카페', '가상약국 앞 국밥',
    '가상키즈카페', '가상 스터디 카페', '가상 만화카페', '가상보드게임카페', '가상애견카페',
    '가상스마트', '가상지하철역', '공차부품', '가상제과점상품권',
    '가상카페 상품권', '가상 인터넷카페', '가상 룸카페', '다이소 가상몰', '가상 빨래방카페',
    '롯데백화점 가상점 미용실', '가상키즈 카페', '가상제과점 주차장', '가상국밥 편의점',
  ])('별도 업종이나 혼합 용도는 규칙으로 덮지 않는다 %s', name => expect(category(name)).toBeNull())

  it.each([
    ['파리바게트', 'food.bakery'], ['파리바게트가상역', 'food.bakery'],
    ['파리바게뜨 가상중앙', 'food.bakery'], ['파리 바게트(가상1호', 'food.bakery'],
    ['네이버페이 - 파리바게뜨 가상', 'food.bakery'], ['뚜레쥬르가상로', 'food.bakery'],
    ['스타벅스가상역DT', 'food.cafe'], ['GS25가상중앙', 'shopping'],
  ])('뚜렷한 브랜드는 지점명 끝에 점이 없어도 분류한다 %s', (name, code) => {
    expect(category(name)).toEqual({ id: 'id:' + code, source: 'rule' })
    expect(category(name, [remembered(merchantKey(name)!, 'food')])).toEqual({ id: 'id:food', source: 'memory' })
  })

  it.each([
    '파리바게트 가상물류', '파리바게트 가상상품권', '파리바게뜨 가상주차',
    '파리바게트 앞 약국', '파리바게트 가상택배', '파리바게트 가상회사', '파리바게트 가상공장',
    '가상파리바게트', '스타벅스가상충전', 'GS25가상결제대행', 'CU가상',
  ])('지점명이 잘려도 별도 용도나 불명확한 상호는 보류한다 %s', name => expect(category(name)).toBeNull())

  it.each(['GS25 가상역점', '지에스25가상점', '씨유 가상1호점', 'CU 가상점', '이마트24', '이마트24가상점', '이마트24 가상점', '세븐일레븐 가상점'])('편의점은 쇼핑 대분류로 제안한다 %s', name => {
    expect(category(name)).toEqual({ id: 'id:shopping', source: 'rule' })
    expect(category(name, [remembered(merchantKey(name)!, 'food')])).toEqual({ id: 'id:food', source: 'memory' })
  })

  it.each(['CUBE 가상점', '씨유통상 가상점', 'GS25 택배', 'GS25 택배 가상점', 'CU 상품권', 'CU 가상점 충전', 'GS25 가상약국점'])(
    '편의점과 비슷한 상호 또는 별도 서비스는 보류한다 %s', name => expect(category(name)).toBeNull(),
  )

  it.each([
    ['파리바게뜨대전가상', 'food.bakery'], ['뚜레쥬르 서울가상', 'food.bakery'],
    ['파스쿠찌 가상역점', 'food.cafe'], ['PASCUCCI', 'food.cafe'], ['파파이스 가상점', 'food.restaurant'],
    ['가상떡볶이', 'food.restaurant'], ['가상철판구이', 'food.restaurant'],
    ['가상철판', 'food.restaurant'], ['가상철판 본점', 'food.restaurant'],
    ['가상한우식당', 'food.restaurant'], ['가상한우 식당', 'food.restaurant'],
    ['가상한우', 'food.grocery'], ['가상 한우 마을', 'food.grocery'],
    ['가상한우마을 2호점', 'food.grocery'], ['가상한우정육점', 'food.grocery'], ['가상정육점', 'food.grocery'],
    ['페이코 - 인프런', 'education.courses'], ['카카오페이:Inflearn', 'education.courses'],
    ['Netflix_com', 'subscription.ott'], ['NETFLIX.COM - 넷플릭스서비시스코리아 유한회사', 'subscription.ott'],
    ['가상시내버스', 'transport.transit'], ['티머니 지하철', 'transport.transit'], ['티머니 버스', 'transport.transit'],
    ['KT 통신요금 자동납부', 'telecom'], ['LG U+ 통신요금', 'telecom'],
    ['이마트 가상역점', 'food.grocery'], ['뉴코아 아울렛 가상', 'shopping'],
  ])('첫 결제에서 브랜드·업종의 추가 표기를 인식한다 %s', (name, code) => {
    expect(category(name)).toEqual({ id: 'id:' + code, source: 'rule' })
  })

  it.each([
    '파리바게뜨서울상품권', '파리바게뜨서울주차장', '파리바게뜨대전앞식당', '파리바게뜨가상회사',
    '네이버페이 - ', '네이버페이 - 인프런 상품권', '인프런가상점', 'NETFLIX_COM - 가상몰',
    '가상철판제조', '가상산업철판', '가상철강 철판', '가상한우구이', '가상약국앞한우', '가상정육점 식당',
    '가상마을', '티머니', '티머니 충전', '지하철매점', '시내버스정류장', '가상떡볶이약국',
    'KT 대리점', '이마트 가상점 주차장', '뉴코아아울렛 상품권', '뉴코아아울렛 가상식당',
    '이마트몰 가상점', '뉴코아아울렛 푸드코트', '뉴코아아울렛 영화관', '파리바게뜨서울물류', '인프런 - 가상약국',
    '스타벅스 - 가상약국', '네이버페이 - 가상마을', '뉴코아아울렛 가상카페',
  ])('이름만으로 용도를 정할 수 없으면 보류한다 %s', name => expect(category(name)).toBeNull())

  it('한우 판매점도 사용자가 기억한 식당 분류를 우선한다', () => {
    expect(category('가상한우마을', [remembered('가상한우마을', 'food.restaurant')]))
      .toEqual({ id: 'id:food.restaurant', source: 'memory' })
  })

  it('간편결제 표시 제거는 기본 분류에서만 한다', () => {
    const name = '토스페이 - 인프런'
    const rules = [remembered('인프런', 'food')]
    expect(category(name, rules)?.source).toBe('rule')
    expect(category(name, [remembered(name, 'food')])).toEqual({ id: 'id:food', source: 'memory' })
    expect(classify(bank(name), [], CATEGORIES).kind).toBe('purchase')
  })

  it.each([
    ['㈜에스씨케이컴퍼니', 'food.cafe'], ['ＳＴＡＲＢＵＣＫＳ（가상역점）', 'food.cafe'],
    ['이디야 커피 [가상역점]', 'food.cafe'], ['MEGA MGC COFFEE 가상점', 'food.cafe'],
    ['McDonald’s 가상점', 'food.restaurant'], ['비비큐치킨 가상점', 'food.restaurant'],
    ['배스킨라빈스 31 가상점', 'food.snack'], ['베스킨라빈스', 'food.snack'],
    ['이마트 에브리데이 가상점', 'food.grocery'], ['홈플러스 익스프레스 가상점', 'food.grocery'],
    ['교보문고(가상점)', 'education.books'], ['가상 독립서점', 'education.books'],
    ['스타벅스 강서점', 'food.cafe'],
    ['가상치과의원', 'health.clinic'], ['가상한의원', 'health.clinic'], ['가상내과의원', 'health.clinic'],
    ['가상수학학원', 'education.academy'], ['가상베이커리', 'food.bakery'], ['가상식당', 'food.restaurant'],
    ['가상커피전문점', 'food.cafe'], ['가상슈퍼마켓', 'food.grocery'],
  ])('상호 표기와 업종을 처리한다 %s', (name, code) => {
    expect(category(name)).toEqual({ id: 'id:' + code, source: 'rule' })
  })

  it.each(['동물병원', '애견동물병원', '가상국회의원', '가상대학원', '가상병원 주차장', '교보문고 상품권',
    '교보문고 가상점 커피전문점', '스타벅스 가상점 식당', '네이버페이', '가상서점 약국', '가상스터디카페',
    '가상약국앞식당', '가상키즈카페', '가상중고서점 상품권', '쿠팡', '스타벅스 충전소점',
    '가상 강서점', '가상상점서울강서점', '가상과학원', '가상약국 앞 식당', '가상 커피전문점 식당',
  ])('업종을 확정할 수 없는 상호는 보류한다 %s', name => expect(category(name)).toBeNull())

  it('공통 표기 변형을 개인 기억의 범위에 적용하지 않는다', () => {
    const rules = [remembered('교보문고 가상점', 'food')]
    expect(category('교보문고 가상점', rules)?.source).toBe('memory')
    expect(category('교보문고(가상점)', rules)?.source).toBe('rule')
  })

  it.each([
    ['파리바게뜨', 'food.bakery'], ['파리 바게트 가상역점', 'food.bakery'], ['파리바게뜨(가상점)', 'food.bakery'],
    ['뚜레쥬르가상점', 'food.bakery'], ['PARIS BAGUETTE', 'food.bakery'],
    ['(주)스타벅스 가상점', 'food.cafe'], ['스타벅스코리아', 'food.cafe'], ['메가MGC커피 가상1호점', 'food.cafe'],
    ['메가커피', 'food.cafe'], ['이디야커피-가상점', 'food.cafe'], ['투썸플레이스', 'food.cafe'],
    ['한국맥도날드(유)', 'food.restaurant'], ['버거킹 가상점', 'food.restaurant'], ['KFC', 'food.restaurant'],
    ['배달의민족', 'food.delivery'], ['요기요', 'food.delivery'], ['Netflix.com', 'subscription.ott'],
    ['디즈니+', 'subscription.ott'], ['씨제이올리브영(주) 가상점', 'shopping.beauty'],
    ['CGV 가상점', 'leisure.shows'], ['메가박스', 'leisure.shows'],
  ])('%s는 %s로 분류한다', (merchant, code) => {
    expect(category(merchant)).toEqual({ id: 'id:' + code, source: 'rule' })
  })

  it.each(['네이버페이', '쿠팡', '가상스타벅스', '스타벅스상품권', '파리바게뜨 앞 식당', 'KFCASH',
    '스타벅스 가상점 주차권', '파리바게뜨 스타벅스점', '스타벅스 약국점', '디즈니', '넷플릭스몰점',
    '스타벅스 가상점 주차장', '파리바게뜨 가상점 약국', '맥도날드 상품권 판매점'])(
    '다른 상호나 모호한 거래 %s는 보류한다', (merchant) => expect(category(merchant)).toBeNull(),
  )

  it('거래처 기억을 우선하고 미등록 카테고리로 소비를 만들지 않는다', () => {
    expect(category('파리바게뜨', [remembered('파리바게뜨', 'food.cafe')])).toEqual({ id: 'id:food.cafe', source: 'memory' })
    expect(classify(card('파리바게뜨'), [], []).category).toBeNull()
    expect(classify(bank('스타벅스'), [], []).kind).toBeNull()
  })

  it('새 거래의 제안만 만들고 분류할 수 없는 결제는 제외한다', () => {
    const rows = ['파리바게뜨 가상점', '쿠팡'].map((merchant, i) => ({ ...card(merchant), rowNo: i + 1 }))
    expect(suggestImport([{ batchId: 'b', instrumentId: 'card', rows }], { digest: 'd', rules: [] }, CATEGORIES).rows)
      .toEqual([{ batchId: 'b', rowNo: 1, categoryId: 'id:food.bakery', categorySource: 'rule' }])
  })
})

describe('상호로 은행 출금 유형 판단', () => {
  it.each([
    ['파리바게트', 'food.bakery'], ['파리바게뜨 가상점', 'food.bakery'], ['이마트', 'food.grocery'],
    ['(주)이마트 가상점', 'food.grocery'], ['이마트24', 'shopping'], ['가상마트', 'food.grocery'],
    ['가상식당', 'food.restaurant'], ['스타벅스', 'food.cafe'], ['카카오페이 - 파리바게트', 'food.bakery'],
    ['KT 통신요금', 'telecom'], ['삼성생명 보험료', 'finance.insurance'],
  ])('%s 이름만 있어도 카드와 은행의 소비 분류가 같다', (name, code) => {
    const expected = { id: 'id:' + code, source: 'rule' }
    expect(classify(card(name), [], CATEGORIES)).toEqual({ category: expected, kind: null })
    expect(classify(bank(name), [], CATEGORIES)).toEqual({ category: expected, kind: 'purchase' })
  })

  it.each(['', '가상인', '적금', '카카오페이', '중고거래',
    '카카오T택시_가승인', '카카오 T 택시_가승', '이마트 환불', '파리바게트 취소', '이마트 이체', '이마트 대금정산',
    '이마트 가승인', '이마트 카드대금', '이마트 상품권', '송금 가상식당', '가상카페 충전',
  ])('용도가 불분명한 %s 출금은 보류한다', name => {
    expect(classify(bank(name), [], CATEGORIES).kind).toBeNull()
  })

  it.each(['DB손', 'db 손보', '디비손해보험(주)', 'DB손해보험 자동이체', 'DB손 1234',
    '삼성생명', '삼성생명보험(주) (펌뱅킹 출금)', '삼성생명보험 자동이체출금_펌뱅킹', '삼성생명 납부',
    'ＤＢ손보', 'DB손해보험료', 'DB손해보험_펌뱅킹이체', '삼성생명보험(주) 정기_펌뱅킹이체',
  ])('보험사 출금 %s는 보험 소비다', name => {
    expect(classify(bank(name), [], CATEGORIES)).toEqual({ category: { id: 'id:finance.insurance', source: 'rule' }, kind: 'purchase' })
  })

  it.each(['중고거래_네이버', '중고 거래 (네이버페이)', '중고거래-카카오페이 결제', '중고거래 구매', '중고거래 결제',
    '중고거래_토스 결제', '중고거래 토스 구매', '중고거래 (TOSS) 간편결제'])(
    '구매 또는 결제 경로가 있는 %s는 쇼핑이고 은행 출금도 소비다', name => {
      const shopping = { id: 'id:shopping', source: 'rule' }
      expect(classify(bank(name), [], CATEGORIES)).toEqual({ category: shopping, kind: 'purchase' })
      expect(classify(card(name), [], CATEGORIES)).toEqual({ category: shopping, kind: null })
    },
  )

  it.each(['하나머니 결제', '하나머니_간편결제', '네이버페이 결제', '카카오페이-결제', '토스페이 결제'])(
    '실제 결제 %s에 구매처가 없으면 미분류 소비로 남긴다', name => {
      expect(classify(bank(name), [], CATEGORIES)).toEqual({ category: null, kind: 'purchase' })
      expect(classify(card(name), [], CATEGORIES)).toEqual({ category: null, kind: null })
    },
  )

  it.each(['DB손 대출', 'DB손보 상환', 'DB손해보험 해지', '삼성생명 환급', '삼성생명보험 해지_펌뱅킹',
    '삼성생명보험 보험료취소_펌뱅킹', '삼성생명보험 수수료', '중고거래_네이버 취소', '중고거래 환불',
    '중고거래_네이버페이 수수료', '중고거래 정산', '중고거래_가상', '하나머니', '하나머니 결제취소',
    '하나머니 자동충전', '하나머니 송금', '하나머니 결제충전', '하나머니 결제대금', '하나머니 결제대행', '중고거래_토스', '중고거래_토스 송금',
    '현대카드론', '현대카드 해지', '현대카드 결제', '현대카드 환불', '삼성카드',
  ])('다른 용도이거나 불명확한 %s는 카테고리와 유형을 추측하지 않는다', name => {
    expect(classify(bank(name), [], CATEGORIES)).toEqual({ category: null, kind: null })
  })

  it.each([
    ['삼성생명보험 가상_펌뱅킹', 'finance.insurance'], ['네이버페이 - 중고거래', 'shopping'], ['중고거래', 'shopping'],
  ])('납부나 결제로 확인할 수 없는 %s는 카테고리만 제안한다', (name, code) => {
    expect(classify(bank(name), [], CATEGORIES)).toEqual({ category: { id: 'id:' + code, source: 'rule' }, kind: null })
  })

  it.each(['중고거래_토스', '하나머니 결제 - 가상마을', '삼성생명보험 보험료인출_펌뱅킹', '삼성생명 이체', '현대카드 가상몰', '하나머니 결제수단'])(
    '송금일 수 있거나 구매처를 모르는 %s는 보류한다', name => {
      expect(classify(bank(name), [], CATEGORIES)).toEqual({ category: null, kind: null })
    },
  )

  it('체크카드와 결제 수단 뒤에 확인된 구매처는 계속 소비다', () => {
    for (const name of ['체크카드 가상식당', '하나머니 - 가상식당', '네이버페이 결제 - 가상식당']) {
      expect(classify(bank(name), [], CATEGORIES)).toEqual({ category: { id: 'id:food.restaurant', source: 'rule' }, kind: 'purchase' })
    }
  })

  it('간편결제 뒤의 구매처를 식별해도 충전이나 송금은 소비로 정하지 않는다', () => {
    expect(classify(bank('하나머니 결제 - 이마트'), [], CATEGORIES)).toEqual({
      category: { id: 'id:food.grocery', source: 'rule' }, kind: 'purchase',
    })
    for (const name of ['하나머니 충전 - 가상식당', '하나머니 송금 - 가상식당', '현대카드 - 가상식당']) {
      expect(classify(bank(name), [], CATEGORIES).kind).toBeNull()
    }
  })

  it.each(['네이버페이 결제대행 - 가상식당', '결제대행 가상식당', '결제대행 - 가상약국', '하나머니 결제대행 - 이마트'])(
    '결제대행 %s는 구매처가 보여도 소비로 정하지 않는다', name => {
      expect(classify(bank(name), [], CATEGORIES).kind).toBeNull()
      expect(classify(bank(name), [remembered(merchantKey(name)!, 'food')], CATEGORIES).kind).toBeNull()
    },
  )

  it('현대카드 단독은 은행에서만 카드대금이며 개인 기억을 우선한다', () => {
    const rules = [kindRule('현대카드', 'own_transfer'), remembered('하나머니 결제', 'food')]
    expect(classify(bank('현대카드'), rules, CATEGORIES).kind).toBe('own_transfer')
    expect(classify(bank(' 현대카드 ', 'other'), rules, CATEGORIES)).toEqual({ category: null, kind: 'card_payment' })
    expect(classify(card('현대카드'), rules, CATEGORIES).kind).toBeNull()
    expect(classify(bank('하나머니 결제'), rules, CATEGORIES)).toEqual({ category: { id: 'id:food', source: 'memory' }, kind: 'purchase' })
  })

  it('상호와 기억의 출처를 구분하며 개인별 유형을 먼저 적용한다', () => {
    const rows = ['이마트', '파리바게트', '현대카드 이용대금', '카드대금'].map((name, i) => ({ ...bank(name), rowNo: i + 1 }))
    const rules = [remembered('이마트', 'food'), kindRule('파리바게트', 'own_transfer')]
    expect(suggestImport([{ batchId: 'a', instrumentId: 'bank', rows }], { digest: 'd', rules }, CATEGORIES).rows).toMatchObject([
      { kind: 'purchase', kindSource: 'rule', categoryId: 'id:food', categorySource: 'memory' },
      { kind: 'own_transfer', kindSource: 'memory', categorySource: 'rule' },
      { kind: 'card_payment', kindSource: 'rule' }, { kind: 'card_payment', kindSource: 'rule' },
    ])
  })
})

describe('이체 유형', () => {
  const kind = (row: ClassificationRow, rules: MerchantRule[]) => classify(row, rules, CATEGORIES).kind

  it('거래처와 금융수단이 모두 같은 용도 미확인 은행 출금에만 적용한다', () => {
    const rules = [kindRule('적금', 'own_transfer')]
    expect(kind(bank(' 적금 '), rules)).toBe('own_transfer')
    expect(kind(bank('적금', 'other-bank'), rules)).toBeNull()
    expect(kind(bank('적금 2'), rules)).toBeNull()
    expect(kind({ ...bank('적금'), kind: 'purchase' }, rules)).toBeNull()
    expect(kind({ ...bank('적금'), bankOutflow: false }, rules)).toBeNull()
  })

  it('카테고리 기억만으로 소비를 확정하지 않는다', () => {
    expect(classify(bank('가상약국'), [], CATEGORIES)).toEqual({ category: { id: 'id:health.pharmacy', source: 'rule' }, kind: 'purchase' })
    expect(kind(bank('가상 이체'), [remembered('가상 이체', 'food')])).toBeNull()
  })
})

it('작업의 행마다 제안을 만들고 제안이 없는 행은 뺀다', () => {
  const batches = [
    { batchId: 'b1', instrumentId: 'bank', rows: [
      { rowNo: 1, merchant: '적금', kind: 'unresolved' as const, bankOutflow: true },
      { rowNo: 2, merchant: '가상상점', kind: 'unresolved' as const, bankOutflow: true },
    ] },
    { batchId: 'b2', instrumentId: 'card', rows: [{ rowNo: 1, merchant: '가상약국', kind: 'purchase' as const, bankOutflow: false }] },
  ]
  expect(suggestImport(batches, { digest: 'd', rules: [kindRule('적금', 'own_transfer')] }, CATEGORIES)).toEqual({
    rulesDigest: 'd',
    rows: [
      { batchId: 'b1', rowNo: 1, kind: 'own_transfer', kindSource: 'memory' },
      { batchId: 'b2', rowNo: 1, categoryId: 'id:health.pharmacy', categorySource: 'rule' },
    ],
  })
})
