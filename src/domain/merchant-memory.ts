// 거래처 기억의 화면 규칙. 저장하기 전에 무엇을 기억할지 보여 주고, 기억할 수 없으면 이유를 준다.
// 실제로 기억할지는 DB가 잠금 안에서 같은 조건으로 다시 확인한다.
import { type MerchantRule, merchantKey } from './classification'
import type { CategoryGroup, EntryChange, EntryView } from './entry-list'

/** 서버가 읽은 기억 하나 */
export type SavedRule = MerchantRule & { id: string }
/** 화면에 보일 기억. source는 유형 기억의 금융수단 이름이고, 카테고리 기억은 금융수단을 가리지 않아 null이다. */
export type RuleView = SavedRule & { source: string | null }

export function toRuleViews(rules: readonly SavedRule[], instruments: readonly { instrument_id: string; alias: string }[]): RuleView[] {
  return rules.map((rule) => ({
    ...rule,
    source: rule.field === 'kind' ? (instruments.find((item) => item.instrument_id === rule.instrumentId)?.alias ?? '출처 확인 전') : null,
  }))
}

/** 기억과 함께 저장할 항목과 값 */
export type MemoryChange = Exclude<EntryChange, { field: 'note' }>

export type MemoryTarget = {
  merchant: string
  source: string | null
  /** 이번 값으로 바뀔 기존 기억. 없거나 값이 같으면 null이다. */
  previous: RuleView | null
}
/** blocked는 이 선택으로는 기억할 수 없는 이유다. 일부만 기억하지 않는다. */
export type MemoryPlan = { targets: MemoryTarget[]; blocked: string | null }

const findRule = (rules: readonly RuleView[], field: MemoryChange['field'], merchant: string, instrumentId: string | null) =>
  rules.find((rule) => rule.field === field && rule.merchant === merchant && (rule.field === 'category' || rule.instrumentId === instrumentId))
const valueOf = (rule: MerchantRule) => (rule.field === 'category' ? rule.categoryId : rule.kind)

/** 거래처를 알 수 없어 기억할 수 없는 거래인지 */
export const isNameless = ({ merchant }: EntryView) => merchantKey(merchant) === null

function blockedReason(entries: readonly EntryView[], { field, value }: MemoryChange, categories: readonly CategoryGroup[]): string | null {
  if (value === null) return field === 'category' ? '분류 해제는 기억할 수 없어요.' : '유형 해제는 기억할 수 없어요.'
  if (field === 'category' && categories.some((group) => group.other && (group.id === value || group.children.some(({ id }) => id === value)))) {
    return '‘기타’는 직접 고를 때만 쓰고 기억하지 않아요.'
  }
  const others = field === 'kind' ? entries.filter(({ bankOutflow, instrumentId }) => !bankOutflow || instrumentId === null).length : 0
  if (others > 0) return `은행 출금이 아닌 거래 ${others}건이 있어 유형을 기억할 수 없어요.`
  const nameless = entries.filter(isNameless).length
  return nameless > 0 ? `거래처를 알 수 없는 거래 ${nameless}건이 있어 기억할 수 없어요.` : null
}

/** 고른 거래를 고유한 기억 대상으로 묶는다. 카테고리는 거래처마다, 유형은 거래처와 금융수단마다 하나다. */
export function planMemory(entries: readonly EntryView[], change: MemoryChange, categories: readonly CategoryGroup[], rules: readonly RuleView[]): MemoryPlan {
  const blocked = blockedReason(entries, change, categories)
  if (blocked !== null) return { targets: [], blocked }
  const targets = new Map<string, MemoryTarget>()
  for (const { merchant, instrumentId, source } of entries) {
    const key = merchantKey(merchant) ?? ''
    const name = change.field === 'kind' ? `${instrumentId}/${key}` : key
    if (targets.has(name)) continue
    const rule = findRule(rules, change.field, key, instrumentId)
    targets.set(name, { merchant, source: change.field === 'kind' ? source : null, previous: rule && valueOf(rule) !== change.value ? rule : null })
  }
  return { targets: [...targets.values()], blocked: null }
}

/** 거래의 거래처가 모두 이 값으로 기억돼 있는지. 응답을 잃은 저장을 확인할 때 쓴다. */
export function isRemembered(entries: readonly EntryView[], { field, value }: MemoryChange, rules: readonly RuleView[]): boolean {
  return entries.every(({ merchant, instrumentId }) => {
    const rule = findRule(rules, field, merchantKey(merchant) ?? '', instrumentId)
    return rule !== undefined && valueOf(rule) === value
  })
}
