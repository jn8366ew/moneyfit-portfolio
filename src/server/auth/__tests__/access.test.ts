import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { type Access, checkAccess, routeFor } from '../access'

// Next.js는 서버 쪽에서 빈 모듈로 바꾼다. Vitest에는 그 조건이 없어 같은 일을 한다.
vi.mock('server-only', () => ({}))

const USER_ID = '22222222-2222-4222-8222-222222222222'
const TOKEN = 'aGVhZA.cGF5bG9hZA.c2ln'

type Reply = () => Response | Promise<Response>

/** Auth 사용자 조회와 원장 조회에 각각 답하는 가상 fetch. */
function stubSupabase(user: Reply, ledgers: Reply) {
  const fetch = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input instanceof Request ? input.url : input)
    if (url.includes('/auth/v1/user')) return user()
    if (url.includes('/rest/v1/ledgers')) return ledgers()
    throw new Error(`예상하지 않은 요청: ${url}`)
  })
  vi.stubGlobal('fetch', fetch)
  return fetch
}

const userOk: Reply = () => Response.json({ id: USER_ID, aud: 'authenticated', app_metadata: {}, user_metadata: {}, created_at: '2026-12-21T00:00:00Z' })

beforeEach(() => {
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'http://127.0.0.1:59999')
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY', 'sb_publishable_unit_test')
})

afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

it('토큰이 없으면 아무것도 조회하지 않고 signed-out이다', async () => {
  const fetch = stubSupabase(userOk, () => Response.json([]))
  await expect(checkAccess(undefined)).resolves.toEqual({ status: 'signed-out' })
  await expect(checkAccess('')).resolves.toEqual({ status: 'signed-out' })
  expect(fetch).not.toHaveBeenCalled()
})

it('Auth가 토큰을 거절하면 unauthenticated이고 원장을 조회하지 않는다', async () => {
  const fetch = stubSupabase(
    () => Response.json({ code: 401, msg: 'invalid JWT' }, { status: 401 }),
    () => Response.json([{ generation: 1 }]),
  )
  await expect(checkAccess(TOKEN)).resolves.toEqual({ status: 'unauthenticated' })
  expect(fetch).toHaveBeenCalledTimes(1)
})

it('본인 원장이 없으면 검증된 본인 ID와 함께 pending이다', async () => {
  const fetch = stubSupabase(userOk, () => Response.json([]))
  await expect(checkAccess(TOKEN)).resolves.toEqual({ status: 'pending', userId: USER_ID })
  // 원장 조회는 토큰에서 확인한 ID로만 한다.
  const ledgerCall = fetch.mock.calls.map(([input]) => String(input)).find((url) => url.includes('/rest/v1/ledgers'))
  expect(ledgerCall).toContain(`owner_id=eq.${USER_ID}`)
  // Auth 사용자 조회는 한 번만 한다.
  expect(fetch.mock.calls.filter(([input]) => String(input).includes('/auth/v1/user'))).toHaveLength(1)
})

it('본인 원장이 있으면 approved이고 원장 접근을 돌려준다', async () => {
  stubSupabase(userOk, () => Response.json([{ generation: 3 }]))
  const access = await checkAccess(TOKEN)
  expect(access.status).toBe('approved')
  if (access.status !== 'approved') throw new Error('unreachable')
  expect(access.ledger.userId).toBe(USER_ID)
  expect(access.ledger.generation).toBe(3)
})

it('Auth나 원장 조회가 실패하면 미발급으로 단정하지 않고 unavailable이다', async () => {
  const cases: [string, Reply, Reply][] = [
    ['Auth 5xx', () => Response.json({ msg: 'x' }, { status: 503 }), () => Response.json([])],
    ['Auth 429', () => Response.json({ msg: 'x' }, { status: 429 }), () => Response.json([])],
    ['Auth 연결 실패', () => Promise.reject(new TypeError('fetch failed')), () => Response.json([])],
    ['원장 5xx', userOk, () => Response.json({ code: 'XX000', message: 'x' }, { status: 500 })],
    ['원장 연결 실패', userOk, () => Promise.reject(new TypeError('fetch failed'))],
    ['원장 응답 모양 이상', userOk, () => Response.json([{ generation: 'x' }])],
  ]
  // PostgREST 클라이언트는 GET의 연결 실패를 몇 초 간격으로 다시 시도한다. 기다리지 않고 타이머를 돌린다.
  vi.useFakeTimers()
  try {
    for (const [name, user, ledgers] of cases) {
      stubSupabase(user, ledgers)
      const pending = checkAccess(TOKEN)
      await vi.runAllTimersAsync()
      await expect(pending, name).resolves.toEqual({ status: 'unavailable' })
    }
  } finally {
    vi.useRealTimers()
  }
})

const approved = { status: 'approved', ledger: {} } as Access

it('보호 화면은 상태마다 정해진 내부 경로로만 보내거나 화면을 고른다', () => {
  const none = { canRefresh: false }
  expect(routeFor({ status: 'signed-out' }, 'home', none)).toEqual({ redirect: '/?login=required' })
  expect(routeFor({ status: 'signed-out' }, 'import', none)).toEqual({ redirect: '/?login=required' })

  expect(routeFor({ status: 'unauthenticated' }, 'home', none)).toEqual({ redirect: '/?login=expired' })
  expect(routeFor({ status: 'unauthenticated' }, 'import', { canRefresh: true })).toEqual({ redirect: '/auth/refresh?next=import' })
  expect(routeFor({ status: 'unauthenticated' }, 'home', { canRefresh: true })).toEqual({ redirect: '/auth/refresh?next=home' })

  expect(routeFor({ status: 'pending', userId: USER_ID }, 'home', none)).toEqual({ view: 'pending', userId: USER_ID })
  expect(routeFor({ status: 'pending', userId: USER_ID }, 'import', none)).toEqual({ redirect: '/home' })
  expect(routeFor({ status: 'pending', userId: USER_ID }, 'history', none)).toEqual({ redirect: '/home' })
  expect(routeFor({ status: 'unauthenticated' }, 'history', { canRefresh: true })).toEqual({ redirect: '/auth/refresh?next=history' })

  expect(routeFor({ status: 'pending', userId: USER_ID }, 'settings', none)).toEqual({ redirect: '/home' })
  expect(routeFor({ status: 'unauthenticated' }, 'settings', { canRefresh: true })).toEqual({ redirect: '/auth/refresh?next=settings' })

  // 거래 목록은 갱신 뒤에도 ‘확인 필요’로 들어온 필터를 잃지 않는다.
  for (const page of ['entries', 'entries_review'] as const) {
    expect(routeFor({ status: 'pending', userId: USER_ID }, page, none)).toEqual({ redirect: '/home' })
    expect(routeFor({ status: 'unauthenticated' }, page, { canRefresh: true })).toEqual({ redirect: `/auth/refresh?next=${page}` })
  }

  expect(routeFor({ status: 'unavailable' }, 'home', none)).toEqual({ view: 'unavailable' })
  expect(routeFor({ status: 'unavailable' }, 'import', none)).toEqual({ view: 'unavailable' })

  expect(routeFor(approved, 'home', none)).toEqual({ view: 'approved' })
  expect(routeFor(approved, 'import', none)).toEqual({ view: 'approved' })
})
