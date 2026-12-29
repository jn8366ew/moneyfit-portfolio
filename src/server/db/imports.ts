import 'server-only'
import { z } from 'zod'
import { suggestImport } from '../../domain/classification'
import { type ParsedImportJob, MAX_JOB_ROWS, countJobRows, parseImportJob } from '../../domain/import-job'
import { listDefaultCategories } from './categories'
import { LedgerError, toLedgerError } from './errors'
import { parseResult, type LedgerDb } from './ledger'
import { readMerchantMemory } from './merchant-rules'

const id = z.guid()
const generation = z.number().int().positive()
const comparison = z.string().regex(/^[0-9a-f]{64}$/)
// 원화는 정수 문자열이다. 증감은 음수일 수 있다. JS number로 바꾸지 않는다.
const krw = z.string().regex(/^(0|-?[1-9][0-9]*)$/)
const count = z.number().int().nonnegative()

const previewSchema = z.looseObject({
  generation,
  batches: z.array(
    z.looseObject({
      batchId: id,
      status: z.enum(['ok', 'error']),
      reason: z.string().nullable(),
      rows: z.array(
        z.looseObject({
          // 오류 배치의 행 번호가 정수가 아니면 DB가 null로 돌려준다. 정상 행은 양의 정수다.
          rowNo: z.number().int().positive().nullable(),
          outcome: z.enum(['new', 'existing', 'error']),
          // 새 거래는 배치ID/행번호, 기존 거래와 되찾은 거래는 거래 ID다.
          entryRef: z.string().nullable(),
          reason: z.string().nullable(),
        }),
      ),
    }),
  ),
  entries: z.array(z.looseObject({ entryRef: z.string(), changed: z.boolean() })),
  totals: z.looseObject({ before: z.looseObject({}), after: z.looseObject({}) }),
  /**
   * 취소한 거래를 되찾을지 모호한 행(2026-12-21 오너 결정 Q1). 해당 행은 새 거래로 판정됐고 reason이 ambiguous다.
   * required이면 화면은 대상 행과 건수, 기존 수정(유형·카테고리·메모)이 복구되지 않는다는 사실을 보여 주고
   * 사용자가 확인한 경우에만 confirmUnrestored로 저장한다. 과거 거래를 골라 잇는 기능은 없다.
   */
  restore: z.object({
    required: z.boolean(),
    rowCount: count,
    groups: z.array(
      z.object({
        batchId: id,
        rowNos: z.array(z.number().int().positive()).min(1),
        candidateEntryIds: z.array(id).min(1),
        // 승인번호 충돌, 후보 여럿, 입력의 같은 조건 행 여럿, 한 거래가 여러 행의 후보
        cause: z.enum(['approval_conflict', 'multiple_candidates', 'repeated_rows', 'shared_candidate']),
      }),
    ),
  }),
  comparison,
})
/** 원장을 쓰지 않는 판정. generation과 comparison을 그대로 저장 요청에 보낸다. */
export type ImportPreview = z.infer<typeof previewSchema>

const savedSchema = z.looseObject({
  status: z.enum(['saved', 'already_saved']),
  // 저장 결과 형식(Q3). 새 결과는 1이다. 키가 없는 기존 결과도 v1이다.
  resultVersion: z.literal(1).optional(),
  jobId: id,
  generation,
  batches: z.array(z.looseObject({ batchId: id, instrumentId: id, rowCount: count, amountKrw: krw })),
  total: z.object({
    spendingDeltaKrw: krw,
    outflowDeltaKrw: krw,
    newEntries: count,
    reusedEntries: count,
    changedEntries: count,
    existingRows: count,
    // 반영한 거래 중 저장 당시 용도 미확인인 수. 2026-12-23 이전 결과에는 없다.
    unresolvedEntries: count.optional(),
  }),
  periods: z.array(
    z.object({ month: z.string().regex(/^\d{4}-\d{2}$/), spendingBeforeKrw: krw.nullable(), spendingAfterKrw: krw }),
  ),
})
/** 결과를 읽을 수 없는 작업의 오류 코드(Q3). 미지원 버전, 손상·형식 오류다. */
const resultError = z.enum(['unsupported_version', 'invalid_result'])
export type ImportResultError = z.infer<typeof resultError>

