// 거래 목록의 상세 필터와 정렬(D4-9). 모두 가상 값이다.
import { describe, expect, it } from 'vitest'
import {
  DEFAULT_CONDITIONS,
  type EntryConditions,
  amountRange,
  countAdvanced,
  hasExtraConditions,
  instrumentOptions,
  isDefault,
  matchesConditions,
  nextSort,
  sortEntries,
} from '../entry-conditions'
import type { EntryView } from '../entry-list'

const CATEGORIES = [
  { id: 'food', name: '식비', children: [{ id: 'cafe', name: '카페' }] },
  { id: 'housing', name: '주거', children: [] },
]
const entry = (id: string, values: Partial<EntryView> = {}): EntryView => ({
  id, day: '2026-12-10', timeKey: '09:30', merchant: `가상 ${id}`, amountKrw: '5000', kind: 'purchase', confirmed: true, bankOutflow: false,
  instrumentId: 'card', source: '현대카드', categoryId: null, note: null, categorySource: values.categoryId ? 'user' : null, kindSource: values.bankOutflow && values.kind !== 'unresolved' ? 'user' : null, ...values,
})
const ENTRIES = [
  entry('a', { categoryId: 'cafe', amountKrw: '4000' }),
  entry('b', { categoryId: 'food', amountKrw: '9007199254740993', instrumentId: 'card2' }),
  entry('c', { categoryId: 'housing', amountKrw: '500000', kind: 'purchase', bankOutflow: true, instrumentId: 'bank' }),
  entry('d', { amountKrw: '30000', kind: 'unresolved', bankOutflow: true, instrumentId: 'bank' }),
  entry('e', { amountKrw: null }),
]
const found = (values: Partial<EntryConditions>) =>
  ENTRIES.filter((item) => matchesConditions(item, { ...DEFAULT_CONDITIONS, ...values }, CATEGORIES)).map(({ id }) => id)

describe('필터', () => {
  it('기본 조건은 모든 거래다', () => {
    expect(found({})).toEqual(['a', 'b', 'c', 'd', 'e'])
    expect(isDefault(DEFAULT_CONDITIONS)).toBe(true)
  })

  it('적용한 상세 필터를 센다. 금액 범위는 하나로 세고 잘못 입력한 금액은 적용하지 않으므로 세지 않는다', () => {
    const count = (values: Partial<EntryConditions>) => countAdvanced({ ...DEFAULT_CONDITIONS, ...values })
    expect(count({ query: '카페', instrumentId: 'card', categoryId: 'food', filter: 'review' })).toBe(0)
    expect(count({ min: '1000', max: '2000' })).toBe(1)
    expect(count({ min: '천원', kind: 'purchase', edited: 'no' })).toBe(2)
  })

  it('금융수단은 별칭이 같아도 ID로 구분한다', () => {
    expect(found({ instrumentId: 'card' })).toEqual(['a', 'e'])
    expect(found({ instrumentId: 'card2' })).toEqual(['b'])
  })

  it('대분류는 세부 거래를 포함하고, 세부 미지정은 대분류만 지정한 거래다', () => {
    expect(found({ categoryId: 'food' })).toEqual(['a', 'b'])
    expect(found({ categoryId: 'food', subcategoryId: 'cafe' })).toEqual(['a'])
    expect(found({ categoryId: 'food', subcategoryId: 'unset' })).toEqual(['b'])
  })

  it('금액 범위는 양 끝을 포함하고 안전한 정수보다 큰 금액도 정확히 견준다. 금액이 없는 거래는 뺀다', () => {
    expect(found({ min: '4,000', max: '30000' })).toEqual(['a', 'd'])
    expect(found({ min: '9007199254740993' })).toEqual(['b'])
    expect(found({ min: '9007199254740994' })).toEqual([])
  })

  it('숫자가 아니거나 최소가 최대보다 크면 이유를 알리고 범위를 적용하지 않는다', () => {
    expect(amountRange({ min: '천원', max: '' })).toMatchObject({ error: expect.stringContaining('숫자') })
    expect(amountRange({ min: '-1', max: '' }).error).not.toBeNull()
    expect(amountRange({ min: '5000', max: '4000' })).toMatchObject({ error: expect.stringContaining('최소') })
    expect(found({ min: '5000', max: '4000' })).toHaveLength(5)
  })

  it('거래 유형과 수정 여부로 거른다. 수정 여부는 표시와 같은 기준이다', () => {
    expect(found({ kind: 'unresolved' })).toEqual(['d'])
    expect(found({ edited: 'yes' })).toEqual(['a', 'b', 'c'])
    expect(found({ edited: 'no' })).toEqual(['d', 'e'])
  })

  it('유형을 확인하지 못한 거래는 어느 유형으로 걸러도 숨기지 않는다', () => {
    const unverified = entry('u', { kind: 'unresolved', bankOutflow: true, categoryId: 'food', kindUnverified: true })
    for (const kind of ['purchase', 'own_transfer', 'card_payment', 'unresolved'] as const) {
      expect(matchesConditions(unverified, { ...DEFAULT_CONDITIONS, kind }, CATEGORIES)).toBe(true)
    }
    expect(matchesConditions(unverified, { ...DEFAULT_CONDITIONS, filter: 'review' }, CATEGORIES)).toBe(false)
  })

  it('검색어와 확인 필요 필터는 다른 조건과 함께 적용한다', () => {
    expect(found({ filter: 'review' })).toEqual(['d', 'e'])
    expect(found({ filter: 'review', instrumentId: 'bank' })).toEqual(['d'])
    expect(found({ query: '가상 a', categoryId: 'food' })).toEqual(['a'])
  })

  it('확인 필요 필터와 정렬 외의 조건이 있는지 구분한다', () => {
    expect(hasExtraConditions({ ...DEFAULT_CONDITIONS, filter: 'review', sort: { key: 'amount', descending: true } })).toBe(false)
    expect(hasExtraConditions({ ...DEFAULT_CONDITIONS, query: ' ' })).toBe(false)
    expect(hasExtraConditions({ ...DEFAULT_CONDITIONS, kind: 'purchase' })).toBe(true)
    expect(isDefault({ ...DEFAULT_CONDITIONS, sort: { key: 'day', descending: false } })).toBe(false)
  })
})

