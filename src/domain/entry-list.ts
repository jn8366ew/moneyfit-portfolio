// 거래 정리 목록의 규칙(D4-9·D6). 확인 필요 판단, 필터와 검색, 분류 표시 순서, 수정 반영을 한곳에 둔다.
import type { Category } from '../server/db/categories'
import type { EffectiveEntry, SpendingKind } from '../server/db/entries'
import { isOtherCategory } from './classification'

/** 목록의 거래 한 건. 소유자 ID처럼 화면이 쓰지 않는 값은 담지 않는다. */
export type EntryView = {
  id: string
  day: string
  timeKey: string
  merchant: string
  /** 원화 확정 전이면 null */
  amountKrw: string | null
  kind: EffectiveEntry['kind']
  /**
   * 카테고리를 저장한 뒤 유형을 아직 다시 읽지 못했다. kind는 저장하기 전에 읽은 값이라 화면에 보이거나 판단에 쓰지 않는다.
   * 서버에서 읽은 거래에는 없다.
   */
  kindUnverified?: boolean
  /** 확정됐고 보류하지 않은 거래. 구매이면 확인된 소비다. */
  confirmed: boolean
  /** 소비 유형을 바꿀 수 있는 은행 출금 */
  bankOutflow: boolean
  /** 금융수단은 별칭이 아니라 이 ID로 구분한다. 직접 등록한 거래는 null이다. */
  instrumentId: string | null
  /** 금융수단의 현재 별칭 */
  source: string
  categoryId: string | null
  /** 카테고리를 정한 방법. user는 직접 지정, memory는 거래처 기억, rule은 기본 규칙이다. */
  categorySource: EffectiveEntry['category_source']
  /** 유형을 정한 방법. 원본 유형 그대로면 null이다. */
  kindSource: EffectiveEntry['kind_source']
  note: string | null
}

type InstrumentName = { instrument_id: string; alias: string }

export function sourceName(source: 'file' | 'manual', instrumentId: string | null, instruments: readonly InstrumentName[]): string {
  if (source === 'manual') return '직접 등록'
  return instruments.find((instrument) => instrument.instrument_id === instrumentId)?.alias ?? '출처 확인 전'
}

export function toEntryViews(rows: readonly EffectiveEntry[], instruments: readonly InstrumentName[]): EntryView[] {
  return rows.map((row) => ({
    id: row.entry_id,
    day: row.day,
    timeKey: row.time_key,
    merchant: row.merchant,
    amountKrw: row.amount_krw,
    kind: row.kind,
    confirmed: row.status === 'confirmed' && row.hold_state === null,
    bankOutflow: row.outflow_krw !== null,
    instrumentId: row.instrument_id,
    source: sourceName(row.source, row.instrument_id, instruments),
    categoryId: row.category_id,
    categorySource: row.category_source,
    kindSource: row.kind_source,
    note: row.note,
  }))
}

// ── 확인 필요 ──

export type ReviewType = 'uncategorized' | 'unresolved'

/**
 * 미분류는 대분류가 없는 확인된 소비, 용도 미확인은 유형을 지정하지 않은 은행 출금이다. 겹치지 않는다.
 * 유형을 확인하지 못한 거래는 용도 미확인일 수 없다. 분류까지 없으면 소비일 수 있어 미분류에 남긴다.
 */
export function reviewType({ kind, kindUnverified, confirmed, bankOutflow, categoryId }: EntryView): ReviewType | null {
  if (!confirmed) return null
  if (kindUnverified) return categoryId === null ? 'uncategorized' : null
  if (kind === 'purchase' && categoryId === null) return 'uncategorized'
  return kind === 'unresolved' && bankOutflow ? 'unresolved' : null
}

const FILTERS = ['all', 'review', 'uncategorized', 'unresolved'] as const
export type EntryFilter = (typeof FILTERS)[number]

export function parseFilter(value: unknown): EntryFilter {
  return FILTERS.find((filter) => filter === value) ?? 'all'
}

export function countEntries(entries: readonly EntryView[]): Record<EntryFilter, number> {
  const types = entries.map(reviewType)
  const uncategorized = types.filter((type) => type === 'uncategorized').length
  const unresolved = types.filter((type) => type === 'unresolved').length
  return { all: entries.length, review: uncategorized + unresolved, uncategorized, unresolved }
}

/** 홈의 ‘확인 필요’ 한 줄. 금액은 두 유형을 합친 검토할 금액이며 소비 합계가 아니다. */
export type ReviewSummary = { count: number; amountKrw: string; uncategorized: number; unresolved: number }

export function reviewSummary(entries: readonly EntryView[]): ReviewSummary {
  const { review, uncategorized, unresolved } = countEntries(entries)
  const amount = entries.reduce((sum, entry) => (reviewType(entry) ? sum + BigInt(entry.amountKrw ?? 0) : sum), 0n)
  return { count: review, amountKrw: amount.toString(), uncategorized, unresolved }
}

const searchable = (value: string) => value.normalize('NFC').toLowerCase()

/** 거래처나 메모에 검색어가 있고 필터에 맞는지 */
export function matchesEntry(entry: EntryView, filter: EntryFilter, query: string): boolean {
  const type = reviewType(entry)
  if (filter === 'review' ? type === null : filter !== 'all' && type !== filter) return false
  const needle = searchable(query.trim())
  return searchable(entry.merchant).includes(needle) || searchable(entry.note ?? '').includes(needle)
}