const saveSchema = z.union([
  savedSchema,
  // 같은 요청의 재전송인데 저장 당시 결과를 읽을 수 없다. 다시 저장하거나 고치지 않았다.
  z.strictObject({ status: z.literal('already_saved'), jobId: id, resultError }),
  previewSchema.extend({ status: z.enum(['needs_review', 'needs_confirmation']) }),
])
/**
 * saved·already_saved는 저장 당시 결과(읽을 수 없으면 resultError만), needs_review는 판정이 달라져 변경 없이 돌려받은
 * 최신 판정, needs_confirmation은 모호한 복구 대상이 있는데 확인하지 않아 변경 없이 돌려받은 같은 판정이다.
 * 두 경우 모두 자동으로 다시 보내지 않는다.
 */
export type ImportSaveResult = z.infer<typeof saveSchema>

/** 저장 선택 사항. confirmUnrestored는 미리보기의 restore 대상을 새 거래로 등록하겠다는 사용자 확인이다. */
export type SaveImportOptions = { confirmUnrestored?: boolean }

/** 미리보기와 저장이 같은 상한과 Zod 스키마로 작업을 검증한다. 상한을 넘거나 작업 구조가 틀리면 요청하지 않는다. */
function parseJob(input: unknown, requireValidBatches: boolean) {
  if (countJobRows(input) > MAX_JOB_ROWS) throw new LedgerError('TOO_LARGE')
  const job = parseImportJob(input)
  if (!job || (requireValidBatches && job.batches.some((batch) => batch.error))) throw new LedgerError('INVALID_INPUT')
  return job
}

async function rpc(db: LedgerDb, name: string, args: Record<string, unknown>): Promise<unknown> {
  const { data, error } = await db.client.rpc(name, args)
  if (error) throw toLedgerError(error)
  return data
}

const staleRules = z.object({ status: z.literal('stale_rules') })

/**
 * 최신 기억으로 계산한 자동 분류를 붙여 부른다. 화면이 준 분류는 받지 않는다. DB는 잠금 안에서 기억과 제안을 다시 확인한다.
 * 계산하는 사이 기억이 바뀌었으면 DB가 아무것도 쓰지 않고 stale_rules를 준다. 그때만 다시 계산해 한 번 더 부른다.
 */
async function callWithSuggestions(db: LedgerDb, name: string, job: ParsedImportJob, args: Record<string, unknown>): Promise<unknown> {
  const files = job.batches.flatMap(({ batchId, instrumentId, batch }) => (batch ? [{ batchId, instrumentId, rows: batch.rows }] : []))
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const [memory, categories] = await Promise.all([readMerchantMemory(db), listDefaultCategories(db)])
    const result = await rpc(db, name, { ...args, p_suggestions: suggestImport(files, memory, categories) })
    if (!staleRules.safeParse(result).success) return result
  }
  throw new LedgerError('CONFLICT')
}

/** 미리보기. 내용이 잘못된 배치도 보내 그 배치만 error로 판정받는다. DB가 실제 수단의 기관과 행 형식을 다시 확인한다. */
export async function previewImport(db: LedgerDb, input: unknown): Promise<ImportPreview> {
  const job = parseJob(input, false)
  return parseResult(previewSchema, await callWithSuggestions(db, 'preview_import', job, { p_job: input }))
}

/**
 * 저장. 오류 배치가 없는 작업만 보낸다(정상 파일만 새로 미리본 뒤 저장한다). generation과 비교값은 미리보기에서 받은 값을
 * 재시도까지 그대로 보낸다. 같은 작업 ID의 재전송은 already_saved, 판정이 달라졌으면 needs_review다.
 * 미리보기의 restore.required가 참이면 사용자가 확인한 뒤에만 confirmUnrestored: true로 보낸다. 확인은 그 미리보기의
 * 비교값과 함께일 때만 효력이 있다(대상이 달라지면 needs_review). 확인 없이 보내면 needs_confirmation이고 아무것도 쓰지 않는다.
 */
