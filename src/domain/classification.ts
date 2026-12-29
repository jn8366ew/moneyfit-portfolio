// 자동 분류의 판단(A2). 직접 지정은 여기 오지 않는다. 순서는 본인의 거래처 기억 → 기본 규칙 → 미분류다.
// 거래처 키의 규칙은 DB의 private.merchant_key와 같아야 한다. 한쪽을 바꾸면 다른 쪽도 바꾼다(tests/api/merchant-memory.test.ts가 견준다).

export type SpendingKind = 'purchase' | 'own_transfer' | 'card_payment'

/** 사용자가 명시해 기억시킨 값. merchant는 merchantKey의 결과다. 유형은 금융수단까지 같아야 맞는다. */
export type MerchantRule =
  | { field: 'category'; merchant: string; categoryId: string }
  | { field: 'kind'; merchant: string; instrumentId: string; kind: SpendingKind }

/** 서버가 한 번에 읽은 기억 전체. digest는 그 내용의 지문이다. */
export type MerchantMemory<Rule extends MerchantRule = MerchantRule> = { digest: string; rules: readonly Rule[] }

export type ClassificationRow = {
  merchant: string
  /** 원본 유형 */
  kind: 'purchase' | 'refund' | 'own_transfer' | 'card_payment' | 'unresolved'
  bankOutflow: boolean
  instrumentId: string
}
type CategoryCode = { id: string; code: string | null; parent_id: string | null }

// JS의 \s와 U+0085. DB가 같은 목록을 쓰도록 그대로 적는다.
const SPACES = /[\t\n\v\f\r \u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]+/g

/** 결제 수단의 이름일 뿐 거래처를 알 수 없는 적요. 공백과 법인 표시를 뺀 전체가 같을 때만 본다. */
const PAYMENT_NAMES = new Set([
  '네이버페이', 'naverpay', '카카오페이', 'kakaopay', '토스', 'toss', '토스페이', 'tosspay', '페이코', 'payco', '삼성페이', 'samsungpay',
  '애플페이', 'applepay', '구글페이', 'googlepay', '제로페이', 'zeropay', '쿠팡페이', 'coupangpay', 'ssg페이', 'ssgpay', '엘페이', 'l페이', 'lpay',
  '스마일페이', 'smilepay', '간편결제',
])

const COMPANY = /\(주\)|㈜|주식회사/g

/**
 * 거래처 비교 키. 유니코드 NFC, 앞뒤·연속 공백, 영문 대소문자만 맞춘다. 지점명과 번호는 추측해 떼지 않는다.
 * 빈 적요와 간편결제명뿐인 적요는 거래처를 알 수 없어 null이다. 자동으로 분류하지도 기억하지도 않는다.
 */
export function merchantKey(merchant: string): string | null {
  const key = merchant.normalize('NFC').replace(SPACES, ' ').replace(/^ | $/g, '').replace(/[A-Z]/g, (letter) => letter.toLowerCase())
  const name = key.replaceAll(' ', '').replace(COMPANY, '')
  return name === '' || PAYMENT_NAMES.has(name) ? null : key
}

/** 기타는 사용자가 직접 지정할 때만 쓴다. */
export const isOtherCategory = (code: string | null) => code === 'other' || (code?.startsWith('other.') ?? false)

// 편의점은 구매 품목을 알 수 없어 매장 업종을 기준으로 제안한다.
const CONVENIENCE: readonly string[] = ['gs25', '지에스25', '씨유', 'cu', '이마트24', '세븐일레븐', '7eleven', '미니스톱', '스토리웨이']

