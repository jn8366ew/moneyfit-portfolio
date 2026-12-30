// 모의 전송으로 운영 오류 알림의 내용·순서·중복 방지·실패 격리를 확인한다. 실제 외부 전송은 하지 않는다.
import { inspect } from 'node:util'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { LedgerError, type LedgerErrorCode, toLedgerError } from '../../db/errors'

vi.mock('server-only', () => ({}))
const server = vi.hoisted(() => ({ after: vi.fn() }))
vi.mock('next/server', () => server)

const MARK = 'VIRTUALSECRETMARK5520'
const WEBHOOK = 'https://hooks.slack.com/services/T000/B000/virtual'
const DSN = 'https://public@o1.ingest.us.sentry.io/2'

type Reply = { statusCode?: number }
let envelopes: string[]
let order: string[]
let sentryReply: () => Promise<Reply>
let fetchMock: ReturnType<typeof vi.fn>

/** 모듈 상태(SDK 초기화)를 시험마다 새로 만든다. */
async function load() {
  vi.resetModules()
  const Sentry = await import('@sentry/nextjs')
  Sentry.getCurrentScope().setClient(undefined)
  const { sentryOptions, startSentry } = await import('../sentry')
  startSentry({
    ...sentryOptions(),
    transport: (options: Parameters<typeof Sentry.createTransport>[0]) =>
      Sentry.createTransport(options, async (request) => {
        order.push('sentry')
        envelopes.push(typeof request.body === 'string' ? request.body : new TextDecoder().decode(request.body))
        return sentryReply()
      }),
  })
  return (await import('../report')).reportError
}

const slackText = () => fetchMock.mock.calls.map(([, init]) => JSON.parse((init as RequestInit).body as string).text as string)

beforeEach(() => {
  envelopes = []
  order = []
  sentryReply = async () => ({ statusCode: 200 })
  server.after.mockImplementation(() => {
    throw new Error('요청 범위 밖')
  })
  fetchMock = vi.fn(async () => {
    order.push('slack')
    return new Response('ok')
  })
  vi.stubGlobal('fetch', fetchMock)
  vi.stubEnv('VERCEL_ENV', 'production')
  vi.stubEnv('SENTRY_DSN', DSN)
  vi.stubEnv('SLACK_ERROR_WEBHOOK_URL', WEBHOOK)
  vi.stubEnv('MONEYFIT_COMMIT', 'a'.repeat(40))
  vi.spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  vi.resetAllMocks()
})

it('Sentry를 먼저 시도하고 Slack에 정해진 항목을 보낸다', async () => {
  const report = await load()
  vi.setSystemTime(new Date('2026-12-29T01:02:03Z'))
  await report(toLedgerError({ code: '57014' }), '가져오기 저장')
  expect(order).toEqual(['sentry', 'slack'])
  expect(fetchMock.mock.calls[0]![0]).toBe(WEBHOOK)
  const [text] = slackText()
  expect(text).toContain('2026-12-29 10:02:03 KST')
  expect(text).toContain('운영')
  expect(text).toContain('가져오기 저장')
  expect(text).toContain('QUERY_CANCELED')
  expect(text).toContain('쿼리 취소')
  expect(text).not.toContain('시간 초과')
  expect(text).toMatch(/src\/server\/alert\/__tests__\/report\.test\.ts:\d+/)
  const eventId = /"event_id":"([0-9a-f]{32})"/.exec(envelopes[0]!)![1]
  expect(text).toContain(`/events/${eventId}/`)
  expect(text).toContain(`/commit/${'a'.repeat(40)}`)
})

it('오류 원문과 요청 정보는 Sentry와 Slack 어디에도 나가지 않는다', async () => {
  const report = await load()
  const Sentry = await import('@sentry/nextjs')
  // 다른 코드가 SDK에 넣은 값도 보내지 않는다.
  Sentry.setUser({ id: MARK, email: MARK })
  Sentry.setTag('merchant', MARK)
  Sentry.setExtra('amount', MARK)
  Sentry.setContext('request', { cookie: MARK })
  Sentry.addBreadcrumb({ message: MARK })
  const error = Object.assign(new TypeError(`가상상점 12,345원 ${MARK}`, { cause: new Error(MARK) }), { details: MARK, hint: MARK })
  error.name = MARK
  await report(error, '홈 조회')
  const sent = envelopes.join('\n') + slackText().join('\n')
  expect(envelopes).toHaveLength(1)
  expect(sent).toContain('UNEXPECTED')
  expect(sent).not.toContain(MARK)
  expect(sent).not.toContain('가상상점')
  expect(sent).not.toContain('12,345')
  const event = JSON.parse(envelopes[0]!.split('\n')[2]!)
  expect(Object.keys(event).sort()).toEqual(['environment', 'event_id', 'exception', 'level', 'platform', 'release', 'sdk', 'tags', 'timestamp'])
  expect(inspect(vi.mocked(console.error).mock.calls)).not.toContain(MARK)
})