export async function saveImport(
  db: LedgerDb,
  ledgerGeneration: number,
  input: unknown,
  previewComparison: string,
  options: SaveImportOptions = {},
): Promise<ImportSaveResult> {
  const job = parseJob(input, true)
  const args = z
    .object({ generation, comparison, confirmed: z.boolean() })
    .safeParse({ generation: ledgerGeneration, comparison: previewComparison, confirmed: options.confirmUnrestored ?? false })
  if (!args.success) throw new LedgerError('INVALID_INPUT')
  const valid = args.data
  return parseResult(
    saveSchema,
    await callWithSuggestions(db, 'save_import', job, {
      p_generation: valid.generation,
      p_job: input,
      p_comparison: valid.comparison,
      p_confirmed: valid.confirmed,
    }),
  )
}

// ── 가져오기 취소와 이력(7단계 ledger-undo) ──

const day = z.iso.date()
const jobStatus = z.enum(['active', 'partially_cancelled', 'cancelled'])

/** 취소로 사라지거나 바뀌는 거래의 값. 유형은 사용자가 바꾼 값이 우선이다. */
const cancelEntryValues = z.object({
  day,
  timeKey: z.string(),
  merchant: z.string(),
  amountKrw: krw.nullable(),
  kind: z.enum(['purchase', 'refund', 'own_transfer', 'card_payment', 'unresolved']),
  status: z.enum(['confirmed', 'pending', 'cancelled']),
  instrumentId: id.nullable(),
  outflowKrw: krw.nullable(),
  outflowDay: day.nullable(),
})
/** 원장 전체의 거래 수와 합계. 자료가 없는 금액은 null, 자료가 있고 지출이 없으면 "0"이다. */
const ledgerTotals = z.object({ entryCount: count, spendingKrw: krw.nullable(), outflowKrw: krw.nullable() })

const cancelPreviewSchema = z.object({
  generation,
  jobId: id,
  // 이번 취소로 비활성화할 파일. 이미 취소한 대상이면 비어 있다.
  batchIds: z.array(id),
  removed: z.array(cancelEntryValues.extend({ entryId: id })),
  changed: z.array(z.object({ entryId: id, before: cancelEntryValues, after: cancelEntryValues })),
  totals: z.object({ before: ledgerTotals, after: ledgerTotals }),
  jobStatus: z.object({ before: jobStatus, after: jobStatus }),
  // 사용자가 본 영향의 지문(대상, 비활성화할 배치, 사라질·바뀔 거래와 값). 취소 요청에 그대로 보낸다.
  comparison,
})
/** 원장을 바꾸지 않고 계산한 취소 효과. 같은 원장 상태에서 실제 취소 결과와 같다. generation과 comparison을 취소 요청에 보낸다. */
export type CancelPreview = z.infer<typeof cancelPreviewSchema>

const cancelResultSchema = cancelPreviewSchema.extend({ status: z.enum(['cancelled', 'already_cancelled', 'needs_review']) })
/**
 * 취소 결과. cancelled는 반영, already_cancelled는 대상이 이미 전부 취소돼 바뀐 것이 없음,
 * needs_review는 사용자가 본 영향과 달라 아무것도 쓰지 않았고 값이 최신 미리보기(새 comparison 포함)라는 뜻이다.
 * needs_review는 자동으로 다시 보내지 않는다. 사용자가 최신 영향을 확인한 뒤 새 comparison으로 다시 요청한다.
 */
export type CancelResult = z.infer<typeof cancelResultSchema>

/** 파일 하나(배치 ID) 또는 작업 전체(작업 ID) */
export type CancelTarget = { batchId: string } | { jobId: string }

const targetSchema = z.union([z.strictObject({ batchId: id }), z.strictObject({ jobId: id })])