// 간편결제사 이름만으로는 분류하지 않는다. 지정된 종합 쇼핑몰은 쇼핑 대분류까지만 제안한다.
// 브랜드 표기 정리는 공통 규칙에서만 사용한다. 개인 기억에는 지점까지 포함한 원래 키를 쓴다.
const BRANDS = [
  ['food.bakery', [
    '파리바게뜨', '파리바게트', 'parisbaguette', '뚜레쥬르', '뚜레주르', 'touslesjours',
    '던킨', '던킨도너츠', '던킨도넛', '크리스피크림도넛', '크리스피크림도넛츠', '파리크라상', '성심당',
  ]],
  ['food.cafe', [
    '스타벅스', '스타벅스코리아', 'starbucks', '이디야', '이디야커피', 'ediya',
    '메가커피', '메가mgc', '메가mgc커피', '메가mgccoffee', '메가엠지씨', '메가엠지씨커피', 'megamgc',
    'theventi', '더벤티theventi',
    '투썸플레이스', '컴포즈커피', '빽다방', '할리스커피', '커피빈', '폴바셋',
    '에스씨케이컴퍼니', 'sck컴퍼니', 'megamgccoffee', 'ediyacoffee', 'composecoffee', '더벤티', '매머드익스프레스',
    '파스쿠찌', 'pascucci', '공차', '공차코리아', '텐퍼센트커피', '텐퍼센트스페셜티커피', '블루샥',
    '봄봄커피', '카페봄봄', '하삼동커피', '카페051', '커피에반하다', '더리터', '할리스', '탐앤탐스',
    '커피베이', '엔제리너스', '커피빈코리아', '블루보틀', '감성커피', '커피사피엔스', '매머드커피',
  ]],
  ['food.restaurant', [
    '맥도날드', '한국맥도날드', 'mcdonalds', '버거킹', 'burgerking', '롯데리아', 'kfc',
    'kfckorea', 'kfc코리아', '케이에프씨', '케이에프씨코리아', '본죽&비빔밥카', '본죽앤비빔밥카',
    '맘스터치', '서브웨이', '써브웨이', '교촌치킨', 'bhc치킨', '굽네치킨', '도미노피자', '피자헛',
    '비비큐치킨', 'bbq치킨', '본죽', '한솥도시락', '김밥천국', '역전우동0410',
    '파파이스', 'popeyes', '노브랜드버거', '프랭크버거', '이삭토스트', '에그드랍', '홍콩반점0410',
    '본죽&비빔밥', '본죽앤비빔밥', '본죽&비빔밥카페', '본죽&비빔밥cafe', '본도시락', '신전떡볶이', '동대문엽기떡볶이', '두끼떡볶이',
    '한솥', '김가네', '고봉민김밥인', '명륜진사갈비', '새마을식당', '백종원의원조쌈밥집',
    '샐러디', '피자스쿨', '피자알볼로', '푸라닭', '푸라닭치킨', '60계치킨', '처갓집양념치킨',
    '노랑통닭', '네네치킨', '멕시카나치킨', '아웃백스테이크하우스', '애슐리퀸즈', '참이맛뼈다귀',
  ]],
  ['food.snack', ['배스킨라빈스', '베스킨라빈스', '배스킨라빈스31', '베스킨라빈스31', 'baskinrobbins']],
  ['food.grocery', [
    '이마트', '이마트에브리데이', '홈플러스', '홈플러스익스프레스', '롯데마트', '롯데슈퍼', '농협하나로마트',
    '하나로마트', '코스트코', '코스트코코리아', '트레이더스홀세일클럽', '이마트트레이더스',
    'gs더프레시', '지에스더프레시', 'gs수퍼마켓', '지에스수퍼마켓', '킴스클럽', '메가마트', '식자재마트',
  ]],
  ['shopping', CONVENIENCE],
  ['shopping', [
    '다이소', '아성다이소', 'daiso', '유니클로', 'uniqlo', '무신사스탠다드', '스파오', '탑텐',
    '무인양품', '이케아', '이케아코리아', '롯데백화점', '신세계백화점', '현대백화점', '롯데하이마트',
    '하이마트', 'abc마트', '에이비씨마트', 'abc마트코리아',
  ]],
  ['shopping', ['뉴코아', '뉴코아아울렛', '뉴코아아웃렛', '롯데아울렛', '롯데아웃렛']],
  ['shopping', ['g마켓', '지마켓', 'gmarket', '옥션', '쇼핑몰', '애플스토어', 'applestore']],
  ['education.courses', ['인프런', 'inflearn', 'udemy', 'udemy.com', 'udemy,inc.', 'udemyinc', '유데미']],
  ['transport.transit', ['티머니버스', '티머니지하철', '티머니시내버스', '티머니마을버스']],
  ['education.books', ['교보문고', '영풍문고', '알라딘중고서점']],
  ['food.delivery', ['배달의민족', '요기요', '쿠팡이츠', '우아한형제들']],
  ['subscription.ott', ['넷플릭스', 'netflix', 'netflix.com', '디즈니+', '디즈니플러스', 'disney+', 'disneyplus', '티빙', '왓챠', '웨이브', 'wavve', '라프텔']],
  ['shopping.beauty', ['올리브영', '씨제이올리브영', 'cj올리브영', 'oliveyoung']],
  ['leisure.shows', ['cgv', 'cjcgv', '씨제이씨지브이', '메가박스', '롯데시네마']],
] as const