it('예상된 오류와 화면 이동은 보내지 않는다', async () => {
  const report = await load()
  const expected: LedgerErrorCode[] = ['UNAUTHENTICATED', 'NO_LEDGER', 'INVALID_INPUT', 'TOO_LARGE', 'CONFLICT', 'STALE_LEDGER', 'NOT_FOUND', 'NOT_ALLOWED']
  for (const code of expected) await report(new LedgerError(code), '거래 수정')
  await report(Object.assign(new Error('NEXT_REDIRECT'), { digest: 'NEXT_REDIRECT;replace;/;303;' }), '홈 조회')
  expect(order).toEqual([])
  for (const code of ['XX000', '57014', '42501']) await report(toLedgerError({ code }), '거래 수정')
  expect(slackText()).toHaveLength(3)
})

it('같은 예외는 한 번만, 다른 예외는 각각 보낸다', async () => {
  const report = await load()
  const error = new LedgerError('UNAVAILABLE')
  await Promise.all([report(error, '홈 조회'), report(error, '화면 표시')])
  // 번들이 나뉘어 모듈이 두 번 실행돼도 같은 기록을 쓴다.
  vi.resetModules()
  await (await import('../report')).reportError(error, '화면 표시')
  expect(slackText()).toHaveLength(1)
  await report(new LedgerError('UNAVAILABLE'), '홈 조회')
  expect(slackText()).toHaveLength(2)
})

it('운영이 아니거나 빌드 중이면 아무것도 보내지 않는다', async () => {
  const report = await load()
  for (const env of ['preview', 'development', undefined]) {
    vi.stubEnv('VERCEL_ENV', env)
    await report(new LedgerError('UNAVAILABLE'), '홈 조회')
  }
  vi.stubEnv('VERCEL_ENV', 'production')
  vi.stubEnv('NEXT_PHASE', 'phase-production-build')
  await report(new LedgerError('UNAVAILABLE'), '홈 조회')
  expect(order).toEqual([])
})

it('환경 변수가 하나 없어도 나머지로 알리고, 없는 값은 확인되지 않았다고 쓴다', async () => {
  vi.stubEnv('SENTRY_DSN', undefined)
  vi.stubEnv('MONEYFIT_COMMIT', undefined)
  let report = await load()
  await report(new LedgerError('UNAVAILABLE'), '홈 조회')
  expect(order).toEqual(['slack'])
  expect(slackText()[0]).not.toMatch(/sentry\.(?:io|example)/)
  expect(slackText()[0]).toContain('배포 커밋: 확인 불가')

  order = []
  vi.stubEnv('SENTRY_DSN', DSN)
  for (const url of [undefined, 'https://example.com/services/x']) {
    vi.stubEnv('SLACK_ERROR_WEBHOOK_URL', url)
    report = await load()
    await report(new LedgerError('UNAVAILABLE'), '홈 조회')
  }
  expect(order).toEqual(['sentry', 'sentry'])
})

it('형식이 잘못된 DSN은 원문을 남기지 않고 Sentry만 건너뛴다', async () => {
  const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((method) => vi.spyOn(console, method).mockImplementation(() => {}))
  const wrong = [MARK, `https://${MARK}`, `https://${MARK}@o1.ingest.us.sentry.io/`, `https://${MARK}@o1.ingest.us.sentry.io/x`, `ftp://${MARK}@o1.ingest.us.sentry.io/2`, `https://${MARK}@o1.ingest.us.sentry.io:99999/2`]
  for (const dsn of wrong) {
    vi.stubEnv('SENTRY_DSN', dsn)
    const report = await load()
    await report(new LedgerError('UNAVAILABLE'), '홈 조회')
  }
  expect(order).toEqual(wrong.map(() => 'slack'))
  expect(slackText().join()).not.toContain(MARK)
  expect(inspect(spies.map((spy) => spy.mock.calls), { depth: 8 })).not.toContain(MARK)
  // 왜 기록이 없는지 알 수 있도록 고정 문구만 남긴다.
  expect(vi.mocked(console.error).mock.calls).toEqual(wrong.map(() => ['[오류 알림] SENTRY_DSN 형식이 올바르지 않아 Sentry를 건너뜁니다.']))
})

