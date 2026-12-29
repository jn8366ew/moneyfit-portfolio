// 홈의 월 조회. 승인된 본인 원장에서 선택한 달만 읽는다.
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { LedgerError } from '../../server/db/errors'

vi.mock('server-only', () => ({}))
vi.mock('next/headers', () => ({ cookies: async () => ({ get: () => ({ value: 'a.b.c' }) }) }))
const access = vi.hoisted(() => ({ checkAccess: vi.fn() }))
vi.mock('../../server/auth/access', () => access)
const analysis = vi.hoisted(() => ({ loadMonthlyAnalysis: vi.fn() }))
vi.mock('../../server/monthly-analysis', () => analysis)

const { loadMonth } = await import('../month-actions')
const ledger = { userId: 'u', generation: 2 }

beforeEach(() => {
  access.checkAccess.mockResolvedValue({ status: 'approved', ledger })
})
afterEach(() => {
  vi.resetAllMocks()
})

it('선택한 달의 분석만 본인 원장에서 읽는다', async () => {
  analysis.loadMonthlyAnalysis.mockResolvedValue({ month: '2026-11', generation: 2 })
  await expect(loadMonth('2026-11')).resolves.toEqual({ ok: true, month: '2026-11', generation: 2 })
  expect(analysis.loadMonthlyAnalysis).toHaveBeenCalledWith(ledger, '2026-11')
})

it('문자열이 아닌 달은 이번 달로 바꾸지 않고 거절하며, 조회 실패와 미래 월은 코드로 알린다', async () => {
  for (const input of [undefined, null, 202611, ['2026-11']]) await expect(loadMonth(input)).resolves.toEqual({ ok: false, error: 'invalid' })
  expect(analysis.loadMonthlyAnalysis).not.toHaveBeenCalled()
  analysis.loadMonthlyAnalysis.mockRejectedValueOnce(new LedgerError('INVALID_INPUT'))
  await expect(loadMonth('2999-01')).resolves.toEqual({ ok: false, error: 'invalid' })
  analysis.loadMonthlyAnalysis.mockRejectedValueOnce(new Error('원문'))
  await expect(loadMonth('2026-11')).resolves.toEqual({ ok: false, error: 'unavailable' })
  access.checkAccess.mockResolvedValue({ status: 'signed-out' })
  await expect(loadMonth('2026-11')).resolves.toEqual({ ok: false, error: 'signed_out' })
})
