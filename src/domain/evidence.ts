// 홈의 분석 항목과 근거 거래를 잇는다. 항목을 이름으로 가리키므로 거래를 수정해 분석이 바뀌어도 최신 근거를 다시 찾는다.
import { instrumentOptions } from './entry-conditions'
import type { CategoryGroup } from './entry-list'
import type { Item, MonthlyAnalysis, OutflowItems } from './monthly-analysis'

export type EvidenceRef =
  | { type: 'spending'; part: 'total' | 'card' | 'account' }
  /** id가 null이면 미분류다. sub를 생략하면 대분류 전체, null이면 세부 미지정이다. */
  | { type: 'category'; id: string | null; sub?: string | null }
  /** instrumentId가 null이면 모든 계좌다. */
  | { type: 'outflow'; part: keyof OutflowItems; instrumentId: string | null }

export const SPENDING_NAME = { total: '확인된 소비', card: '카드 소비', account: '계좌 소비' } as const
export const OUTFLOW_NAME: Record<keyof OutflowItems, string> = {
  total: '총출금',
  direct: '직접 소비',
  cardPayment: '카드대금 납부',
  ownTransfer: '본인 이체',
  unresolved: '용도 미확인',
}

/** 홈에서 이 항목을 여는 버튼의 이름. 세부는 대분류와 같은 버튼에서 연다. */
export function evidenceKey(ref: EvidenceRef): string {
  if (ref.type === 'category') return `category:${ref.id ?? 'none'}`
  return ref.type === 'spending' ? `spending:${ref.part}` : `outflow:${ref.part}:${ref.instrumentId ?? 'all'}`
}

/** 남은 거래가 없는 항목. 자료를 모두 확보했을 때만 0원이다. */
const empty = ({ status }: Item): Item => ({ amountKrw: status === 'complete' ? '0' : null, count: 0, status, lines: [] })

export function findEvidence({ spending, outflow }: MonthlyAnalysis, categories: readonly CategoryGroup[], ref: EvidenceRef): { title: string; item: Item } {
  switch (ref.type) {
    case 'spending':
      return { title: SPENDING_NAME[ref.part], item: spending[ref.part] }
    case 'outflow': {
      if (ref.instrumentId === null) return { title: OUTFLOW_NAME[ref.part], item: outflow[ref.part] }
      const account = outflow.accounts.find(({ instrumentId }) => instrumentId === ref.instrumentId)
      const names = instrumentOptions(outflow.accounts.map(({ instrumentId, alias }) => ({ id: instrumentId, name: alias })))
      const name = names.find(({ id }) => id === ref.instrumentId)?.name ?? '계좌'
      return { title: `${name} · ${OUTFLOW_NAME[ref.part]}`, item: account?.[ref.part] ?? { amountKrw: null, count: 0, status: 'missing', lines: [] } }
    }
    case 'category': {
      if (ref.id === null) return { title: '미분류', item: spending.uncategorized ?? empty(spending.total) }
      const group = categories.find(({ id }) => id === ref.id)
      const category = spending.categories.find(({ id }) => id === ref.id)
      const name = group?.name ?? category?.name ?? '카테고리'
      if (ref.sub === undefined) return { title: name, item: category ?? empty(spending.total) }
      const child = ref.sub === null ? '세부 미지정' : (group?.children.find(({ id }) => id === ref.sub)?.name ?? '세부 카테고리')
      return { title: `${name} · ${child}`, item: category?.children.find(({ id }) => id === ref.sub) ?? empty(spending.total) }
    }
  }
}

/** whole에서 part가 차지하는 비중(%). 반올림하지 않은 값이며, 아주 작아도 0보다 크다. */
export function shareOf(part: string | null, whole: string | null): number {
  const [amount, total] = [BigInt(part ?? 0), BigInt(whole ?? 0)]
  if (amount <= 0n || total <= 0n) return 0
  return Math.max(Number((amount * 100_000_000n) / total) / 1_000_000, Number.MIN_VALUE)
}

/** 반올림 전 비중이 0% 초과 1% 미만이면 ‘1% 미만’, 그 밖에는 정수로 반올림한다. */
export const formatShare = (percent: number) => (percent > 0 && percent < 1 ? '1% 미만' : `${Math.round(percent)}%`)
