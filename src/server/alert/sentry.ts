import 'server-only'
import { randomUUID } from 'node:crypto'
import * as Sentry from '@sentry/nextjs'
import { type ErrorInfo, alertsEnabled, deployCommit } from './info'

type Options = NonNullable<Parameters<typeof Sentry.init>[0]>

const TIMEOUT_MS = 3_000

/**
 * 오류 이벤트만, 직접 만든 값만 보낸다. SDK 11은 요청 본문·쿠키·헤더까지 기본으로 모으므로 모두 끈다.
 * withSentryConfig를 쓰지 않아 소스맵을 올리지 않고 브라우저에도 SDK를 넣지 않는다.
 */
export function sentryOptions(): Options {
  return {
    dsn: process.env.SENTRY_DSN?.trim(),
    environment: 'production',
    release: deployCommit() ?? undefined,
    defaultIntegrations: false,
    enableOpenTelemetrySetup: false,
    sendClientReports: false,
    maxBreadcrumbs: 0,
    dataCollection: {
      userInfo: false,
      cookies: false,
      httpHeaders: false,
      httpBodies: [],
      urlQueryParams: false,
      graphQL: { document: false, variables: false },
      genAI: { inputs: false, outputs: false },
      databaseQueryData: false,
      stackFrameVariables: false,
      frameContextLines: 0,
    },
    // SDK와 다른 코드가 덧붙인 값을 버리고 sendToSentry가 만든 이벤트만 그대로 보낸다.
    beforeSend: (_event, hint) => {
      // 첨부파일은 이벤트와 별도 항목으로 나가므로 따로 비운다.
      hint.attachments = []
      return (hint.data as { allowed?: Sentry.ErrorEvent } | undefined)?.allowed ?? null
    },
  }
}

/** SDK는 형식이 잘못된 DSN을 원문 그대로 로그에 남긴다. 그래서 SDK에 넘기기 전에 확인한다. */
const isValidDsn = (dsn: string) => /^https?:\/\/\w+@[\w.-]+(:\d+)?\/\d+$/.test(dsn) && URL.canParse(dsn)

/** 서버가 시작할 때 한 번 부른다. 설정이 없거나 잘못되면 Sentry 없이 동작한다. */
export function startSentry(options: Options = sentryOptions()): void {
  if (!alertsEnabled() || !options.dsn) return
  if (isValidDsn(options.dsn)) Sentry.init(options)
  else console.error('[오류 알림] SENTRY_DSN 형식이 올바르지 않아 Sentry를 건너뜁니다.')
}

/** Sentry가 받았다고 응답한 이벤트의 ID. 이벤트 ID는 전송 전에 생기므로 ID만으로 성공을 판단하지 않는다. */
export async function sendToSentry(info: ErrorInfo): Promise<string | null> {
  const client = Sentry.getClient()
  if (!client) return null
  const id = randomUUID().replaceAll('-', '')
  const allowed: Sentry.ErrorEvent = {
    type: undefined,
    event_id: id,
    timestamp: info.at.getTime() / 1000,
    platform: 'node',
    level: 'error',
    environment: 'production',
    ...(info.commit && { release: info.commit }),
    tags: { feature: info.feature, code: info.code },
    exception: {
      values: [
        {
          type: info.code,
          value: info.description,
          ...(info.trace.length > 0 && {
            stacktrace: {
              // Sentry는 바깥 호출을 먼저 둔다.
              frames: info.trace.map(({ file, name, line }) => ({ filename: file, function: name ?? '?', lineno: line, in_app: true })).reverse(),
            },
          }),
        },
      ],
    },
  }
  let accepted = false
  const stop = client.on('afterSendEvent', (event, response) => {
    const status = response?.statusCode ?? 0
    if (event.event_id === id) accepted = status >= 200 && status < 300
  })
  try {
    Sentry.captureEvent({ event_id: id }, { event_id: id, data: { allowed } })
    await Sentry.flush(TIMEOUT_MS)
    return accepted ? id : null
  } finally {
    stop()
  }
}
