// 월별 소비 분석의 계산 규칙. PRD 4장 검산 예시와 월 경계, 분류, 자료 상태를 DB 없이 본다. 모두 가상 값이다.
import { describe, expect, it } from 'vitest'
import type { Category } from '../../server/db/categories'
import type { EffectiveEntry } from '../../server/db/entries'
import type { Coverage } from '../import-history'
import { type Item, analyzeMonth, lastRecordedPeriod, monthPeriod, shiftMonth } from '../monthly-analysis'

const row = (id: string, values: Partial<EffectiveEntry>): EffectiveEntry => ({
  owner_id: 'owner', entry_id: id, day: '2026-12-10', time_key: '09:30', merchant: `가상 ${id}`, amount_krw: '5000',
  original_amount: null, original_currency: null, status: 'confirmed', kind: 'purchase', source: 'file', instrument_id: 'card',
  category_id: null, category_source: null, note: null, is_fixed: false, hold_state: null, hold_reason: null,
  outflow_krw: null, outflow_day: null, outflow_instrument_id: null, kind_source: null, ...values,
})
const purchase = (id: string, amount: string, values: Partial<EffectiveEntry> = {}) => row(id, { amount_krw: amount, ...values })
const withdrawal = (id: string, amount: string, kind: EffectiveEntry['kind'], values: Partial<EffectiveEntry> = {}) =>
  row(id, { amount_krw: amount, kind, instrument_id: 'bank', outflow_krw: amount, outflow_day: values.day ?? '2026-12-10', outflow_instrument_id: 'bank', ...values })

const CATEGORIES: Category[] = [
  { id: 'housing', parent_id: null, code: 'housing', name: '주거' },
  { id: 'rent', parent_id: 'housing', code: 'housing.rent', name: '월세' },
  { id: 'cafe', parent_id: 'food', code: 'food.cafe', name: '카페' },
  { id: 'delivery', parent_id: 'food', code: 'food.delivery', name: '배달' },
  { id: 'food', parent_id: null, code: 'food', name: '식비' },
]

const DECEMBER = [{ start: '2026-12-01', end: '2026-12-31' }]
const card = (periods: Coverage['periods'] = DECEMBER): Coverage => ({
  instrumentId: 'card', institution: 'hyundai_card', alias: '현대카드', periods, lastImportedAt: periods.length ? '2027-01-02T01:00:00+00:00' : null,
})
const bank = (periods: Coverage['periods'] = DECEMBER, id = 'bank'): Coverage => ({
  instrumentId: id, institution: 'hana_bank', alias: '하나은행 계좌', periods, lastImportedAt: periods.length ? '2027-01-03T01:00:00+00:00' : null,
})

type Input = Partial<Parameters<typeof analyzeMonth>[0]>
const analyze = (rows: EffectiveEntry[], input: Input = {}) =>
  analyzeMonth({ month: '2026-12', today: '2027-01-15', rows, categories: CATEGORIES, coverage: [card(), bank()], unused: [], reviewTotal: 0, ...input })

const ids = (item: Item) => item.lines.map((line) => line.entry.id)
const shown = ({ amountKrw, count }: Item) => [amountKrw, count]

const BANK_ROWS = [
  withdrawal('월세', '500000', 'purchase'), withdrawal('체크카드', '5000', 'purchase'), withdrawal('대금', '420000', 'card_payment'),
  withdrawal('적금', '200000', 'own_transfer'), withdrawal('미확인', '30000', 'unresolved'),
]
const CARD_ROW = purchase('할부', '300000')

