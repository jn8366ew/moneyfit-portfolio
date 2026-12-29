// 월별 소비·출금 분석(PRD 2·4장). 소비 줄과 출금 줄을 한 번씩만 고르고, 모든 항목은 그 줄을 나눠서 만든다.
// 합계·건수·근거를 같은 줄에서 구하므로 서로 어긋나지 않는다. 소비와 출금은 겹치는 거래가 있어 더하지 않는다.
import type { Category } from '../server/db/categories'
import type { EffectiveEntry } from '../server/db/entries'
import type { UnusedPeriod } from '../server/db/instruments'
import { type EntryView, type ReviewSummary, buildCategories, reviewType, toEntryViews } from './entry-list'
import { type Period, nextDay, sumKrw } from './financial-files/common'
import { type Coverage, dayBefore } from './import-history'

/** 자료 없음, 일부 자료, 모두 확보 */
export type DataStatus = 'missing' | 'partial' | 'complete'

/** 한 항목에 반영한 거래. 날짜·금액·수단은 그 항목의 기준이다. 소비는 거래일과 거래 금액, 출금은 출금일과 출금액을 쓴다. */
export type Line = { entry: EntryView; day: string; amountKrw: string; instrumentId: string | null }

/**
 * 한 항목의 합계·건수·근거 거래. 거래가 있으면 자료가 일부여도 확인된 금액을 준다.
 * 거래가 없으면 자료를 모두 확보했을 때만 "0"이고, 아니면 무지출로 볼 수 없어 null이다.
 */
export type Item = { amountKrw: string | null; count: number; status: DataStatus; lines: Line[] }

/** percent는 확인된 총소비에 대한 비중(%)이다. 소수 넷째 자리 아래를 버린다. 정수 반올림과 ‘1% 미만’은 화면이 정한다. */
export type ShareItem = Item & { percent: number }

/** 세부 항목의 id가 null이면 대분류만 지정한 ‘세부 미지정’이다. */
export type SubcategoryItem = ShareItem & { id: string | null; name: string }

export type CategoryItem = ShareItem & { id: string; code: string; name: string; children: SubcategoryItem[] }

export type OutflowItems = { total: Item; direct: Item; cardPayment: Item; ownTransfer: Item; unresolved: Item }

/**
 * periods는 전체 기간, covered와 missing은 선택한 달 안의 조회 범위와 빠진 기간이다. 모두 시작·끝 포함이다.
 * 사용 안 함인 날은 빠진 기간이 아니다. status가 missing인데 빠진 기간이 없으면 자료를 요구할 날이 없는 수단이다.
 */
export type MonthCoverage = Coverage & { status: DataStatus; covered: Period[]; missing: Period[] }

export type MonthlyAnalysis = {
  month: string
  period: Period
  /** 거래일이나 출금일이 이 달인 거래. 모든 근거 거래가 들어 있다. */
  entries: EntryView[]
  spending: { total: Item; card: Item; account: Item; categories: CategoryItem[]; uncategorized: ShareItem | null }
  outflow: OutflowItems & { accounts: (OutflowItems & { instrumentId: string; alias: string })[] }
  /** 이 달의 확인 필요. 미분류는 거래일, 용도 미확인은 출금일로 센다. totalCount는 전체 기간 건수다. */
  review: ReviewSummary & { lines: Line[]; totalCount: number }
  coverage: MonthCoverage[]
}

/** 월 시작(포함)과 다음 달 시작(제외). YYYY-MM이 아니면 null이다. */
export function monthPeriod(month: string): { from: string; until: string } | null {
  if (!/^[1-9]\d{3}-(0[1-9]|1[0-2])$/.test(month)) return null
  // 31일의 다음 날은 짧은 달에서도 언제나 다음 달이다.
  return { from: `${month}-01`, until: `${nextDay(`${month}-31`).slice(0, 7)}-01` }
}

/** YYYY-MM에서 months만큼 옮긴 달 */
export function shiftMonth(month: string, months: number): string {
  const total = Number(month.slice(0, 4)) * 12 + Number(month.slice(5)) - 1 + months
  return `${Math.floor(total / 12)}-${String((total % 12) + 1).padStart(2, '0')}`
}

/** 가장 늦게 끝난 조회 기간. 자료 없는 달에서 마지막 기록 기간을 안내한다. 자료가 전혀 없으면 null이다. */
export function lastRecordedPeriod(coverage: readonly Pick<Coverage, 'periods'>[]): Period | null {
  return coverage.flatMap(({ periods }) => periods).reduce<Period | null>((last, period) => (last === null || period.end > last.end ? period : last), null)
}

