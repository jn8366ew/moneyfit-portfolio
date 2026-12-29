// 원장 대조 결과를 화면용으로 줄이는 규칙. 모르는 금액을 0원으로 만들지 않는지 본다.
import { describe, expect, it } from 'vitest'
import { splitAmounts, summarizeComparison } from '../import-comparison'

const CARD = '00000000-0000-4000-8000-00000000b001'
const BANK = '00000000-0000-4000-8000-00000000b002'
const OLD = '00000000-0000-4000-8000-00000000d001'

const value = (amountKrw: string, kind = 'purchase', outflowKrw: string | null = null) => ({
  day: '2026-03-02',
  amountKrw,
  status: 'confirmed',
  kind,
  outflowKrw,
})
const row = (rowNo: number, outcome: string, entryRef: string | null, reason: string | null = null) => ({ rowNo, outcome, entryRef, reason })
const file = (batchId: string, rows: ReturnType<typeof row>[], error: string | null = null) => ({
  batchId,
  status: error ? 'error' : 'ok',
  reason: error,
  rows,
})
const totals = (spendingKrw: string, outflowKrw: string) => ({ spendingKrw, outflowKrw })

function preview(overrides: Record<string, unknown>) {
  return {
    generation: 1,
    batches: [],
    entries: [],
    totals: { before: totals('0', '0'), after: totals('0', '0') },
    restore: { required: false, rowCount: 0, groups: [] },
    comparison: 'a'.repeat(64),
    ...overrides,
  } as unknown as Parameters<typeof summarizeComparison>[0]
}