/** 모든 항목은 금액·건수가 자기 근거와 같고, 하위 항목은 상위 근거를 빠짐없이 한 번씩 나눈다. */
function expectConsistent(analysis: ReturnType<typeof analyze>) {
  const { spending, outflow } = analysis
  const check = (item: Item) => {
    expect(item.count).toBe(item.lines.length)
    expect(BigInt(item.amountKrw ?? 0)).toBe(item.lines.reduce((sum, line) => sum + BigInt(line.amountKrw), 0n))
    expect(new Set(ids(item)).size).toBe(item.count)
  }
  const splits = (whole: Item, parts: Item[]) => {
    for (const item of [whole, ...parts]) check(item)
    expect(parts.flatMap(ids).sort()).toEqual(ids(whole).sort())
  }
  splits(spending.total, [spending.card, spending.account])
  splits(spending.total, [...spending.categories, ...(spending.uncategorized ? [spending.uncategorized] : [])])
  for (const category of spending.categories) splits(category, category.children)
  for (const group of [outflow, ...outflow.accounts]) splits(group.total, [group.direct, group.cardPayment, group.ownTransfer, group.unresolved])
  splits(outflow.total, outflow.accounts.map((account) => account.total))
}

describe('monthPeriod', () => {
  it('월 시작을 포함하고 다음 달 시작을 제외한다. 12월 다음은 이듬해 1월이다', () => {
    expect(monthPeriod('2026-11')).toEqual({ from: '2026-11-01', until: '2026-12-01' })
    expect(monthPeriod('2026-12')).toEqual({ from: '2026-12-01', until: '2027-01-01' })
    expect(monthPeriod('2028-02')).toEqual({ from: '2028-02-01', until: '2028-03-01' })
  })

  it('월 형식이 아니면 null이다', () => {
    for (const month of ['', '2026-13', '2026-00', '2026-1', '0000-01', '2026-12-01', '2026-12),day.gte.0001-01-01']) expect(monthPeriod(month)).toBeNull()
  })
})

it('달을 옮기면 해가 바뀌어도 이어진다', () => {
  expect([shiftMonth('2026-12', 1), shiftMonth('2027-01', -1), shiftMonth('2026-12', -12), shiftMonth('2026-03', 0)]).toEqual(['2027-01', '2026-12', '2025-12', '2026-03'])
})

it('마지막 기록 기간은 모든 수단 중 가장 늦게 끝난 조회 기간이다', () => {
  const november = { start: '2026-11-01', end: '2026-11-30' }
  const { coverage } = analyze([], { coverage: [card([{ start: '2026-10-01', end: '2026-10-31' }]), bank([{ start: '2026-08-01', end: '2026-08-31' }, november])] })
  expect(lastRecordedPeriod(coverage)).toEqual(november)
  expect(lastRecordedPeriod(analyze([], { coverage: [card([])] }).coverage)).toBeNull()
})

describe('PRD 4장 검산 예시', () => {
  it('하나은행만 있으면 소비 505,000원과 출금 1,155,000원이고 카드 소비는 자료 없음이다', () => {
    const result = analyze(BANK_ROWS, { coverage: [bank()] })
    expect(result.spending.total).toMatchObject({ amountKrw: '505000', count: 2, status: 'complete' })
    expect(result.spending.card).toMatchObject({ amountKrw: null, count: 0, status: 'missing' })
    expect(shown(result.outflow.total)).toEqual(['1155000', 5])
    expectConsistent(result)
  })

  it('현대카드를 더하면 소비만 805,000원이 되고 출금과 구성은 그대로다. 입력 순서와 무관하다', () => {
    for (const rows of [[...BANK_ROWS, CARD_ROW], [CARD_ROW, ...BANK_ROWS.toReversed()]]) {
      const result = analyze(rows)
      const { spending, outflow } = result
      expect([spending.total, spending.card, spending.account].map((item) => item.amountKrw)).toEqual(['805000', '300000', '505000'])
      expect([outflow.total, outflow.direct, outflow.cardPayment, outflow.ownTransfer, outflow.unresolved].map((item) => item.amountKrw)).toEqual([
        '1155000', '505000', '420000', '200000', '30000',
      ])
      expectConsistent(result)
    }
  })

  it('용도 미확인 30,000원을 소비로 바꾸면 소비 835,000원이고 총출금은 그대로다', () => {
    const { spending, outflow } = analyze([...BANK_ROWS.slice(0, 4), withdrawal('미확인', '30000', 'purchase'), CARD_ROW])
    expect(shown(spending.total)).toEqual(['835000', 4])
    expect([shown(outflow.total), shown(outflow.direct), shown(outflow.unresolved)]).toEqual([['1155000', 5], ['535000', 3], ['0', 0]])
  })
})

