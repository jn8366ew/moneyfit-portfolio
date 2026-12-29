import { inspect } from 'node:util'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { type CookieJar, type CookieOptions, SESSION_COOKIES } from '../cookies'
import { beginSignIn, completeSignIn, endSession, isExpired, refreshSignIn } from '../session'

// Next.js는 서버 쪽에서 빈 모듈로 바꾼다. Vitest에는 그 조건이 없어 같은 일을 한다.
vi.mock('server-only', () => ({}))

const URL_BASE = 'http://127.0.0.1:59999'
// 가상 코드·토큰에 넣는 표식. 화면으로 가는 값, 오류, 콘솔 어디에도 나오면 안 된다.
const MARK = 'VIRTUALSECRETMARK5520'

type Op = { op: 'set'; name: string; value: string; options: CookieOptions } | { op: 'delete'; name: string; path: string }

/** 쿠키 변경을 기록하는 가상 쿠키 저장소. */
function jar(initial: Record<string, string> = {}): CookieJar & { ops: Op[]; values: Map<string, string> } {
  const values = new Map(Object.entries(initial))
  const ops: Op[] = []
  return {
    ops,
    values,
    get: (name) => values.get(name),
    set: (name, value, options) => {
      values.set(name, value)
      ops.push({ op: 'set', name, value, options })
    },
    delete: (name, path) => {
      values.delete(name)
      ops.push({ op: 'delete', name, path })
    },
  }
}

function jwt(payload: Record<string, unknown>): string {
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url')
  return `${encode({ alg: 'HS256', typ: 'JWT' })}.${encode(payload)}.c2lnbmF0dXJl${MARK}`
}

const now = () => Math.floor(Date.now() / 1000)

function sessionBody(tag: string) {
  return {
    access_token: jwt({ sub: '11111111-1111-4111-8111-111111111111', exp: now() + 3600, tag }),
    refresh_token: `refresh-${tag}-${MARK}`,
    expires_in: 3600,
    token_type: 'bearer',
    user: { id: '11111111-1111-4111-8111-111111111111', aud: 'authenticated', app_metadata: {}, user_metadata: {}, created_at: '2026-12-21T00:00:00Z' },
  }
}

function requestUrl(input: unknown): string {
  return String(input instanceof Request ? input.url : input)
}

let spies: ReturnType<typeof vi.spyOn>[] = []

beforeEach(() => {
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', URL_BASE)
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY', 'sb_publishable_unit_test')
  spies = (['log', 'info', 'warn', 'error', 'debug', 'trace'] as const).map((m) =>
    vi.spyOn(console, m).mockImplementation(() => {}),
  )
})

