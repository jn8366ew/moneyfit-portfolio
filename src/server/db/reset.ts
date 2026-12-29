import 'server-only'
import { z } from 'zod'
import type { ResetPreview, ResetPreviews, ResetScope } from '../../domain/ledger-reset'
import { LedgerError, toLedgerError } from './errors'
import { parseResult, type LedgerDb } from './ledger'

const count = z.number().int().nonnegative()
const records = { entries: count, evidence: count, files: count, jobs: count, classified: count, notes: count }
const settings = { instruments: count, periods: count, categories: count, categoryRules: count, kindRules: count }
const base = { generation: z.number().int().positive(), comparison: z.string().regex(/^[0-9a-f]{64}$/) }
const entriesScope = z.strictObject({
  ...base,
  scope: z.literal('entries'),
  deleted: z.strictObject(records),
  kept: z.strictObject({ ...settings, defaultCategories: count }),
})
const allScope = z.strictObject({
  ...base,
  scope: z.literal('all'),
  deleted: z.strictObject({ ...records, ...settings }),
  kept: z.strictObject({ defaultCategories: count }),
})
// 두 범위는 같은 시점의 내용이어야 한다.
const previewsSchema = z
  .strictObject({ entries: entriesScope, all: allScope })
  .refine(({ entries, all }) => entries.generation === all.generation)
const status = z.literal('reset')
const resultSchema = z.union([
  entriesScope.extend({ status }),
  allScope.extend({ status }),
  z.strictObject({ status: z.literal('needs_review'), previews: previewsSchema }),
])
const completedSchema = z.object({ reset_scope: z.enum(['entries', 'all']) }).nullable()

/** requestId는 이 요청이 끝났는지 나중에 확인할 때 쓴다. */
export type ResetRequest = { scope: ResetScope; generation: number; confirmation: string; comparison: string; requestId: string }
/** needs_review는 대상이 달라져 지우지 않았다는 뜻이고 previews가 두 범위의 최신 내용이다. */
export type ResetResult = (ResetPreview & { status: 'reset' }) | { status: 'needs_review'; previews: ResetPreviews }

/** 두 범위에서 초기화하면 지워지는 항목과 남는 항목. 원장을 바꾸지 않는다. */
export async function previewResets(db: LedgerDb): Promise<ResetPreviews> {
  const { data, error } = await db.client.rpc('preview_reset')
  if (error) throw toLedgerError(error)
  return parseResult<ResetPreviews>(previewsSchema, data)
}

/** 초기화. 사용자가 본 세대와 비교값을 그대로 한 번만 보낸다. 문구, 세대와 대상은 DB가 잠금 안에서 다시 확인한다. */
export async function resetLedger(db: LedgerDb, request: ResetRequest): Promise<ResetResult> {
  const { data, error } = await db.client.rpc('reset_ledger', {
    p_generation: request.generation,
    p_scope: request.scope,
    p_confirmation: request.confirmation,
    p_comparison: request.comparison,
    p_request_id: request.requestId,
  })
  if (error) throw toLedgerError(error)
  const result = parseResult(resultSchema, data)
  if (result.status === 'reset' && result.scope !== request.scope) throw new LedgerError('UNAVAILABLE')
  return result
}

/** 본인 원장의 마지막 초기화가 이 요청이면 그 범위. 아직 끝나지 않았거나 다른 초기화가 뒤에 끝났으면 null이다. */
export async function readCompletedReset(db: LedgerDb, requestId: string): Promise<ResetScope | null> {
  const { data, error } = await db.client
    .from('ledgers')
    .select('reset_scope')
    .eq('owner_id', db.userId)
    .eq('reset_request_id', requestId)
    .maybeSingle()
  if (error) throw toLedgerError(error)
  return parseResult(completedSchema, data)?.reset_scope ?? null
}
