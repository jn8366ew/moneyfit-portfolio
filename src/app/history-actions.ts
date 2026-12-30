'use server'

// 가져오기 이력(/history)의 취소 동작. 세션·승인 확인과 오류 변환은 withLedger가 한다.
// 확정은 사용자가 본 영향의 generation과 비교값을 그대로 보낸다. 확정 직전에 새로 미리보고 바꿔 보내지 않는다.
import { z } from 'zod'
import { type CancelEffect, summarizeCancel } from '../domain/import-cancel'
import { type CancelResult, type CancelTarget, cancelBatch, cancelImportJob, previewCancel } from '../server/db/imports'
import { type LedgerActionFailure, withLedger } from './ledger-action'

export type CancelRequest = { target: CancelTarget; generation: number; comparison: string }
export type CancelPreviewResult = { ok: true; effect: CancelEffect } | LedgerActionFailure
/** needs_review: 영향이 달라져 취소하지 않았고 effect가 최신 영향이다. */
export type CancelActionResult = { ok: true; status: CancelResult['status']; effect: CancelEffect } | LedgerActionFailure

const targetSchema = z.union([z.strictObject({ batchId: z.string() }), z.strictObject({ jobId: z.string() })])
const requestSchema = z.strictObject({ target: targetSchema, generation: z.number(), comparison: z.string() })

/** 취소하면 달라지는 거래. 원장을 바꾸지 않는다. */
export async function previewCancelImport(input: unknown): Promise<CancelPreviewResult> {
  const target = targetSchema.safeParse(input)
  return withLedger<CancelPreviewResult>('가져오기 취소 미리보기', async (db) =>
    target.success ? { ok: true, effect: summarizeCancel(await previewCancel(db, target.data)) } : { ok: false, error: 'invalid' },
  )
}

/** 확인창에서 사용자가 확정했을 때만 부른다. */
export async function cancelImport(input: unknown): Promise<CancelActionResult> {
  const request = requestSchema.safeParse(input)
  return withLedger<CancelActionResult>('가져오기 취소', async (db) => {
    if (!request.success) return { ok: false, error: 'invalid' }
    const { target, generation, comparison } = request.data
    const result =
      'batchId' in target
        ? await cancelBatch(db, generation, target.batchId, comparison)
        : await cancelImportJob(db, generation, target.jobId, comparison)
    return { ok: true, status: result.status, effect: summarizeCancel(result) }
  })
}
