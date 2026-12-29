// 홈 화면 시험에 쓰는 가상 월 자료. 기본값은 PRD 4장의 검산 예시(소비 805,000원, 총출금 1,155,000원)다.
import { buildCategories } from '../../src/domain/entry-list'
import type { Coverage } from '../../src/domain/import-history'
import { analyzeMonth } from '../../src/domain/monthly-analysis'
import type { Category } from '../../src/server/db/categories'
import type { EffectiveEntry } from '../../src/server/db/entries'
import type { MonthData } from '../../src/server/monthly-analysis'

export const CARD = 'card'
export const BANK = 'bank'

const CODES = [
  ['food', '식비'], ['shopping', '쇼핑'], ['housing', '주거'], ['transport', '교통'], ['leisure', '여가'], ['events', '경조사'],
  ['telecom', '통신'], ['subscription', '구독'], ['health', '건강'], ['education', '교육'], ['finance', '금융'], ['other', '기타'],
] as const
export const CATEGORIES: Category[] = [
  ...CODES.map(([code, name]) => ({ id: code, parent_id: null, code, name })),
  { id: 'cafe', parent_id: 'food', code: 'food.cafe', name: '카페' },
]

export const row = (id: string, amount: string, values: Partial<EffectiveEntry> = {}): EffectiveEntry => ({
  owner_id: 'owner', entry_id: id, day: '2026-12-10', time_key: '09:30', merchant: `가상 ${id}`, amount_krw: amount,
  original_amount: null, original_currency: null, status: 'confirmed', kind: 'purchase', source: 'file', instrument_id: CARD,
  category_id: null, category_source: values.category_id ? 'user' : null, note: null, is_fixed: false, hold_state: null, hold_reason: null,
  outflow_krw: null, outflow_day: null, outflow_instrument_id: null, kind_source: null, ...values,
})
export const withdrawal = (id: string, amount: string, kind: EffectiveEntry['kind'], values: Partial<EffectiveEntry> = {}) =>
  row(id, amount, { kind, instrument_id: BANK, outflow_krw: amount, outflow_day: values.day ?? '2026-12-10', outflow_instrument_id: BANK, kind_source: kind === 'unresolved' ? null : 'user', ...values })

export const PRD_ROWS = [
  withdrawal('월세', '500000', 'purchase', { category_id: 'housing' }), withdrawal('카페', '5000', 'purchase', { category_id: 'cafe' }),
  withdrawal('대금', '420000', 'card_payment'), withdrawal('적금', '200000', 'own_transfer'), withdrawal('미확인', '30000', 'unresolved'),
  row('가구', '300000', { category_id: 'shopping' }),
]

const DECEMBER = [{ start: '2026-12-01', end: '2026-12-31' }]
export const coverageOf = (card: Coverage['periods'] = DECEMBER, bank: Coverage['periods'] = DECEMBER): Coverage[] => [
  { instrumentId: CARD, institution: 'hyundai_card', alias: '현대카드', periods: card, lastImportedAt: card.length > 0 ? '2026-12-31T15:30:00+00:00' : null },
  { instrumentId: BANK, institution: 'hana_bank', alias: '하나은행 계좌', periods: bank, lastImportedAt: bank.length > 0 ? '2026-12-31T15:30:00+00:00' : null },
]

export function monthData(input: Partial<Parameters<typeof analyzeMonth>[0]> & { imported?: boolean } = {}): MonthData {
  const { imported = true, ...values } = input
  return {
    generation: 1, imported, rules: [], categoryGroups: buildCategories(CATEGORIES),
    ...analyzeMonth({ month: '2026-12', today: '2027-01-15', rows: PRD_ROWS, categories: CATEGORIES, coverage: coverageOf(), unused: [], reviewTotal: 1, ...values }),
  }
}
