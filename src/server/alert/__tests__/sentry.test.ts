import { afterEach, expect, it, vi } from 'vitest'
import { sentryOptions } from '../sentry'

vi.mock('server-only', () => ({}))
afterEach(() => vi.unstubAllEnvs())

it('성능 추적·자동 수집·보조 보고를 켜지 않는다', () => {
  const options = sentryOptions()
  expect(options).toMatchObject({ defaultIntegrations: false, enableOpenTelemetrySetup: false, sendClientReports: false, maxBreadcrumbs: 0 })
  expect(options).not.toHaveProperty('tracesSampleRate')
  expect(options.dataCollection).toMatchObject({ userInfo: false, cookies: false, httpHeaders: false, httpBodies: [], urlQueryParams: false, stackFrameVariables: false })
})

it('직접 만들지 않은 이벤트는 보내지 않는다', () => {
  // 허용 표시가 없는 이벤트는 SDK나 다른 코드가 만든 것이다.
  expect(sentryOptions().beforeSend!({ type: undefined, message: 'x', event_id: 'a' }, {})).toBeNull()
})
