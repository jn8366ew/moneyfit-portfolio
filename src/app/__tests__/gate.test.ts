import { afterEach, beforeEach, expect, it, vi } from 'vitest'

// Next.js는 서버 쪽에서 빈 모듈로 바꾼다. Vitest에는 그 조건이 없어 같은 일을 한다.
vi.mock('server-only', () => ({}))

const values = vi.hoisted(() => new Map<string, string>())
vi.mock('next/headers', () => ({
  cookies: async () => ({ get: (name: string) => (values.has(name) ? { name, value: values.get(name) } : undefined) }),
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

const access = vi.hoisted(() => ({ checkAccess: vi.fn() }))
vi.mock('../../server/auth/access', async (original) => ({ ...(await original()), checkAccess: access.checkAccess }))

const { loadGate } = await import('../gate')

function jwt(exp: number): string {
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url')
  return `${encode({ alg: 'HS256' })}.${encode({ exp })}.sig`
}
const now = () => Math.floor(Date.now() / 1000)

async function redirectOf(run: Promise<unknown>): Promise<string> {
  const error = await run.then(
    () => null,
    (e: unknown) => e,
  )
  if (!(error instanceof Redirect)) throw new Error('redirect가 없었다')
  return error.to
}

const A1 = 'A1aaaaaaaaaaaaaaaaaaaa'

beforeEach(() => values.clear())
afterEach(() => vi.clearAllMocks())

it('승인되면 원장 접근을, 대기면 본인 ID를, 장애면 unavailable을 세션 표식과 함께 돌려준다', async () => {
  values.set('mf-access', jwt(now() + 600))
  values.set('mf-sid', A1)
  const ledger = { userId: 'u', client: {}, generation: 1 }
  access.checkAccess.mockResolvedValueOnce({ status: 'approved', ledger })
  await expect(loadGate('import')).resolves.toEqual({ view: 'approved', ledger, marker: A1 })
  access.checkAccess.mockResolvedValueOnce({ status: 'pending', userId: 'u' })
  await expect(loadGate('home')).resolves.toEqual({ view: 'pending', userId: 'u', marker: A1 })
  access.checkAccess.mockResolvedValueOnce({ status: 'unavailable' })
  await expect(loadGate('home')).resolves.toEqual({ view: 'unavailable', marker: A1 })
  expect(access.checkAccess).toHaveBeenCalledWith(values.get('mf-access'))
})

it('비로그인·대기 중 가져오기 접근·거절된 토큰은 정해진 곳으로 보낸다', async () => {
  access.checkAccess.mockResolvedValueOnce({ status: 'signed-out' })
  expect(await redirectOf(loadGate('import'))).toBe('/?login=required')

  values.set('mf-access', jwt(now() + 600))
  access.checkAccess.mockResolvedValueOnce({ status: 'pending', userId: 'u' })
  expect(await redirectOf(loadGate('import'))).toBe('/home')

  // 만료되지 않은 토큰이 거절되면(로그아웃·폐기) 갱신하지 않고 재로그인으로 보낸다.
  values.set('mf-refresh', 'r')
  access.checkAccess.mockResolvedValueOnce({ status: 'unauthenticated' })
  expect(await redirectOf(loadGate('home'))).toBe('/?login=expired')
})

it('만료된 토큰과 갱신 토큰이 있으면 한 번 갱신하러 보낸다', async () => {
  values.set('mf-access', jwt(now() - 10))
  values.set('mf-refresh', 'r')
  access.checkAccess.mockResolvedValueOnce({ status: 'unauthenticated' })
  expect(await redirectOf(loadGate('import'))).toBe('/auth/refresh?next=import')

  values.delete('mf-refresh')
  access.checkAccess.mockResolvedValueOnce({ status: 'unauthenticated' })
  expect(await redirectOf(loadGate('import'))).toBe('/?login=expired')
})

it('세션 표식이 없는 유효한 세션은 열지 않고 한 번 갱신해 표식을 받게 한다', async () => {
  // 표식이 없으면 다른 탭의 로그아웃을 알아챌 수 없다. 갱신이 표식을 만든다.
  values.set('mf-access', jwt(now() + 600))
  values.set('mf-refresh', 'r')
  access.checkAccess.mockResolvedValueOnce({ status: 'approved', ledger: { userId: 'u', client: {}, generation: 1 } })
  expect(await redirectOf(loadGate('import'))).toBe('/auth/refresh?next=import')
  access.checkAccess.mockResolvedValueOnce({ status: 'pending', userId: 'u' })
  expect(await redirectOf(loadGate('home'))).toBe('/auth/refresh?next=home')
  // 조회 장애 화면에는 사용자 자료가 없어 표식 없이 그린다.
  access.checkAccess.mockResolvedValueOnce({ status: 'unavailable' })
  await expect(loadGate('home')).resolves.toEqual({ view: 'unavailable', marker: null })
})

it('빈 표식·다른 형식의 표식은 표식 없음과 같이 한 번 갱신하러 보낸다', async () => {
  values.set('mf-access', jwt(now() + 600))
  values.set('mf-refresh', 'r')
  for (const broken of ['', 'A1']) {
    values.set('mf-sid', broken)
    access.checkAccess.mockResolvedValueOnce({ status: 'approved', ledger: { userId: 'u', client: {}, generation: 1 } })
    expect(await redirectOf(loadGate('home'))).toBe('/auth/refresh?next=home')
  }
})
