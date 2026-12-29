// 거래 정리 목록의 규칙(D4-9·D6). 확인 필요 기준, 검색, 분류 순서, 수정 반영을 DB 없이 본다.
import { describe, expect, it } from 'vitest'
import type { EffectiveEntry } from '../../server/db/entries'
import {
  type EntryView,
  applyChange,
  buildCategories,
  categoryLabel,
  countEntries,
  hasChange,
  isEdited,
  isUnresolvedOutflow,
  matchesEntry,
  parseFilter,
  reviewSummary,
  reviewType,
  toEntryViews,
} from '../entry-list'

const CARD = '00000000-0000-4000-8000-0000000000c1'
const BANK = '00000000-0000-4000-8000-0000000000b1'

const row = (values: Partial<EffectiveEntry>): EffectiveEntry => ({
  owner_id: 'owner', entry_id: 'e1', day: '2026-12-10', time_key: '09:30', merchant: '동네 카페', amount_krw: '5000',
  original_amount: null, original_currency: null, status: 'confirmed', kind: 'purchase', source: 'file', instrument_id: CARD,
  category_id: null, category_source: null, note: null, is_fixed: false, hold_state: null, hold_reason: null,
  outflow_krw: null, outflow_day: null, outflow_instrument_id: null, kind_source: null, ...values,
})
const entry = (values: Partial<EntryView> = {}): EntryView => ({
  id: 'e1', day: '2026-12-10', timeKey: '09:30', merchant: '동네 카페', amountKrw: '5000', kind: 'purchase', confirmed: true,
  bankOutflow: false, instrumentId: CARD, source: '현대카드', categoryId: null, note: null, categorySource: values.categoryId ? 'user' : null, kindSource: values.bankOutflow && values.kind !== 'unresolved' ? 'user' : null, ...values,
})
const withdrawal = (values: Partial<EntryView> = {}) => entry({ kind: 'unresolved', bankOutflow: true, source: '하나은행 계좌', ...values })

describe('toEntryViews', () => {
  it('화면에 필요한 값만 남기고 금융수단의 현재 별칭을 출처로 쓴다', () => {
    const [card, bank, manual] = toEntryViews(
      [row({}), row({ entry_id: 'e2', kind: 'unresolved', instrument_id: BANK, outflow_krw: '5000' }), row({ entry_id: 'e3', source: 'manual', instrument_id: null })],
      [{ instrument_id: CARD, alias: '현대카드' }, { instrument_id: BANK, alias: '하나은행 계좌' }],
    )
    expect(card).toEqual(entry())
    expect(bank).toMatchObject({ bankOutflow: true, instrumentId: BANK, source: '하나은행 계좌', kind: 'unresolved' })
    expect(manual.source).toBe('직접 등록')
  })

  it('보류했거나 확정되지 않은 거래는 확인된 소비가 아니다', () => {
    const [held, pending] = toEntryViews([row({ hold_state: 'open' }), row({ status: 'pending' })], [])
    expect([held.confirmed, pending.confirmed]).toEqual([false, false])
    expect(reviewType(held)).toBeNull()
  })
})

describe('확인 필요', () => {
  it('대분류가 없는 확인된 소비는 미분류, 유형을 지정하지 않은 은행 출금은 용도 미확인이다', () => {
    expect(reviewType(entry())).toBe('uncategorized')
    expect(reviewType(entry({ categoryId: 'food' }))).toBeNull()
    expect(reviewType(withdrawal())).toBe('unresolved')
  })

  it('출금은 카테고리를 지정하면 유형을 다시 읽기 전에도 끝나고, 소비로만 지정하면 미분류로 옮기고, 이체와 카드대금이면 끝난다', () => {
    const categorized = applyChange(withdrawal(), { field: 'category', value: 'food' })
    // 소비가 됐거나 다른 탭에서 정한 유형이 남아 있다. 어느 쪽이든 확인할 것이 없다.
    expect(reviewType(categorized)).toBeNull()
    expect(reviewType(applyChange(categorized, { field: 'category', value: null }))).toBe('uncategorized')
    expect(reviewType(applyChange(categorized, { field: 'kind', value: null }))).toBe('unresolved')
    expect(reviewType(applyChange(withdrawal(), { field: 'kind', value: 'purchase' }))).toBe('uncategorized')
    for (const value of ['own_transfer', 'card_payment'] as const) {
      expect(reviewType(applyChange(withdrawal(), { field: 'kind', value }))).toBeNull()
    }
    const released = applyChange(applyChange(withdrawal(), { field: 'kind', value: 'own_transfer' }), { field: 'kind', value: null })
    expect(reviewType(released)).toBe('unresolved')
  })

  it('건수는 두 유형의 합이고 금액은 정수 그대로 더한다', () => {
    const entries = [entry({ amountKrw: '9007199254740993' }), withdrawal({ amountKrw: '1' }), entry({ categoryId: 'food' })]
    expect(countEntries(entries)).toEqual({ all: 3, review: 2, uncategorized: 1, unresolved: 1 })
    expect(reviewSummary(entries)).toEqual({ count: 2, amountKrw: '9007199254740994', uncategorized: 1, unresolved: 1 })
    expect(reviewSummary([])).toEqual({ count: 0, amountKrw: '0', uncategorized: 0, unresolved: 0 })
  })
})

