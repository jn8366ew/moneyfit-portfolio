import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { inspect } from 'node:util'
import { afterEach, expect, it, vi } from 'vitest'
import { getUserDb, openLedger } from '../ledger'

// Next.js는 서버 쪽에서 빈 모듈로 바꾼다. Vitest에는 그 조건이 없어 같은 일을 한다.
vi.mock('server-only', () => ({}))

const ROOT = join(import.meta.dirname, '../../../..')

function listFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((item) =>
    item.isDirectory() ? listFiles(join(dir, item.name)) : [join(dir, item.name)],
  )
}

afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

it('토큰이 없으면 Auth나 DB를 부르지 않고 UNAUTHENTICATED다', async () => {
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'http://127.0.0.1:59999')
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY', 'sb_publishable_unit_test')
  const fetch = vi.fn()
  vi.stubGlobal('fetch', fetch)
  for (const open of [getUserDb, openLedger]) {
    await expect(open('')).rejects.toMatchObject({ name: 'LedgerError', code: 'UNAUTHENTICATED' })
  }
  expect(fetch).not.toHaveBeenCalled()
})

it('종료된 세션의 토큰(session_not_found)은 UNAVAILABLE이 아니라 UNAUTHENTICATED이고 원장을 조회하지 않는다', async () => {
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'http://127.0.0.1:59999')
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY', 'sb_publishable_unit_test')
  const fetch = vi.fn(async () =>
    Response.json(
      { code: 403, error_code: 'session_not_found', msg: 'Session from session_id claim in JWT does not exist' },
      { status: 403 },
    ),
  )
  vi.stubGlobal('fetch', fetch)
  for (const open of [getUserDb, openLedger]) {
    await expect(open('ended.session.token')).rejects.toMatchObject({ name: 'LedgerError', code: 'UNAUTHENTICATED' })
  }
  for (const [input] of fetch.mock.calls as unknown as [RequestInfo | URL][]) {
    expect(String(input instanceof Request ? input.url : input)).toContain('/auth/v1/user')
  }
})

// 모든 가상 토큰에 넣는 표식. 오류와 콘솔 출력 어디에도 나오면 안 된다.
const MARK = 'VIRTUALTOKENMARK7391'

function stubConsole() {
  const methods = ['log', 'info', 'warn', 'error', 'debug', 'trace'] as const
  return methods.map((method) => vi.spyOn(console, method).mockImplementation(() => {}))
}

/** 오류 객체가 드러낼 수 있는 모든 문자열(메시지, 스택, 원인, 숨은 속성 포함). */
function dump(value: unknown): string {
  const error = value as Error
  return [inspect(value, { depth: 6, showHidden: true }), String(error?.message), String(error?.stack), inspect(error?.cause)].join('\n')
}

it('HTTP 헤더에 쓸 수 없는 문자나 JWT 모양이 아닌 토큰은 요청 전에 UNAUTHENTICATED로 거절하고 토큰 원문을 남기지 않는다', async () => {
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'http://127.0.0.1:59999')
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY', 'sb_publishable_unit_test')
  const fetch = vi.fn()
  vi.stubGlobal('fetch', fetch)
  const spies = stubConsole()
  const tokens = {
    newline: `head.${MARK}.sig\nX-Injected: 1`,
    carriageReturn: `head.${MARK}.sig\r\nX-Injected: 1`,
    korean: `head.${MARK}한글.sig`,
    space: `head.${MARK} .sig`,
    nul: `head.${MARK}\u0000.sig`,
    notJwt: `${MARK}-opaque`,
    emptyPart: `head..${MARK}`,
    fourParts: `head.${MARK}.sig.extra`,
  }
  for (const [name, token] of Object.entries(tokens)) {
    for (const open of [getUserDb, openLedger]) {
      const error = await open(token).then(
        () => null,
        (reason: unknown) => reason,
      )
      expect(error, name).toMatchObject({ name: 'LedgerError', code: 'UNAUTHENTICATED', message: 'UNAUTHENTICATED' })
      expect(dump(error), name).not.toContain(MARK)
    }
  }
  expect(fetch).not.toHaveBeenCalled()
  expect(inspect(spies.flatMap((spy) => spy.mock.calls), { depth: 8 })).not.toContain(MARK)
})

