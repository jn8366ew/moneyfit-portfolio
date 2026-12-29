// 월별 홈의 첫 모습. 달 이동·패널·저장은 상태 시험과 브라우저 검증에서 본다.
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it, vi } from 'vitest'
import { coverageOf, monthData, row } from '../../../../tests/support/month-data'
import type { MonthData } from '../../../server/monthly-analysis'
import { type HomeState, homeReducer, initHome } from '../home-state'

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: () => {} }) }))
const { MonthlyHome, MonthNotice, ReviewBar } = await import('../monthly-home')

const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ')
const noop = async () => ({ ok: false as const, error: 'unavailable' as const })
const home = (data: MonthData, state?: HomeState) =>
  renderToStaticMarkup(<MonthlyHome initial={data} initialState={state} signOut={async () => {}} loadMonth={noop} save={noop} loadEvidence={noop} forget={noop} />)

it('확인된 소비와 총출금, 도넛과 그 달의 거래 목록을 한 화면에 둔다', () => {
  const html = home(monthData())
  const shown = text(html)
  for (const part of ['2026년 12월', '805,000', '1,155,000원', '카테고리별 소비', '계좌 출금', '거래 목록', '가상 월세']) expect(shown).toContain(part)
  expect(html.indexOf('lf-spend')).toBeLessThan(html.indexOf('lf-donut'))
  expect(html.indexOf('lf-donut')).toBeLessThan(html.indexOf('lf-accts'))
  expect(html.indexOf('lf-accts')).toBeLessThan(html.indexOf('mf-entries'))
  // 라임 버튼은 상단의 파일 가져오기 하나다.
  expect(html.match(/lf-btn--primary/g)).toHaveLength(1)
  expect(html).toMatch(/lf-btn--primary[^>]*href="\/import"/)
  expect(html).toMatch(/href="\/entries">전체 거래/)
})

it('금융수단마다 조회 범위와 마지막 가져온 시각, 빠진 기간을 보인다', () => {
  const shown = text(home(monthData({ coverage: coverageOf([{ start: '2026-12-01', end: '2026-12-20' }]) })))
  for (const part of ['현대카드 자료 2026.12.01 ~ 2026.12.20', '2027.01.01 00:30', '자료 누락', '현대카드 2026.12.21 ~ 2026.12.31']) expect(shown).toContain(part)
  expect(text(home(monthData()))).not.toContain('자료 누락')
})

it('자료 없는 달은 0원 대신 마지막 기록 기간으로 안내하고, 무지출은 0원으로 보인다', () => {
  const october = [{ start: '2026-10-01', end: '2026-10-31' }]
  const none = home(monthData({ rows: [], coverage: coverageOf(october, october) }))
  for (const part of ['자료 없음', '2026.10.01 ~ 2026.10.31', '2026년 10월 보기']) expect(text(none)).toContain(part)
  expect(text(none)).not.toMatch(/(^|[^\d,])0\s*원/)
  expect(text(home(monthData({ rows: [] })))).toMatch(/확인된 소비 0 원/)
})

it('달을 바꾸는 동안에는 뼈대만 보이고 이전 금액과 0원을 보이지 않는다', () => {
  const data = monthData()
  const loading = homeReducer(initHome(data), { type: 'requested', month: '2026-11', request: 1, keep: false })
  const html = home(data, loading)
  expect(html).toContain('lf-skel')
  expect(text(html)).toContain('2026년 11월')
  expect(text(html)).not.toMatch(/805,000|(^|\s)0\s*원|가상 월세/)
  const failed = home(data, homeReducer(loading, { type: 'received', request: 1, result: { ok: false, error: 'unavailable' } }))
  expect(failed.match(/role="alert"/g)).toHaveLength(1)
  expect(text(failed)).toContain('다시 시도')
  expect(text(failed)).not.toContain('805,000')
})

it('저장은 됐지만 합계를 다시 읽지 못하면 그 사실과 다시 시도를 알린다', () => {
  const data = monthData()
  const shown = text(home(data, homeReducer(initHome(data), { type: 'totals', month: '2026-12', status: 'failed' })))
  expect(shown).toContain('저장한 변경은 그대로예요')
  expect(shown).toContain('다시 시도')
})

it('다른 달에 끝나지 않은 입력이 있으면 그 달로 돌아갈 수 있게 한다', () => {
  const html = renderToStaticMarkup(<MonthNotice months={['2026-11']} onGo={() => {}} />)
  expect(text(html)).toContain('2026년 11월')
  expect(html).toContain('<button')
  expect(renderToStaticMarkup(<MonthNotice months={[]} onGo={() => {}} />)).toBe('')
})

it('확인 필요는 선택한 달의 건수와 금액, 다른 달에도 남으면 전체 건수를 보인다', () => {
  const bar = (data: MonthData, currentMonth = '2026-12') => renderToStaticMarkup(<ReviewBar data={data} currentMonth={currentMonth} onReview={() => {}} />)
  const rows = [row('가', '4000'), row('나', '5000')]
  const only = bar(monthData({ rows, reviewTotal: 2 }))
  for (const part of ['확인 필요', '이번 달', '2건', '9,000원', '검토하기']) expect(text(only)).toContain(part)
  expect(only).not.toContain('전체 보기')
  expect(only).not.toContain('lf-btn--primary')
  const more = bar(monthData({ rows, reviewTotal: 7 }), '2027-01')
  expect(text(more)).toContain('12월')
  expect(text(more)).toContain('전체 7건')
  expect(more).toMatch(/href="\/entries\?filter=review"[^>]*>전체 보기/)
  // 이 달이 0건이어도 다른 달의 검토를 잇는다.
  const others = bar(monthData({ rows: [], reviewTotal: 3 }))
  expect(text(others)).toContain('전체 3건')
  expect(others).toContain('전체 보기')
  expect(others).not.toContain('검토하기')
  expect(bar(monthData({ rows: [], reviewTotal: 0 }))).toBe('')
})

it.each(['refreshing', 'failed'] as const)('최신 근거를 확인할 수 없으면(%s) 근거 목록의 수정을 막고, 일반 목록은 막지 않는다', (status) => {
  const data = monthData()
  const stale = homeReducer(initHome(data), { type: 'totals', month: '2026-12', status })
  const scoped = home(data, homeReducer(stale, { type: 'scoped', ref: { type: 'category', id: 'food' } }))
  expect(scoped.match(/<tr data-entry/g)).toHaveLength(1)
  expect(scoped).toMatch(/<input type="checkbox"[^>]*disabled=""/)
  const list = text(scoped.slice(scoped.indexOf('id="list-title"')))
  if (status === 'failed') for (const part of ['최신 근거 거래를 확인하지 못했어요', '저장한 변경은 그대로예요', '다시 시도', '이전 목록으로']) expect(list).toContain(part)
  else expect(list).toContain('최신 근거 거래를 확인하는 중')
  const general = home(data, stale)
  expect(general).not.toMatch(/<input type="checkbox"[^>]*disabled=""/)
  expect(text(general.slice(general.indexOf('id="list-title"')))).not.toContain('최신 근거 거래')
})
