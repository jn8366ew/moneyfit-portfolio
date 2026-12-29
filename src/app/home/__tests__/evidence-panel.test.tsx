// 근거 거래 패널(D4-6). 항목의 금액·건수와 거래가 언제나 같은 자료에서 나온다.
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import { monthData, row } from '../../../../tests/support/month-data'
import type { EvidenceRef } from '../../../domain/evidence'
import type { MonthData } from '../../../server/monthly-analysis'
import { EvidencePanel } from '../evidence-panel'

const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ')
const panel = (evidence: EvidenceRef, data: MonthData = monthData(), sub?: string | null) =>
  renderToStaticMarkup(<EvidencePanel data={data} evidence={evidence} initialSub={sub} onClose={() => {}} onOpenList={() => {}} />)
const food = monthData({ rows: [row('카페1', '3000', { category_id: 'cafe' }), row('밥', '1000', { category_id: 'food' }), row('집', '96000', { category_id: 'housing' })] })

it('대분류의 합계와 세부별 금액, 대분류 대비 비중, 근거 거래를 보인다', () => {
  const html = panel({ type: 'category', id: 'food' }, food)
  const shown = text(html)
  for (const part of ['식비', '2026년 12월', '4,000원', '카페 3,000원 75%', '세부 미지정 1,000원 25%', '거래 2건', '가상 카페1', '가상 밥', '거래 목록에서 보기']) expect(shown).toContain(part)
  expect(html).toContain('is-unset')
  expect(html).toMatch(/role="dialog"/)
})

it('세부를 고르면 거래만 좁히고 대분류 합계는 그대로 둔다', () => {
  const html = panel({ type: 'category', id: 'food' }, food, null)
  expect(text(html)).toContain('세부 미지정 거래 1건 · 1,000원')
  expect(text(html)).toContain('4,000원')
  expect(html).not.toContain('가상 카페1')
  expect(text(html)).toContain('세부 선택 해제')
})

it('소비와 출금 항목도 같은 패널에서 금액과 건수, 거래를 보인다', () => {
  const html = panel({ type: 'outflow', part: 'direct', instrumentId: null })
  for (const part of ['직접 소비', '505,000원', '거래 2건', '가상 월세', '가상 카페']) expect(text(html)).toContain(part)
  expect(html).not.toContain('lf-subs')
})

it('수정해서 남은 거래가 없으면 빈 이유를 알리고 목록으로 보내지 않는다', () => {
  const html = panel({ type: 'category', id: 'food' }, monthData({ rows: [] }))
  expect(text(html)).toContain('남은 근거 거래가 없어요')
  expect(text(html)).not.toContain('거래 목록에서 보기')
})
