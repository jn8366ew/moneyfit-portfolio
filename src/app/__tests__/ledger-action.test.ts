// 서버 동작의 공통 관문. 요청마다 접근을 다시 확인하고 오류를 코드로만 바꾸는지 본다.
import { afterEach, expect, it, vi } from 'vitest'
import { LedgerError } from '../../server/db/errors'

vi.mock('server-only', () => ({}))
vi.mock('next/headers', () => ({ cookies: async () => ({ get: (name: string) => (name === 'mf-access' ? { value: 'a.b.c' } : undefined) }) }))
const access = vi.hoisted(() => ({ checkAccess: vi.fn() }))
vi.mock('../../server/auth/access', () => access)

const { withLedger } = await import('../ledger-action')

afterEach(() => {
  vi.resetAllMocks()
})

it('승인된 원장만 넘기고 요청마다 다시 확인한다', async () => {
  const ledger = { userId: 'u' }
  access.checkAccess.mockResolvedValue({ status: 'approved', ledger })
  const run = vi.fn(async () => ({ ok: true as const }))
  await withLedger('가상 기능', run)
  await withLedger('가상 기능', run)
  expect(run).toHaveBeenCalledWith(ledger)
  expect(access.checkAccess).toHaveBeenCalledTimes(2)
  expect(access.checkAccess).toHaveBeenCalledWith('a.b.c')
})

it('승인되지 않으면 실행하지 않고, 오류는 원문 없이 코드로 바꾼다', async () => {
  const run = vi.fn()
  for (const [status, error] of [['signed-out', 'signed_out'], ['unauthenticated', 'signed_out'], ['pending', 'not_approved'], ['unavailable', 'unavailable']] as const) {
    access.checkAccess.mockResolvedValue({ status })
    await expect(withLedger('가상 기능', run)).resolves.toEqual({ ok: false, error })
  }
  expect(run).not.toHaveBeenCalled()

  access.checkAccess.mockResolvedValue({ status: 'approved', ledger: {} })
  for (const [thrown, error] of [[new LedgerError('CONFLICT'), 'conflict'], [new LedgerError('NOT_ALLOWED'), 'unavailable'], [new Error('가상상점'), 'unavailable']] as const) {
    await expect(withLedger('가상 기능', () => Promise.reject(thrown))).resolves.toEqual({ ok: false, error })
  }
})