afterEach(() => {
  // 어떤 경로에서도 코드·토큰 원문을 콘솔에 남기지 않는다.
  for (const spy of spies) expect(inspect(spy.mock.calls, { depth: 8 })).not.toContain(MARK)
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

it('로그인 시작은 Google 인증 주소를 돌려주고 PKCE 검증값은 주소가 아닌 콜백 전용 httpOnly 쿠키에만 둔다', async () => {
  const fetch = vi.fn()
  vi.stubGlobal('fetch', fetch)
  const cookies = jar()
  const url = new URL(await beginSignIn(cookies, 'http://127.0.0.1:3000'))

  expect(url.origin + url.pathname).toBe(`${URL_BASE}/auth/v1/authorize`)
  expect(url.searchParams.get('provider')).toBe('google')
  expect(url.searchParams.get('redirect_to')).toBe('http://127.0.0.1:3000/auth/callback')
  expect(url.searchParams.get('code_challenge_method')).toBe('s256')
  expect(url.searchParams.get('code_challenge')).toMatch(/^[A-Za-z0-9_-]{43}$/)
  expect(fetch).not.toHaveBeenCalled()

  expect(cookies.ops).toHaveLength(1)
  const [op] = cookies.ops
  expect(op).toMatchObject({ op: 'set', name: SESSION_COOKIES.pkce })
  if (op.op !== 'set') throw new Error('unreachable')
  expect(op.options).toMatchObject({ httpOnly: true, sameSite: 'lax', path: '/auth/callback' })
  expect(op.options.maxAge).toBeLessThanOrEqual(600)
  // 검증값 원문은 인증 주소에 실리지 않는다.
  const stored = JSON.parse(Buffer.from(op.value, 'base64url').toString('utf8')) as Record<string, string>
  expect(Object.keys(stored).length).toBeGreaterThan(0)
  for (const value of Object.values(stored)) {
    expect(url.toString()).not.toContain(JSON.parse(value) as string)
  }
})

it('로그인 시작은 http(s)가 아닌 출처를 거절한다', async () => {
  vi.stubGlobal('fetch', vi.fn())
  for (const origin of ['', 'javascript:alert(1)', 'not a url']) {
    await expect(beginSignIn(jar(), origin)).rejects.toMatchObject({ code: 'UNAVAILABLE' })
  }
})

it('Supabase 설정이 없으면 로그인을 시작하지 않는다', async () => {
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', '')
  await expect(beginSignIn(jar(), 'http://127.0.0.1:3000')).rejects.toMatchObject({ code: 'UNAVAILABLE' })
})

/** 실제 시작 흐름으로 PKCE 쿠키를 만든 뒤 콜백 쿠키 저장소를 돌려준다. */
async function startedJar() {
  vi.stubGlobal('fetch', vi.fn())
  const started = jar()
  await beginSignIn(started, 'http://127.0.0.1:3000')
  return jar({ [SESSION_COOKIES.pkce]: started.values.get(SESSION_COOKIES.pkce) ?? '' })
}

it('콜백이 인증 코드와 PKCE 쿠키로 세션을 교환하면 세션 쿠키를 httpOnly로 설정하고 PKCE 쿠키를 지운다', async () => {
  const cookies = await startedJar()
  const body = sessionBody('ok')
  const fetch = vi.fn(async () => Response.json(body))
  vi.stubGlobal('fetch', fetch)

  await expect(completeSignIn(cookies, new URLSearchParams({ code: `code-${MARK}` }))).resolves.toBe('signed-in')

  expect(fetch).toHaveBeenCalledTimes(1)
  const [input, init] = fetch.mock.calls[0] as unknown as [RequestInfo, RequestInit]
  expect(requestUrl(input)).toBe(`${URL_BASE}/auth/v1/token?grant_type=pkce`)
  const sent = JSON.parse(String(init.body)) as { auth_code: string; code_verifier: string }
  expect(sent.auth_code).toBe(`code-${MARK}`)
  expect(sent.code_verifier).toMatch(/^[0-9a-f]{56,}$/)

  expect(cookies.values.get(SESSION_COOKIES.access)).toBe(body.access_token)
  expect(cookies.values.get(SESSION_COOKIES.refresh)).toBe(body.refresh_token)
  expect(cookies.values.has(SESSION_COOKIES.pkce)).toBe(false)
  // 로그인마다 새 세션 표식을 둔다. 다른 탭은 이 값이 바뀌면 이전 화면을 닫는다.
  const marker = cookies.values.get(SESSION_COOKIES.marker) ?? ''
  expect(marker).toMatch(/^[A-Za-z0-9_-]{22}$/)
  expect(marker).not.toContain(MARK)
  for (const op of cookies.ops) {
    if (op.op === 'set' && op.name !== SESSION_COOKIES.marker) expect(op.options).toMatchObject({ httpOnly: true, sameSite: 'lax', path: '/' })
  }
  expect(cookies.ops).toContainEqual({ op: 'delete', name: SESSION_COOKIES.pkce, path: '/auth/callback' })
})

it('사용자가 Google 동의를 취소하면 교환하지 않고 cancelled다', async () => {
  const cookies = await startedJar()
  const fetch = vi.fn()
  vi.stubGlobal('fetch', fetch)
  const params = new URLSearchParams({ error: 'access_denied', error_description: `denied ${MARK}` })
  await expect(completeSignIn(cookies, params)).resolves.toBe('cancelled')
  expect(fetch).not.toHaveBeenCalled()
  expect(cookies.values.has(SESSION_COOKIES.pkce)).toBe(false)
  expect(cookies.values.has(SESSION_COOKIES.access)).toBe(false)
})

it('코드가 없거나 PKCE 쿠키가 없거나 깨졌거나 교환이 실패하면 세션 쿠키 없이 failed다', async () => {
  const cases: [string, () => Promise<ReturnType<typeof jar>>, URLSearchParams, () => Response | Promise<Response>][] = [
    ['코드 없음', startedJar, new URLSearchParams(), () => Response.json(sessionBody('x'))],
    ['다른 오류', startedJar, new URLSearchParams({ error: 'server_error', code: `c-${MARK}` }), () => Response.json(sessionBody('x'))],
    ['PKCE 쿠키 없음', async () => jar(), new URLSearchParams({ code: `c-${MARK}` }), () => Response.json(sessionBody('x'))],
    ['PKCE 쿠키 깨짐', async () => jar({ [SESSION_COOKIES.pkce]: '{not json' }), new URLSearchParams({ code: `c-${MARK}` }), () => Response.json(sessionBody('x'))],
    [
      '교환 거절',
      startedJar,
      new URLSearchParams({ code: `c-${MARK}` }),
      () => Response.json({ code: 400, error_code: 'flow_state_not_found', msg: `invalid ${MARK}` }, { status: 400 }),
    ],
    ['교환 중 연결 실패', startedJar, new URLSearchParams({ code: `c-${MARK}` }), () => Promise.reject(new TypeError(`fetch failed ${MARK}`))],
    ['교환 응답에 세션 없음', startedJar, new URLSearchParams({ code: `c-${MARK}` }), () => Response.json({ user: null })],
  ]
  for (const [name, make, params, respond] of cases) {
    const cookies = await make()
    vi.stubGlobal('fetch', vi.fn(async () => respond()))
    await expect(completeSignIn(cookies, params), name).resolves.toBe('failed')
    expect(cookies.values.has(SESSION_COOKIES.access), name).toBe(false)
    expect(cookies.values.has(SESSION_COOKIES.refresh), name).toBe(false)
    expect(cookies.values.has(SESSION_COOKIES.pkce), name).toBe(false)
  }
})

it('갱신 토큰으로 세션을 갱신하면 두 쿠키를 새 값으로 바꾼다', async () => {
  const body = sessionBody('new')
  const fetch = vi.fn(async () => Response.json(body))
  vi.stubGlobal('fetch', fetch)
  const cookies = jar({ [SESSION_COOKIES.access]: jwt({ exp: now() - 10 }), [SESSION_COOKIES.refresh]: `old-${MARK}` })

  await expect(refreshSignIn(cookies)).resolves.toBe('refreshed')
  expect(requestUrl((fetch.mock.calls[0] as unknown[])[0])).toBe(`${URL_BASE}/auth/v1/token?grant_type=refresh_token`)
  expect(cookies.values.get(SESSION_COOKIES.access)).toBe(body.access_token)
  expect(cookies.values.get(SESSION_COOKIES.refresh)).toBe(body.refresh_token)
})

const KEPT = 'Kept0123456789abcdefgh'

it('같은 세션을 갱신하면 세션 표식을 유지하고, 표식이 없던 세션에만 새로 만든다', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => Response.json(sessionBody('new'))))
  const kept = jar({ [SESSION_COOKIES.access]: jwt({ exp: now() - 10 }), [SESSION_COOKIES.refresh]: `old-${MARK}`, [SESSION_COOKIES.marker]: KEPT })
  await expect(refreshSignIn(kept)).resolves.toBe('refreshed')
  expect(kept.values.get(SESSION_COOKIES.marker)).toBe(KEPT)

  vi.stubGlobal('fetch', vi.fn(async () => Response.json(sessionBody('new'))))
  const minted = jar({ [SESSION_COOKIES.access]: jwt({ exp: now() - 10 }), [SESSION_COOKIES.refresh]: `old-${MARK}` })
  await expect(refreshSignIn(minted)).resolves.toBe('refreshed')
  expect(minted.values.get(SESSION_COOKIES.marker)).toMatch(/^[A-Za-z0-9_-]{22}$/)

  // 빈 값·다른 형식의 표식은 표식 없음과 같이 보고 새로 만든다(보호 화면과 같은 기준).
  for (const broken of ['', 'sid-kept']) {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json(sessionBody('new'))))
    const replaced = jar({ [SESSION_COOKIES.access]: jwt({ exp: now() - 10 }), [SESSION_COOKIES.refresh]: `old-${MARK}`, [SESSION_COOKIES.marker]: broken })
    await expect(refreshSignIn(replaced)).resolves.toBe('refreshed')
    expect(replaced.values.get(SESSION_COOKIES.marker)).toMatch(/^[A-Za-z0-9_-]{22}$/)
  }
})