const BRAND_CODES = new Map<string, string>(BRANDS.flatMap(([code, names]) => names.map((name) => [name, code] as const)))
const BRAND_NAMES = [...BRAND_CODES.keys()].sort((a, b) => b.length - a.length)
// 카드사가 지점명을 잘라도 긴 외식·마트 브랜드는 인식한다. 짧은 상호는 명시한 경우에만 허용한다.
const SHORT_BRANCH_BRANDS = new Set(['본죽', 'gs25', '지에스25', '세븐일레븐', '다이소', '아성다이소', '뉴코아'])
const STORE_CATEGORIES = new Set(['food.bakery', 'food.cafe', 'food.restaurant', 'food.grocery', 'food.snack'])

// 아래 세 표현은 전체가 맞을 때만 소비의 근거다. DB의 private.rule_kind_allowed와 같아야 한다. 한쪽을 바꾸면 다른 쪽도 바꾼다.
// 하나머니는 기억할 수 있는 거래처라서 PAYMENT_NAMES에 넣지 않는다. 토스는 송금에도 쓰여 결제라고 적힌 경우에만 본다.
const PAY = [...PAYMENT_NAMES].filter((name) => !['토스', 'toss', '간편결제'].includes(name)).concat('하나머니').join('|')
const PAID = new RegExp(`^(?:${PAY}|토스|toss)(?:간편)?결제$`)
const USED_GOODS = new RegExp(`^중고거래(?:(?:네이버|${PAY})(?:구매|(?:간편)?결제)?|(?:토스|toss)?(?:구매|(?:간편)?결제))$`)
const INSURER = /^(?:(?:db|디비)손(?:보|해보험)?|삼성생명(?:보험)?)(?:(?:보험)?료)?(?:자동이체|자동납부|정기납입|정기납|정기|납입|납부)?(?:출금)?(?:펌뱅킹(?:이체|출금)?)?\d*$/

