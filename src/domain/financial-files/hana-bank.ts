// 하나은행 거래내역 CSV(오너가 제공한 실제 양식 분석 기준, 요청서 5.2장).
// - 열 7개. 조회 기간은 표 위에서 '조회기간' 라벨 칸 바로 오른쪽 칸만 읽는다. 실제 파일은 3번째 줄 7열 라벨, 8열 값이다.
//   라벨이 없으면 다른 칸의 날짜로 추정하지 않는다.
// - 출금만 가져온다. 입금은 건수만 세고 잔액은 읽지 않는다.
// - 거래일시는 'YYYY-MM-DD HH:MM:SS' 전체가 맞아야 한다. 분 단위, 시각 없음, 뒤에 붙은 글자(PM 등)는 그 줄의 오류다.
// - 적요가 빈 출금도 가져오며 거래처를 채우지 않는다. 출금 유형은 모두 'unresolved'다.
//   사용자 판단과 자동 분류는 원본과 분리해 다른 단계에서 정한다.
// - 거래일시가 날짜인 줄은 적요와 상관없이 거래다. 그 밖의 줄 중 1~3열의 첫 문구가 '합계'(공백 무시)인 줄이
//   합계 행이다. 실제 파일은 1·2열이 비고 3열이 '합 계'다. 출금액 열로만 검산하고 입금 합계는 쓰지 않는다.
import {
  type Checksum,
  type ChecksumState,
  type FileIssue,
  type MonthSummary,
  type Period,
  findHeader,
  isBlankRow,
  issue,
  looksLikeDay,
  normalizeLabel,
  parseClock,
  parseDay,
  parseWon,
  rangeIssues,
  summarizeMonths,
  sumKrw,
  toDay,
} from './common'

export const HANA_BANK_HEADER = ['거래일시', '구분', '적요', '출금액', '입금액', '잔액', '거래점'] as const

const COL = { dateTime: 0, type: 1, memo: 2, outflow: 3, inflow: 4 }

export type HanaBankRow = {
  line: number
  /** 파일 안의 출금 순번(1부터) */
  rowNo: number
  day: string
  timeKey: string
  /** 적요. 비어 있을 수 있다. */
  merchant: string
  amountKrw: string
  /** 원본의 구분 칸(표시용) */
  transactionType: string
  kind: 'unresolved'
  status: 'confirmed'
  bankOutflow: true
}

export type HanaBankStatement = {
  institution: 'hana_bank'
  range: Period | null
  rows: HanaBankRow[]
  transactionCount: number
  outflowCount: number
  outflowKrw: string
  inflowCount: number
  months: MonthSummary[]
  /** 거래 줄 오류가 있으면 검산하지 않아 비어 있다. */
  checksums: Checksum<'outflow'>[]
  checksumState: ChecksumState
  issues: FileIssue[]
}

const DAY_IN_RANGE = /(\d{4})[-./](\d{1,2})[-./](\d{1,2})/g

/** 라벨과 짝인 값 칸에서 날짜 두 개를 읽는다. 날짜 밖에는 숫자가 없어야 한다. */
function parseRange(value: string): Period | null {
  const matches = [...value.matchAll(DAY_IN_RANGE)]
  if (matches.length !== 2 || /\d/.test(value.replace(DAY_IN_RANGE, ''))) return null
  const [start, end] = matches.map((m) => toDay(Number(m[1]), Number(m[2]), Number(m[3])))
  return start && end && start <= end ? { start, end } : null
}

function readRange(grid: string[][], headerIndex: number): { range: Period | null; issue: FileIssue | null } {
  const values: string[] = []
  for (const cells of grid.slice(0, headerIndex)) {
    cells.forEach((cell, i) => {
      const label = normalizeLabel(cell)
      if (label === '조회기간' || label === '조회기간:') values.push(cells[i + 1] ?? '')
      else if (label.startsWith('조회기간:')) values.push(cell.slice(cell.indexOf(':') + 1))
    })
  }
  if (values.length === 0) return { range: null, issue: issue(null, 'missing_range', '파일에서 조회기간을 찾지 못했어요.') }
  const range = values.length === 1 ? parseRange(values[0]) : null
  if (!range) return { range: null, issue: issue(null, 'invalid_range', '조회기간을 읽을 수 없어요.') }
  return { range, issue: null }
}

/** 날짜로 시작하지 않는 줄에서 1~3열의 첫 문구가 '합계'면 그 문구 */
function totalLabel(cells: string[]): string | null {
  const first = cells.slice(0, COL.memo + 1).find((cell) => cell.trim() !== '')
  return first !== undefined && normalizeLabel(first) === '합계' ? first.trim() : null
}

