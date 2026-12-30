import 'server-only'
import { after } from 'next/server'
import { type ErrorInfo, alertsEnabled, deployCommit, describeError, isSystemError } from './info'
import { traceOf } from './stack'

// 운영 서버의 시스템 오류를 Sentry에 기록한 뒤 Slack에 요약한다.
// 알림의 실패는 여기서 끝난다. 원래 요청에 던지지 않고, 알림 오류를 다시 알리지 않는다.

/** 이미 알린 예외. 번들마다 모듈이 따로 실행될 수 있어 프로세스 전체에서 하나만 쓴다. */
const store = globalThis as { [key: symbol]: WeakSet<object> | undefined }
const seen = (store[Symbol.for('moneyfit.reported-errors')] ??= new WeakSet())

async function deliver(error: unknown, feature: string, at: Date): Promise<void> {
  // 실패 원인에는 웹훅 주소가 들어 있을 수 있어 정해진 문구만 남긴다.
  try {
    const info: ErrorInfo = { at, feature, ...describeError(error), trace: traceOf(error), commit: deployCommit() }
    // 오류가 났을 때만 SDK를 불러온다.
    const eventId = await import('./sentry').then(({ sendToSentry }) => sendToSentry(info)).catch(() => null)
    const { sendToSlack } = await import('./slack')
    await sendToSlack(info, eventId)
  } catch {
    console.error('[오류 알림] Slack으로 보내지 못했습니다.')
  }
}

/**
 * 시스템 오류면 한 번 알린다. feature는 코드에 적은 고정 문구만 넘긴다.
 * 요청 안에서는 응답을 보낸 뒤 전송하고, 요청 밖에서는 전송이 끝나는 Promise를 돌려준다. 던지지 않는다.
 */
export function reportError(error: unknown, feature: string): void | Promise<void> {
  if (!alertsEnabled() || !isSystemError(error)) return
  if (typeof error === 'object' && error !== null) {
    if (seen.has(error)) return
    seen.add(error)
  }
  const at = new Date()
  try {
    after(() => deliver(error, feature, at))
  } catch {
    return deliver(error, feature, at)
  }
}

/** 화면의 조회 실패 처리: 알리고 null을 돌려준다. */
export const reportAsNull = (feature: string) => (error: unknown) => {
  void reportError(error, feature)
  return null
}