describe('월 경계', () => {
  it('12월 31일과 1월 1일 거래는 각자의 달에만 들어간다', () => {
    const rows = [purchase('말일', '1000', { day: '2026-12-31' }), purchase('첫날', '2000', { day: '2027-01-01' }), purchase('11월', '4000', { day: '2026-11-30' })]
    expect(ids(analyze(rows).spending.total)).toEqual(['말일'])
    expect(ids(analyze(rows, { month: '2027-01' }).spending.total)).toEqual(['첫날'])
    expect(analyze(rows).entries.map((entry) => entry.id)).toEqual(['말일'])
  })

  it('소비 거래일과 출금일의 달이 다르면 소비와 출금을 각자의 달에 한 번씩 넣는다', () => {
    const rows = [withdrawal('경계', '7000', 'purchase', { day: '2026-12-31', outflow_day: '2027-01-02' })]
    const [december, january] = [analyze(rows), analyze(rows, { month: '2027-01' })]
    expect([ids(december.spending.total), ids(december.outflow.total)]).toEqual([['경계'], []])
    expect([ids(january.spending.total), ids(january.outflow.total)]).toEqual([[], ['경계']])
    expect(january.outflow.direct.lines[0]).toMatchObject({ day: '2027-01-02', amountKrw: '7000' })
    // 근거 거래는 두 달 모두 목록에서 찾을 수 있다.
    expect([december.entries.length, january.entries.length]).toEqual([1, 1])
  })

  it('용도 미확인은 출금일의 달에서만 확인 필요로 센다', () => {
    const rows = [withdrawal('경계', '7000', 'unresolved', { day: '2026-12-31', outflow_day: '2027-01-02' })]
    expect(analyze(rows).review.count).toBe(0)
    expect(analyze(rows, { month: '2027-01' }).review).toMatchObject({ count: 1, amountKrw: '7000', unresolved: 1 })
  })
})

describe('카테고리', () => {
  it('대분류에 세부 금액을 한 번만 더하고, 대분류만 지정한 거래는 세부 미지정, 분류가 없으면 미분류다', () => {
    const result = analyze([
      purchase('a', '18000', { category_id: 'delivery' }), purchase('b', '4000', { category_id: 'cafe' }), purchase('c', '15000', { category_id: 'food' }),
      purchase('d', '50000', { category_id: 'rent' }), purchase('e', '13000'),
    ])
    expect(result.spending.total.amountKrw).toBe('100000')
    expect(result.spending.categories.map(({ code, name, amountKrw, count, percent }) => ({ code, name, amountKrw, count, percent }))).toEqual([
      { code: 'housing', name: '주거', amountKrw: '50000', count: 1, percent: 50 },
      { code: 'food', name: '식비', amountKrw: '37000', count: 3, percent: 37 },
    ])
    expect(result.spending.categories[1].children.map(({ id, name, amountKrw, percent }) => [id, name, amountKrw, percent])).toEqual([
      ['delivery', '배달', '18000', 18], [null, '세부 미지정', '15000', 15], ['cafe', '카페', '4000', 4],
    ])
    expect(result.spending.uncategorized).toMatchObject({ amountKrw: '13000', count: 1, percent: 13 })
    expectConsistent(result)
  })

  it('비중은 반올림하지 않은 값이라 14.5%와 1% 미만을 구분한다', () => {
    const { categories } = analyze([
      purchase('a', '145', { category_id: 'food' }), purchase('b', '846', { category_id: 'rent' }), purchase('c', '9'),
    ]).spending
    expect(categories.map((category) => category.percent)).toEqual([84.6, 14.5])
    expect(analyze([purchase('a', '991', { category_id: 'food' }), purchase('c', '9')]).spending.uncategorized?.percent).toBe(0.9)
  })

  it('금액이 같으면 정해진 분류 표시 순서로 둔다. 소비가 없는 분류는 만들지 않는다', () => {
    const rows = [purchase('a', '1000', { category_id: 'rent' }), purchase('b', '1000', { category_id: 'cafe' })]
    for (const input of [rows, rows.toReversed()]) expect(analyze(input).spending.categories.map((category) => category.code)).toEqual(['food', 'housing'])
    expect(analyze([]).spending).toMatchObject({ categories: [], uncategorized: null })
  })

  it('이체와 용도 미확인 출금의 분류는 소비 분석에 넣지 않는다', () => {
    const { spending } = analyze([withdrawal('a', '1000', 'own_transfer', { category_id: 'food' }), withdrawal('b', '2000', 'unresolved', { category_id: 'food' })])
    expect([spending.categories, spending.uncategorized, spending.total.amountKrw]).toEqual([[], null, '0'])
  })
})

