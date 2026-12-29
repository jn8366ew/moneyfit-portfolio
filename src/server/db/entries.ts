import 'server-only'
import { z } from 'zod'
import { parseKrw } from '../../domain/money'
import { LedgerError, toLedgerError } from './errors'
import { parseResult, type LedgerDb } from './ledger'

// 원화는 정수 문자열 그대로 둔다. number로 바꾸면 큰 값이 달라진다.
const krw = z.string().refine((value) => {
  try {
    parseKrw(value)
    return true
  } catch {
    return false
  }
})
const id = z.guid()
const day = z.iso.date()
const categorySource = z.enum(['user', 'memory', 'rule']).nullable()

const effectiveEntrySchema = z.object({
  owner_id: id,
  entry_id: id,
  day,
  time_key: z.string(),
  merchant: z.string(),
  amount_krw: krw.nullable(),
  original_amount: z.string().nullable(),
  original_currency: z.string().nullable(),
  status: z.enum(['confirmed', 'pending', 'cancelled']),
  kind: z.enum(['purchase', 'refund', 'own_transfer', 'card_payment', 'unresolved']),
  source: z.enum(['file', 'manual']),
  instrument_id: id.nullable(),
  category_id: id.nullable(),
  category_source: categorySource,
  note: z.string().nullable(),
  is_fixed: z.boolean(),
  hold_state: z.enum(['open', 'excluded']).nullable(),
  hold_reason: z.string().nullable(),
  outflow_krw: krw.nullable(),
  outflow_day: day.nullable(),
  outflow_instrument_id: id.nullable(),
  // 유형을 정한 방법. 원본 그대로면 null이다.
  kind_source: categorySource,
  kind_cleared: z.boolean().optional(),
  category_cleared: z.boolean().optional(),
})
export type EffectiveEntry = z.infer<typeof effectiveEntrySchema>

const spendingTotalsSchema = z.object({
  owner_id: id,
  spend_krw: krw.nullable(),
  outflow_krw: krw.nullable(),
  entry_count: z.number().int().nonnegative(),
})
export type SpendingTotals = z.infer<typeof spendingTotalsSchema>

const entryUserFieldsSchema = z.object({
  entry_id: id,
  category_id: id.nullable(),
  category_source: categorySource,
  note: z.string().nullable(),
})
export type EntryUserFields = z.infer<typeof entryUserFieldsSchema>

const ENTRY_COLUMNS = Object.keys(effectiveEntrySchema.shape).join(', ')
const PAGE_SIZE = 1000

/**
 * 본인의 유효 거래. 최근 날짜부터. filter는 PostgREST의 or 조건이다.
 * API는 한 응답에 최대 행 수(supabase/config.toml의 max_rows)까지만 주므로, 빈 페이지가 올 때까지
 * 받은 행 수만큼 건너뛰며 이어 받는다. 상한 값에 기대지 않는다.
 */
async function readEntries(db: LedgerDb, filter?: string): Promise<EffectiveEntry[]> {
  const rows: EffectiveEntry[] = []
  for (;;) {
    const owned = db.client.from('effective_entries').select(ENTRY_COLUMNS).eq('owner_id', db.userId)
    const { data, error } = await (filter ? owned.or(filter) : owned)
      .order('day', { ascending: false })
      .order('entry_id')
      .range(rows.length, rows.length + PAGE_SIZE - 1)
    if (error) throw toLedgerError(error)
    const page = parseResult(z.array(effectiveEntrySchema), data)
    if (page.length === 0) return rows
    rows.push(...page)
  }
}

/** 전체 기간의 유효 거래 */
export async function listEffectiveEntries(db: LedgerDb): Promise<EffectiveEntry[]> {
  return readEntries(db)
}

/** 거래일이나 출금일이 기간(시작 포함, 끝 제외)에 든 유효 거래. 두 날짜가 모두 들어도 한 번만 나온다. */
export async function listEntriesInPeriod(db: LedgerDb, from: string, until: string): Promise<EffectiveEntry[]> {
  // 날짜 형식을 확인한 값만 조건 문자열에 넣는다.
  if (!day.safeParse(from).success || !day.safeParse(until).success || from >= until) throw new LedgerError('INVALID_INPUT')
  const within = (column: string) => `and(${column}.gte.${from},${column}.lt.${until})`
  return readEntries(db, `${within('day')},${within('outflow_day')}`)
}

/** 전체 기간의 ‘확인 필요’ 건수. 거래는 받지 않는다. 조건은 domain/entry-list.ts의 reviewType과 같아야 한다. */
export async function countReviewEntries(db: LedgerDb): Promise<number> {
  const { count, error } = await db.client
    .from('effective_entries')
    .select('entry_id', { count: 'exact' })
    .eq('owner_id', db.userId)
    .eq('status', 'confirmed')
    .is('hold_state', null)
    .or('and(kind.eq.purchase,category_id.is.null),and(kind.eq.unresolved,outflow_krw.not.is.null)')
    .limit(0)
  if (error) throw toLedgerError(error)
  return parseResult(z.number().int().nonnegative(), count)
}

const evidenceSchema = z.object({
  row_no: z.number().int().positive(),
  day,
  time_key: z.string(),
  merchant: z.string(),
  // 파일에 적힌 원본 유형. 사용자가 바꾼 유형이 아니다.
  kind: effectiveEntrySchema.shape.kind,
  amount_krw: krw.nullable(),
  batch: z.object({
    id,
    source: z.enum(['file', 'manual']),
    instrument_id: id.nullable(),
    range_start: day.nullable(),
    // 조회 범위의 끝(제외)
    range_end: day.nullable(),
    imported_at: z.iso.datetime({ offset: true }),
  }),
})
export type Evidence = z.infer<typeof evidenceSchema>