describe('필터와 검색', () => {
  it('주소의 필터는 정한 값만 받고 나머지는 전체다', () => {
    for (const filter of ['all', 'review', 'uncategorized', 'unresolved'] as const) expect(parseFilter(filter)).toBe(filter)
    for (const value of [undefined, '', 'constructor', ['review']]) expect(parseFilter(value)).toBe('all')
  })

  it('거래처와 메모를 공백·대소문자·한글 조합 방식과 관계없이 찾고 필터와 함께 적용한다', () => {
    const target = entry({ merchant: 'STEAM 결제', note: '생일 선물' })
    for (const query of ['', '  steam ', '선물', '생일'.normalize('NFD')]) expect(matchesEntry(target, 'all', query)).toBe(true)
    expect(matchesEntry(target, 'all', '카페')).toBe(false)
    expect(matchesEntry(target, 'unresolved', 'steam')).toBe(false)
    expect(matchesEntry(target, 'review', 'steam')).toBe(true)
  })
})

describe('분류 목록', () => {
  const rows = [
    { id: 'o', parent_id: null, code: 'other', name: '기타' },
    { id: 'f', parent_id: null, code: 'food', name: '식비' },
    { id: 'fb', parent_id: 'f', code: 'food.bakery', name: '베이커리' },
    { id: 'fr', parent_id: 'f', code: 'food.restaurant', name: '식당' },
    { id: 'fc', parent_id: 'f', code: 'food.cafe', name: '카페' },
  ]

  it('PRD 순서로 대분류와 세부 항목을 묶는다', () => {
    expect(buildCategories(rows)).toEqual([
      { id: 'f', name: '식비', children: [{ id: 'fr', name: '식당' }, { id: 'fc', name: '카페' }, { id: 'fb', name: '베이커리' }] },
      { id: 'o', name: '기타', other: true, children: [] },
    ])
  })

  it('대분류만 지정한 거래와 세부 항목까지 지정한 거래를 구분해 부른다', () => {
    const categories = buildCategories(rows)
    expect(categoryLabel(categories, 'f')).toBe('식비')
    expect(categoryLabel(categories, 'fc')).toBe('식비 · 카페')
    expect(categoryLabel(categories, null)).toBeNull()
    expect(categoryLabel(categories, 'x')).toBeNull()
  })
})