function toItem(lines: Line[], status: DataStatus): Item {
  const amountKrw = lines.length > 0 || status === 'complete' ? sumKrw(lines).toString() : null
  return { amountKrw, count: lines.length, status, lines }
}

/**
 * 조회한 자료가 하나도 없으면 자료 없음이고, 수단마다 따로 찾은 빠진 기간이 하나도 없으면 모두 확보다. 서로 다른 수단의 기간을 이어 붙이지 않는다.
 * 달 내내 쓰지 않은 수단은 빠진 기간이 없어 다른 수단의 완전성을 낮추지 않는다. 그 수단만 보면 근거가 없으므로 자료 없음이다.
 */
function combine(coverage: readonly Pick<MonthCoverage, 'covered' | 'missing'>[]): DataStatus {
  if (coverage.every(({ covered }) => covered.length === 0)) return 'missing'
  return coverage.every(({ missing }) => missing.length === 0) ? 'complete' : 'partial'
}

/** 선택한 달과 겹치는 기간만 달 안으로 자른다. */
function clip(periods: readonly Period[], { start, end }: Period): Period[] {
  return periods
    .filter((period) => period.start <= end && period.end >= start)
    .map((period) => ({ start: period.start > start ? period.start : start, end: period.end < end ? period.end : end }))
}

/** 활성 파일의 조회 기간을 선택한 달로 자르고 빠진 기간을 찾는다. 사용 안 함인 날과 아직 오지 않은 날에는 자료를 요구하지 않는다. */
function toMonthCoverage(coverage: Coverage, unused: readonly UnusedPeriod[], month: Period, today: string): MonthCoverage {
  const covered = clip(coverage.periods, month)
  const notInUse = unused
    .filter((period) => period.instrument_id === coverage.instrumentId)
    .map(({ starts_on, ends_on }) => ({ start: starts_on, end: ends_on === null ? month.end : dayBefore(ends_on) }))
  const lastDay = today < month.end ? today : month.end
  const missing: Period[] = []
  let day = month.start
  // 조회 기간과 사용 안 함 기간은 서로 겹칠 수 있어 이미 지난 날로 되돌아가지 않게 한다.
  for (const period of [...covered, ...clip(notInUse, month)].sort((a, b) => (a.start < b.start ? -1 : 1))) {
    if (day < period.start && day <= lastDay) {
      const before = dayBefore(period.start)
      missing.push({ start: day, end: before < lastDay ? before : lastDay })
    }
    const next = nextDay(period.end)
    if (next > day) day = next
  }
  if (day <= lastDay) missing.push({ start: day, end: lastDay })
  return { ...coverage, status: combine([{ covered, missing }]), covered, missing }
}

function toOutflowItems(lines: Line[], status: DataStatus): OutflowItems {
  const of = (kind: EntryView['kind']) => toItem(lines.filter((line) => line.entry.kind === kind), status)
  const known: EntryView['kind'][] = ['purchase', 'card_payment', 'own_transfer']
  return {
    total: toItem(lines, status),
    direct: of('purchase'),
    cardPayment: of('card_payment'),
    ownTransfer: of('own_transfer'),
    unresolved: toItem(lines.filter((line) => !known.includes(line.entry.kind)), status),
  }
}

function toCategories(lines: Line[], total: Item, rows: readonly Category[]): Pick<MonthlyAnalysis['spending'], 'categories' | 'uncategorized'> {
  const spent = BigInt(total.amountKrw ?? 0)
  const share = (part: Line[]): ShareItem => {
    const item = toItem(part, total.status)
    return { ...item, percent: Number((BigInt(item.amountKrw ?? 0) * 1_000_000n) / spent) / 10_000 }
  }
  // 소비가 없는 분류는 빼고 금액이 큰 순서로 둔다. 금액이 같으면 분류의 표시 순서를 유지한다.
  const rank = <T extends Item>(items: T[]): T[] =>
    items.sort((a, b) => {
      const [x, y] = [BigInt(a.amountKrw ?? 0), BigInt(b.amountKrw ?? 0)]
      return x === y ? 0 : x > y ? -1 : 1
    })

  const byCategory = Map.groupBy(lines, (line) => line.entry.categoryId)
  const known = new Set(rows.map(({ id }) => id))
  if ([...byCategory.keys()].some((id) => id !== null && !known.has(id))) throw new Error('분류를 찾을 수 없는 거래가 있습니다.')

  const categories = buildCategories(rows).flatMap(({ id, name, children }) => {
    const subcategories = [...children, { id: null, name: '세부 미지정' }].flatMap((child) => {
      const part = byCategory.get(child.id ?? id)
      return part ? [{ ...share(part), id: child.id, name: child.name }] : []
    })
    if (subcategories.length === 0) return []
    const code = rows.find((row) => row.id === id)?.code ?? ''
    return [{ ...share(subcategories.flatMap((child) => child.lines)), id, code, name, children: rank(subcategories) }]
  })
  const uncategorized = byCategory.get(null)
  return { categories: rank(categories), uncategorized: uncategorized ? share(uncategorized) : null }
}

