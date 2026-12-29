// 두 기관 파서가 함께 쓰는 형식과 값 읽기.
// 원화는 bigint로 더하고 결과는 정수 문자열로 내보낸다(phases/0-ledger/README.md 4장). 날짜는 YYYY-MM-DD다.
// 화면의 조회 기간은 시작·끝을 모두 포함한다. 저장 계약(끝 제외)으로 넘길 때는 끝 날짜의 다음 날을 쓴다.

export type IssueCode =
  | 'invalid_row'
  | 'invalid_date'
  | 'invalid_time'
  | 'invalid_amount'
  | 'cancelled_row'
  | 'unknown_payment_type'
  | 'ambiguous_direction'
  | 'missing_range'
  | 'invalid_range'
  | 'out_of_range'
  | 'missing_total'
  | 'invalid_total'
  | 'total_mismatch'

/** 파일을 저장할 수 없게 만드는 문제. line은 파일의 줄 번호(1부터)다. */
export type FileIssue = { line: number | null; code: IssueCode; message: string }

/** 시작·끝 포함 */
export type Period = { start: string; end: string }

export type MonthSummary = { month: string; count: number; amountKrw: string }

/** 파일 하단 합계와 읽은 거래 합계의 대조 */
export type Checksum<K extends string> = {
  kind: K
  label: string
  line: number
  fileKrw: string
  parsedKrw: string
  matched: boolean
}

/**
 * 하단 합계 검산의 결과.
 * - skipped: 거래 줄 오류가 있어 대조하지 않았다. 읽은 합계는 정상 행만의 임시 값이다.
 * - incomplete: 필요한 합계 행이 없거나 금액 칸을 읽지 못했다.
 * - mismatch: 합계 행과 읽은 거래 합계가 다르다.
 * - matched: 필요한 합계가 모두 있고 모두 일치한다.
 */
export type ChecksumState = 'skipped' | 'incomplete' | 'mismatch' | 'matched'

export const normalizeLabel = (cell: string) => cell.replace(/\s+/g, '')

export function isBlankRow(row: string[]): boolean {
  return row.every((cell) => cell.trim() === '')
}

/** 지정한 열 이름·순서와 같은 첫 줄의 위치. 뒤쪽의 빈 칸은 무시한다. 없으면 -1. */
export function findHeader(rows: string[][], header: readonly string[]): number {
  return rows.findIndex((row) => {
    const cells = row.map((cell) => cell.trim())
    while (cells.length > header.length && cells[cells.length - 1] === '') cells.pop()
    return cells.length === header.length && cells.every((cell, i) => cell === header[i])
  })
}

/** 0 이상의 원화. 천 단위 쉼표는 세 자리마다만 허용한다. 소수·부호·단위가 있으면 null이다. */
export function parseWon(cell: string): bigint | null {
  const value = cell.trim()
  if (/^(0|[1-9][0-9]*)$/.test(value)) return BigInt(value)
  if (/^[1-9][0-9]{0,2}(,[0-9]{3})+$/.test(value)) return BigInt(value.replaceAll(',', ''))
  return null
}

export const isNegativeAmount = (cell: string) => /^[-−]\s*[0-9]/.test(cell.trim())

function pad(n: number) {
  return String(n).padStart(2, '0')
}

/** 실제로 있는 날짜만 YYYY-MM-DD로 돌려준다. */
export function toDay(year: number, month: number, day: number): string | null {
  const date = new Date(Date.UTC(year, month - 1, day))
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return null
  return `${year}-${pad(month)}-${pad(day)}`
}

const DAY_PATTERNS = [/^(\d{4})년\s*(\d{1,2})월\s*(\d{1,2})일$/, /^(\d{4})[-./](\d{1,2})[-./](\d{1,2})$/]

/** YYYY년 MM월 DD일, YYYY-MM-DD, YYYY.MM.DD, YYYY/MM/DD */
export function parseDay(cell: string): string | null {
  const value = cell.trim()
  for (const pattern of DAY_PATTERNS) {
    const m = pattern.exec(value)
    if (m) return toDay(Number(m[1]), Number(m[2]), Number(m[3]))
  }
  return null
}

/** 거래 행처럼 연도로 시작하는 칸 */
export const looksLikeDay = (cell: string) => /^\d{4}(년|[-./])/.test(cell.trim())

/** 시(한 자리 허용)·분·초를 검사해 두 자리로 맞춘다. */
export function parseClock(value: string): { minutes: string; seconds: string | null } | null {
  const m = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(value.trim())
  if (!m) return null
  const [h, min, sec] = [Number(m[1]), Number(m[2]), m[3] === undefined ? null : Number(m[3])]
  if (h > 23 || min > 59 || (sec !== null && sec > 59)) return null
  return { minutes: `${pad(h)}:${pad(min)}`, seconds: sec === null ? null : pad(sec) }
}

export function nextDay(day: string): string {
  const [y, m, d] = day.split('-').map(Number)
  const date = new Date(Date.UTC(y, m - 1, d + 1))
  return `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}`
}

export function summarizeMonths(rows: { day: string; amountKrw: string }[]): MonthSummary[] {
  const months = new Map<string, { count: number; amount: bigint }>()
  for (const row of rows) {
    const key = row.day.slice(0, 7)
    const current = months.get(key) ?? { count: 0, amount: 0n }
    months.set(key, { count: current.count + 1, amount: current.amount + BigInt(row.amountKrw) })
  }
  return [...months.entries()]
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([month, v]) => ({ month, count: v.count, amountKrw: v.amount.toString() }))
}

export function sumKrw(rows: { amountKrw: string }[]): bigint {
  return rows.reduce((sum, row) => sum + BigInt(row.amountKrw), 0n)
}

export function dayBounds(rows: { day: string }[]): { firstDay: string | null; lastDay: string | null } {
  const days = rows.map((row) => row.day).sort()
  return { firstDay: days[0] ?? null, lastDay: days[days.length - 1] ?? null }
}

/** 기간(시작·끝 포함) 밖의 거래를 줄마다 알린다. */
export function rangeIssues(rows: { line: number; day: string }[], period: Period): FileIssue[] {
  return rows
    .filter((row) => row.day < period.start || row.day > period.end)
    .map((row) => ({ line: row.line, code: 'out_of_range' as const, message: `${row.line}번째 줄: 거래일이 조회 기간 밖이에요.` }))
}

export function issue(line: number | null, code: IssueCode, message: string): FileIssue {
  return { line, code, message: line === null ? message : `${line}번째 줄: ${message}` }
}

export const formatWonText = (value: bigint | string) => `${BigInt(value).toLocaleString('en-US')}원`
