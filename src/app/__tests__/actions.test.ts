import { afterEach, beforeEach, expect, it, vi } from 'vitest'

// Next.js는 서버 쪽에서 빈 모듈로 바꾼다. Vitest에는 그 조건이 없어 같은 일을 한다.
vi.mock('server-only', () => ({}))

const store = vi.hoisted(() => {
  const values = new Map<string, string>()
  return {
    values,
    origin: 'http://127.0.0.1:3000' as string | null,
    cookies: {
      get: (name: string) => (values.has(name) ? { name, value: values.get(name) } : undefined),
      set: vi.fn((name: string, value: string, options?: { maxAge?: number }) => {
        if (options?.maxAge === 0) values.delete(name)
        else values.set(name, value)
      }),
    },
  }
})
vi.mock('next/headers', () => ({
  cookies: async () => store.cookies,
  headers: async () => new Headers(store.origin ? { origin: store.origin } : {}),
}))

class Redirect extends Error {
  constructor(readonly to: string) {
    super('NEXT_REDIRECT')
  }
}
vi.mock('next/navigation', () => ({
  redirect: (to: string) => {
    throw new Redirect(to)
  },
}))

const session = vi.hoisted(() => ({ beginSignIn: vi.fn(), endSession: vi.fn() }))
vi.mock('../../server/auth/session', () => session)
const access = vi.hoisted(() => ({ checkAccess: vi.fn() }))
vi.mock('../../server/auth/access', () => access)

const { checkApproval, signIn, signOut } = await import('../actions')

async function redirectOf(run: Promise<unknown>): Promise<string> {
  const error = await run.then(
    () => null,
    (e: unknown) => e,
  )
  if (!(error instanceof Redirect)) throw new Error('redirect가 없었다')
  return error.to
}

beforeEach(() => {
  store.values.clear()
  store.origin = 'http://127.0.0.1:3000'
})

afterEach(() => {
  vi.clearAllMocks()
})

it('로그인은 요청 출처로 Google 인증을 시작해 그 주소로 보낸다', async () => {
  session.beginSignIn.mockResolvedValueOnce('http://127.0.0.1:54321/auth/v1/authorize?provider=google')
  expect(await redirectOf(signIn())).toBe('http://127.0.0.1:54321/auth/v1/authorize?provider=google')
  expect(session.beginSignIn.mock.calls[0][1]).toBe('http://127.0.0.1:3000')
})

it('로그인 시작이 실패하거나 출처를 모르면 랜딩의 실패 안내로 보낸다', async () => {
  session.beginSignIn.mockRejectedValueOnce(new Error('x'))
  expect(await redirectOf(signIn())).toBe('/?login=failed')
  store.origin = null
  expect(await redirectOf(signIn())).toBe('/?login=failed')
  expect(session.beginSignIn).toHaveBeenCalledTimes(1)
})

it('로그아웃은 세션을 끝내고 랜딩으로 보낸다', async () => {
  session.endSession.mockImplementationOnce(async (jar) => {
    jar.delete('mf-access', '/')
  })
  store.values.set('mf-access', 'a.b.c')
  expect(await redirectOf(signOut())).toBe('/')
  expect(session.endSession).toHaveBeenCalledTimes(1)
  expect(store.values.has('mf-access')).toBe(false)
})

it('로그아웃 요청이 실패해도 랜딩으로 보낸다', async () => {
  session.endSession.mockRejectedValueOnce(new Error('x'))
  expect(await redirectOf(signOut())).toBe('/')
})

it('승인 상태 확인은 쿠키의 토큰으로 서버에서 다시 조회하고 상태 이름만 돌려준다', async () => {
  store.values.set('mf-access', 'a.b.c')
  const cases = [
    [{ status: 'approved', ledger: { userId: 'x', client: {}, generation: 1 } }, 'approved'],
    [{ status: 'pending', userId: 'x' }, 'pending'],
    [{ status: 'unavailable' }, 'unavailable'],
    [{ status: 'unauthenticated' }, 'unauthenticated'],
    [{ status: 'signed-out' }, 'unauthenticated'],
  ] as const
  for (const [result, status] of cases) {
    access.checkAccess.mockResolvedValueOnce(result)
    await expect(checkApproval()).resolves.toEqual({ status })
    expect(access.checkAccess).toHaveBeenLastCalledWith('a.b.c')
  }
  access.checkAccess.mockRejectedValueOnce(new Error('x'))
  await expect(checkApproval()).resolves.toEqual({ status: 'unavailable' })
})