describe('합계', () => {
  it('안전한 정수보다 큰 원화도 정확하다', () => {
    expect(analyze([purchase('a', '9007199254740993'), purchase('b', '9007199254740993')]).spending.total.amountKrw).toBe('18014398509481986')
  })

  it('보류했거나 확정되지 않은 거래는 소비에 넣지 않고, 보류한 출금은 출금에도 넣지 않는다', () => {
    const { spending, outflow, review } = analyze([
      purchase('a', '1000', { status: 'pending' }), purchase('b', '2000', { status: 'cancelled' }), withdrawal('c', '4000', 'purchase', { hold_state: 'open', hold_reason: 'x' }),
    ])
    expect([spending.total.amountKrw, outflow.total.amountKrw, review.count]).toEqual(['0', '0', 0])
  })

  it('계좌가 둘이면 계좌별로 나누고 거래가 없는 계좌도 보여 준다', () => {
    const { outflow } = analyze([withdrawal('a', '30000', 'unresolved')], { coverage: [bank(), bank([], 'bank2')] })
    expect(outflow.accounts.map(({ instrumentId, total }) => [instrumentId, total.amountKrw, total.status])).toEqual([['bank', '30000', 'complete'], ['bank2', null, 'missing']])
    expect(outflow.total).toMatchObject({ amountKrw: '30000', status: 'partial' })
  })

  it('금융수단이나 분류를 모르는 거래가 있으면 빠뜨린 합계를 만들지 않고 실패한다. 오류에 거래 내용이 없다', () => {
    for (const bad of [purchase('비밀거래처', '1000', { instrument_id: 'x' }), purchase('비밀거래처', '1000', { category_id: 'x' }), withdrawal('비밀거래처', '1000', 'unresolved', { outflow_instrument_id: 'x' })]) {
      expect(() => analyze([bad])).toThrow(/^(?!.*비밀거래처).*$/)
    }
  })
})

describe('확인 필요', () => {
  it('선택한 달의 미분류 소비와 용도 미확인 출금을 세고 전체 건수를 따로 준다', () => {
    const { review } = analyze([...BANK_ROWS, CARD_ROW, purchase('다음 달', '9000', { day: '2027-01-01' }), purchase('분류함', '1000', { category_id: 'food' })], { reviewTotal: 9 })
    expect(review).toMatchObject({ count: 4, amountKrw: '835000', uncategorized: 3, unresolved: 1, totalCount: 9 })
    expect(review.lines.map((line) => line.entry.id).sort()).toEqual(['미확인', '월세', '체크카드', '할부'].sort())
  })
})