describe('정렬', () => {
  const rows = [entry('x', { day: '2026-12-10', amountKrw: '900' }), entry('n', { day: '2026-12-09', amountKrw: null }), entry('y', { day: '2026-12-09', amountKrw: '10000' }), entry('z', { day: '2026-12-01', amountKrw: '900' })]
  const order = (key: 'day' | 'amount', descending: boolean) => sortEntries(rows, { key, descending }).map(({ id }) => id)

  it('기본은 받은 최신순이고 날짜와 금액을 양방향으로 바꾼다. 금액을 모르는 거래는 언제나 뒤에 둔다', () => {
    expect(order('day', true)).toEqual(['x', 'n', 'y', 'z'])
    expect(order('day', false)).toEqual(['z', 'y', 'n', 'x'])
    // 금액은 글자가 아니라 수로 견주고, 같으면 최신순이다.
    expect(order('amount', true)).toEqual(['y', 'x', 'z', 'n'])
    expect(order('amount', false)).toEqual(['x', 'z', 'y', 'n'])
    expect(rows.map(({ id }) => id)).toEqual(['x', 'n', 'y', 'z'])
  })

  it('새 열은 내림차순부터, 같은 열은 반대 방향으로 바꾼다', () => {
    expect(nextSort({ key: 'day', descending: true }, 'amount')).toEqual({ key: 'amount', descending: true })
    expect(nextSort({ key: 'amount', descending: true }, 'amount')).toEqual({ key: 'amount', descending: false })
    expect(nextSort({ key: 'day', descending: true }, 'day')).toEqual({ key: 'day', descending: false })
  })
})

it('금융수단 선택지는 ID마다 하나이고 별칭이 같으면 번호로 구분한다', () => {
  // 번호는 받은 순서가 아니라 ID로 정해 화면마다 같다.
  expect(instrumentOptions([{ id: 'b', name: '카드' }, { id: 'a', name: '카드' }])).toEqual([{ id: 'b', name: '카드 (2)' }, { id: 'a', name: '카드 (1)' }])
  expect(instrumentOptions([{ id: 'card', name: '현대카드' }, { id: 'bank', name: '하나은행 계좌' }, { id: 'card2', name: '현대카드' }, { id: 'card', name: '현대카드' }])).toEqual([
    { id: 'card', name: '현대카드 (1)' }, { id: 'bank', name: '하나은행 계좌' }, { id: 'card2', name: '현대카드 (2)' },
  ])
})