const compact = (text: string) => text.normalize('NFKC').toLowerCase().replace(COMPANY, '').replace(/[\s()[\]_'’-]/g, '')

// 간편결제사와 상호가 구분되어 있을 때만 앞부분을 뺀다. 기억 키와 원본은 바꾸지 않는다.
function merchantPart(key: string) {
  const normalized = key.normalize('NFKC').toLowerCase()
  const split = normalized.match(/^([^-:]+)[-:]\s*(.+)$/)
  const payer = compact(split?.[1] ?? '')
  const merchant = split && (PAYMENT_NAMES.has(payer) || payer === '하나머니' || PAID.test(payer)) ? split[2] : normalized
  // 분리 기호가 있을 때만 대행사 표시를 걷어 낸다. 사용자가 기억한 키와 원장은 바꾸지 않는다.
  return merchant.replace(/^(?:kcp|(?:kg)?이니시스)\s*[-_:]\s*/, '')
    .replace(/\s*[-_:]\s*(?:kcp|(?:kg)?이니시(?:스)?|펌뱅킹)$/, '')
}

function otherService(text: string) {
  return /취소|환불|기프티콘|택배|통상|결제대행|회사|공장|몰$|미용실|안경점|사진관/.test(text) ||
    /매점|편의점|상품권|충전|주차|병원|기프트|선불|매장|할인권|교환권|선물|수수료/.test(text) ||
    /푸드코트|영화관|카페|레스토랑|물류|배송|정비|세차|세탁|문화센터/.test(text)
}

// 은행 적요가 상호 중간에서 잘리거나 결제 코드가 붙어도 브랜드를 확인할 수 있는 형식.
function bankCode(text: string, name: string): string | null {
  if (/^\d{1,6}국민건강$/.test(name)) return 'finance.insurance'
  if (/^카카오t택시가승인?$/.test(name)) return 'transport.taxi'
  // 상호 뒤에 결제 경로나 짧은 번호가 붙어도 기본 업종을 제안한다.
  if (!otherService(name) && !/구독|정기|회원|마트/.test(name) && !KEYWORDS.some(([word]) => name.includes(word))) {
    if (/^(?:\(주\)|주식회사)?우아한형제들\s*[_-][가-힣]{1,8}$/.test(text)) return 'food.delivery'
    if (/^쇼핑몰\d{1,8}$/.test(name) || /^애플스토어\s*[_-][가-힣]{1,8}$/.test(text)) return 'shopping'
  }
  if (/^\d{1,8}\s*[-_]\s*udemy/.test(text) && /^\d+udemy(?:c|co|com|i|in|inc|u|us)?$/.test(name.replace(/[.,]/g, ''))) return 'education.courses'
  if (/^본죽(?:[&+·ㆍ/]|n|and|앤)?비빔밥카페?$/.test(name)) return 'food.restaurant'
  if (/^티머니(?:개인|법인)?택시\d*$/.test(name)) return 'transport.taxi'
  if (/^철도승차권[가-힣0-9]{0,6}$/.test(name) && !/취소|환불|수수료/.test(name)) return 'transport.transit'
  if (/^알라딘커뮤니(?:케이션)?$/.test(name)) return 'education.books'
  const english = text.replace(/\s/g, '').match(/^더벤티\((the[a-z]*)$/)?.[1]
  if (english && 'theventi'.startsWith(english)) return 'food.cafe'
  if (otherService(name)) return null
  if (/^스타벅스[가-힣]{0,6}이마트(?:점)?$/.test(name)) return 'food.cafe'
  if (KEYWORDS.some(([word, code]) => code !== 'food.cafe' && name.includes(word))) return null
  if (/^(?:컴포즈커피|메가mgc)\([^()]{0,10}\)_[a-z]{1,8}\d*$/.test(text)) return 'food.cafe'
  if (/^[가-힣]{1,6}\(컴포즈커피[가-힣 ]{0,6}$/.test(text)) return 'food.cafe'
  if (/^[가-힣]{1,6}\(알라딘\)(?:_[a-z]{1,8})?$/.test(text)) return 'education.books'
  return null
}

function ruleCode(key: string, bankOutflow: boolean): string | null {
  const normalized = merchantPart(key)
  const name = normalized.replace(COMPANY, '').replace(/\(유\)|유한회사|[\s()\[\]_'’-]/g, '')
  if (name === '중고거래' || USED_GOODS.test(name) || /^카카오(?:톡|페이)?기프티콘$/.test(name)) return 'shopping'
  if (/^netflix\.?com(?:넷플릭스서비시스코리아(?:유한(?:회사)?)?)?$/.test(name)) return 'subscription.ott'
  // 보험사 이름과 통상적인 납부 표기만 허용한다. 대출 등 다른 업무는 포함하지 않는다.
  if (INSURER.test(name)) return 'finance.insurance'
  if (bankOutflow && name.startsWith('삼성생명보험') && key.includes('펌뱅킹')) {
    const transfer = key.normalize('NFKC').replace(COMPANY, '').replace(/[\s()_-]/g, '')
    if (/취소|환불|인출|이자|대출|약관|계약|환급|저축|카드|신용|상환|담보|증권|대금|수수료|배당|지급|해지|연금/.test(transfer)) return null
    return /^삼성생명보험[가-힣]{0,6}펌뱅킹[가-힣]{0,3}$/.test(transfer) ? 'finance.insurance' : null
  }
  if (name.startsWith('우정사업본부')) {
    if (/^우정사업본부(?:우체국)?보험료?(?:자동이체|자동납부)?\d*$/.test(name)) return 'finance.insurance'
    return name === '우정사업본부수수료' ? 'finance.fees' : null
  }
  if (/^(?:kt|케이티|skt|sk텔레콤|lgu\+|lg유플러스)통신요금(?:자동납부|자동이체)?$/.test(name)) return 'telecom'
  if (name.startsWith('이마트몰')) return null
  const exact = BRAND_CODES.get(name)
  if (exact) return exact
  if (bankOutflow) {
    const bank = bankCode(normalized, name)
    if (bank) return bank
    if (normalized.includes('(알라딘)') || normalized.startsWith('알라딘_')) return null
  }
  const brand = BRAND_NAMES.find((alias) => name.startsWith(alias))
  if (!brand) {
    if (name.includes('마트') && !name.includes('스마트')) return martCode(name)
    return keywordCode(normalized)
  }

  // 온라인 서비스와 교통 결제는 전체가 일치해야 한다. 지점명과 다른 업종이 섞이면 보류한다.
  const code = BRAND_CODES.get(brand)
  if (!code || ['subscription.ott', 'food.delivery', 'education.courses', 'transport.transit'].includes(code)) return null
  const branch = name.slice(brand.length).replace(/d\/t$/, 'dt')
  if (otherService(branch)) return null
  if (KEYWORDS.some(([word]) => branch.includes(word)) || BRAND_NAMES.some((alias) => branch.includes(alias))) return null
  const clipped = SHORT_BRANCH_BRANDS.has(brand) || (STORE_CATEGORIES.has(code) && brand.length >= 3) || /아울렛|아웃렛/.test(brand)
  if (clipped && /^[가-힣][가-힣0-9]{0,14}(?:dt)?$/.test(branch)) return code
  if (CONVENIENCE.includes(brand)) return /^[가-힣][가-힣0-9]{0,14}점$/.test(branch) ? code : null
  if (/^[가-힣a-z0-9]{1,15}점$/.test(branch)) return code
  return null
}

/** 일반 마트와 지점 표기만 허용한다. 전자제품 등 전문점과 다른 업종은 추측하지 않는다. */
function martCode(name: string): string | null {
  if (!/마트(?:[가-힣0-9]{1,12}점|[가-힣]{1,6}\d{1,3}[가-힣]{0,3})?$/.test(name) || otherService(name)) return null
  if (/테크노|전자|가구|공구|타이어|자동차|펫|완구|문구|신발|의류|하이마트/.test(name)) return null
  if (KEYWORDS.some(([word, code]) => {
    const index = name.indexOf(word)
    if (code === 'food.grocery' || index < 0) return false
    return word !== '택시' || !MAYBE_CITY.test(name.slice(0, index + word.length))
  })) return null
  return 'food.grocery'
}

const KEYWORDS = [
  ['약국', 'health.pharmacy'], ['주유소', 'transport.fuel'], ['택시', 'transport.taxi'], ['주차장', 'transport.parking'],
  ['식당', 'food.restaurant'], ['베이커리', 'food.bakery'], ['커피전문점', 'food.cafe'], ['슈퍼마켓', 'food.grocery'],
  ['떡볶이', 'food.restaurant'], ['철판구이', 'food.restaurant'], ['철판', 'food.restaurant'],
  ['정육점', 'food.grocery'],
  ...['분식', '분식집', '만두', '스테이크', '국밥', '김밥', '돈까스', '돈가스', '칼국수', '냉면', '중화요리', '중국집', '횟집',
    '삼겹살', '갈비집', '치킨', '통닭', '피자', '해장국', '감자탕', '설렁탕', '곰탕', '삼계탕',
    '쌀국수', '마라탕', '순대국', '초밥', '샤브샤브', '부대찌개', '닭갈비', '족발', '보쌈',
  ].map(word => [word, 'food.restaurant'] as const),
  ['커피', 'food.cafe'], ['카페', 'food.cafe'], ['커피숍', 'food.cafe'],
  ['빵집', 'food.bakery'], ['제과점', 'food.bakery'], ['제과제빵', 'food.bakery'],
  ['청과물', 'food.grocery'], ['과일가게', 'food.grocery'], ['식자재마트', 'food.grocery'],
  ['지하철', 'transport.transit'], ['고속버스', 'transport.transit'], ['시외버스', 'transport.transit'],
  ['시내버스', 'transport.transit'], ['마을버스', 'transport.transit'],
  // '서점'만으로는 강서점 같은 지점명과 구분할 수 없다.
  ['독립서점', 'education.books'], ['중고서점', 'education.books'], ['학원', 'education.academy'],
  ['치과의원', 'health.clinic'], ['한의원', 'health.clinic'], ['내과의원', 'health.clinic'],
  ['피부과의원', 'health.clinic'], ['안과의원', 'health.clinic'],
  ...['정형외과', '이비인후과', '가정의학과', '재활의학과', '소아청소년과', '산부인과', '신경외과',
  ].flatMap(word => [[word, 'health.clinic'], [word + '의원', 'health.clinic']] as const),
] as const

/** 업종 뒤에 붙어도 뜻이 바뀌지 않는 번호와 지점 표시. ‘매점’처럼 다른 업종일 수 있는 이름은 넣지 않는다. */
const BRANCH = /^(?:\d+(?:호점?)?|본점|지점|직영점)$/
/** ‘○○시’가 ‘택시’로 끝난 것일 수 있다. 앞이 한 글자면(도 이름이 붙어도) 시 이름과 구별할 수 없다. ‘콜택시’는 뜻이 분명하다. */
const MAYBE_CITY = /(?:^|도|경기|강원|충[남북]|전[남북]|경[남북])(?!콜)[가-힣]택시$/

/**
 * 기본 규칙. 우리말은 뒤에 오는 낱말이 업종을 정하므로, 번호와 지점 표시를 뺀 마지막 낱말이 일반 명사로 끝날 때만 분류한다.
 * 다른 낱말에 걸친 글자(평택시청, 광주유소년)나 다른 업종을 꾸미는 말(약국앞식당)은 근거가 아니다.
 * 교통 세부 항목이 겹치면 대분류만 정한다. 다른 업종이 섞여 있으면 null이다.
 */
function keywordCode(key: string): string | null {
  if (/대학원|과학원|병원|상품권/.test(key)) return null
  if (key.includes('카페') && /스터디|키즈|만화|게임|보드|애견|동물|고양이|강아지|반려|방탈출|pc|피시|세탁|빨래방|인터넷|룸카페/.test(key)) return null
  if (key.includes('철판') && /철강|제철|금속|산업|자재|공업|기계|제조|가공/.test(key)) return null
  const words = key.replace(COMPANY, ' ').split(/[^\p{L}\p{N}]+/u).filter((word) => word !== '' && !BRANCH.test(word))
  // 상호 앞의 분명한 업종과 짧은 지점명. 다른 업종이나 별도 서비스가 함께 있으면 보류한다.
  const compact = words.join('')
  const industry = compact.match(/^(카페|분식|스테이크)[가-힣]{1,7}$/)?.[1]
    ?? compact.match(/^[가-힣]{1,7}(삼계탕|식자재)[가-힣]{1,5}$/)?.[1]
  if (industry) {
    const rest = compact.replace(industry, '')
    if (otherService(rest) || /회계|세무|장비|설비|제조/.test(rest) || KEYWORDS.some(([word]) => rest.includes(word))) return null
    if (industry === '카페') return 'food.cafe'
    return industry === '식자재' ? 'food.grocery' : 'food.restaurant'
  }
  // 한우는 식당 이름에도 쓰인다. 상호 끝의 한우·한우마을만 정육점으로 본다.
  if (/한우(?: ?마을)?$/.test(words.join(' '))) {
    if (KEYWORDS.some(([noun, code]) => code !== 'food.grocery' && key.includes(noun)) || key.includes('서점')) return null
    return 'food.grocery'
  }
  const codesOf = (word: string) => KEYWORDS.flatMap(([noun, code]) => (word.endsWith(noun) && !MAYBE_CITY.test(word) ? [code] : []))
  if (codesOf(words.at(-1) ?? '').length === 0) return null
  const matches = new Set(KEYWORDS.flatMap(([noun, code]) => (key.includes(noun) ? [code] : [])))
  if (key.includes('서점') && !matches.has('education.books')) return null
  if (matches.size > 1 && ![...matches].every(code => code.startsWith('transport.'))) return null
  const codes = new Set(words.flatMap(codesOf))
  return codes.size === 1 ? [...codes][0] : 'transport'
}

export type Classification = { category: { id: string; source: 'memory' | 'rule' } | null; kind: SpendingKind | null }

// 카테고리 기억만으로는 소비를 판단하지 않는다. 결제가 명시됐거나 상호 자체가 구매처로 인식돼야 한다.
// 여기서 정한 유형을 DB가 거절하면 가져오기 전체가 실패한다. private.rule_kind_allowed와 함께 바꾼다.
function bankKind(key: string, code: string | null): SpendingKind | null {
  const name = compact(key)
  if (/^(?:현대카드|(?:현대)?카드(?:이용|결제)?대금(?:납부|출금|자동이체)?)$/.test(name)) return 'card_payment'
  // 구매처를 모르는 결제는 미분류 소비로 남긴다.
  if (PAID.test(name)) return 'purchase'
  // 카드 이용분은 카드 자료에서 센다. 은행에서 한 번 더 세지 않는다.
  if (!code || name.startsWith('현대카드')) return null
  if (INSURER.test(name) || USED_GOODS.test(name)) return 'purchase'
  if (/취소|환불|환급|가승|선승인|승인대기|상품권|기프티콘|선불|충전|대출|상환|정산|송금|입금|대금|중고거래|카드값|수수료|인출|결제대행/.test(name)) return null
  if (code === 'finance.insurance') return /보험료|납부|납입|정기납|^\d{1,6}국민건강$/.test(name) ? 'purchase' : null
  if (code === 'telecom') return 'purchase'
  return name.includes('이체') ? null : 'purchase'
}

export function classify(row: ClassificationRow, rules: readonly MerchantRule[], categories: readonly CategoryCode[]): Classification {
  const { category, kind } = classifier(rules, categories)(row)
  return { category, kind }
}

export function classifier(rules: readonly MerchantRule[], categories: readonly CategoryCode[]) {
  const allowed = new Set(categories.filter(({ code }) => !isOtherCategory(code)).map(({ id }) => id))
  const idByCode = new Map(categories.map(({ id, code }) => [code, id]))
  const categoryOf = new Map(rules.flatMap((rule) => (rule.field === 'category' ? [[rule.merchant, rule.categoryId]] : [])))
  const kindKey = (instrumentId: string, merchant: string) => `${instrumentId}/${merchant}`
  const kindOf = new Map(rules.flatMap((rule) => (rule.field === 'kind' ? [[kindKey(rule.instrumentId, rule.merchant), rule.kind]] : [])))
  return ({ merchant, kind, bankOutflow, instrumentId }: ClassificationRow): Classification & { kindSource?: 'rule' | 'memory' } => {
    const key = merchantKey(merchant)
    if (key === null) return { category: null, kind: null }
    const remembered = categoryOf.get(key)
    const code = ruleCode(key, bankOutflow)
    const id = remembered ?? idByCode.get(code)
    const category: Classification['category'] = id && allowed.has(id) ? { id, source: remembered ? 'memory' : 'rule' } : null
    if (!bankOutflow || kind !== 'unresolved') return { category, kind: null }
    const savedKind = kindOf.get(kindKey(instrumentId, key))
    if (savedKind) return { category, kind: savedKind, kindSource: 'memory' }
    const inferred = bankKind(key, category ? code : null)
    return inferred ? { category, kind: inferred, kindSource: 'rule' } : { category, kind: null }
  }
}

/** 가져올 행에 적용할 값. 새 거래와 되찾은 거래에 적용할지는 DB가 정한다. */
export type RowSuggestion = {
  batchId: string
  rowNo: number
  categoryId?: string
  categorySource?: 'memory' | 'rule'
  kind?: SpendingKind
  kindSource?: 'memory' | 'rule'
}
export type ImportSuggestions = { rulesDigest: string; rows: RowSuggestion[] }

type ImportFile = { batchId: string; instrumentId: string; rows: readonly (Omit<ClassificationRow, 'instrumentId'> & { rowNo: number })[] }

export function suggestImport(files: readonly ImportFile[], { digest, rules }: MerchantMemory, categories: readonly CategoryCode[]): ImportSuggestions {
  const judge = classifier(rules, categories)
  return {
    rulesDigest: digest,
    rows: files.flatMap(({ batchId, instrumentId, rows }) =>
      rows.flatMap((row): RowSuggestion[] => {
        const { category, kind, kindSource } = judge({ ...row, instrumentId })
        if (!category && !kind) return []
        return [{
          batchId,
          rowNo: row.rowNo,
          ...(category ? { categoryId: category.id, categorySource: category.source } : {}),
          ...(kind ? { kind, kindSource } : {}),
        }]
      }),
    ),
  }
}