const amountCell = (cell: string) => (cell.trim() === '' ? 0n : parseWon(cell))

export function parseHanaBank(grid: string[][]): HanaBankStatement {
  const headerIndex = findHeader(grid, HANA_BANK_HEADER)
  if (headerIndex < 0) throw new Error('하나은행 열 제목이 없다')

  const { range, issue: rangeIssue } = readRange(grid, headerIndex)
  const issues: FileIssue[] = rangeIssue ? [rangeIssue] : []
  const rows: HanaBankRow[] = []
  const dated: { line: number; day: string }[] = []
  const totals: { label: string; line: number; amount: bigint }[] = []
  const totalIssues: FileIssue[] = []
  let totalSeen = false
  let transactionCount = 0
  let inflowCount = 0

  grid.slice(headerIndex + 1).forEach((cells, offset) => {
    const line = headerIndex + offset + 2
    if (isBlankRow(cells)) return
    const width = HANA_BANK_HEADER.length
    if (!looksLikeDay(cells[0])) {
      const label = totalLabel(cells)
      if (label === null) return void issues.push(issue(line, 'invalid_row', '거래 행으로 읽을 수 없어요.'))
      totalSeen = true
      const amount = parseWon(cells[COL.outflow] ?? '')
      if (amount === null) totalIssues.push(issue(line, 'invalid_total', '합계 행의 출금액 칸을 원화로 읽을 수 없어요.'))
      else totals.push({ label, line, amount })
      return
    }
    if (cells.length < width || cells.slice(width).some((cell) => cell.trim() !== '')) {
      issues.push(issue(line, 'invalid_row', '거래 행으로 읽을 수 없어요.'))
      return
    }
    transactionCount += 1
    const [datePart = '', timePart = '', ...extra] = cells[COL.dateTime].trim().split(/\s+/)
    const day = parseDay(datePart)
    if (!day) return void issues.push(issue(line, 'invalid_date', '거래일시의 날짜를 읽을 수 없어요.'))
    const clock = extra.length === 0 ? parseClock(timePart) : null
    if (!clock || clock.seconds === null) {
      return void issues.push(issue(line, 'invalid_time', '거래일시는 YYYY-MM-DD HH:MM:SS 형식이어야 해요.'))
    }
    const outflow = amountCell(cells[COL.outflow])
    const inflow = amountCell(cells[COL.inflow])
    if (outflow === null || inflow === null) return void issues.push(issue(line, 'invalid_amount', '출금액이나 입금액을 읽을 수 없어요.'))
    if ((outflow > 0n) === (inflow > 0n)) {
      return void issues.push(issue(line, 'ambiguous_direction', '출금인지 입금인지 정할 수 없어요.'))
    }
    dated.push({ line, day })
    if (inflow > 0n) {
      inflowCount += 1
      return
    }
    rows.push({
      line,
      rowNo: rows.length + 1,
      day,
      timeKey: `${clock.minutes}:${clock.seconds}`,
      merchant: cells[COL.memo].trim(),
      amountKrw: outflow.toString(),
      transactionType: cells[COL.type].trim(),
      kind: 'unresolved',
      status: 'confirmed',
      bankOutflow: true,
    })
  })

  if (range) issues.push(...rangeIssues(dated, range))

  const outflowKrw = sumKrw(rows)
  const rowIssues = issues.some((i) => i.line !== null)
  let checksums: Checksum<'outflow'>[] = []
  let checksumState: ChecksumState = 'skipped'
  if (!rowIssues) {
    checksums = totals.map((t) => ({
      kind: 'outflow' as const,
      label: t.label,
      line: t.line,
      fileKrw: t.amount.toString(),
      parsedKrw: outflowKrw.toString(),
      matched: t.amount === outflowKrw,
    }))
    issues.push(...totalIssues)
    if (!totalSeen) issues.push(issue(null, 'missing_total', '파일 하단의 합계 행을 찾지 못했어요.'))
    const mismatched = checksums.filter((c) => !c.matched)
    for (const c of mismatched) {
      issues.push(issue(c.line, 'total_mismatch', '합계 행의 출금액이 읽은 출금 합계와 달라요.'))
    }
    checksumState = mismatched.length > 0 ? 'mismatch' : !totalSeen || totalIssues.length > 0 ? 'incomplete' : 'matched'
  } else {
    issues.push(...totalIssues)
  }

  return {
    institution: 'hana_bank',
    range,
    rows,
    transactionCount,
    outflowCount: rows.length,
    outflowKrw: outflowKrw.toString(),
    inflowCount,
    months: summarizeMonths(rows),
    checksums,
    checksumState,
    issues,
  }
}
