// 취소 미리보기를 확인창에 필요한 만큼만 줄인다. generation과 comparison은 사용자가 본 영향의 확인값이라 그대로 둔다.
import type { CancelPreview } from '../server/db/imports'

/** 확인창에 보일 거래 수. 건수와 합계는 전체로 센다. */
export const MAX_CANCEL_ITEMS = 20

type Item = { day: string; merchant: string; amountKrw: string | null }

export type CancelEffect = {
  generation: number
  comparison: string
  /** 이번에 취소할 파일 수. 0이면 이미 모두 취소됐다. */
  fileCount: number
  /** 원장에서 사라지는 거래. 소비는 모두 용도 확인 전이면, 출금은 출금 거래가 없으면 null이다. */
  removed: { count: number; spendingKrw: string | null; outflowKrw: string | null; unresolvedCount: number; items: Item[] }
  /** 남지만 값이 달라지는 거래 */
  changed: { count: number; items: { before: Item; after: Item }[] }
  /** 취소한 뒤의 원장 전체. 자료가 없는 금액은 null이다. */
  remaining: { entryCount: number; spendingKrw: string | null; outflowKrw: string | null }
}

type Values = Pick<CancelPreview['removed'][number], 'day' | 'merchant' | 'amountKrw' | 'kind' | 'status' | 'outflowKrw'>

const item = ({ day, merchant, amountKrw }: Values): Item => ({ day, merchant, amountKrw })

function spending({ kind, status, amountKrw }: Values): bigint {
  if (status !== 'confirmed' || amountKrw === null) return 0n
  if (kind === 'purchase') return BigInt(amountKrw)
  return kind === 'refund' ? -BigInt(amountKrw) : 0n
}

export function summarizeCancel({ generation, comparison, batchIds, removed, changed, totals }: CancelPreview): CancelEffect {
  const unresolved = removed.filter((entry) => entry.kind === 'unresolved').length
  const outflows = removed.flatMap((entry) => (entry.outflowKrw === null ? [] : [BigInt(entry.outflowKrw)]))
  const total = (values: bigint[]) => values.reduce((sum, value) => sum + value, 0n).toString()
  return {
    generation,
    comparison,
    fileCount: batchIds.length,
    removed: {
      count: removed.length,
      spendingKrw: removed.length > 0 && unresolved === removed.length ? null : total(removed.map(spending)),
      outflowKrw: outflows.length > 0 ? total(outflows) : null,
      unresolvedCount: unresolved,
      items: removed.slice(0, MAX_CANCEL_ITEMS).map(item),
    },
    changed: { count: changed.length, items: changed.slice(0, MAX_CANCEL_ITEMS).map(({ before, after }) => ({ before: item(before), after: item(after) })) },
    remaining: totals.after,
  }
}
