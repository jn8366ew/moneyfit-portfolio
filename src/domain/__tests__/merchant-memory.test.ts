// 기억할 대상을 저장 전에 보여 주는 규칙. 대상은 고유한 기억 키마다 하나다.
import { expect, it } from 'vitest'
import type { EntryView } from '../entry-list'
import { type RuleView, isRemembered, planMemory, toRuleViews } from '../merchant-memory'

const CATEGORIES = [{ id: 'food', name: '식비', children: [{ id: 'cafe', name: '카페' }] }, { id: 'other', name: '기타', other: true as const, children: [] }]
const entry = (id: string, values: Partial<EntryView> = {}): EntryView => ({
  id, day: '2026-12-10', timeKey: '09:30', merchant: 'Cafe A', amountKrw: '5000', kind: 'purchase', kindSource: null, confirmed: true, bankOutflow: false,
  instrumentId: 'card', source: '현대카드', categoryId: null, categorySource: null, note: null, ...values,
})
const withdrawal = (id: string, instrumentId: string, values: Partial<EntryView> = {}) =>
  entry(id, { merchant: '적금', kind: 'unresolved', bankOutflow: true, instrumentId, source: `계좌 ${instrumentId}`, ...values })
const food = { field: 'category', value: 'food' } as const
const transfer = { field: 'kind', value: 'own_transfer' } as const
const RULES: RuleView[] = [
  { id: 'r1', field: 'category', merchant: 'cafe a', categoryId: 'cafe', source: null },
  { id: 'r2', field: 'kind', merchant: '적금', instrumentId: 'b1', kind: 'own_transfer', source: '계좌 b1' },
]

it('카테고리는 거래처마다, 유형은 거래처와 금융수단마다 한 번만 기억한다', () => {
  const names = planMemory([entry('a'), entry('b', { merchant: ' cafe  a', instrumentId: 'card2' }), entry('c', { merchant: '가상약국' })], food, CATEGORIES, [])
  expect(names).toEqual({ blocked: null, targets: [{ merchant: 'Cafe A', source: null, previous: null }, { merchant: '가상약국', source: null, previous: null }] })
  const kinds = planMemory([withdrawal('a', 'b1'), withdrawal('b', 'b1'), withdrawal('c', 'b2')], transfer, CATEGORIES, [])
  expect(kinds.targets.map(({ source }) => source)).toEqual(['계좌 b1', '계좌 b2'])
})

it('바뀔 기존 기억을 함께 알린다. 같은 값이면 알리지 않는다', () => {
  expect(planMemory([entry('a')], food, CATEGORIES, RULES).targets[0].previous).toBe(RULES[0])
  expect(planMemory([entry('a')], { field: 'category', value: 'cafe' }, CATEGORIES, RULES).targets[0].previous).toBeNull()
  expect(planMemory([withdrawal('a', 'b1')], transfer, CATEGORIES, RULES).targets[0].previous).toBeNull()
  expect(planMemory([withdrawal('a', 'b1')], { field: 'kind', value: 'purchase' }, CATEGORIES, RULES).targets[0].previous).toBe(RULES[1])
  expect(planMemory([withdrawal('a', 'b2')], { field: 'kind', value: 'purchase' }, CATEGORIES, RULES).targets[0].previous).toBeNull()
})

it('기억할 수 없으면 이유를 준다', () => {
  expect(planMemory([entry('a'), entry('b', { merchant: '' }), entry('c', { merchant: '카카오페이' })], food, CATEGORIES, []).blocked).toContain('2건')
  expect(planMemory([entry('a')], { field: 'category', value: 'other' }, CATEGORIES, []).blocked).toContain('기타')
  expect(planMemory([entry('a')], { field: 'category', value: null }, CATEGORIES, []).blocked).toContain('해제')
  expect(planMemory([withdrawal('a', 'b1'), entry('b')], transfer, CATEGORIES, []).blocked).toContain('은행 출금')
})

it('고른 거래의 거래처가 모두 그 값으로 기억됐는지 본다', () => {
  expect(isRemembered([entry('a')], { field: 'category', value: 'cafe' }, RULES)).toBe(true)
  expect(isRemembered([entry('a')], food, RULES)).toBe(false)
  expect(isRemembered([entry('a'), entry('b', { merchant: '가상약국' })], { field: 'category', value: 'cafe' }, RULES)).toBe(false)
  expect(isRemembered([withdrawal('a', 'b1')], transfer, RULES)).toBe(true)
  expect(isRemembered([withdrawal('a', 'b2')], transfer, RULES)).toBe(false)
})

it('유형 기억에는 금융수단의 현재 별칭을 붙인다', () => {
  const saved = RULES.map((rule) => { const { source, ...rest } = rule; void source; return rest }) as Parameters<typeof toRuleViews>[0]
  expect(toRuleViews(saved, [{ instrument_id: 'b1', alias: '계좌 b1' }])).toEqual(RULES)
  expect(toRuleViews(saved, [])[1].source).toBe('출처 확인 전')
})
