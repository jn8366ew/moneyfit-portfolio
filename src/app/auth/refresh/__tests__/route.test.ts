import { NextRequest } from 'next/server'
import { afterEach, expect, it, vi } from 'vitest'

// Next.js는 서버 쪽에서 빈 모듈로 바꾼다. Vitest에는 그 조건이 없어 같은 일을 한다.
vi.mock('server-only', () => ({}))

const session = vi.hoisted(() => ({ refreshSignIn: vi.fn() }))
vi.mock('../../../../server/auth/session', () => session)

const { GET: refresh } = await import('../route')

afterEach(() => {
  vi.clearAllMocks()
})

function location(response: Response): string {
  const value = response.headers.get('location') ?? ''
  const url = new URL(value, 'http://127.0.0.1:3000')
  expect(url.origin).toBe('http://127.0.0.1:3000')
  return url.pathname + url.search
}

it('세션 갱신은 next를 정해 둔 보호 화면 중에서만 고르고 실패는 랜딩 안내로 보낸다', async () => {
  const cases = [
    ['refreshed', 'import', '/import'],
    ['refreshed', 'home', '/home'],
    ['refreshed', 'history', '/history'],
    ['refreshed', 'settings', '/settings'],
    ['refreshed', 'entries', '/entries'],
    ['refreshed', 'entries_review', '/entries?filter=review'],
    ['refreshed', 'constructor', '/home'],
    ['refreshed', 'https://evil.example', '/home'],
    ['refreshed', '//evil.example', '/home'],
    ['expired', 'import', '/?login=expired'],
    ['unavailable', 'home', '/?login=unavailable'],
  ] as const
  for (const [result, next, target] of cases) {
    session.refreshSignIn.mockResolvedValueOnce(result)
    const response = await refresh(new NextRequest(`http://127.0.0.1:3000/auth/refresh?next=${encodeURIComponent(next)}`))
    expect(response.status, `${result} ${next}`).toBe(303)
    expect(location(response), `${result} ${next}`).toBe(target)
    expect(response.headers.get('cache-control')).toContain('no-store')
  }
  session.refreshSignIn.mockRejectedValueOnce(new Error('boom'))
  expect(location(await refresh(new NextRequest('http://127.0.0.1:3000/auth/refresh?next=home')))).toBe('/?login=unavailable')
})

it('갱신이 바꾼 세션 쿠키는 응답에 실린다', async () => {
  session.refreshSignIn.mockImplementationOnce(async (jar) => {
    jar.set('mf-access', 'n.e.w', { httpOnly: true, secure: false, sameSite: 'lax', path: '/', maxAge: 60 })
    return 'refreshed'
  })
  const response = await refresh(new NextRequest('http://127.0.0.1:3000/auth/refresh?next=home'))
  expect(response.headers.getSetCookie().find((c) => c.startsWith('mf-access='))).toMatch(/HttpOnly/i)
})
