import { unstable_getResponseFromNextConfig } from 'next/experimental/testing/server'
import { expect, test } from 'vitest'
import nextConfig from '../../next.config'

// next.config.ts의 headers()만 확인한다. 라우트 핸들러와 합쳐진 최종 응답은 배포용 빌드에서 따로 확인한다.
async function headersFor(path: string): Promise<Headers> {
  return (await unstable_getResponseFromNextConfig({ url: `https://moneyfit.test${path}`, nextConfig })).headers
}

const PAGES = ['/', '/home', '/import', '/history', '/entries', '/settings', '/ledger-generation', '/없는-경로/하위']
const AUTH = ['/auth/callback?code=x', '/auth/refresh?next=home']

test.each([...PAGES, ...AUTH])('%s 응답은 프레임 삽입과 형식 추측을 막는다', async (path) => {
  const headers = await headersFor(path)
  expect(headers.get('content-security-policy')).toBe("frame-ancestors 'none'")
  expect(headers.get('x-content-type-options')).toBe('nosniff')
})

// no-referrer면 로그인 폼의 Origin이 null이 되어 서버 동작이 거절된다.
test.each(PAGES)('%s 응답은 같은 출처에만 리퍼러를 보낸다', async (path) => {
  expect((await headersFor(path)).get('referrer-policy')).toBe('same-origin')
})

// Next.js는 설정에 있는 헤더를 라우트 핸들러의 값보다 우선한다. 설정에서도 no-referrer여야 한다.
test.each(AUTH)('%s 응답은 no-referrer를 유지한다', async (path) => {
  expect((await headersFor(path)).get('referrer-policy')).toBe('no-referrer')
})
