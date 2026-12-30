// 기존 처리 경로가 실제 시스템 오류만 한 번 알리고, 돌려주는 결과는 그대로인지 확인한다.
import { beforeEach, expect, it, vi } from 'vitest'
import { describeError } from '../../src/server/alert/info'
import { LedgerError, toLedgerError } from '../../src/server/db/errors'

vi.mock('server-only', () => ({}))
vi.mock('next/headers', () => ({
  cookies: async () => ({ get: () => ({ value: 'a.b.c' }), set: () => {} }),
  headers: async () => new Headers({ origin: 'https://moneyfit.test' }),
}))
vi.mock('next/navigation', () => ({ redirect: vi.fn() }))
const report = vi.hoisted(() => ({ reportError: vi.fn() }))
vi.mock('../../src/server/alert/report', async () => {
  const { isSystemError } = await import('../../src/server/alert/info')
  // 실제 판정으로 거른 것만 센다.
  return { reportError: (error: unknown, feature: string) => void (isSystemError(error) && report.reportError(error, feature)) }
})
const db = vi.hoisted(() => ({ getUserDb: vi.fn(), openUserLedger: vi.fn() }))
vi.mock('../../src/server/db/ledger', async (original) => ({ ...(await original<object>()), ...db }))
const entries = vi.hoisted(() => ({ updateEntriesCategory: vi.fn(), updateEntriesKind: vi.fn(), updateEntryNote: vi.fn() }))
vi.mock('../../src/server/db/entries', async (original) => ({ ...(await original<object>()), ...entries }))
const imports = vi.hoisted(() => ({ previewImport: vi.fn() }))
vi.mock('../../src/server/db/imports', async (original) => ({ ...(await original<object>()), ...imports }))

const { forgetRule, saveEntryChange } = await import('../../src/app/entry-actions')
const { compareWithLedger } = await import('../../src/app/import-actions')
const { signIn } = await import('../../src/app/actions')
const { completeSignIn, endSession, refreshSignIn } = await import('../../src/server/auth/session')

const CHANGE = { generation: 1, entryIds: ['e'], change: { field: 'note', value: null } }

beforeEach(() => {
  vi.resetAllMocks()
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  db.getUserDb.mockResolvedValue({ userId: 'u', client: {} })
  db.openUserLedger.mockResolvedValue({ userId: 'u', client: {}, generation: 1 })
})

it('원장 동작의 시스템 오류만 기능명과 함께 알린다', async () => {
  for (const [code, error, reported] of [
    ['UNAVAILABLE', 'unavailable', 1],
    ['QUERY_CANCELED', 'unavailable', 1],
    ['CONFLICT', 'conflict', 0],
    ['UNAUTHENTICATED', 'signed_out', 0],
    // DB가 정상적으로 거절한 수정이다.
    ['NOT_ALLOWED', 'invalid', 0],
  ] as const) {
    report.reportError.mockClear()
    const thrown = new LedgerError(code)
    entries.updateEntryNote.mockRejectedValueOnce(thrown)
    await expect(saveEntryChange(CHANGE)).resolves.toEqual({ ok: false, error })
    expect(report.reportError.mock.calls, code).toEqual(reported ? [[thrown, '거래 수정']] : [])
  }
})

it('DB가 돌려준 코드로 권한 장애·업무 거절·쿼리 취소를 구분해 알린다', async () => {
  const id = '00000000-0000-4000-8000-000000000001'
  const actual = await vi.importActual<typeof import('../../src/server/db/entries')>('../../src/server/db/entries')
  entries.updateEntriesKind.mockImplementation(actual.updateEntriesKind)
  const save = { generation: 1, entryIds: [id], change: { field: 'kind', value: 'purchase' } }
  for (const [sqlstate, saved, forgot, reported] of [
    ['42501', 'invalid', 'unavailable', 'PERMISSION_DENIED'],
    ['MF005', 'invalid', 'unavailable', null],
    ['57014', 'unavailable', 'unavailable', 'QUERY_CANCELED'],
  ] as const) {
    report.reportError.mockClear()
    const client = { rpc: async () => ({ data: null, error: { code: sqlstate, message: '가상상점 9,900원' } }) }
    db.openUserLedger.mockResolvedValue({ userId: 'u', client, generation: 1 })
    await expect(saveEntryChange(save), sqlstate).resolves.toEqual({ ok: false, error: saved })
    await expect(forgetRule({ generation: 1, ruleId: id }), sqlstate).resolves.toEqual({ ok: false, error: forgot })
    const alerts = report.reportError.mock.calls.map(([error, feature]) => [describeError(error).code, feature])
    expect(alerts, sqlstate).toEqual(reported ? [[reported, '거래 수정'], [reported, '거래처 기억 해제']] : [])
  }
})