/** 거래 한 건의 원본 근거. 취소한 파일은 뺀다. 남의 거래·없는 거래·취소한 거래는 같은 NOT_FOUND다. */
export async function listEntryEvidence(db: LedgerDb, entryId: string): Promise<Evidence[]> {
  if (!id.safeParse(entryId).success) throw new LedgerError('INVALID_INPUT')
  const { data, error } = await db.client
    .from('evidence')
    .select(
      'row_no, day, time_key, merchant, kind, amount_krw::text, batch:batches!inner(id, source, instrument_id, range_start, range_end, imported_at)',
    )
    .eq('owner_id', db.userId)
    .eq('entry_id', entryId)
    .eq('batch.owner_id', db.userId)
    .eq('batch.active', true)
    .order('batch_id')
    .order('row_no')
  if (error) throw toLedgerError(error)
  const rows = parseResult(z.array(evidenceSchema), data)
  if (rows.length === 0) throw new LedgerError('NOT_FOUND')
  return rows.sort((a, b) => Date.parse(a.batch.imported_at) - Date.parse(b.batch.imported_at))
}

/** 전체 기간 합계. 자료가 없는 금액은 null이다. */
export async function getSpendingTotals(db: LedgerDb): Promise<SpendingTotals> {
  const { data, error } = await db.client
    .from('spending_totals')
    .select('owner_id, spend_krw, outflow_krw, entry_count')
    .eq('owner_id', db.userId)
    .maybeSingle()
  if (error) throw toLedgerError(error)
  // 원장이 있으면 항상 한 행이다. 없으면 확인한 뒤 원장이 사라진 것이다.
  if (!data) throw new LedgerError('NO_LEDGER')
  return parseResult(spendingTotalsSchema, data)
}

/** 테이블 API로 본인 거래 한 건의 메모만 바꾼다. 남의 거래와 없는 거래는 같은 NOT_FOUND다. */
export async function updateEntryNote(db: LedgerDb, entryId: string, note: string | null): Promise<EntryUserFields> {
  const input = z.object({ entryId: id, note: z.string().nullable() }).safeParse({ entryId, note })
  if (!input.success) throw new LedgerError('INVALID_INPUT')
  const { data, error } = await db.client
    .from('entries')
    .update({ note: input.data.note })
    .eq('owner_id', db.userId)
    .eq('id', input.data.entryId)
    .select('entry_id:id, category_id, category_source, note')
  if (error) throw toLedgerError(error)
  const rows = parseResult(z.array(entryUserFieldsSchema), data)
  if (rows.length === 0) throw new LedgerError('NOT_FOUND')
  return rows[0]
}

const selection = z.object({ generation: z.number().int().positive(), entryIds: z.array(id).min(1) })

async function applyToEntries(db: LedgerDb, name: string, args: Record<string, unknown>): Promise<number> {
  const { data, error } = await db.client.rpc(name, args)
  if (error) throw toLedgerError(error)
  return parseResult(z.number().int().positive(), data)
}

/**
 * 선택한 거래의 카테고리를 한 번에 바꾸고 적용한 거래 수를 돌려준다. 한 건이든 여러 건이든 이 함수를 쓴다.
 * 카테고리를 지정하면 용도 미확인 은행 출금은 소비로 함께 저장된다. null이면 카테고리만 지우고 유형은 그대로 둔다.
 * remember면 거래처마다 이 카테고리를 함께 기억한다. 해제·‘기타’이거나 거래처를 알 수 없는 거래가 섞이면 NOT_ALLOWED다.
 * 하나라도 본인의 활성 거래가 아니면 NOT_FOUND이고 전체를 반영하지 않는다. generation은 거래를 조회했을 때의 값이다.
 */
export async function updateEntriesCategory(
  db: LedgerDb,
  ledgerGeneration: number,
  entryIds: string[],
  categoryId: string | null,
  remember = false,
): Promise<number> {
  const input = selection.extend({ categoryId: id.nullable() }).safeParse({ generation: ledgerGeneration, entryIds, categoryId })
  if (!input.success) throw new LedgerError('INVALID_INPUT')
  return applyToEntries(db, 'set_entries_category', {
    p_generation: input.data.generation,
    p_entry_ids: input.data.entryIds,
    p_category_id: input.data.categoryId,
    p_remember: remember,
  })
}

const spendingKind = z.enum(['purchase', 'own_transfer', 'card_payment'])
/** 은행 출금에 사용자가 지정할 수 있는 유형: 소비, 본인 이체, 카드대금 */
export type SpendingKind = z.infer<typeof spendingKind>

/**
 * 은행 출금의 소비 유형을 지정한다. 한 건이든 여러 건이든 이 함수를 쓴다. null이면 지정을 해제해 용도 미확인으로 돌린다.
 * remember면 거래처와 금융수단마다 이 유형을 함께 기억한다.
 * 은행 출금이 아닌 거래가 섞이면 NOT_ALLOWED이고 나머지 규칙은 updateEntriesCategory와 같다.
 */
export async function updateEntriesKind(
  db: LedgerDb,
  ledgerGeneration: number,
  entryIds: string[],
  kind: SpendingKind | null,
  remember = false,
): Promise<number> {
  const input = selection.extend({ kind: spendingKind.nullable() }).safeParse({ generation: ledgerGeneration, entryIds, kind })
  if (!input.success) throw new LedgerError('INVALID_INPUT')
  return applyToEntries(db, 'set_entries_kind', {
    p_generation: input.data.generation,
    p_entry_ids: input.data.entryIds,
    p_kind: input.data.kind,
    p_remember: remember,
  })
}
