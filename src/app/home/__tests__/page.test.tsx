import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, expect, it, vi } from 'vitest'
import { coverageOf, monthData } from '../../../../tests/support/month-data'

vi.mock('server-only', () => ({}))
const gate = vi.hoisted(() => ({ loadGate: vi.fn() }))
vi.mock('../../gate', () => gate)
const analysis = vi.hoisted(() => ({ loadMonthlyAnalysis: vi.fn() }))
vi.mock('../../../server/monthly-analysis', () => analysis)
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: () => {} }) }))
vi.mock('../../actions', () => ({ signOut: async () => {}, checkApproval: async () => ({ status: 'pending' }) }))
vi.mock('../../entry-actions', () => ({ saveEntryChange: async () => {}, loadEvidence: async () => {}, forgetRule: async () => {} }))
vi.mock('../../reset-actions', () => ({ confirmReset: async () => null }))
vi.mock('../../month-actions', () => ({ loadMonth: async () => {} }))

const { default: HomePage } = await import('../page')
const render = async () => renderToStaticMarkup(await HomePage())
const ledger = { userId: 'u', generation: 1 }
const approved = () => gate.loadGate.mockResolvedValue({ view: 'approved', ledger, marker: 'm' })

afterEach(() => {
  vi.resetAllMocks()
})

it('승인된 본인 원장에서 이번 달 분석만 한 번 읽어 홈을 연다', async () => {
  approved()
  analysis.loadMonthlyAnalysis.mockResolvedValue(monthData())
  const html = await render()
  expect(analysis.loadMonthlyAnalysis.mock.calls).toEqual([[ledger]])
  expect(html).toContain('805,000')
  expect(html).toContain('href="/settings"')
  expect(html).not.toContain('owner_id')
})

it('첫 사용, 모두 취소한 원장, 자료 없는 이번 달을 구분한다', async () => {
  approved()
  analysis.loadMonthlyAnalysis.mockResolvedValue(monthData({ rows: [], coverage: [], imported: false }))
  const first = await render()
  for (const part of ['파일을 가져와 시작해요', '2026년 12월']) expect(first).toContain(part)
  analysis.loadMonthlyAnalysis.mockResolvedValue(monthData({ rows: [], coverage: coverageOf([], []) }))
  expect(await render()).toContain('반영된 자료가 없어요')
  const past = [{ start: '2026-10-01', end: '2026-10-31' }]
  analysis.loadMonthlyAnalysis.mockResolvedValue(monthData({ rows: [], coverage: coverageOf(past, past) }))
  expect(await render()).toContain('자료 없음')
})

it('조회가 실패하면 첫 사용이나 0원으로 단정하지 않고, 승인 전이면 조회하지 않는다', async () => {
  approved()
  analysis.loadMonthlyAnalysis.mockRejectedValue(new Error('x'))
  const html = await render()
  expect(html).not.toContain('파일을 가져와 시작해요')
  expect(html).not.toContain('0원')
  expect(html).toContain('다시 시도')
  analysis.loadMonthlyAnalysis.mockClear()
  gate.loadGate.mockResolvedValue({ view: 'pending', userId: 'u', marker: 'm' })
  await render()
  expect(analysis.loadMonthlyAnalysis).not.toHaveBeenCalled()
})

it('빈 원장이라는 이유나 주소만으로 초기화를 마쳤다고 알리지 않는다', async () => {
  approved()
  analysis.loadMonthlyAnalysis.mockResolvedValue(monthData({ rows: [], coverage: [], imported: false }))
  const html = await render()
  expect(html).toContain('파일을 가져와 시작해요')
  expect(html).not.toContain('마쳤어요')
  // 주소의 값을 받지 않는다.
  expect(HomePage).toHaveLength(0)
})