// ── 분류 ──

/** other: ‘기타’. 직접 지정할 수 있지만 기억할 수 없다. */
export type CategoryGroup = { id: string; name: string; other?: true; children: { id: string; name: string }[] }

// PRD 5장의 표시 순서. DB에는 순서가 없다. 여기 없는 코드는 뒤에 둔다.
const ORDER = [
  'food', 'food.restaurant', 'food.delivery', 'food.cafe', 'food.bakery', 'food.snack', 'food.grocery',
  'transport', 'transport.transit', 'transport.taxi', 'transport.fuel', 'transport.parking', 'transport.car_care',
  'housing', 'housing.rent', 'housing.maintenance', 'housing.utilities',
  'telecom', 'telecom.mobile', 'telecom.internet',
  'subscription', 'subscription.ai', 'subscription.ott', 'subscription.software', 'subscription.other',
  'shopping', 'shopping.clothing', 'shopping.household', 'shopping.electronics', 'shopping.beauty',
  'health', 'health.clinic', 'health.pharmacy', 'health.fitness',
  'leisure', 'leisure.shows', 'leisure.travel', 'leisure.games', 'leisure.hobby',
  'education', 'education.books', 'education.courses', 'education.academy',
  'finance', 'finance.insurance', 'finance.tax', 'finance.fees',
  'events', 'events.occasions', 'events.gifts',
  'other',
]
const rank = (code: string) => (ORDER.includes(code) ? ORDER.indexOf(code) : ORDER.length)

export function buildCategories(rows: readonly Category[]): CategoryGroup[] {
  const sorted = [...rows].sort((a, b) => rank(a.code) - rank(b.code))
  return sorted
    .filter((row) => row.parent_id === null)
    .map((top) => ({
      id: top.id,
      name: top.name,
      ...(isOtherCategory(top.code) ? { other: true as const } : {}),
      children: sorted.filter((row) => row.parent_id === top.id).map(({ id, name }) => ({ id, name })),
    }))
}

/** ‘식비’ 또는 ‘식비 · 카페’. 분류하지 않았거나 모르는 분류면 null이다. */
export function categoryLabel(categories: readonly CategoryGroup[], id: string | null): string | null {
  for (const group of categories) {
    if (group.id === id) return group.name
    const child = group.children.find((item) => item.id === id)
    if (child) return `${group.name} · ${child.name}`
  }
  return null
}

// ── 수정 ──

export const MAX_NOTE_LENGTH = 500

/** 한 번에 바꾸는 항목 하나. value가 null이면 지정을 해제한다. remember는 거래처의 다음 거래에도 쓰도록 함께 기억하라는 요청이다. */
export type EntryChange =
  | { field: 'category'; value: string | null; remember?: true }
  | { field: 'note'; value: string | null }
  | { field: 'kind'; value: SpendingKind | null; remember?: true }

/** 용도 미확인 은행 출금. 카테고리를 지정하면 소비로 함께 저장된다. */
export const isUnresolvedOutflow = ({ kind, kindUnverified, bankOutflow }: EntryView) => bankOutflow && !kindUnverified && kind === 'unresolved'

/**
 * 저장한 항목만 바꾼다. 은행 출금의 원본 유형은 항상 용도 미확인이다.
 * 은행 출금에 카테고리를 지정하면 DB가 유형까지 바꿀 수 있다. 화면의 유형이 오래됐을 수 있어 결과를 짐작하지 않고 확인 전으로 둔다.
 */
export function applyChange(entry: EntryView, change: EntryChange): EntryView {
  switch (change.field) {
    case 'category':
      return { ...entry, categoryId: change.value, categorySource: change.value === null ? null : 'user', ...(change.value !== null && entry.bankOutflow ? { kindUnverified: true } : {}) }
    case 'note':
      return { ...entry, note: change.value }
    case 'kind':
      return { ...entry, kind: change.value ?? 'unresolved', kindSource: change.value === null ? null : 'user', ...(entry.kindUnverified ? { kindUnverified: false } : {}) }
  }
}

/**
 * 거래가 이미 그 값인지. 그러면 저장 요청을 보내지 않는다.
 * 자동으로 정해진 값은 같은 값이라도 직접 확정할 수 있고, 기억을 함께 요청했으면 늘 보낸다.
 * 용도 미확인으로 남은 은행 출금은 카테고리가 같아도 지정이 끝나지 않은 것이다. 유형을 확인하지 못했으면 유형이 같다고 보지 않는다.
 */
export function hasChange(entry: EntryView, change: EntryChange): boolean {
  if (change.field !== 'note' && change.remember) return false
  switch (change.field) {
    case 'category':
      return entry.categoryId === change.value && (change.value === null || (entry.categorySource === 'user' && !(entry.kindUnverified || isUnresolvedOutflow(entry))))
    case 'note':
      return entry.note === change.value
    case 'kind':
      return !entry.kindUnverified && entry.kind === (change.value ?? 'unresolved') && (change.value === null || entry.kindSource === 'user')
  }
}

/** 사용자가 분류·메모·소비 유형 중 하나라도 직접 지정했는지. 자동으로 정해진 값은 수정이 아니다. */
export function isEdited({ categorySource, note, bankOutflow, kindSource, kindUnverified }: EntryView): boolean {
  return categorySource === 'user' || note !== null || (bankOutflow && (kindUnverified || kindSource === 'user'))
}
