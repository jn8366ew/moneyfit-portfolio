import 'server-only'
import type { LedgerError, LedgerErrorCode } from '../db/errors'
import type { Frame } from './stack'

/** 밖으로 보낼 수 있는 값의 전부. 오류 원문과 요청 정보는 여기에 담지 않는다. */
export type ErrorInfo = {
  at: Date
  feature: string
  code: string
  description: string
  /** 첫 항목이 오류를 감지한 위치다. 원본 위치를 모르면 비어 있다. */
  trace: Frame[]
  commit: string | null
}

/** 여기에 없는 코드는 로그인 만료·승인 대기·입력 오류·정상적인 충돌·업무 규칙의 거절이라 알리지 않는다. */
const SYSTEM_ERRORS: Partial<Record<LedgerErrorCode | NonNullable<LedgerError['reason']>, string>> = {
  UNAVAILABLE: 'DB·인증 서버 연결이나 응답, 서버 설정에 문제가 있음',
  QUERY_CANCELED: '쿼리 취소(DB가 처리 중인 쿼리를 취소함)',
  PERMISSION_DENIED: 'DB가 권한 문제로 요청을 거절함',
}

/** 오류 이름은 임의로 바꿀 수 있으므로 알려진 것만 내보낸다. */
const KNOWN_NAMES = ['TypeError', 'RangeError', 'ReferenceError', 'SyntaxError', 'ZodError', 'AbortError', 'TimeoutError']

/** redirect·notFound처럼 Next.js가 화면 흐름에 쓰는 예외 */
const CONTROL_FLOW = /^(NEXT_|DYNAMIC_SERVER_USAGE|BAILOUT_TO_CLIENT_SIDE_RENDERING)/

/** 번들이 나뉘면 같은 클래스도 서로 달라 instanceof를 쓸 수 없다. */
function isLedgerError(error: unknown): error is LedgerError {
  return error instanceof Error && error.name === 'LedgerError' && 'code' in error
}

/** 다른 출처나 없는 동작, 너무 큰 본문을 Next.js가 거절한 요청. 누구나 보낼 수 있어 알리지 않는다. */
function isRejectedRequest(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  if (error.message === 'Invalid Server Actions request.') return true
  return 'statusCode' in error && typeof error.statusCode === 'number' && error.statusCode >= 400 && error.statusCode < 500
}

export function isSystemError(error: unknown): boolean {
  if (isLedgerError(error)) return Object.hasOwn(SYSTEM_ERRORS, error.reason ?? error.code)
  if (isRejectedRequest(error)) return false
  const digest = typeof error === 'object' && error !== null && 'digest' in error ? error.digest : undefined
  return typeof digest !== 'string' || !CONTROL_FLOW.test(digest)
}

export function describeError(error: unknown): Pick<ErrorInfo, 'code' | 'description'> {
  if (isLedgerError(error)) {
    const code = error.reason ?? error.code
    const description = SYSTEM_ERRORS[code]
    if (description) return { code, description }
  }
  const name = error instanceof Error && KNOWN_NAMES.includes(error.name) ? `(${error.name})` : ''
  return { code: `UNEXPECTED${name}`, description: '예상하지 못한 서버 오류' }
}

/** Vercel 운영 서버의 요청 처리 중에만 참이다. 운영 배포의 빌드도 같은 환경 변수를 쓰므로 따로 뺀다. */
export function alertsEnabled(): boolean {
  return process.env.VERCEL_ENV === 'production' && process.env.NEXT_PHASE !== 'phase-production-build'
}

/** Git 연결 없이 CLI로 배포하면 Vercel이 커밋을 모른다. 그때는 배포할 때 MONEYFIT_COMMIT을 넘겨야 한다. */
export function deployCommit(): string | null {
  const commit = process.env.MONEYFIT_COMMIT || process.env.VERCEL_GIT_COMMIT_SHA || ''
  return /^[0-9a-f]{40}$/.test(commit) ? commit : null
}
