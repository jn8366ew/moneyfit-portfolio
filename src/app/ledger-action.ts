import 'server-only'
import { cookies } from 'next/headers'
import { checkAccess } from '../server/auth/access'
import { SESSION_COOKIES } from '../server/auth/cookies'
import { reportError } from '../server/alert/report'
import { LedgerError, type LedgerErrorCode } from '../server/db/errors'
import type { LedgerDb } from '../server/db/ledger'

// 원장을 쓰는 서버 동작의 공통 관문. 요청마다 쿠키의 세션과 원장 승인을 다시 확인하고 본인 토큰으로만 부른다.
// 오류 원문과 거래 내용은 돌려주거나 기록하지 않는다.

/** changed: 대상이나 원장이 화면을 연 뒤 바뀌었다. conflict: 같은 작업·파일 번호가 다른 내용으로 이미 쓰였다. */
export type LedgerActionError = 'signed_out' | 'not_approved' | 'too_large' | 'invalid' | 'changed' | 'conflict' | 'unavailable'
export type LedgerActionFailure = { ok: false; error: LedgerActionError }

const ERRORS: Partial<Record<LedgerErrorCode, LedgerActionError>> = {
  UNAUTHENTICATED: 'signed_out',
  NO_LEDGER: 'not_approved',
  TOO_LARGE: 'too_large',
  INVALID_INPUT: 'invalid',
  NOT_FOUND: 'changed',
  STALE_LEDGER: 'changed',
  CONFLICT: 'conflict',
}

/** feature는 운영 오류 알림에 쓰는 고정된 기능명이다. 예상된 오류는 reportError가 거른다. */
export async function withLedger<T>(feature: string, run: (db: LedgerDb) => Promise<T>): Promise<T | LedgerActionFailure> {
  try {
    const access = await checkAccess((await cookies()).get(SESSION_COOKIES.access)?.value)
    switch (access.status) {
      case 'approved':
        return await run(access.ledger)
      case 'pending':
        return { ok: false, error: 'not_approved' }
      case 'unavailable':
        return { ok: false, error: 'unavailable' }
      case 'signed-out':
      case 'unauthenticated':
        return { ok: false, error: 'signed_out' }
    }
  } catch (error) {
    void reportError(error, feature)
    return { ok: false, error: (error instanceof LedgerError && ERRORS[error.code]) || 'unavailable' }
  }
}