describe('summarizeComparison', () => {
  it('신규·기존·오류를 따로 세고 기존 거래를 뺀 증감만 반영 예상액으로 돌려준다', () => {
    const result = summarizeComparison(
      preview({
        batches: [
          file(CARD, [row(1, 'existing', OLD, 'occurrence'), row(2, 'new', `${CARD}/2`)]),
          file(BANK, [row(1, 'error', null), row(2, 'error', null)], 'invalid_row'),
        ],
        entries: [
          { entryRef: OLD, before: value('4500'), after: value('4500'), changed: false },
          { entryRef: `${CARD}/2`, before: null, after: value('9000'), changed: false },
        ],
        totals: { before: totals('4500', '0'), after: totals('13500', '0') },
      }),
    )
    expect(result).toMatchObject({
      counts: { new: 1, existing: 1, error: 2 },
      spendingDeltaKrw: '9000',
      // 카드 파일만 판정됐다. 출금은 0원이 아니라 해당 없음이다.
      outflowDeltaKrw: null,
      unresolved: { count: 0, amountKrw: '0' },
      changed: 0,
    })
    expect(result.files).toEqual([
      { batchId: CARD, error: null, errorRows: 0, rows: [{ rowNo: 1, outcome: 'existing', reason: 'occurrence' }, { rowNo: 2, outcome: 'new', reason: null }] },
      { batchId: BANK, error: 'invalid_row', errorRows: 2, rows: [] },
    ])
  })

  it('용도를 모르는 출금뿐이면 소비 증감은 0원이 아니라 모름이고 출금과 확인 전 금액을 따로 알린다', () => {
    const result = summarizeComparison(
      preview({
        batches: [file(BANK, [row(1, 'new', `${BANK}/1`)])],
        entries: [{ entryRef: `${BANK}/1`, before: null, after: value('30000', 'unresolved', '30000'), changed: false }],
        totals: { before: totals('0', '0'), after: totals('0', '30000') },
      }),
    )
    expect(result).toMatchObject({ spendingDeltaKrw: null, outflowDeltaKrw: '30000', unresolved: { count: 1, amountKrw: '30000' } })
  })

  it('이미 있는 거래뿐이면 카드 소비 증감은 확인된 0원이다', () => {
    const result = summarizeComparison(
      preview({
        batches: [file(CARD, [row(1, 'existing', OLD, 'same_file')])],
        entries: [{ entryRef: OLD, before: value('4500'), after: value('4500'), changed: false }],
        totals: { before: totals('4500', '0'), after: totals('4500', '0') },
      }),
    )
    expect(result.spendingDeltaKrw).toBe('0')
  })

  describe('용도를 모르는 출금이 있을 때의 소비 증감', () => {
    const bankOld = { entryRef: OLD, before: value('30000', 'unresolved', '30000'), after: value('30000', 'unresolved', '30000'), changed: false }
    const bankNew = { entryRef: `${BANK}/2`, before: null, after: value('700', 'unresolved', '700'), changed: false }
    const cardOld = { entryRef: `${OLD.slice(0, -1)}9`, before: value('4500'), after: value('4500'), changed: false }
    const delta = (entries: unknown[], before = '0', after = before) =>
      summarizeComparison(preview({ batches: [file(BANK, [row(1, 'existing', OLD, 'same_file')])], entries, totals: { before: totals(before, '0'), after: totals(after, '0') } }))
        .spendingDeltaKrw

    it('이미 있던 출금뿐이면 바뀐 것이 없으므로 0원이다', () => {
      expect(delta([bankOld])).toBe('0')
    })

    it('새로 반영하는 거래가 용도를 모르는 출금뿐이면 이미 있던 거래와 상관없이 모름이다', () => {
      expect(delta([bankOld, bankNew])).toBeNull()
      expect(delta([cardOld, bankNew], '4500')).toBeNull()
    })

    it('기존 출금의 금액이 바뀌면 소비 증감을 0원으로 단정하지 않고, 실제 증감이 있으면 그 값을 쓴다', () => {
      expect(delta([{ ...bankOld, after: value('31000', 'unresolved', '31000'), changed: true }])).toBeNull()
      expect(delta([{ ...cardOld, after: value('4500', 'unresolved'), changed: true }], '4500', '0')).toBe('-4500')
    })
  })

  it('판정된 파일이 하나도 없으면 증감을 0원으로 두지 않는다', () => {
    const result = summarizeComparison(preview({ batches: [file(CARD, [row(1, 'error', null)], 'occurrence_conflict')] }))
    expect(result).toMatchObject({ spendingDeltaKrw: null, outflowDeltaKrw: null, unresolved: null, counts: { new: 0, existing: 0, error: 1 } })
  })

  it('변경 거래 수와 복구 확인이 필요한 행을 원인과 함께 넘기고 후보 거래 ID는 넘기지 않는다', () => {
    const result = summarizeComparison(
      preview({
        batches: [file(CARD, [row(1, 'existing', OLD, 'occurrence'), row(2, 'new', `${CARD}/2`, 'ambiguous')])],
        entries: [
          { entryRef: OLD, before: value('4500'), after: value('5000'), changed: true },
          { entryRef: `${CARD}/2`, before: null, after: value('9000'), changed: false },
        ],
        totals: { before: totals('4500', '0'), after: totals('14000', '0') },
        restore: { required: true, rowCount: 1, groups: [{ batchId: CARD, rowNos: [2], candidateEntryIds: [OLD], cause: 'approval_conflict' }] },
      }),
    )
    expect(result.changed).toBe(1)
    expect(result.restore).toEqual({ required: true, rowCount: 1, groups: [{ batchId: CARD, rowNos: [2], cause: 'approval_conflict' }] })
    expect(JSON.stringify(result)).not.toContain(OLD)
  })

  it('저장 직전 재확인에 쓸 연결 대상과 거래별 전후 값을 행마다 남긴다', () => {
    const NEXT = '00000000-0000-4000-8000-00000000d002'
    const result = summarizeComparison(
      preview({
        batches: [file(CARD, [row(1, 'existing', OLD, 'occurrence'), row(2, 'new', NEXT, 'reused'), row(3, 'new', `${CARD}/3`, 'ambiguous')])],
        entries: [
          { entryRef: OLD, before: value('4500'), after: value('4500'), changed: false },
          { entryRef: NEXT, before: null, after: value('9000'), changed: false },
          { entryRef: `${CARD}/3`, before: null, after: value('700'), changed: false },
        ],
        restore: { required: true, rowCount: 1, groups: [{ batchId: CARD, rowNos: [3], candidateEntryIds: [NEXT], cause: 'approval_conflict' }] },
      }),
    )
    const kept = (amountKrw: string) => ({ day: '2026-03-02', amountKrw, kind: 'purchase', outflowKrw: null })
    const [old, next] = result.links.map((link) => link.target)
    expect(result.links).toEqual([
      { batchId: CARD, rowNo: 1, target: expect.any(String), candidates: [], before: kept('4500'), after: kept('4500') },
      { batchId: CARD, rowNo: 2, target: expect.any(String), candidates: [], before: null, after: kept('9000') },
      // 아직 없는 거래의 임시 참조는 연결 대상이 아니다.
      { batchId: CARD, rowNo: 3, target: null, candidates: [next], before: null, after: kept('700') },
    ])
    // 다른 거래는 다른 표식이고 거래 ID 자체는 넘기지 않는다.
    expect(old).not.toBe(next)
    expect(JSON.stringify(result)).not.toContain(OLD)
    expect(JSON.stringify(result)).not.toContain(NEXT)
  })

  it('큰 금액을 반올림하지 않는다', () => {
    const big = '9007199254740993'
    const result = summarizeComparison(
      preview({
        batches: [file(CARD, [row(1, 'new', `${CARD}/1`)])],
        entries: [{ entryRef: `${CARD}/1`, before: null, after: value(big), changed: false }],
        totals: { before: totals('1', '0'), after: totals('9007199254740994', '0') },
      }),
    )
    expect(result.spendingDeltaKrw).toBe(big)
  })

  it('금액 형식이 계약과 다르면 추측하지 않고 던진다', () => {
    expect(() => summarizeComparison(preview({ totals: { before: {}, after: {} } }))).toThrow()
  })
})

it('splitAmounts는 파일의 원본 금액을 신규와 기존으로 나누며 합이 원본 합계와 같다', () => {
  const rows = [
    { rowNo: 1, amountKrw: '4500' },
    { rowNo: 2, amountKrw: '4500' },
    { rowNo: 3, amountKrw: '9007199254740993' },
  ]
  const outcomes = [
    { rowNo: 1, outcome: 'existing' as const, reason: null },
    { rowNo: 2, outcome: 'new' as const, reason: null },
    { rowNo: 3, outcome: 'new' as const, reason: null },
  ]
  expect(splitAmounts(rows, outcomes)).toEqual({ newKrw: '9007199254745493', existingKrw: '4500' })
})