function parseTarget(target: unknown): { batchId: string | null; jobId: string | null } {
  const result = targetSchema.safeParse(target)
  if (!result.success) throw new LedgerError('INVALID_INPUT')
  const value = result.data
  return 'batchId' in value ? { batchId: value.batchId, jobId: null } : { batchId: null, jobId: value.jobId }
}

function parseCancelArgs(ledgerGeneration: number, targetId: string, previewComparison: string) {
  const args = z
    .object({ generation, targetId: id, comparison })
    .safeParse({ generation: ledgerGeneration, targetId, comparison: previewComparison })
  if (!args.success) throw new LedgerError('INVALID_INPUT')
  return args.data
}

/** 취소 미리보기. 파일이나 작업 중 하나만 받는다. generation은 이 결과의 값을 취소 요청에 그대로 보낸다. */
export async function previewCancel(db: LedgerDb, target: CancelTarget): Promise<CancelPreview> {
  const { batchId, jobId } = parseTarget(target)
  return parseResult(cancelPreviewSchema, await rpc(db, 'preview_cancel', { p_batch_id: batchId, p_job_id: jobId }))
}

/**
 * 파일 하나 취소. 같은 작업의 다른 파일과 다른 작업은 그대로다. generation과 비교값은 사용자가 확인한 미리보기의 값을
 * 재시도까지 그대로 보낸다(확정 직전에 새로 미리보고 바꿔 보내지 않는다). 반복해도 결과가 같다.
 */
export async function cancelBatch(
  db: LedgerDb,
  ledgerGeneration: number,
  batchId: string,
  previewComparison: string,
): Promise<CancelResult> {
  const valid = parseCancelArgs(ledgerGeneration, batchId, previewComparison)
  return parseResult(
    cancelResultSchema,
    await rpc(db, 'cancel_batch', { p_generation: valid.generation, p_batch_id: valid.targetId, p_comparison: valid.comparison }),
  )
}

/** 작업 전체 취소. 남은 활성 파일을 한 트랜잭션에서 모두 비활성화한다. 비교값 규칙은 cancelBatch와 같다. 반복해도 결과가 같다. */
export async function cancelImportJob(
  db: LedgerDb,
  ledgerGeneration: number,
  jobId: string,
  previewComparison: string,
): Promise<CancelResult> {
  const valid = parseCancelArgs(ledgerGeneration, jobId, previewComparison)
  return parseResult(
    cancelResultSchema,
    await rpc(db, 'cancel_import_job', { p_generation: valid.generation, p_job_id: valid.targetId, p_comparison: valid.comparison }),
  )
}

/** 이력 파일의 식별 정보. 결과가 아니라 현재 배치와 금융수단에서 온다. */
const historyBatchIdentity = z.object({
  batchId: id,
  instrumentId: id,
  institution: z.enum(['hyundai_card', 'hana_bank']),
  alias: z.string(),
  rangeStart: day,
  rangeEnd: day,
  cancelled: z.boolean(),
})
/** 이력 작업의 식별 정보. 결과를 읽을 수 없어도 있다. 여기가 틀리면 개별 오류가 아니라 계약 위반이다. */
const historyIdentity = z.object({
  owner_id: id,
  job_id: id,
  saved_at: z.iso.datetime({ offset: true }),
  status: jobStatus,
  batches: z.array(historyBatchIdentity),
  result_error: z.string().nullable(),
})

