import 'server-only'
import type { ErrorInfo } from './info'
import type { Frame } from './stack'

const REPOSITORY = 'https://code.example/moneyfit'
const SENTRY_EVENTS = 'https://sentry.example/projects/moneyfit/events'
const TIMEOUT_MS = 3_000
const MAX_CALLERS = 3

const escape = (text: string) => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')

const kst = (at: Date) =>
  `${new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Seoul', dateStyle: 'short', timeStyle: 'medium' }).format(at)} KST`

export function slackText(info: ErrorInfo, eventId: string | null): string {
  const place = ({ file, name, line }: Frame) => {
    const position = escape(`${file}:${line}`)
    const link = info.commit ? `<${REPOSITORY}/blob/${info.commit}/${encodeURI(file)}#L${line}|${position}>` : `\`${position}\``
    return `${link} ${name ? `${escape(name)}()` : '함수명 확인 불가'}`
  }
  const [detected, ...callers] = info.trace
  return [
    ':rotating_light: *머니피트 운영 오류*',
    `• 발생 시각: ${kst(info.at)}`,
    '• 환경: 운영(Production)',
    `• 기능: ${escape(info.feature)}`,
    `• 오류: \`${escape(info.code)}\` ${escape(info.description)}`,
    `• 감지 위치: ${detected ? place(detected) : '원본 위치 확인 불가'}`,
    ...(callers.length > 0 ? ['• 호출 경로:', ...callers.slice(0, MAX_CALLERS).map((frame) => `    ← ${place(frame)}`)] : []),
    `• Sentry: ${eventId ? `<${SENTRY_EVENTS}/${eventId}/|이벤트 보기>` : '수신 미확인'}`,
    `• 배포 커밋: ${info.commit ? `<${REPOSITORY}/commit/${info.commit}|${info.commit.slice(0, 7)}>` : '확인 불가'}`,
  ].join('\n')
}

/** 웹훅이 없거나 Slack 주소가 아니면 보내지 않는다. 실패하면 던진다. */
export async function sendToSlack(info: ErrorInfo, eventId: string | null): Promise<void> {
  const url = process.env.SLACK_ERROR_WEBHOOK_URL
  if (!url?.startsWith('https://hooks.slack.com/')) throw new Error('SLACK_ERROR_WEBHOOK_URL')
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: slackText(info, eventId), unfurl_links: false }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
    redirect: 'error',
    cache: 'no-store',
  })
  if (!response.ok) throw new Error('Slack')
}
