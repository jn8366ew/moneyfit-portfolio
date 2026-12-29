// 초기화의 서버 동작. 확인한 값만 그대로 보내고, 실제로 지웠을 때만 세션 표식을 바꾸는지 본다.
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { LedgerError } from '../../server/db/errors'

vi.mock('server-only', () => ({}))
const jar = vi.hoisted(() => ({ set: vi.fn(), get: () => ({ value: 'a.b.c' }) }))
vi.mock('next/headers', () => ({ cookies: async () => jar }))
const access = vi.hoisted(() => ({ checkAccess: vi.fn() }))
vi.mock('../../server/auth/access', () => access)
const reset = vi.hoisted(() => ({ previewResets: vi.fn(), readCompletedReset: vi.fn(), resetLedger: vi.fn() }))
vi.mock('../../server/db/reset', () => reset)

const { closeOtherTabs, confirmReset, loadResetPreviews, resetData } = await import('../reset-actions')

const ledger = { userId: 'u', generation: 5 }
const REQUEST = { scope: 'entries', generation: 1, confirmation: '초기화', comparison: 'a'.repeat(64), requestId: 'a0000000-0000-4000-8000-000000000001' }
const PREVIEWS = { entries: { scope: 'entries' }, all: { scope: 'all' } }

beforeEach(() => {
  access.checkAccess.mockResolvedValue({ status: 'approved', ledger })
  reset.previewResets.mockResolvedValue(PREVIEWS)
  reset.readCompletedReset.mockResolvedValue(null)
})
afterEach(() => {
  vi.resetAllMocks()
  vi.unstubAllEnvs()
})

it('두 범위의 미리보기를 함께 돌려주고 지우지 않는다', async () => {
  await expect(loadResetPreviews()).resolves.toEqual({ ok: true, previews: PREVIEWS, completed: null })
  expect(reset.readCompletedReset).not.toHaveBeenCalled()
  expect(reset.resetLedger).not.toHaveBeenCalled()
  expect(jar.set).not.toHaveBeenCalled()
})

it('사용자가 확인한 세대와 비교값을 바꾸지 않고 한 번 보내고, 끝나면 다른 탭을 닫을 새 표식을 준다', async () => {
  vi.stubEnv('NODE_ENV', 'production')
  reset.resetLedger.mockResolvedValue({ scope: 'entries', status: 'reset' })
  await expect(resetData(REQUEST)).resolves.toEqual({ ok: true, status: 'reset' })
  expect(reset.resetLedger).toHaveBeenCalledExactlyOnceWith(ledger, REQUEST)
  expect(reset.previewResets).not.toHaveBeenCalled()
  // 토큰은 건드리지 않아 로그인이 유지된다.
  expect(jar.set).toHaveBeenCalledExactlyOnceWith('mf-sid', expect.stringMatching(/^[A-Za-z0-9_-]{22}$/), expect.objectContaining({ httpOnly: false, secure: true, sameSite: 'lax', path: '/' }))
})

it('대상이 달라졌거나 실패하면 최신 내용이나 코드만 돌려주고 표식을 그대로 둔다', async () => {
  reset.resetLedger.mockResolvedValue({ status: 'needs_review', previews: PREVIEWS })
  await expect(resetData(REQUEST)).resolves.toEqual({ ok: true, status: 'needs_review', previews: PREVIEWS })
  for (const [code, error] of [['STALE_LEDGER', 'changed'], ['INVALID_INPUT', 'invalid'], ['UNAVAILABLE', 'unavailable']] as const) {
    reset.resetLedger.mockRejectedValue(new LedgerError(code))
    await expect(resetData(REQUEST)).resolves.toEqual({ ok: false, error })
  }
  expect(jar.set).not.toHaveBeenCalled()
})

it('형식이 다른 요청, 로그인 만료와 승인 대기에서는 아무것도 하지 않는다', async () => {
  for (const input of [null, {}, { ...REQUEST, scope: 'files' }, { ...REQUEST, ownerId: 'x' }, { ...REQUEST, confirmation: undefined }, { ...REQUEST, requestId: 'x' }]) {
    await expect(resetData(input)).resolves.toEqual({ ok: false, error: 'invalid' })
  }
  for (const [status, error] of [['unauthenticated', 'signed_out'], ['pending', 'not_approved']] as const) {
    access.checkAccess.mockResolvedValue({ status, userId: 'u' })
    await expect(resetData(REQUEST)).resolves.toEqual({ ok: false, error })
    await expect(loadResetPreviews()).resolves.toEqual({ ok: false, error })
    await expect(confirmReset(REQUEST.requestId)).resolves.toBeNull()
    await closeOtherTabs()
  }
  expect(reset.resetLedger).not.toHaveBeenCalled()
  expect(jar.set).not.toHaveBeenCalled()
})

it('조회로 초기화를 확인한 뒤에도 다른 탭을 닫을 새 표식을 준다', async () => {
  await closeOtherTabs()
  expect(jar.set).toHaveBeenCalledTimes(1)
  expect(reset.resetLedger).not.toHaveBeenCalled()
})

it('응답을 잃은 요청은 미리보기를 읽은 다음에 완료 기록을 확인한다', async () => {
  // 기록을 먼저 읽으면 그 사이 끝난 초기화를 ‘세대만 바뀐 원장’으로 오인한다.
  const order: string[] = []
  reset.previewResets.mockImplementation(async () => (order.push('previews'), PREVIEWS))
  reset.readCompletedReset.mockImplementation(async () => (order.push('record'), 'all'))
  await expect(loadResetPreviews(REQUEST.requestId)).resolves.toEqual({ ok: true, previews: PREVIEWS, completed: 'all' })
  expect(order).toEqual(['previews', 'record'])
  expect(reset.readCompletedReset).toHaveBeenCalledExactlyOnceWith(ledger, REQUEST.requestId)
})

it('완료 안내는 현재 로그인한 사용자의 기록으로만 확인하고, 형식이 다르거나 실패하면 알리지 않는다', async () => {
  reset.readCompletedReset.mockResolvedValue('entries')
  await expect(confirmReset(REQUEST.requestId)).resolves.toBe('entries')
  expect(reset.readCompletedReset).toHaveBeenCalledExactlyOnceWith(ledger, REQUEST.requestId)
  for (const input of [null, 'all', { requestId: REQUEST.requestId }]) await expect(confirmReset(input)).resolves.toBeNull()
  reset.readCompletedReset.mockRejectedValue(new LedgerError('UNAVAILABLE'))
  await expect(confirmReset(REQUEST.requestId)).resolves.toBeNull()
  expect(jar.set).not.toHaveBeenCalled()
})