describe('수정', () => {
  it('바꾼 항목만 반영하고 나머지는 보존한다', () => {
    const before = withdrawal({ categoryId: 'food', note: '메모' })
    expect(applyChange(before, { field: 'note', value: null })).toEqual({ ...before, note: null })
    expect(applyChange(before, { field: 'kind', value: 'card_payment' })).toEqual({ ...before, kind: 'card_payment', kindSource: 'user' })
    expect(applyChange(before, { field: 'category', value: null })).toEqual({ ...before, categoryId: null, categorySource: null })
  })

  it('은행 출금에 카테고리를 지정하면 저장된 유형을 짐작하지 않고 확인 전으로 둔다. 카드 거래의 유형은 그대로다', () => {
    const food = { field: 'category', value: 'food' } as const
    // 다른 탭에서 유형을 지정하거나 해제했을 수 있어 화면의 유형으로는 결과를 알 수 없다.
    for (const kind of ['unresolved', 'purchase', 'own_transfer', 'card_payment'] as const) {
      expect(applyChange(withdrawal({ kind, note: '메모' }), food)).toEqual(withdrawal({ kind, note: '메모', categoryId: 'food', kindUnverified: true }))
    }
    expect(applyChange(entry(), food)).toEqual(entry({ categoryId: 'food' }))
    expect(applyChange(entry({ kind: 'unresolved' }), food)).toEqual(entry({ kind: 'unresolved', categoryId: 'food' }))
  })

  it('확인 전인 유형은 사용자가 유형을 직접 저장하면 확정되고, 분류를 해제하거나 메모를 바꿔서는 확정되지 않는다', () => {
    const before = withdrawal({ categoryId: 'food', kindUnverified: true })
    const chosen = applyChange(before, { field: 'kind', value: 'own_transfer' })
    expect(chosen.kind).toBe('own_transfer')
    expect(chosen.kindUnverified ?? false).toBe(false)
    expect(applyChange(before, { field: 'category', value: null }).kindUnverified).toBe(true)
    expect(applyChange(before, { field: 'note', value: '메모' }).kindUnverified).toBe(true)
  })

  it('확인 전인 유형을 근거로 사용자의 지정을 이미 된 것으로 보지 않는다', () => {
    for (const kind of ['unresolved', 'purchase', 'own_transfer', 'card_payment'] as const) {
      const before = withdrawal({ kind, categoryId: 'food', kindUnverified: true })
      for (const value of ['purchase', 'own_transfer', 'card_payment', null] as const) expect(hasChange(before, { field: 'kind', value })).toBe(false)
      expect(hasChange(before, { field: 'category', value: 'food' })).toBe(false)
    }
    expect(isUnresolvedOutflow(withdrawal())).toBe(true)
    expect(isUnresolvedOutflow(withdrawal({ kindUnverified: true }))).toBe(false)
  })

  it('이미 그 값인지 판단해 응답을 잃은 저장을 확인한다', () => {
    expect(hasChange(withdrawal(), { field: 'kind', value: null })).toBe(true)
    expect(hasChange(withdrawal(), { field: 'kind', value: 'purchase' })).toBe(false)
    expect(hasChange(entry({ categoryId: 'food' }), { field: 'category', value: 'food' })).toBe(true)
    // 용도 미확인으로 남은 출금은 카테고리가 같아도 지정이 끝난 것이 아니다. 해제는 유형과 관계없다.
    expect(hasChange(withdrawal({ categoryId: 'food' }), { field: 'category', value: 'food' })).toBe(false)
    expect(hasChange(withdrawal({ categoryId: 'food', kind: 'own_transfer' }), { field: 'category', value: 'food' })).toBe(true)
    expect(hasChange(withdrawal(), { field: 'category', value: null })).toBe(true)
    expect(hasChange(entry({ note: '가' }), { field: 'note', value: '나' })).toBe(false)
  })

  it('분류·메모·유형 중 하나라도 지정했으면 수정한 거래다', () => {
    expect(isEdited(entry())).toBe(false)
    expect(isEdited(withdrawal())).toBe(false)
    expect(isEdited(entry({ categoryId: 'food' }))).toBe(true)
    expect(isEdited(entry({ note: '가' }))).toBe(true)
    expect(isEdited(withdrawal({ kind: 'own_transfer' }))).toBe(true)
    // 카테고리를 지정한 뒤에는 용도 미확인일 수 없다. 분류를 해제해도 유형 지정은 남는다.
    expect(isEdited(withdrawal({ kindUnverified: true }))).toBe(true)
  })
})

describe('자동 분류', () => {
  const auto = { categoryId: 'food', categorySource: 'memory' } as const

  it('조회한 출처를 그대로 둔다', () => {
    const [view] = toEntryViews([row({ category_id: 'food', category_source: 'rule', kind: 'own_transfer', kind_source: 'memory', outflow_krw: '5000' })], [])
    expect(view).toMatchObject({ categorySource: 'rule', kindSource: 'memory' })
  })

  it('자동으로 정해진 값은 수정됨이 아니고, 직접 정한 값만 수정됨이다', () => {
    expect(isEdited(entry(auto))).toBe(false)
    expect(isEdited(entry({ ...auto, categorySource: 'user' }))).toBe(true)
    expect(isEdited(withdrawal({ kind: 'own_transfer', kindSource: 'memory' }))).toBe(false)
    expect(isEdited(withdrawal({ kind: 'own_transfer', kindSource: 'user' }))).toBe(true)
  })

  it('자동값과 같은 값도 직접 확정할 수 있게 저장한다', () => {
    const food = { field: 'category', value: 'food' } as const
    const transfer = { field: 'kind', value: 'own_transfer' } as const
    expect(hasChange(entry(auto), food)).toBe(false)
    expect(applyChange(entry(auto), food).categorySource).toBe('user')
    expect(hasChange(applyChange(entry(auto), food), food)).toBe(true)
    const remembered = withdrawal({ kind: 'own_transfer', kindSource: 'memory' })
    expect(hasChange(remembered, transfer)).toBe(false)
    expect(hasChange(applyChange(remembered, transfer), transfer)).toBe(true)
    expect(applyChange(remembered, { field: 'kind', value: null })).toMatchObject({ kind: 'unresolved', kindSource: null })
  })

  it('이미 같은 값이어도 기억을 요청하면 저장한다', () => {
    const done = entry({ categoryId: 'food' })
    expect(hasChange(done, { field: 'category', value: 'food' })).toBe(true)
    expect(hasChange(done, { field: 'category', value: 'food', remember: true })).toBe(false)
  })
})
