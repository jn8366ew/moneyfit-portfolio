// Next.js가 넘기는 처리되지 않은 서버 예외를 요청 정보 없이 알림으로 연결하는지 본다.
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

vi.mock('server-only', () => ({}))
const report = vi.hoisted(() => ({ reportError: vi.fn() }))
vi.mock('../server/alert/report', () => report)
const sentry = vi.hoisted(() => ({ startSentry: vi.fn() }))
vi.mock('../server/alert/sentry', () => sentry)

const { onRequestError, register } = await import('../instrumentation')

beforeEach(() => vi.stubEnv('NEXT_RUNTIME', 'nodejs'))
afterEach(() => {
  vi.unstubAllEnvs()
  vi.resetAllMocks()
})

it('Node.js 서버가 시작할 때 Sentry를 준비한다', async () => {
  await register()
  expect(sentry.startSentry).toHaveBeenCalledTimes(1)
  vi.stubEnv('NEXT_RUNTIME', 'edge')
  await register()
  expect(sentry.startSentry).toHaveBeenCalledTimes(1)
})

it('예외와 고정된 기능명만 넘긴다', async () => {
  const error = new Error('x')
  const request = { path: '/entries?filter=VIRTUALSECRET', method: 'GET', headers: { cookie: 'VIRTUALSECRET' } }
  const context = { routerKind: 'App Router', renderSource: 'react-server-components', revalidateReason: undefined } as const
  const cases = [
    ['/entries', 'render', '화면 표시 /entries'],
    ['/home', 'action', '서버 동작 /home'],
    ['/auth/callback', 'route', '요청 처리 /auth/callback'],
    // 정해진 경로 모양이 아니면 붙이지 않는다.
    ['/x?y=VIRTUALSECRET', 'render', '화면 표시'],
  ] as const
  for (const [routePath, routeType, feature] of cases) {
    await onRequestError(error, request, { ...context, routePath, routeType })
    expect(report.reportError).toHaveBeenLastCalledWith(error, feature)
  }
})