it('SDK에 등록한 첨부파일은 전송하지 않는다', async () => {
  const report = await load()
  const Sentry = await import('@sentry/nextjs')
  const attachment = { filename: `${MARK}.csv`, data: `가상상점,9900,${MARK}` }
  const scopes = [Sentry.getGlobalScope(), Sentry.getIsolationScope(), Sentry.getCurrentScope()]
  for (const scope of scopes) scope.addAttachment(attachment)
  try {
    await report(new LedgerError('UNAVAILABLE'), '홈 조회')
  } finally {
    for (const scope of scopes) scope.clearAttachments()
  }
  expect(order).toEqual(['sentry', 'slack'])
  // envelope는 머리글, 항목 머리글, 항목 본문을 줄로 나눈다. 이벤트 항목 하나만 있어야 한다.
  const lines = envelopes[0]!.trimEnd().split('\n')
  expect(lines).toHaveLength(3)
  expect(JSON.parse(lines[1]!).type).toBe('event')
  expect(envelopes[0]).not.toContain(MARK)
})

it('Sentry가 거절하거나 끊기면 링크 없이 Slack을 보낸다', async () => {
  for (const reply of [async () => ({ statusCode: 500 }), async () => Promise.reject(new Error(MARK))]) {
    sentryReply = reply
    const report = await load()
    await report(new LedgerError('UNAVAILABLE'), '홈 조회')
  }
  expect(slackText()).toHaveLength(2)
  for (const text of slackText()) {
    expect(text).toContain('Sentry: 수신 미확인')
    expect(text).not.toMatch(/sentry\.(?:io|example)/)
    expect(text).not.toContain(MARK)
  }
})

it('Sentry가 응답하지 않아도 정한 시간 뒤 Slack을 보낸다', async () => {
  const report = await load()
  sentryReply = () => new Promise(() => {})
  // 전송이 시작될 때까지 실제 시간으로 기다린 뒤 제한 시간만 앞당긴다.
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
  const done = report(new LedgerError('UNAVAILABLE'), '홈 조회')
  while (order.length === 0) await new Promise((resolve) => setImmediate(resolve))
  await vi.advanceTimersByTimeAsync(3_100)
  await done
  expect(slackText()).toHaveLength(1)
  expect(slackText()[0]).toContain('Sentry: 수신 미확인')
})

it('Slack이 실패하거나 응답하지 않아도 던지지 않고 다시 알리지 않는다', async () => {
  const report = await load()
  fetchMock.mockRejectedValueOnce(new Error(MARK))
  await expect(report(new LedgerError('UNAVAILABLE'), '홈 조회')).resolves.toBeUndefined()
  fetchMock.mockResolvedValueOnce(new Response(MARK, { status: 404 }))
  await expect(report(new LedgerError('UNAVAILABLE'), '홈 조회')).resolves.toBeUndefined()

  // 응답 없는 Slack: 요청에 건 제한 시간 신호로 끝난다.
  const timeout = vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => AbortSignal.abort(new Error('timeout')))
  fetchMock.mockImplementationOnce(async (_url: string, init: RequestInit) => {
    init.signal!.throwIfAborted()
  })
  await expect(report(new LedgerError('UNAVAILABLE'), '홈 조회')).resolves.toBeUndefined()
  expect(timeout).toHaveBeenCalledWith(3_000)

  expect(fetchMock).toHaveBeenCalledTimes(3)
  expect(envelopes).toHaveLength(3)
  expect(console.error).toHaveBeenCalledTimes(3)
  expect(inspect(vi.mocked(console.error).mock.calls)).not.toContain(MARK)
})

it('요청 안에서는 응답을 보낸 뒤에 전송한다', async () => {
  const report = await load()
  let later: (() => Promise<void>) | undefined
  server.after.mockImplementation((task: () => Promise<void>) => {
    later = task
  })
  expect(report(new LedgerError('UNAVAILABLE'), '홈 조회')).toBeUndefined()
  expect(order).toEqual([])
  await later!()
  expect(order).toEqual(['sentry', 'slack'])
})