describe('자료 범위', () => {
  const states = (rows: EffectiveEntry[], coverage: Coverage[], input: Input = {}) => {
    const { spending, outflow } = analyze(rows, { coverage, ...input })
    return [spending.total, spending.card, outflow.total].map((item) => [item.amountKrw, item.status])
  }

  it('자료 없음, 일부 자료, 확보된 무지출 0원을 구분한다', () => {
    expect(states([], [])).toEqual([[null, 'missing'], [null, 'missing'], [null, 'missing']])
    expect(states([], [card([]), bank([])])).toEqual([[null, 'missing'], [null, 'missing'], [null, 'missing']])
    expect(states([], [card([{ start: '2026-12-01', end: '2026-12-10' }]), bank()])).toEqual([[null, 'partial'], [null, 'partial'], ['0', 'complete']])
    expect(states([], [card(), bank()])).toEqual([['0', 'complete'], ['0', 'complete'], ['0', 'complete']])
  })

  it('일부만 확보했어도 확인된 금액은 보여 준다', () => {
    expect(states([CARD_ROW], [card([{ start: '2026-12-01', end: '2026-12-10' }])])).toEqual([['300000', 'partial'], ['300000', 'partial'], [null, 'missing']])
  })

  it('다른 수단의 기간을 이어 붙여 확보한 것으로 보지 않는다', () => {
    const coverage = [card([{ start: '2026-12-01', end: '2026-12-15' }]), bank([{ start: '2026-12-16', end: '2026-12-31' }])]
    expect(states([], coverage)).toEqual([[null, 'partial'], [null, 'partial'], [null, 'partial']])
  })

  it('실제 조회 범위를 선택한 달로 자르고 빠진 기간을 알린다. 거래일로 범위를 늘리지 않는다', () => {
    const periods = [{ start: '2026-11-20', end: '2026-12-03' }, { start: '2026-12-13', end: '2026-12-15' }]
    const { coverage } = analyze([purchase('범위 밖', '1000', { day: '2026-12-28' })], { coverage: [card(periods)] })
    expect(coverage).toEqual([
      {
        instrumentId: 'card', institution: 'hyundai_card', alias: '현대카드', lastImportedAt: '2027-01-02T01:00:00+00:00', status: 'partial',
        // 전체 기간. 이 달에 자료가 없을 때 마지막 기록 기간을 안내한다.
        periods,
        covered: [{ start: '2026-12-01', end: '2026-12-03' }, { start: '2026-12-13', end: '2026-12-15' }],
        missing: [{ start: '2026-12-04', end: '2026-12-12' }, { start: '2026-12-16', end: '2026-12-31' }],
      },
    ])
  })

  it('다른 달 자료만 있으면 이 달은 자료 없음이고 달 전체가 빠진 기간이다', () => {
    const [item] = analyze([], { coverage: [card([{ start: '2026-11-01', end: '2026-11-30' }])] }).coverage
    expect(item).toMatchObject({ status: 'missing', covered: [], missing: DECEMBER, periods: [{ start: '2026-11-01', end: '2026-11-30' }] })
  })

  it('진행 중인 달은 오늘까지만 자료를 요구한다', () => {
    const until = (end: string) => analyze([], { today: '2026-12-16', coverage: [card([{ start: '2026-12-01', end }])] }).coverage[0]
    expect(until('2026-12-16')).toMatchObject({ status: 'complete', missing: [] })
    expect(until('2026-12-14')).toMatchObject({ status: 'partial', missing: [{ start: '2026-12-15', end: '2026-12-16' }] })
    expect(until('2026-12-31')).toMatchObject({ status: 'complete', missing: [], covered: DECEMBER })
  })

  describe('사용 안 함 기간(끝 제외)', () => {
    const off = (starts_on: string, ends_on: string | null = null, instrument_id = 'bank') => ({ instrument_id, starts_on, ends_on })
    const FIRST_DAYS = [{ start: '2026-12-01', end: '2026-12-05' }]
    const only = (periods: Coverage['periods'], unused: Input['unused'], input: Input = {}) => {
      const { coverage: [item], outflow } = analyze([], { coverage: [bank(periods)], unused, ...input })
      return { status: item.status, covered: item.covered, missing: item.missing, amountKrw: outflow.total.amountKrw }
    }

    it('중지한 날부터 자료를 요구하지 않아 그 전을 모두 확보했으면 0원이다. 조회 범위는 늘리지 않는다', () => {
      const complete = { status: 'complete', covered: FIRST_DAYS, missing: [], amountKrw: '0' }
      expect(only(FIRST_DAYS, [off('2026-12-06')])).toEqual(complete)
      expect(only(FIRST_DAYS, [off('2026-12-06', '2027-01-01')])).toEqual(complete)
      // 진행 중인 달도 같다.
      expect(only(FIRST_DAYS, [off('2026-12-06')], { today: '2026-12-16' })).toEqual(complete)
    })

    it('중지 전 누락은 남는다', () => {
      expect(only(FIRST_DAYS, [off('2026-12-17')])).toEqual({
        status: 'partial', covered: FIRST_DAYS, missing: [{ start: '2026-12-06', end: '2026-12-16' }], amountKrw: null,
      })
    })

    it('다시 사용한 날부터 자료를 요구한다. 여러 번 중지하거나 조회 범위와 겹쳐도 사용 중인 날만 센다', () => {
      expect(only(FIRST_DAYS, [off('2026-12-06', '2026-12-20')])).toMatchObject({ status: 'partial', missing: [{ start: '2026-12-20', end: '2026-12-31' }] })
      expect(only(FIRST_DAYS, [off('2026-12-20'), off('2026-12-03', '2026-12-10')])).toMatchObject({ status: 'partial', missing: [{ start: '2026-12-10', end: '2026-12-19' }] })
      // 중지 기간이 조회 범위를 감싸거나 조회 범위 안에 있어도 이미 지난 날을 다시 요구하지 않는다.
      expect(only([{ start: '2026-12-10', end: '2026-12-12' }], [off('2026-11-15', '2026-12-25')])).toMatchObject({ missing: [{ start: '2026-12-25', end: '2026-12-31' }] })
      expect(only(DECEMBER, [off('2026-12-10', '2026-12-12')])).toMatchObject({ status: 'complete', covered: DECEMBER, missing: [] })
    })

    it('다른 달의 중지는 이 달에 영향이 없다', () => {
      for (const unused of [off('2026-11-01', '2026-12-01'), off('2027-01-01')]) {
        expect(only(FIRST_DAYS, [unused])).toMatchObject({ status: 'partial', missing: [{ start: '2026-12-06', end: '2026-12-31' }], amountKrw: null })
      }
    })

    it('달 내내 쓰지 않은 수단은 다른 수단의 완전성을 낮추지 않지만, 그 수단 자체는 근거가 없어 0원이 아니다', () => {
      const unused = [off('2026-11-10', null, 'card')]
      const result = analyze([], { coverage: [card([]), bank()], unused })
      expect(result.spending.total).toMatchObject({ amountKrw: '0', status: 'complete' })
      expect(result.spending.card).toMatchObject({ amountKrw: null, status: 'missing' })
      expect(result.coverage[0]).toMatchObject({ status: 'missing', covered: [], missing: [] })
      // 사용 중인 다른 수단의 누락은 가리지 않는다.
      expect(states([], [card([]), bank(FIRST_DAYS)], { unused })).toEqual([[null, 'partial'], [null, 'missing'], [null, 'partial']])
      const accounts = analyze([], { coverage: [bank(), bank([], 'bank2')], unused: [off('2026-12-01', null, 'bank2')] }).outflow
      expect(accounts.total).toMatchObject({ amountKrw: '0', status: 'complete' })
      expect(accounts.accounts.map(({ total }) => [total.amountKrw, total.status])).toEqual([['0', 'complete'], [null, 'missing']])
    })

    it('자료가 전혀 없는 달은 모두 쓰지 않았어도 0원으로 바꾸지 않는다', () => {
      const missing = [[null, 'missing'], [null, 'missing'], [null, 'missing']]
      expect(states([], [card([]), bank([])], { unused: [off('2026-12-01'), off('2026-12-01', null, 'card')] })).toEqual(missing)
      expect(states([], [card([]), bank([])], { unused: [off('2026-12-06')] })).toEqual(missing)
    })

    it('중지해도 이미 있는 거래와 금액은 그대로다', () => {
      const [before, after] = [[], [off('2026-12-01'), off('2026-12-01', null, 'card')]].map((unused) => analyze([...BANK_ROWS, CARD_ROW], { unused }))
      expect(after).toEqual(before)
      expect(after.spending.total.amountKrw).toBe('805000')
    })
  })
})

it('화면으로 보낼 결과에 소유자 ID가 없고 기간은 시작·끝을 포함한다', () => {
  const result = analyze([CARD_ROW])
  expect(result).toMatchObject({ month: '2026-12', period: { start: '2026-12-01', end: '2026-12-31' } })
  expect(result.entries).toMatchObject([{ id: '할부', source: '현대카드' }])
  expect(JSON.stringify(result)).not.toContain('owner')
})