it('갱신이 거절되면 세션 쿠키를 지우고 expired, 연결 실패나 5xx·429면 쿠키를 두고 unavailable이다', async () => {
  const start = () => jar({ [SESSION_COOKIES.access]: jwt({ exp: now() - 10 }), [SESSION_COOKIES.refresh]: `old-${MARK}` })

  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ code: 400, error_code: 'refresh_token_not_found', msg: 'x' }, { status: 400 })))
  const rejected = start()
  await expect(refreshSignIn(rejected)).resolves.toBe('expired')
  expect(rejected.values.size).toBe(0)

  for (const respond of [
    () => Promise.reject(new TypeError(`fetch failed ${MARK}`)),
    async () => Response.json({ msg: 'x' }, { status: 503 }),
    async () => Response.json({ msg: 'x' }, { status: 429 }),
  ]) {
    vi.stubGlobal('fetch', vi.fn(respond))
    const kept = start()
    await expect(refreshSignIn(kept)).resolves.toBe('unavailable')
    expect(kept.values.has(SESSION_COOKIES.refresh)).toBe(true)
  }

  const fetch = vi.fn()
  vi.stubGlobal('fetch', fetch)
  await expect(refreshSignIn(jar())).resolves.toBe('expired')
  expect(fetch).not.toHaveBeenCalled()
})

