'use server'

// 가져오기 화면(/import)의 서버 동작. 세션·승인 확인과 오류 변환은 withLedger가 한다.
// 브라우저가 보낸 작업은 previewImport·saveImport와 DB 함수가 다시 검증한다.
import { z } from 'zod'
import { type LedgerComparison, summarizeComparison } from '../domain/import-comparison'
import { type SavedImport, savedFromHistory, savedFromResult } from '../domain/import-result'
import { reportError } from '../server/alert/report'
import { LedgerError } from '../server/db/errors'
import { type ImportSaveResult, listImportHistory, previewImport, saveImport } from '../server/db/imports'
import type { LedgerDb } from '../server/db/ledger'
import { type ImportInstrument, ensureInstrument } from '../server/import-setup'
import { type LedgerActionError, type LedgerActionFailure, withLedger } from './ledger-action'

export type ImportActionError = LedgerActionError | 'query_canceled'
type ImportFailure = { ok: false; error: ImportActionError }
export type CompareResult = { ok: true; comparison: LedgerComparison } | ImportFailure
export type RegisterResult = { ok: true; instruments: ImportInstrument[] } | LedgerActionFailure

/** 사용자가 확인한 비교의 작업·generation·비교값. 재시도할 때도 바꾸지 않는다. */
export type SaveRequest = {
  job: unknown
  generation: number
  comparison: string
  /** 되찾을지 모호한 거래를 새 거래로 저장하겠다는 확인. 이 비교값에만 효력이 있다. */
  confirmUnrestored: boolean
}
/** 저장됐지만 저장 당시 결과를 읽을 수 없다. */
type Unreadable = { ok: true; status: 'unreadable' }
export type SaveResult =
  | { ok: true; status: 'saved'; saved: SavedImport }
  | Unreadable
  /** 아무것도 저장하지 않았다. comparison은 최신 판정이다. 자동으로 다시 보내지 않는다. */
  | { ok: true; status: 'needs_review' | 'needs_confirmation'; comparison: LedgerComparison }
  | ImportFailure
export type FindSavedResult = { ok: true; status: 'saved'; saved: SavedImport } | Unreadable | { ok: true; status: 'not_saved' } | ImportFailure

// 가져오기 처리 취소만 구분한다. 다른 원장 동작의 오류·복구 방식은 유지한다.
function withImportLedger<T>(feature: string, run: (db: LedgerDb) => Promise<T>) {
  return withLedger<T | ImportFailure>(feature, async (db) => {
    try {
      return await run(db)
    } catch (error) {
      if (error instanceof LedgerError && error.code === 'QUERY_CANCELED') {
        void reportError(error, feature)
        return { ok: false, error: 'query_canceled' }
      }
      throw error
    }
  })
}

/** 원장과 대조한다. 원장에 쓰지 않는다. */
export async function compareWithLedger(job: unknown): Promise<CompareResult> {
  return withImportLedger<CompareResult>('가져오기 대조', async (db) => ({ ok: true, comparison: summarizeComparison(await previewImport(db, job)) }))
}

const registerRequest = z.strictObject({ institution: z.enum(['hyundai_card', 'hana_bank']), generation: z.number() })
export type RegisterRequest = z.infer<typeof registerRequest>

/** 사용자가 등록 버튼을 눌렀을 때만 부른다. 받는 값은 기관과 화면을 연 시점의 generation뿐이다. */
export async function registerInstitution(input: unknown): Promise<RegisterResult> {
  const request = registerRequest.safeParse(input)
  return withLedger<RegisterResult>('카드·계좌 등록', async (db) =>
    request.success
      ? { ok: true, instruments: await ensureInstrument(db, request.data.generation, request.data.institution) }
      : { ok: false, error: 'invalid' },
  )
}

const saveRequest = z.strictObject({ job: z.unknown(), generation: z.number(), comparison: z.string(), confirmUnrestored: z.boolean() })

type NeedsUser = Extract<ImportSaveResult, { status: 'needs_review' | 'needs_confirmation' }>
const needsUser = (result: ImportSaveResult): result is NeedsUser => result.status === 'needs_review' || result.status === 'needs_confirmation'

/** 확인한 비교 그대로 작업 전체를 저장한다. 판정이 달라졌으면 저장하지 않고 최신 판정을 돌려준다. */
export async function saveToLedger(input: unknown): Promise<SaveResult> {
  const request = saveRequest.safeParse(input)
  return withImportLedger<SaveResult>('가져오기 저장', async (db) => {
    if (!request.success) return { ok: false, error: 'invalid' }
    const { job, generation, comparison, confirmUnrestored } = request.data
    const result = await saveImport(db, generation, job, comparison, { confirmUnrestored })
    if (needsUser(result)) return { ok: true, status: result.status, comparison: summarizeComparison(result) }
    return 'total' in result ? { ok: true, status: 'saved', saved: savedFromResult(result) } : { ok: true, status: 'unreadable' }
  })
}

/** 응답을 잃은 저장이 처리됐는지 이력에서 확인한다. 저장을 다시 보내지 않는다. */
export async function findSavedImport(jobId: string): Promise<FindSavedResult> {
  return withImportLedger<FindSavedResult>('가져오기 저장 확인', async (db) => {
    const job = (await listImportHistory(db)).find((item) => item.job_id === jobId)
    if (!job) return { ok: true, status: 'not_saved' }
    return job.result_error === null ? { ok: true, status: 'saved', saved: savedFromHistory(job) } : { ok: true, status: 'unreadable' }
  })
}
