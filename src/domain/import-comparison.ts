// 원장 대조 결과(previewImport)를 화면에 필요한 만큼만 줄인다. 거래 ID는 브라우저로 보내지 않는다.
// 계산할 수 없는 금액은 0원이 아니라 null이다.
import { z } from 'zod'
import type { ImportPreview } from '../server/db/imports'

const krw = z.string().regex(/^(0|-?[1-9][0-9]*)$/)
// 정한 값만 남긴다.
const entryValue = z.object({ day: z.string(), amountKrw: krw.nullable(), kind: z.string(), outflowKrw: krw.nullable() })
const totals = z.looseObject({ spendingKrw: krw, outflowKrw: krw })
/** previewImport가 모양을 정하지 않고 넘기는 부분. 계약과 다르면 추측하지 않고 던진다. */
const detailSchema = z.looseObject({
  entries: z.array(z.looseObject({ entryRef: z.string(), changed: z.boolean(), before: entryValue.nullable(), after: entryValue })),
  totals: z.looseObject({ before: totals, after: totals }),
})

export type EntryValue = z.infer<typeof entryValue>
/**
 * 행 하나가 원장에 주는 영향. 저장 직전 재확인에서 무엇이 달라졌는지 견주는 데만 쓴다(import-review.ts).
 * target은 연결할 기존 거래의 표식이고 새 거래면 null이다. candidates는 되찾을지 모호한 취소 거래의 표식이다.
 */
export type RowLink = {
  batchId: string
  rowNo: number
  target: string | null
  candidates: string[]
  before: EntryValue | null
  after: EntryValue | null
}

export type RowOutcome = 'new' | 'existing'
export type JudgedRow = { rowNo: number; outcome: RowOutcome; reason: string | null }
/** 파일 하나의 판정. error가 있으면 그 파일은 판정하지 못했고 rows가 비어 있다. */
export type JudgedFile = { batchId: string; error: string | null; errorRows: number; rows: JudgedRow[] }

export type LedgerComparison = {
  /** 저장 요청에 그대로 보낼 값 */
  generation: number
  comparison: string
  files: JudgedFile[]
  links: RowLink[]
  counts: { new: number; existing: number; error: number }
  /** 금액이나 날짜가 바뀌는 기존 거래 수 */
  changed: number
  /** 확인된 소비의 예상 증감. 새로 반영하거나 바뀌는 거래가 용도 확인 전뿐이면 모르는 값이라 null이고, 그런 거래가 없으면 "0"이다. */
  spendingDeltaKrw: string | null
  /** 계좌 출금의 예상 증감. 출금 거래가 없으면 null이다. 소비와 더하지 않는다. */
  outflowDeltaKrw: string | null
  /** 새로 들어오지만 소비인지 모르는 거래. 판정한 파일이 없으면 null이다. */
  unresolved: { count: number; amountKrw: string } | null
  /** 취소한 거래를 되찾을지 모호한 행. required이면 저장 전에 사용자 확인이 필요하다. */
  restore: { required: boolean; rowCount: number; groups: { batchId: string; rowNos: number[]; cause: string }[] }
}

const sum = (values: (string | null)[]) => values.reduce((total, value) => total + BigInt(value ?? 0), 0n).toString()

/**
 * 거래 ID 대신 보낼 53비트 표식(cyrb53). 같은 거래인지 화면에서 견주는 데만 쓴다. 보안용 해시가 아니다.
 * 저장을 허용할지는 DB의 비교값이 정하므로 표식이 겹쳐도 잘못 저장되지 않는다.
 */
function mark(entryId: string): string {
  let [a, b] = [0xdeadbeef, 0x41c6ce57]
  for (let i = 0; i < entryId.length; i++) {
    const code = entryId.charCodeAt(i)
    a = Math.imul(a ^ code, 2654435761)
    b = Math.imul(b ^ code, 1597334677)
  }
  a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909)
  b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909)
  return (4294967296 * (2097151 & b) + (a >>> 0)).toString(36)
}

