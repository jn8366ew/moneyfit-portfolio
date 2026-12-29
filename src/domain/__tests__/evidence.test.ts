// 분석 항목과 근거 거래의 연결, 비중 표시(D4-5·D4-6). PRD 4장의 가상 예시를 쓴다.
import { describe, expect, it } from 'vitest'
import type { Category } from '../../server/db/categories'
import type { EffectiveEntry } from '../../server/db/entries'
import { type EvidenceRef, evidenceKey, findEvidence, formatShare, shareOf } from '../evidence'
import { analyzeMonth } from '../monthly-analysis'

const row = (id: string, amount: string, values: Partial<EffectiveEntry>): EffectiveEntry => ({
  owner_id: 'owner', entry_id: id, day: '2026-12-10', time_key: '09:30', merchant: `가상 ${id}`, amount_krw: amount,
  original_amount: null, original_currency: null, status: 'confirmed', kind: 'purchase', source: 'file', instrument_id: 'card',
  category_id: null, category_source: null, note: null, is_fixed: false, hold_state: null, hold_reason: null,
  outflow_krw: null, outflow_day: null, outflow_instrument_id: null, kind_source: null, ...values,
})
const withdrawal = (id: string, amount: string, kind: EffectiveEntry['kind'], values: Partial<EffectiveEntry> = {}) =>
  row(id, amount, { kind, instrument_id: 'bank', outflow_krw: amount, outflow_day: '2026-12-10', outflow_instrument_id: 'bank', ...values })
const CATEGORIES: Category[] = [
  { id: 'food', parent_id: null, code: 'food', name: '식비' },
  { id: 'cafe', parent_id: 'food', code: 'food.cafe', name: '카페' },
  { id: 'housing', parent_id: null, code: 'housing', name: '주거' },
]
const DECEMBER = [{ start: '2026-12-01', end: '2026-12-31' }]
const analysis = analyzeMonth({
  month: '2026-12', today: '2027-01-15', categories: CATEGORIES, unused: [], reviewTotal: 2,
  rows: [
    withdrawal('월세', '500000', 'purchase', { category_id: 'housing' }), withdrawal('카페', '5000', 'purchase', { category_id: 'cafe' }),
    withdrawal('대금', '420000', 'card_payment'), withdrawal('적금', '200000', 'own_transfer'), withdrawal('미확인', '30000', 'unresolved'),
    row('쇼핑', '300000', {}),
  ],
  coverage: [
    { instrumentId: 'card', institution: 'hyundai_card', alias: '현대카드', periods: DECEMBER, lastImportedAt: null },
    { instrumentId: 'bank', institution: 'hana_bank', alias: '하나은행 계좌', periods: DECEMBER, lastImportedAt: null },
  ],
})
const NAMES = [{ id: 'food', name: '식비', children: [{ id: 'cafe', name: '카페' }] }, { id: 'housing', name: '주거', children: [] }]
const find = (ref: EvidenceRef) => findEvidence(analysis, NAMES, ref)
const shown = (ref: EvidenceRef) => {
  const { title, item } = find(ref)
  expect(item.count).toBe(item.lines.length)
  return [title, item.amountKrw, item.lines.map((line) => line.entry.id)]
}

describe('근거 찾기', () => {
  it('소비와 출금의 모든 구성에서 화면 금액과 같은 근거를 준다', () => {
    expect(shown({ type: 'spending', part: 'total' })).toEqual(['확인된 소비', '805000', ['월세', '카페', '쇼핑']])
    expect(shown({ type: 'spending', part: 'card' })).toEqual(['카드 소비', '300000', ['쇼핑']])
    expect(shown({ type: 'spending', part: 'account' })).toEqual(['계좌 소비', '505000', ['월세', '카페']])
    expect(shown({ type: 'outflow', part: 'total', instrumentId: null })[1]).toBe('1155000')
    expect(shown({ type: 'outflow', part: 'direct', instrumentId: null })).toEqual(['직접 소비', '505000', ['월세', '카페']])
    expect(shown({ type: 'outflow', part: 'cardPayment', instrumentId: null })[1]).toBe('420000')
    expect(shown({ type: 'outflow', part: 'ownTransfer', instrumentId: null })[1]).toBe('200000')
    expect(shown({ type: 'outflow', part: 'unresolved', instrumentId: 'bank' })).toEqual(['하나은행 계좌 · 용도 미확인', '30000', ['미확인']])
  })

  it('대분류, 세부, 세부 미지정, 미분류를 구분한다', () => {
    expect(shown({ type: 'category', id: 'food' })).toEqual(['식비', '5000', ['카페']])
    expect(shown({ type: 'category', id: 'food', sub: 'cafe' })).toEqual(['식비 · 카페', '5000', ['카페']])
    expect(shown({ type: 'category', id: 'housing', sub: null })).toEqual(['주거 · 세부 미지정', '500000', ['월세']])
    expect(shown({ type: 'category', id: null })).toEqual(['미분류', '300000', ['쇼핑']])
  })

  it('수정한 뒤 남은 거래가 없는 항목은 이름을 유지하고 빈 근거를 준다', () => {
    expect(shown({ type: 'category', id: 'food', sub: null })).toEqual(['식비 · 세부 미지정', '0', []])
    expect(shown({ type: 'outflow', part: 'total', instrumentId: '없는 계좌' }).slice(1)).toEqual([null, []])
  })
})

describe('비중', () => {
  it('0% 초과 1% 미만은 ‘1% 미만’, 1% 이상은 정수로 반올림한다', () => {
    expect([shareOf('9', '1000'), shareOf('10', '1000'), shareOf('145', '1000'), shareOf('1000', '1000'), shareOf('0', '1000')].map(formatShare)).toEqual(['1% 미만', '1%', '15%', '100%', '0%'])
    expect(formatShare(shareOf('9999', '1000000'))).toBe('1% 미만')
  })

  it('비중이 아주 작아도 0%로 쓰지 않고, 분모가 없으면 비중이 없다', () => {
    expect(formatShare(shareOf('1', '9007199254740993'))).toBe('1% 미만')
    expect(shareOf('0', '0')).toBe(0)
    expect(shareOf(null, null)).toBe(0)
  })
})

it('근거 열쇠는 항목과 계좌마다 다르다. 닫은 패널의 초점을 돌려줄 자리를 찾는 데 쓴다', () => {
  const keys = ([
    { type: 'spending', part: 'total' }, { type: 'category', id: 'food', sub: 'cafe' }, { type: 'category', id: null },
    { type: 'outflow', part: 'total', instrumentId: null }, { type: 'outflow', part: 'total', instrumentId: 'bank' },
  ] satisfies EvidenceRef[]).map(evidenceKey)
  expect(keys).toEqual(['spending:total', 'category:food', 'category:none', 'outflow:total:all', 'outflow:total:bank'])
})
