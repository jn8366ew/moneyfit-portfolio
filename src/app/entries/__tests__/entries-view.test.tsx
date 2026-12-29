// 거래 정리 화면(D4-9·D6)의 첫 모습. 열고 고르는 동작은 상태 시험과 브라우저 검증에서 본다.
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import type { EntryFilter, EntryView } from '../../../domain/entry-list'

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: () => {} }) }))
const { EntriesView } = await import('../entries-view')

const CATEGORIES = [{ id: 'food', name: '식비', children: [{ id: 'cafe', name: '카페' }] }]
const entry = (id: string, values: Partial<EntryView> = {}): EntryView => ({
  id, day: '2026-12-10', timeKey: '09:30', merchant: '가상 카페', amountKrw: '5000', kind: 'purchase', confirmed: true, bankOutflow: false,
  instrumentId: 'card', source: '현대카드', categoryId: null, note: null, categorySource: values.categoryId ? 'user' : null, kindSource: values.bankOutflow && values.kind !== 'unresolved' ? 'user' : null, ...values,
})
const withdrawal = (id: string, values: Partial<EntryView> = {}) =>
  entry(id, { merchant: '', amountKrw: '805000', kind: 'unresolved', bankOutflow: true, source: '하나은행 계좌', ...values })

const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ')
const noop = async () => ({ ok: false as const, error: 'unavailable' as const })
const view = (entries: EntryView[], filter: EntryFilter = 'all') =>
  renderToStaticMarkup(
    <EntriesView signOut={async () => {}} list={{ generation: 1, entries, rules: [] }} categories={CATEGORIES} filter={filter} save={noop} reload={noop} loadEvidence={noop} forget={noop} match={noop} />,
  )

describe('거래 목록', () => {
  it('전체 거래에서 기존 거래의 상호 자동 분류를 먼저 미리 본다', () => {
    const html = view([withdrawal('a')], 'review')
    expect(text(html)).toContain('상호로 자동 분류')
    expect(text(html)).not.toContain('건 적용')
  })
  it('날짜·거래처·금액·유형·분류·출처·수정 여부를 받은 순서대로 보인다', () => {
    const html = view([entry('a', { categoryId: 'cafe', note: '점심' }), withdrawal('b')])
    const shown = text(html)
    for (const part of ['12.10 (목)', '가상 카페', '5,000원', '식비 · 카페', '점심', '현대카드', '수정됨', '(적요 없음)', '805,000원', '용도 미확인', '하나은행 계좌']) {
      expect(shown).toContain(part)
    }
    expect(shown.indexOf('가상 카페')).toBeLessThan(shown.indexOf('(적요 없음)'))
    expect(html).toContain('is-num')
  })

  it('소비 유형은 은행 출금에서만 바꿀 수 있고, 대분류가 없는 소비는 미분류다', () => {
    expect(view([entry('a')])).not.toContain('유형 바꾸기')
    expect(text(view([entry('a')]))).toContain('미분류')
    expect(view([withdrawal('b')])).toContain('유형 바꾸기')
  })

  it('필터마다 건수를 보이고 고른 필터만 표시한다. 라임 버튼은 고른 거래가 없으면 없다', () => {
    const entries = [entry('a'), withdrawal('b'), entry('c', { categoryId: 'food', merchant: '정리한 상점' })]
    const html = view(entries, 'review')
    const shown = text(html)
    for (const part of ['전체 3', '확인 필요 2', '미분류 1', '용도 미확인 1']) expect(shown).toContain(part)
    expect(html).toMatch(/aria-pressed="true"[^>]*>확인 필요/)
    expect(shown).not.toContain('정리한 상점')
    expect(html).not.toContain('lf-btn--primary')
  })

  it('여러 해의 거래가 섞이면 연도를 함께 보인다', () => {
    expect(text(view([entry('a')]))).not.toContain('2026년')
    expect(text(view([entry('a'), entry('b', { day: '2025-12-10' })]))).toContain('2025년')
  })

  it('많으면 100건씩 보인다', () => {
    const html = view(Array.from({ length: 150 }, (_, i) => entry(`e${i}`)))
    expect(html.match(/<tr data-entry/g)).toHaveLength(100)
    expect(text(html)).toContain('50건 더')
  })
})

describe('빈 상태', () => {
  it('거래가 없는 원장, 검토 완료, 일부만 끝난 필터를 구분한다', () => {
    const none = view([])
    expect(text(none)).toContain('아직 거래가 없어요')
    expect(none).toContain('href="/import"')
    const done = view([entry('a', { categoryId: 'food' })], 'review')
    expect(text(done)).toContain('확인할 거래를 모두 정리했어요')
    expect(done).toContain('홈으로')
    const partly = text(view([withdrawal('b')], 'uncategorized'))
    expect(partly).not.toContain('모두 정리했어요')
    expect(partly).toContain('미분류 거래가 없어요')
  })
})