function linkRows(preview: ImportPreview, entries: z.infer<typeof detailSchema>['entries']): RowLink[] {
  const values = new Map(entries.map((entry) => [entry.entryRef, entry]))
  const candidates = new Map(
    preview.restore.groups.flatMap((group) => group.rowNos.map((rowNo) => [`${group.batchId}/${rowNo}`, group.candidateEntryIds])),
  )
  return preview.batches.flatMap(({ batchId, rows }) =>
    rows.flatMap(({ rowNo, outcome, entryRef }): RowLink[] => {
      if (outcome === 'error' || rowNo === null || entryRef === null) return []
      const entry = values.get(entryRef)
      return [
        {
          batchId,
          rowNo,
          // 새 거래의 참조는 배치ID/행번호다. 아직 없는 거래라 연결 대상이 아니다.
          target: entryRef.includes('/') ? null : mark(entryRef),
          candidates: (candidates.get(`${batchId}/${rowNo}`) ?? []).map(mark),
          before: entry?.before ?? null,
          after: entry?.after ?? null,
        },
      ]
    }),
  )
}

export function summarizeComparison(preview: ImportPreview): LedgerComparison {
  const { entries, totals } = detailSchema.parse(preview)
  const files = preview.batches.map((batch): JudgedFile => {
    const judged: JudgedRow[] = []
    let errorRows = 0
    for (const { rowNo, outcome, reason } of batch.rows) {
      if (outcome === 'error' || rowNo === null) errorRows += 1
      else judged.push({ rowNo, outcome, reason })
    }
    return { batchId: batch.batchId, error: batch.status === 'error' ? (batch.reason ?? 'invalid') : null, errorRows, rows: judged }
  })
  const count = (outcome: RowOutcome) =>
    files.reduce((total, file) => total + file.rows.filter((row) => row.outcome === outcome).length, 0)

  const judgedAny = files.some((file) => file.error === null)
  const hasOutflow = entries.some((entry) => entry.after.outflowKrw !== null || (entry.before?.outflowKrw ?? null) !== null)
  const delta = (key: 'spendingKrw' | 'outflowKrw') => (BigInt(totals.after[key]) - BigInt(totals.before[key])).toString()
  // 이번 작업이 더하거나 바꾸는 거래만 본다. 이미 있던 거래는 용도를 몰라도 증감이 없다.
  const reflected = entries.filter((entry) => entry.before === null || entry.changed)
  const spendingKnown =
    judgedAny && (delta('spendingKrw') !== '0' || reflected.length === 0 || reflected.some((entry) => entry.after.kind !== 'unresolved'))
  const unresolved = entries.filter((entry) => entry.before === null && entry.after.kind === 'unresolved')

  return {
    generation: preview.generation,
    comparison: preview.comparison,
    files,
    links: linkRows(preview, entries),
    counts: { new: count('new'), existing: count('existing'), error: files.reduce((total, file) => total + file.errorRows, 0) },
    changed: preview.entries.filter((entry) => entry.changed).length,
    spendingDeltaKrw: spendingKnown ? delta('spendingKrw') : null,
    outflowDeltaKrw: hasOutflow ? delta('outflowKrw') : null,
    unresolved: judgedAny ? { count: unresolved.length, amountKrw: sum(unresolved.map((entry) => entry.after.amountKrw)) } : null,
    restore: {
      required: preview.restore.required,
      rowCount: preview.restore.rowCount,
      groups: preview.restore.groups.map(({ batchId, rowNos, cause }) => ({ batchId, rowNos, cause })),
    },
  }
}

/** 파일의 원본 금액을 판정에 따라 신규와 기존으로 나눈다. */
export function splitAmounts(
  rows: readonly { rowNo: number; amountKrw: string }[],
  judged: readonly JudgedRow[],
): { newKrw: string; existingKrw: string } {
  const outcomes = new Map(judged.map((row) => [row.rowNo, row.outcome]))
  const of = (outcome: RowOutcome) => sum(rows.filter((row) => outcomes.get(row.rowNo) === outcome).map((row) => row.amountKrw))
  return { newKrw: of('new'), existingKrw: of('existing') }
}