it('로그아웃은 서버에 이 기기의 세션 종료를 요청하고 실패해도 세션 쿠키를 지운다', async () => {
  const token = jwt({ exp: now() + 60 })
  for (const respond of [async () => new Response(null, { status: 204 }), () => Promise.reject(new TypeError('fetch failed'))]) {
    const fetch = vi.fn(respond)
    vi.stubGlobal('fetch', fetch)
    const cookies = jar({ [SESSION_COOKIES.access]: token, [SESSION_COOKIES.refresh]: `r-${MARK}` })
    await endSession(cookies)
    const [input, init] = fetch.mock.calls[0] as unknown as [RequestInfo, RequestInit]
    expect(requestUrl(input)).toBe(`${URL_BASE}/auth/v1/logout?scope=local`)
    expect(new Headers(init.headers).get('authorization')).toBe(`Bearer ${token}`)
    expect(cookies.values.size).toBe(0)
    expect(cookies.ops).toEqual(
      expect.arrayContaining([
        { op: 'delete', name: SESSION_COOKIES.access, path: '/' },
        { op: 'delete', name: SESSION_COOKIES.refresh, path: '/' },
      ]),
    )
  }
})

it('세션 쿠키가 없으면 로그아웃 요청 없이 끝난다', async () => {
  const fetch = vi.fn()
  vi.stubGlobal('fetch', fetch)
  await endSession(jar())
  expect(fetch).not.toHaveBeenCalled()
})

it('만료 판정은 서명을 믿지 않고 exp만 읽으며 모양이 틀리면 만료로 본다', () => {
  const t = now()
  expect(isExpired(jwt({ exp: t + 120 }), t)).toBe(false)
  expect(isExpired(jwt({ exp: t + 10 }), t)).toBe(true)
  expect(isExpired(jwt({ exp: t - 1 }), t)).toBe(true)
  expect(isExpired(jwt({}), t)).toBe(true)
  expect(isExpired('not-a-jwt', t)).toBe(true)
  expect(isExpired('a.%%%.c', t)).toBe(true)
})