it('가져오기에서 따로 처리하는 쿼리 취소도 한 번 알린다', async () => {
  const thrown = toLedgerError({ code: '57014' })
  imports.previewImport.mockRejectedValueOnce(thrown)
  await expect(compareWithLedger({})).resolves.toEqual({ ok: false, error: 'query_canceled' })
  expect(report.reportError.mock.calls).toEqual([[thrown, '가져오기 대조']])
})

it('접근 확인이 삼키는 장애를 한 번만 알리고 만료·승인 대기는 알리지 않는다', async () => {
  const thrown = new LedgerError('UNAVAILABLE')
  db.openUserLedger.mockRejectedValueOnce(thrown)
  await expect(saveEntryChange(CHANGE)).resolves.toEqual({ ok: false, error: 'unavailable' })
  expect(report.reportError.mock.calls).toEqual([[thrown, '접근 확인']])
  report.reportError.mockClear()
  db.getUserDb.mockRejectedValueOnce(new LedgerError('UNAUTHENTICATED'))
  await saveEntryChange(CHANGE)
  db.openUserLedger.mockRejectedValueOnce(new LedgerError('NO_LEDGER'))
  await saveEntryChange(CHANGE)
  expect(report.reportError).not.toHaveBeenCalled()
})

it('로그인·세션 갱신의 장애는 알리고 만료와 거절은 알리지 않는다', async () => {
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'http://127.0.0.1:59999')
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY', 'k')
  const jar = (value: string) => ({ get: () => value, set: () => {}, delete: () => {} })
  const pkce = Buffer.from(JSON.stringify({ 'sb-127-auth-token-code-verifier': '"v"' })).toString('base64url')
  const callback = new URLSearchParams({ code: 'c' })
  const reply = (status: number, body: object = { error_code: 'bad_code', msg: 'm' }) =>
    vi.stubGlobal('fetch', vi.fn(async () => Response.json(body, { status })))

  reply(400)
  await expect(refreshSignIn(jar('r'))).resolves.toBe('expired')
  await expect(completeSignIn(jar(pkce), callback)).resolves.toBe('failed')
  expect(report.reportError).not.toHaveBeenCalled()

  reply(500)
  await expect(refreshSignIn(jar('r'))).resolves.toBe('unavailable')
  await expect(completeSignIn(jar(pkce), callback)).resolves.toBe('failed')
  vi.stubGlobal('fetch', vi.fn(async () => Promise.reject(new TypeError('x'))))
  await expect(refreshSignIn(jar('r'))).resolves.toBe('unavailable')
  reply(200, {})
  await expect(refreshSignIn(jar('r'))).resolves.toBe('unavailable')
  expect(report.reportError.mock.calls.map(([, feature]) => feature)).toEqual(['세션 갱신', '로그인', '세션 갱신', '세션 갱신'])

  report.reportError.mockClear()
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', '')
  await signIn()
  expect(report.reportError.mock.calls.map(([, feature]) => feature)).toEqual(['로그인'])
})

it('로그아웃의 서버 장애는 알리고 만료와 거절은 알리지 않는다. 쿠키는 요청 전에 지운다', async () => {
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'http://127.0.0.1:59999')
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY', 'k')
  for (const [status, reported] of [[204, 0], [401, 0], [403, 0], [404, 0], [429, 1], [500, 1], [503, 1]] as const) {
    report.reportError.mockClear()
    const steps: string[] = []
    vi.stubGlobal('fetch', vi.fn(async () => {
      steps.push('fetch')
      return new Response(null, { status })
    }))
    await expect(endSession({ get: () => 'a.b.c', set: () => {}, delete: () => void steps.push('delete') })).resolves.toBeUndefined()
    expect(steps.filter((step) => step === 'fetch')).toHaveLength(1)
    expect(steps.at(-1), '쿠키를 먼저 지운다').toBe('fetch')
    expect(steps).toContain('delete')
    expect(report.reportError.mock.calls.map(([error, feature]) => [error.code, feature]), String(status)).toEqual(reported ? [['UNAVAILABLE', '로그아웃']] : [])
  }
})