/**
 * today는 한국 기준 오늘이다. rows에 다른 달의 거래가 있으면 뺀다. reviewTotal은 전체 기간의 확인 필요 건수다.
 * 금융수단이나 분류를 모르는 거래가 있으면 일부를 빠뜨린 합계 대신 오류를 던진다.
 */
export function analyzeMonth(input: {
  month: string
  today: string
  rows: readonly EffectiveEntry[]
  categories: readonly Category[]
  coverage: readonly Coverage[]
  unused: readonly UnusedPeriod[]
  reviewTotal: number
}): MonthlyAnalysis {
  const range = monthPeriod(input.month)
  if (!range) throw new Error('월 형식이 아닙니다.')
  const inMonth = (day: string | null) => day !== null && range.from <= day && day < range.until
  const period = { start: range.from, end: dayBefore(range.until) }
  const coverage = input.coverage.map((item) => toMonthCoverage(item, input.unused, period, input.today))
  const accounts = coverage.filter((item) => item.institution === 'hana_bank')
  const cards = coverage.filter((item) => item.institution === 'hyundai_card')
  const within = (group: readonly MonthCoverage[], id: string | null) => group.some((item) => item.instrumentId === id)

  const rows = input.rows.filter((row) => inMonth(row.day) || inMonth(row.outflow_day))
  const entries = toEntryViews(rows, input.coverage.map(({ instrumentId, alias }) => ({ instrument_id: instrumentId, alias })))
  const spendingLines: Line[] = []
  const outflowLines: Line[] = []
  rows.forEach((row, i) => {
    const entry = entries[i]
    if (entry.confirmed && entry.kind === 'purchase' && row.amount_krw !== null && inMonth(row.day)) {
      spendingLines.push({ entry, day: row.day, amountKrw: row.amount_krw, instrumentId: row.instrument_id })
    }
    if (row.outflow_krw !== null && row.outflow_day !== null && row.hold_state === null && inMonth(row.outflow_day)) {
      outflowLines.push({ entry, day: row.outflow_day, amountKrw: row.outflow_krw, instrumentId: row.outflow_instrument_id })
    }
  })
  if (spendingLines.some((line) => !within(coverage, line.instrumentId)) || outflowLines.some((line) => !within(accounts, line.instrumentId))) {
    throw new Error('금융수단을 찾을 수 없는 거래가 있습니다.')
  }

  const total = toItem(spendingLines, combine(coverage))
  const reviewLines = [
    ...spendingLines.filter((line) => reviewType(line.entry) === 'uncategorized'),
    ...outflowLines.filter((line) => reviewType(line.entry) === 'unresolved'),
  ]
  const unresolved = reviewLines.filter((line) => reviewType(line.entry) === 'unresolved').length
  return {
    month: input.month,
    period,
    entries,
    spending: {
      total,
      card: toItem(spendingLines.filter((line) => within(cards, line.instrumentId)), combine(cards)),
      account: toItem(spendingLines.filter((line) => within(accounts, line.instrumentId)), combine(accounts)),
      ...toCategories(spendingLines, total, input.categories),
    },
    outflow: {
      ...toOutflowItems(outflowLines, combine(accounts)),
      accounts: accounts.map(({ instrumentId, alias, status }) => ({
        instrumentId,
        alias,
        ...toOutflowItems(outflowLines.filter((line) => line.instrumentId === instrumentId), status),
      })),
    },
    review: {
      count: reviewLines.length,
      amountKrw: sumKrw(reviewLines).toString(),
      uncategorized: reviewLines.length - unresolved,
      unresolved,
      lines: reviewLines,
      totalCount: input.reviewTotal,
    },
    coverage,
  }
}
