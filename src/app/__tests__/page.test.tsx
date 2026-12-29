import { renderToStaticMarkup } from 'react-dom/server'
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
vi.mock('../actions', () => ({ signIn: async () => {} }))

const { default: Landing } = await import('../page')

function jwt(exp: number): string {
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url')
  return `${encode({ alg: 'HS256' })}.${encode({ exp })}.sig`
}
const now = () => Math.floor(Date.now() / 1000)
const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ')

async function open(params: Record<string, string> = {}): Promise<{ html: string } | { redirect: string }> {
  try {
    return { html: renderToStaticMarkup(await Landing({ searchParams: Promise.resolve(params) })) }
  } catch (error) {
    if (error instanceof Redirect) return { redirect: error.to }
    throw error
  }
}

beforeEach(() => values.clear())
afterEach(() => vi.clearAllMocks())

it('비로그인은 조회 없이 기존 랜딩이고, 취소·실패 안내도 그대로다', async () => {
  const plain = await open()
  expect('html' in plain && text(plain.html)).toContain('Google로 시작하기')
  expect(access.checkAccess).not.toHaveBeenCalled()

  const cancelled = await open({ login: 'cancelled' })
  expect('html' in cancelled && text(cancelled.html)).toContain('로그인을 취소했어요')
  const failed = await open({ login: 'failed' })
  expect('html' in failed && failed.html).toContain('lf-inline--error')
})

it('만료된 접근 토큰과 갱신 토큰으로 첫 화면에 오면 한 번 갱신하러 보낸다', async () => {
  values.set('mf-access', jwt(now() - 60))
  values.set('mf-refresh', 'r')
  access.checkAccess.mockResolvedValueOnce({ status: 'unauthenticated' })
  expect(await open()).toEqual({ redirect: '/auth/refresh?next=home' })
})

it('갱신 실패로 돌아온 주소에서는 다시 갱신하러 보내지 않고 다시 시도를 준다', async () => {
  values.set('mf-access', jwt(now() - 60))
  values.set('mf-refresh', 'r')
  access.checkAccess.mockResolvedValueOnce({ status: 'unauthenticated' })
  const result = await open({ login: 'unavailable' })
  expect('html' in result).toBe(true)
  if (!('html' in result)) return
  expect(result.html).toContain('lf-inline--error')
  expect(result.html).toContain('href="/"')
})

it('유효한 세션은 홈으로 보낸다', async () => {
  values.set('mf-access', jwt(now() + 600))
  access.checkAccess.mockResolvedValueOnce({ status: 'pending', userId: 'u' })
  expect(await open()).toEqual({ redirect: '/home' })
})

it('만료 전인데 거절된 세션(폐기·로그아웃)은 갱신하지 않고 재로그인을 안내한다', async () => {
  values.set('mf-access', jwt(now() + 600))
  values.set('mf-refresh', 'r')
  access.checkAccess.mockResolvedValueOnce({ status: 'unauthenticated' })
  const result = await open()
  expect('html' in result && text(result.html)).toContain('로그인이 만료됐어요')
})

it('조회 장애는 로그인 버튼과 함께 다시 시도를 준다', async () => {
  values.set('mf-access', jwt(now() + 600))
  access.checkAccess.mockResolvedValueOnce({ status: 'unavailable' })
  const result = await open()
  expect('html' in result).toBe(true)
  if (!('html' in result)) return
  expect(text(result.html)).toContain('확인하지 못했어요')
  expect(result.html).toContain('href="/"')
  expect(text(result.html)).toContain('Google로 시작하기')
})
