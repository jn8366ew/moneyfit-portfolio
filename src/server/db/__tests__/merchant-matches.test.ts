import { expect, it, vi } from 'vitest'
import { merchantMatches } from '../merchant-matches'
import type { EffectiveEntry } from '../entries'

vi.mock('server-only', () => ({}))

it('직접 지정·해제·보류와 이미 분류한 카드는 제외하고 누락된 카드와 은행을 제안한다', () => {
  const sample = { kind: 'unresolved', merchant: '이마트', amount_krw: '1500', status: 'confirmed', source: 'file',
    hold_state: null, category_id: null, category_source: null, instrument_id: 'bank', outflow_krw: '1500',
    kind_cleared: false, category_cleared: false } as EffectiveEntry
  const card = { ...sample, kind: 'purchase' as const, outflow_krw: null, instrument_id: 'card' }
  const entries = [sample, card, { ...card, category_id: 'old' }, { ...sample, kind_cleared: true },
    { ...sample, category_cleared: true }, { ...sample, category_source: 'user' as const },
    { ...sample, hold_state: 'open' as const }, { ...sample, kind: 'own_transfer' as const },
  ].map((entry, i) => ({ ...entry, entry_id: String(i) }))
  const rows = merchantMatches(entries, [], [{ id: 'food', code: 'food.grocery', parent_id: null }])
  expect(rows.map(r => [r.id, r.kind, r.categoryId])).toEqual([['0', 'purchase', 'food'], ['1', null, 'food']])
})

it('카테고리가 없는 결제와 카드대금도 제안하고 카테고리만 아는 출금은 남긴다', () => {
  const names = ['하나머니 결제', '현대카드', 'DB손 자동이체', '중고거래_네이버', '중고거래', '하나머니']
  const entries = names.map(name => ({ entry_id: name, kind: 'unresolved', merchant: name, amount_krw: '1500', status: 'confirmed',
    source: 'file', hold_state: null, category_id: null, category_source: null, instrument_id: 'bank', outflow_krw: '1500',
    kind_cleared: false, category_cleared: false }) as EffectiveEntry)
  const categories = [['insurance', 'finance.insurance'], ['shopping', 'shopping']].map(([id, code]) => ({ id, code, parent_id: null }))
  expect(merchantMatches(entries, [], categories).map(r => [r.id, r.kind, r.categoryId])).toEqual([
    ['하나머니 결제', 'purchase', null], ['현대카드', 'card_payment', null],
    ['DB손 자동이체', 'purchase', 'insurance'], ['중고거래_네이버', 'purchase', 'shopping'],
  ])
})
