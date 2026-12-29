import { NextRequest } from 'next/server'
import { expect, it, vi } from 'vitest'
import { redirectAfter } from '../redirect'

// Next.js는 서버 쪽에서 빈 모듈로 바꾼다. Vitest에는 그 조건이 없어 같은 일을 한다.
vi.mock('server-only', () => ({}))

const request = () => new NextRequest('http://127.0.0.1:3000/auth/x', { headers: { cookie: 'mf-refresh=r1' } })

it('작업이 고른 내부 경로로 303 이동하고 캐시와 리퍼러를 막는다', async () => {
  const response = await redirectAfter(request(), async () => '/home', '/?login=failed')
  expect(response.status).toBe(303)
  expect(response.headers.get('location')).toBe('/home')
  expect(response.headers.get('cache-control')).toBe('no-store')
  expect(response.headers.get('referrer-policy')).toBe('no-referrer')
})

it('작업이 내부 경로가 아닌 값을 고르거나 예외를 던지면 대체 경로로 보낸다', async () => {
  for (const target of ['https://evil.example/', '//evil.example', '/\\evil.example', 'home', '']) {
    const response = await redirectAfter(request(), async () => target, '/?login=failed')
    expect(response.headers.get('location'), target).toBe('/?login=failed')
  }
  const thrown = await redirectAfter(request(), async () => Promise.reject(new Error('x')), '/?login=unavailable')
  expect(thrown.headers.get('location')).toBe('/?login=unavailable')
})

it('요청 쿠키를 읽고 작업이 바꾼 쿠키를 응답에 싣는다', async () => {
  const response = await redirectAfter(
    request(),
    async (jar) => {
      expect(jar.get('mf-refresh')).toBe('r1')
      jar.set('mf-access', 'a.b.c', { httpOnly: true, secure: true, sameSite: 'lax', path: '/', maxAge: 60 })
      jar.delete('mf-refresh', '/')
      expect(jar.get('mf-access')).toBe('a.b.c')
      expect(jar.get('mf-refresh')).toBeUndefined()
      return '/home'
    },
    '/',
  )
  const cookies = response.headers.getSetCookie()
  const access = cookies.find((c) => c.startsWith('mf-access='))
  expect(access).toMatch(/HttpOnly/i)
  expect(access).toMatch(/Secure/i)
  expect(access).toMatch(/SameSite=lax/i)
  expect(cookies.find((c) => c.startsWith('mf-refresh='))).toMatch(/Max-Age=0|Expires=Thu, 01 Jan 1970/i)
})
