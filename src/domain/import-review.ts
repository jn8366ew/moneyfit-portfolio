// 저장 직전 재확인(A7). 사용자가 확인한 비교와 DB가 돌려준 최신 비교를 행마다 견줘 달라진 행만 고른다.
// 달라졌는지의 최종 판단은 DB의 비교값이다. 이 결과는 무엇이 달라졌는지 보여 주는 데만 쓴다.
import type { EntryValue, LedgerComparison, RowLink, RowOutcome } from './import-comparison'

export type JudgedSide = {
  outcome: RowOutcome
  reason: string | null
  kind: string
  /** 이 거래로 소비가 달라지는 금액 */
  spendingKrw: string
  /** 이 거래로 계좌 출금이 달라지는 금액. 출금이 아니면 null이다. */
  outflowKrw: string | null
}

export type RowChange = {
  batchId: string
  rowNo: number
  /** outcome: 신규·기존, target: 연결할 거래, value: 유형·날짜·금액, restore: 취소한 거래의 복구 */
  causes: ('outcome' | 'target' | 'value' | 'restore')[]
  /** 한쪽 비교에 없는 행이면 null이다. */
  before: JudgedSide | null
  after: JudgedSide | null
}

type Judged = { batchId: string; rowNo: number; side: JudgedSide; target: string; value: string; restore: string }

const spending = (value: EntryValue | null) => {
  if (value?.amountKrw == null) return 0n
  if (value.kind === 'purchase') return BigInt(value.amountKrw)
  return value.kind === 'refund' ? -BigInt(value.amountKrw) : 0n
}

function outflow({ before, after }: RowLink): string | null {
  if (before?.outflowKrw == null && after?.outflowKrw == null) return null
  return (BigInt(after?.outflowKrw ?? 0) - BigInt(before?.outflowKrw ?? 0)).toString()
}

function judgements(comparison: LedgerComparison): Map<string, Judged> {
  const links = new Map(comparison.links.map((link) => [`${link.batchId}/${link.rowNo}`, link]))
  const causes = new Map(comparison.restore.groups.flatMap((group) => group.rowNos.map((rowNo) => [`${group.batchId}/${rowNo}`, group.cause])))
  const judged = new Map<string, Judged>()
  for (const { batchId, rows } of comparison.files) {
    for (const { rowNo, outcome, reason } of rows) {
      const key = `${batchId}/${rowNo}`
      const link = links.get(key) ?? { batchId, rowNo, target: null, candidates: [], before: null, after: null }
      judged.set(key, {
        batchId,
        rowNo,
        side: {
          outcome,
          reason,
          kind: link.after?.kind ?? 'unresolved',
          spendingKrw: (spending(link.after) - spending(link.before)).toString(),
          outflowKrw: outflow(link),
        },
        target: link.target ?? '',
        value: JSON.stringify([link.before, link.after]),
        restore: JSON.stringify([reason === 'reused', causes.get(key) ?? null, [...link.candidates].sort()]),
      })
    }
  }
  return judged
}

function causesOf(before: Judged, after: Judged): RowChange['causes'] {
  // 신규·기존이 바뀌면 연결과 값도 당연히 달라진다. 원인을 겹쳐 적지 않는다.
  if (before.side.outcome !== after.side.outcome) return ['outcome']
  const causes: RowChange['causes'] = []
  if (before.restore !== after.restore) causes.push('restore')
  else if (before.target !== after.target) causes.push('target')
  if (before.value !== after.value) causes.push('value')
  return causes
}

export function compareJudgements(confirmed: LedgerComparison, latest: LedgerComparison): RowChange[] {
  const [before, after] = [judgements(confirmed), judgements(latest)]
  return [...new Set([...before.keys(), ...after.keys()])].flatMap((key): RowChange[] => {
    const [old, now] = [before.get(key), after.get(key)]
    const row = old ?? now
    if (!row) return []
    const causes: RowChange['causes'] = old && now ? causesOf(old, now) : ['outcome']
    return causes.length > 0 ? [{ batchId: row.batchId, rowNo: row.rowNo, causes, before: old?.side ?? null, after: now?.side ?? null }] : []
  })
}
