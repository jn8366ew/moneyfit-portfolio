// 거래 목록의 검색·필터·정렬 조건(D4-9). 홈과 전체 거래가 같은 규칙을 쓴다. 조건은 화면에만 두고 주소나 기록에 남기지 않는다.
import { type CategoryGroup, type EntryFilter, type EntryView, isEdited, matchesEntry } from './entry-list'

export type EntrySort = { key: 'day' | 'amount'; descending: boolean }

/** 빈 문자열은 조건이 없다는 뜻이다. */
export type EntryConditions = {
  filter: EntryFilter
  query: string
  instrumentId: string
  categoryId: string
  /** 세부 카테고리 ID 또는 대분류만 지정한 거래(UNSET). categoryId를 고른 때만 쓴다. */
  subcategoryId: string
  /** 입력한 그대로의 금액 */
  min: string
  max: string
  kind: '' | EntryView['kind']
  edited: '' | 'yes' | 'no'
  sort: EntrySort
}

/** 세부 미지정 */
export const UNSET = 'unset'

export const DEFAULT_CONDITIONS: EntryConditions = {
  filter: 'all', query: '', instrumentId: '', categoryId: '', subcategoryId: '', min: '', max: '', kind: '', edited: '',
  sort: { key: 'day', descending: true },
}

/** 확인 필요 필터와 정렬 외에 목록을 좁히는 조건이 있는지 */
export function hasExtraConditions({ query, instrumentId, categoryId, min, max, kind, edited }: EntryConditions): boolean {
  return [query, instrumentId, categoryId, min, max, kind, edited].some((value) => value.trim() !== '')
}

export function isDefault(conditions: EntryConditions): boolean {
  const { filter, query, sort } = conditions
  return filter === 'all' && query === '' && !hasExtraConditions(conditions) && sort.key === 'day' && sort.descending
}

function parseAmount(text: string): bigint | null | undefined {
  const value = text.replace(/[\s,원]/g, '')
  if (value === '') return null
  return /^\d+$/.test(value) ? BigInt(value) : undefined
}

/** 금액 범위. 잘못 입력했으면 이유를 주고 범위를 적용하지 않는다. */
export function amountRange({ min, max }: Pick<EntryConditions, 'min' | 'max'>): { min: bigint | null; max: bigint | null; error: string | null } {
  const [from, to] = [parseAmount(min), parseAmount(max)]
  if (from === undefined || to === undefined) return { min: null, max: null, error: '금액은 숫자로 입력해 주세요.' }
  if (from !== null && to !== null && from > to) return { min: null, max: null, error: '최소 금액이 최대 금액보다 커요.' }
  return { min: from, max: to, error: null }
}

/** 목록에 적용한 상세 필터(금액 범위·거래 유형·수정 여부)의 수. 접어 둔 동안 적용 여부를 알린다. */
export function countAdvanced(conditions: EntryConditions): number {
  const { min, max } = amountRange(conditions)
  return [min !== null || max !== null, conditions.kind !== '', conditions.edited !== ''].filter(Boolean).length
}

function matchesCategory(entry: EntryView, { categoryId, subcategoryId }: EntryConditions, categories: readonly CategoryGroup[]): boolean {
  if (categoryId === '') return true
  if (subcategoryId === UNSET) return entry.categoryId === categoryId
  if (subcategoryId !== '') return entry.categoryId === subcategoryId
  const group = categories.find(({ id }) => id === categoryId)
  return entry.categoryId === categoryId || (group?.children.some(({ id }) => id === entry.categoryId) ?? false)
}

export function matchesConditions(entry: EntryView, conditions: EntryConditions, categories: readonly CategoryGroup[]): boolean {
  const { filter, query, instrumentId, kind, edited } = conditions
  if (!matchesEntry(entry, filter, query)) return false
  if (instrumentId !== '' && entry.instrumentId !== instrumentId) return false
  // 유형을 확인하지 못한 거래는 맞지 않는다고 단정할 수 없어 숨기지 않는다.
  if (kind !== '' && !entry.kindUnverified && entry.kind !== kind) return false
  if (edited !== '' && isEdited(entry) !== (edited === 'yes')) return false
  if (!matchesCategory(entry, conditions, categories)) return false
  const { min, max } = amountRange(conditions)
  if (min === null && max === null) return true
  if (entry.amountKrw === null) return false
  const amount = BigInt(entry.amountKrw)
  return (min === null || amount >= min) && (max === null || amount <= max)
}

/** entries는 서버가 준 최신순이다. 금액이 같으면 최신순을 지키고, 금액을 모르는 거래는 뒤에 둔다. */
export function sortEntries(entries: readonly EntryView[], { key, descending }: EntrySort): EntryView[] {
  if (key === 'day') return descending ? [...entries] : entries.toReversed()
  const known = entries.flatMap((entry) => (entry.amountKrw === null ? [] : [{ entry, amount: BigInt(entry.amountKrw) }]))
  known.sort((a, b) => (a.amount === b.amount ? 0 : a.amount > b.amount === descending ? -1 : 1))
  return [...known.map(({ entry }) => entry), ...entries.filter((entry) => entry.amountKrw === null)]
}

export const nextSort = (current: EntrySort, key: EntrySort['key']): EntrySort => ({ key, descending: current.key === key ? !current.descending : true })

export type InstrumentOption = { id: string; name: string }

/** 금융수단 선택지. 별칭이 같은 수단은 번호를 붙여 구분한다. */
export function instrumentOptions(instruments: readonly InstrumentOption[]): InstrumentOption[] {
  const unique = [...new Map(instruments.map((item) => [item.id, item])).values()]
  return unique.map(({ id, name }) => {
    const same = unique.flatMap((item) => (item.name === name ? [item.id] : [])).sort()
    return { id, name: same.length > 1 ? `${name} (${same.indexOf(id) + 1})` : name }
  })
}
