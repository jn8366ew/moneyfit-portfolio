import { NextRequest } from 'next/server'
import { afterEach, expect, it, vi } from 'vitest'

// Next.js는 서버 쪽에서 빈 모듈로 바꾼다. Vitest에는 그 조건이 없어 같은 일을 한다.
vi.mock('server-only', () => ({}))

const session = vi.hoisted(() => ({ completeSignIn: vi.fn() }))
vi.mock('../../../../server/auth/session', () => session)

const { GET: callback } = await import('../route')

const MARK = 'VIRTUALCODEMARK8812'

afterEach(() => {
  vi.clearAllMocks()
})

function location(response: Response): string {
  const value = response.headers.get('location') ?? ''
  const url = new URL(value, 'http://127.0.0.1:3000')
  expect(url.origin).toBe('http://127.0.0.1:3000')
  return url.pathname + url.search
}

it('콜백은 결과마다 정해진 내부 경로로만 보내고 인증 코드를 주소에 남기지 않는다', async () => {
  const cases = [
    ['signed-in', '/home'],
    ['cancelled', '/?login=cancelled'],
    ['failed', '/?login=failed'],
  ] as const
  for (const [result, target] of cases) {
    session.completeSignIn.mockResolvedValueOnce(result)
    const request = new NextRequest(
      `http://127.0.0.1:3000/auth/callback?code=${MARK}&next=https://evil.example/&redirect_to=//evil.example`,
    )
    const response = await callback(request)
    expect(response.status).toBe(303)
    expect(location(response)).toBe(target)
    expect(response.headers.get('location')).not.toContain(MARK)
    expect(response.headers.get('cache-control')).toContain('no-store')
    expect(response.headers.get('referrer-policy')).toBe('no-referrer')
  }
})

it('콜백은 세션 교환에 쿼리만 넘기고 예외가 나도 실패로 보낸다', async () => {
  session.completeSignIn.mockRejectedValueOnce(new Error(`boom ${MARK}`))
  const response = await callback(new NextRequest(`http://127.0.0.1:3000/auth/callback?code=${MARK}`))
  expect(location(response)).toBe('/?login=failed')
  const [, params] = session.completeSignIn.mock.calls[0] as [unknown, URLSearchParams]
  expect(params.get('code')).toBe(MARK)
})

it('콜백이 설정한 세션 쿠키는 응답에 httpOnly로 실린다', async () => {
  session.completeSignIn.mockImplementationOnce(async (jar) => {
    jar.set('mf-access', 'a.b.c', { httpOnly: true, secure: false, sameSite: 'lax', path: '/', maxAge: 60 })
    jar.delete('mf-pkce', '/auth/callback')
    return 'signed-in'
  })
  const response = await callback(
    new NextRequest('http://127.0.0.1:3000/auth/callback?code=x', { headers: { cookie: 'mf-pkce=v' } }),
  )
  const cookies = response.headers.getSetCookie()
  expect(cookies.find((c) => c.startsWith('mf-access='))).toMatch(/HttpOnly/i)
  expect(cookies.find((c) => c.startsWith('mf-pkce='))).toMatch(/Path=\/auth\/callback/)
})

it('콜백은 요청 쿠키를 세션 교환에 읽기 전용으로 넘긴다', async () => {
  session.completeSignIn.mockImplementationOnce(async (jar) => (jar.get('mf-pkce') === 'v' ? 'signed-in' : 'failed'))
  const response = await callback(
    new NextRequest('http://127.0.0.1:3000/auth/callback?code=x', { headers: { cookie: 'mf-pkce=v' } }),
  )
  expect(location(response)).toBe('/home')
})