const historySchema = z.object({
  owner_id: id,
  job_id: id,
  saved_at: z.iso.datetime({ offset: true }),
  status: jobStatus,
  // 아래 건수·금액·월별 값은 저장 당시 결과다. 취소 뒤에도 바뀌지 않는다.
  row_count: count,
  new_entries: count,
  reused_entries: count,
  existing_rows: count,
  // 중복을 뺀 실제 반영액
  spending_delta_krw: krw,
  outflow_delta_krw: krw,
  periods: z.array(
    z.object({ month: z.string().regex(/^\d{4}-\d{2}$/), spendingBeforeKrw: krw.nullable(), spendingAfterKrw: krw }),
  ),
  batches: z.array(
    z.object({
      batchId: id,
      instrumentId: id,
      institution: z.enum(['hyundai_card', 'hana_bank']),
      alias: z.string(),
      rangeStart: day,
      // 조회 범위의 끝(제외)
      rangeEnd: day,
      rowCount: count,
      // 파일의 원본 합계. 작업의 실제 반영액과 다르다.
      amountKrw: krw,
      newCount: count,
      existingCount: count,
      cancelled: z.boolean(),
    }),
  ),
  // 결과 형식(Q3). 버전 키가 없는 기존 결과도 DB가 1로 돌려준다.
  result_version: z.literal(1),
  result_error: z.null(),
  changed_entries: count,
  // 저장 당시 건수가 없는 기존 결과는 null이다. 현재 거래 유형으로 채우지 않는다.
  unresolved_entries: count.nullable(),
})
/** 가져오기 이력의 작업 한 건과 그 파일들. 저장 당시 결과를 읽을 수 있는 작업이다. */
export type ImportHistoryJob = z.infer<typeof historySchema>
/**
 * 저장 당시 결과를 읽을 수 없는 작업(미지원 버전, 손상·형식 오류). 식별 정보와 파일(수단·범위·취소 여부)만 있다.
 * 건수·금액·월별 값은 모르는 값이라 0으로 채우지 않고 아예 넣지 않는다. 화면은 이 작업만 오류로 표시한다.
 */
export type UnreadableImportHistoryJob = Omit<z.infer<typeof historyIdentity>, 'result_error'> & { result_error: ImportResultError }
/** 이력 한 건. result_error가 null이면 읽을 수 있는 작업이다. */
export type ImportHistoryItem = ImportHistoryJob | UnreadableImportHistoryJob

const HISTORY_COLUMNS = Object.keys(historySchema.shape).join(', ')
const HISTORY_PAGE_SIZE = 1000

/**
 * 한 행을 읽는다. 식별 정보가 틀리면 계약 위반(UNAVAILABLE)이다. 결과에서 오는 값은 DB가 오류로 표시했거나
 * 서버 계약과 다르면 그 작업만 오류로 돌려준다(같은 페이지의 다른 작업은 그대로다).
 */
function parseHistoryRow(row: unknown): ImportHistoryItem {
  const identity = parseResult(historyIdentity, row)
  if (identity.result_error === null) {
    const readable = historySchema.safeParse(row)
    if (readable.success) return readable.data
  }
  const error = resultError.safeParse(identity.result_error)
  return {
    owner_id: identity.owner_id,
    job_id: identity.job_id,
    saved_at: identity.saved_at,
    status: identity.status,
    batches: identity.batches,
    result_error: error.success ? error.data : 'invalid_result',
  }
}

/**
 * 본인의 가져오기 이력. 최근 저장부터. 빈 페이지가 올 때까지 이어 받는다(API의 최대 행 수에 기대지 않는다).
 * 결과를 읽을 수 없는 작업은 그 작업만 오류 항목이다. 연결·인증·권한 오류는 개별 오류로 숨기지 않고 던진다.
 */
export async function listImportHistory(db: LedgerDb): Promise<ImportHistoryItem[]> {
  const rows: ImportHistoryItem[] = []
  for (;;) {
    const { data, error } = await db.client
      .from('import_history')
      .select(HISTORY_COLUMNS)
      .eq('owner_id', db.userId)
      .order('saved_at', { ascending: false })
      .order('job_id')
      .range(rows.length, rows.length + HISTORY_PAGE_SIZE - 1)
    if (error) throw toLedgerError(error)
    const page = parseResult(z.array(z.unknown()), data).map(parseHistoryRow)
    if (page.length === 0) return rows
    rows.push(...page)
  }
}

/** 가져온 적이 있는지. 취소한 작업도 센다. 첫 가져오기의 전체 내역 확인에만 쓴다. */
export async function hasImportHistory(db: LedgerDb): Promise<boolean> {
  const { data, error } = await db.client.from('import_history').select('job_id').eq('owner_id', db.userId).limit(1)
  if (error) throw toLedgerError(error)
  return parseResult(z.array(z.object({ job_id: id })), data).length > 0
}