it('클라이언트를 만들다 난 예외도 LedgerError로 바꾸고 토큰 원문을 남기지 않는다', async () => {
  // SDK가 createClient에서 주소 형식을 거절해 예외를 던지는 설정이다.
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'not a url')
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY', 'sb_publishable_unit_test')
  const fetch = vi.fn()
  vi.stubGlobal('fetch', fetch)
  const spies = stubConsole()
  for (const open of [getUserDb, openLedger]) {
    const error = await open(`head.${MARK}.sig`).then(
      () => null,
      (reason: unknown) => reason,
    )
    expect(error).toMatchObject({ name: 'LedgerError', code: 'UNAVAILABLE', message: 'UNAVAILABLE' })
    expect(dump(error)).not.toContain(MARK)
  }
  expect(fetch).not.toHaveBeenCalled()
  expect(inspect(spies.flatMap((spy) => spy.mock.calls), { depth: 8 })).not.toContain(MARK)
})

it('Auth 서버의 응답을 재로그인이 필요한 거절과 일시적 장애로 나눈다. 요청 제한(429)은 UNAVAILABLE이다', async () => {
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'http://127.0.0.1:59999')
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY', 'sb_publishable_unit_test')
  const spies = stubConsole()
  const cases = [
    { status: 429, error_code: 'over_request_rate_limit', expected: 'UNAVAILABLE' },
    { status: 401, error_code: 'bad_jwt', expected: 'UNAUTHENTICATED' },
    { status: 403, error_code: 'session_not_found', expected: 'UNAUTHENTICATED' },
    { status: 500, error_code: 'unexpected_failure', expected: 'UNAVAILABLE' },
  ]
  for (const { status, error_code, expected } of cases) {
    const fetch = vi.fn(async () => Response.json({ code: status, error_code, msg: 'virtual' }, { status }))
    vi.stubGlobal('fetch', fetch)
    for (const open of [getUserDb, openLedger]) {
      const error = await open(`head.${MARK}.sig`).then(
        () => null,
        (reason: unknown) => reason,
      )
      expect(error, String(status)).toMatchObject({ name: 'LedgerError', code: expected })
      expect(dump(error), String(status)).not.toContain(MARK)
    }
    expect(fetch).toHaveBeenCalled()
    for (const [input] of fetch.mock.calls as unknown as [RequestInfo | URL][]) {
      expect(String(input instanceof Request ? input.url : input)).toContain('/auth/v1/user')
    }
  }
  expect(inspect(spies.flatMap((spy) => spy.mock.calls), { depth: 8 })).not.toContain(MARK)
})

it('src 아래 코드는 관리 키 이름을 참조하지 않는다', () => {
  const pattern = new RegExp(['service[_-]?role', 'secret[_-]?key', 'sb_' + 'secret', 'service[_-]?key'].join('|'), 'i')
  const offenders = listFiles(join(ROOT, 'src'))
    .filter((file) => pattern.test(readFileSync(file, 'utf8')))
    .map((file) => relative(ROOT, file))
  expect(offenders).toEqual([])
})

it('서버 데이터 접근 모듈의 모든 파일이 server-only를 가져와 클라이언트 번들에 들어가지 않는다', () => {
  const files = listFiles(join(ROOT, 'src/server/db')).filter((file) => /\.tsx?$/.test(file) && !/\.test\.tsx?$/.test(file))
  expect(files.length).toBeGreaterThan(0)
  for (const file of files) {
    expect(readFileSync(file, 'utf8'), relative(ROOT, file)).toMatch(/^import 'server-only'$/m)
  }
})
