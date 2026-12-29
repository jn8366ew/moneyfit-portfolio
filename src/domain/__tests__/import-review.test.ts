// 저장 직전 재확인(A7). 확인한 비교와 최신 비교에서 달라진 행만 찾는지 본다.
import { describe, expect, it } from 'vitest'
import { type LedgerComparison, summarizeComparison } from '../import-comparison'
import { compareJudgements } from '../import-review'

const FILE = '00000000-0000-4000-8000-00000000b001'
const OLD = '00000000-0000-4000-8000-00000000d001'
const OTHER = '00000000-0000-4000-8000-00000000d002'

const value = (amountKrw: string, kind = 'purchase', outflowKrw: string | null = null) => ({ day: '2026-03-02', status: 'confirmed', amountKrw, kind, outflowKrw })
type Entry = { entryRef: string; before: ReturnType<typeof value> | null; after: ReturnType<typeof value> }
type Restore = { required: boolean; rowCount: number; groups: { batchId: string; rowNos: number[]; candidateEntryIds: string[]; cause: string }[] }
const NONE: Restore = { required: false, rowCount: 0, groups: [] }

/** 한 행짜리 파일의 비교 결과 */
function judged(outcome: 'new' | 'existing', entry: Entry, reason: string | null = null, restore = NONE): LedgerComparison {
  return summarizeComparison({
    generation: 1,
    batches: [{ batchId: FILE, status: 'ok', reason: null, rows: [{ rowNo: 1, outcome, entryRef: entry.entryRef, reason }] }],
    entries: [{ ...entry, changed: false }],
    totals: { before: { spendingKrw: '0', outflowKrw: '0' }, after: { spendingKrw: '0', outflowKrw: '0' } },
    restore,
    comparison: 'a'.repeat(64),
  } as unknown as Parameters<typeof summarizeComparison>[0])
}
const fresh = (reason: string | null = null, restore = NONE) => judged('new', { entryRef: `${FILE}/1`, before: null, after: value('9000') }, reason, restore)
const existing = (id = OLD, before = value('9000')) => judged('existing', { entryRef: id, before, after: before }, 'occurrence')

describe('compareJudgements', () => {
  it('판정이 같으면 달라진 행이 없다', () => {
    expect(compareJudgements(fresh(), fresh())).toEqual([])
    expect(compareJudgements(existing(), existing())).toEqual([])
  })

  it('신규가 기존으로 바뀌면 반영 금액이 어떻게 달라지는지 함께 알린다', () => {
    expect(compareJudgements(fresh(), existing())).toEqual([
      {
        batchId: FILE,
        rowNo: 1,
        causes: ['outcome'],
        before: { outcome: 'new', reason: null, kind: 'purchase', spendingKrw: '9000', outflowKrw: null },
        after: { outcome: 'existing', reason: 'occurrence', kind: 'purchase', spendingKrw: '0', outflowKrw: null },
      },
    ])
  })

  it('건수와 금액이 같아도 연결할 거래가 바뀌면 찾는다', () => {
    const [change, ...rest] = compareJudgements(existing(OLD), existing(OTHER))
    expect(rest).toEqual([])
    expect(change).toMatchObject({ rowNo: 1, causes: ['target'] })
  })

  it('연결이 같아도 유형이나 금액이 달라지면 찾는다', () => {
    const kind = (name: string) => existing(OLD, value('9000', name, '9000'))
    expect(compareJudgements(kind('unresolved'), kind('own_transfer'))).toMatchObject([{ causes: ['value'], before: { kind: 'unresolved' }, after: { kind: 'own_transfer' } }])
  })

  it('복구 여부가 달라지거나 복구 후보만 바뀌어도 찾는다', () => {
    const restore = (id: string): Restore => ({ required: true, rowCount: 1, groups: [{ batchId: FILE, rowNos: [1], candidateEntryIds: [id], cause: 'approval_conflict' }] })
    expect(compareJudgements(fresh(), fresh('ambiguous', restore(OLD)))).toMatchObject([{ causes: ['restore'] }])
    expect(compareJudgements(fresh('ambiguous', restore(OLD)), fresh('ambiguous', restore(OTHER)))).toMatchObject([{ causes: ['restore'] }])
  })
})
