// 현대카드 국내 이용내역 CSV(오너가 제공한 실제 양식 분석 기준, 요청서 5.1장).
// - 열 11개. 조회 기간은 파일에 없어 사용자가 입력한다(status.ts).
// - 승인시각은 분 단위만 받는다(HH:MM). 초가 있거나 시각이 없으면 그 줄은 오류다(요청서 7.2장).
// - 할부는 표시된 구매 총액을 구매일에 한 번 반영한다.
// - 승인구분 값으로 상태를 나누지 않는다. 취소 표시가 없는 결제는 모두 확정 구매다. 승인구분만 바뀐
//   같은 결제가 다른 거래로 읽히지 않게 하기 위해서다. 취소·환불 표시(취소일, 승인구분의 취소·환불, 음수 금액)는
//   실제 사례 확보 전까지 그 줄의 오류로 알리고 합산하지 않는다. 가맹점명으로는 추정하지 않는다.
// - 승인일이 날짜인 줄은 거래다. 그 밖의 줄 중 문구가 국내 일시불 소계·할부 소계·총합계인 줄이 합계 행이다.
//   실제 파일은 첫 칸이 '-'이고 문구가 5열(가맹점명), 금액이 6열(승인금액)이다. 첫 열에 문구를 둔 형식도 받는다.
//   금액은 승인금액 열에서만 읽는다. 문구 속 건수는 금액이 아니다.
// - 총합계 행은 반드시 있어야 하고 전체 금액과 대조한다. 있는 소계도 각각 대조한다(fixes 요청서 M3).
import {
  type Checksum,
  type ChecksumState,
  type FileIssue,
  type MonthSummary,
  dayBounds,
  findHeader,
  isBlankRow,
  isNegativeAmount,
  issue,
  looksLikeDay,
  normalizeLabel,
  parseClock,
  parseDay,
  parseWon,
  summarizeMonths,
  sumKrw,
} from './common'

export const HYUNDAI_CARD_HEADER = [
  '승인일',
  '승인시각',
  '카드구분',
  '카드종류',
  '가맹점명',
  '승인금액',
  '이용구분',
  '할부개월',
  '승인번호',
  '취소일',
  '승인구분',
] as const

const COL = { day: 0, time: 1, merchant: 4, amount: 5, payment: 6, months: 7, approval: 8, cancelDay: 9, state: 10 }

export type HyundaiCardRow = {
  /** 파일의 줄 번호 */
  line: number
  /** 파일 안의 거래 순번(1부터) */
  rowNo: number
  day: string
  timeKey: string
  merchant: string
  amountKrw: string
  paymentType: 'lump_sum' | 'installment'
  installmentMonths: string | null
  /** 앞자리 0을 보존한다. 고유하거나 재다운로드 때 같다고 가정하지 않는다. */
  approvalNo: string | null
  kind: 'purchase'
  status: 'confirmed'
  bankOutflow: false
}

export type HyundaiChecksumKind = 'lump_sum' | 'installment' | 'total'

export type HyundaiCardStatement = {
  institution: 'hyundai_card'
  rows: HyundaiCardRow[]
  count: number
  amountKrw: string
  lumpSum: { count: number; amountKrw: string }
  installment: { count: number; amountKrw: string }
  months: MonthSummary[]
  firstDay: string | null
  lastDay: string | null
  /** 거래 줄 오류가 있으면 검산하지 않아 비어 있다. */
  checksums: Checksum<HyundaiChecksumKind>[]
  checksumState: ChecksumState
  issues: FileIssue[]
}

type Summary = { kind: HyundaiChecksumKind; label: string; line: number; amount: bigint }

const SUMMARY_LABELS: [RegExp, HyundaiChecksumKind][] = [
  [/^국내일시불소계$/, 'lump_sum'],
  [/^할부소계$/, 'installment'],
  [/^총합계(소계)?$/, 'total'],
]

/** 공백과 건수 표기('9건', '(9건)')를 뺀 문구로 합계 종류를 정한다. 다른 문구는 null이다. */
function summaryKind(label: string): HyundaiChecksumKind | null {
  const text = normalizeLabel(label).replace(/\(?\d+건\)?$/, '')
  return SUMMARY_LABELS.find(([pattern]) => pattern.test(text))?.[1] ?? null
}

/** 합계 행의 문구. 첫 열 문구 형식과, 첫 칸이 '-'나 빈 칸이고 5열에 문구가 있는 실제 형식을 받는다. */
function summaryLabel(cells: string[]): string | null {
  const first = cells[0].trim()
  if (summaryKind(first)) return first
  const merchant = (cells[COL.merchant] ?? '').trim()
  if ((first === '-' || first === '') && summaryKind(merchant)) return merchant
  return null
}

const looksLikeSummary = (cells: string[]) =>
  [cells[0], cells[COL.merchant] ?? ''].some((cell) => /소계|합계/.test(normalizeLabel(cell)))

function isCancelled(cells: string[]): boolean {
  const cancelDay = cells[COL.cancelDay].trim()
  const state = cells[COL.state]
  return (
    (cancelDay !== '' && cancelDay !== '-') ||
    state.includes('취소') ||
    state.includes('환불') ||
    isNegativeAmount(cells[COL.amount])
  )
}

function readRow(cells: string[], line: number, rowNo: number): HyundaiCardRow | FileIssue {
  const day = parseDay(cells[COL.day])
  if (!day) return issue(line, 'invalid_date', '승인일을 날짜로 읽을 수 없어요.')
  const clock = parseClock(cells[COL.time])
  if (!clock || clock.seconds !== null) return issue(line, 'invalid_time', '승인시각은 시:분 형식이어야 해요.')
  if (isCancelled(cells)) return issue(line, 'cancelled_row', '취소·환불로 표시된 거래는 아직 지원하지 않아요.')
  const amount = parseWon(cells[COL.amount])
  if (amount === null || amount === 0n) return issue(line, 'invalid_amount', '승인금액을 원화로 읽을 수 없어요.')
  const payment = cells[COL.payment].trim()
  const paymentType = payment === '일시불' ? 'lump_sum' : payment.includes('할부') ? 'installment' : null
  if (!paymentType) return issue(line, 'unknown_payment_type', '이용구분이 일시불이나 할부가 아니에요.')
  const approval = cells[COL.approval].trim()
  if (approval !== '' && approval !== '-' && !/^[0-9]+$/.test(approval)) {
    return issue(line, 'invalid_row', '승인번호를 읽을 수 없어요.')
  }
  const months = cells[COL.months].trim()
  return {
    line,
    rowNo,
    day,
    timeKey: clock.minutes,
    merchant: cells[COL.merchant].trim(),
    amountKrw: amount.toString(),
    paymentType,
    installmentMonths: paymentType === 'installment' && months !== '' && months !== '-' ? months : null,
    approvalNo: approval === '' || approval === '-' ? null : approval,
    kind: 'purchase',
    status: 'confirmed',
    bankOutflow: false,
  }
}

function readSummary(cells: string[], label: string, line: number): Summary | FileIssue {
  const amount = parseWon(cells[COL.amount] ?? '')
  if (amount === null) return issue(line, 'invalid_total', `${label}의 금액 칸을 원화로 읽을 수 없어요.`)
  return { kind: summaryKind(label)!, label, line, amount }
}

const isIssue = (value: object): value is FileIssue => 'code' in value

export function parseHyundaiCard(grid: string[][]): HyundaiCardStatement {
  const headerIndex = findHeader(grid, HYUNDAI_CARD_HEADER)
  if (headerIndex < 0) throw new Error('현대카드 열 제목이 없다')

  const rows: HyundaiCardRow[] = []
  const summaries: Summary[] = []
  const issues: FileIssue[] = []
  const summaryIssues: FileIssue[] = []
  const seenKinds = new Set<HyundaiChecksumKind>()
  let rowNo = 0

  grid.slice(headerIndex + 1).forEach((cells, offset) => {
    const line = headerIndex + offset + 2
    if (isBlankRow(cells)) return
    const width = HYUNDAI_CARD_HEADER.length
    if (!looksLikeDay(cells[0])) {
      const label = summaryLabel(cells)
      if (label === null) {
        const message = looksLikeSummary(cells) ? '알 수 없는 합계 행이에요.' : '거래 행으로 읽을 수 없어요.'
        issues.push(issue(line, 'invalid_row', message))
        return
      }
      const kind = summaryKind(label)!
      if (seenKinds.has(kind)) {
        summaryIssues.push(issue(line, 'invalid_total', `${label} 행이 두 번 있어요.`))
        return
      }
      seenKinds.add(kind)
      const summary = readSummary(cells, label, line)
      if (isIssue(summary)) summaryIssues.push(summary)
      else summaries.push(summary)
      return
    }
    if (cells.length < width || cells.slice(width).some((cell) => cell.trim() !== '')) {
      issues.push(issue(line, 'invalid_row', '거래 행으로 읽을 수 없어요.'))
      return
    }
    rowNo += 1
    const row = readRow(cells, line, rowNo)
    if (isIssue(row)) issues.push(row)
    else rows.push(row)
  })

  const lump = rows.filter((row) => row.paymentType === 'lump_sum')
  const inst = rows.filter((row) => row.paymentType === 'installment')
  const totals: Record<HyundaiChecksumKind, bigint> = { lump_sum: sumKrw(lump), installment: sumKrw(inst), total: sumKrw(rows) }

  let checksums: Checksum<HyundaiChecksumKind>[] = []
  let checksumState: ChecksumState = 'skipped'
  if (issues.length === 0) {
    checksums = summaries.map((s) => ({
      kind: s.kind,
      label: s.label,
      line: s.line,
      fileKrw: s.amount.toString(),
      parsedKrw: totals[s.kind].toString(),
      matched: s.amount === totals[s.kind],
    }))
    issues.push(...summaryIssues)
    const hasTotal = checksums.some((c) => c.kind === 'total')
    if (!seenKinds.has('total')) {
      issues.push(issue(null, 'missing_total', '파일 하단의 총합계 행을 찾지 못했어요. 전체 금액을 대조할 수 없어요.'))
    }
    const mismatched = checksums.filter((c) => !c.matched)
    for (const c of mismatched) {
      issues.push(issue(c.line, 'total_mismatch', `${c.label} 금액이 읽은 거래 합계와 달라요.`))
    }
    checksumState = mismatched.length > 0 ? 'mismatch' : !hasTotal || summaryIssues.length > 0 ? 'incomplete' : 'matched'
  } else {
    issues.push(...summaryIssues)
  }

  return {
    institution: 'hyundai_card',
    rows,
    count: rows.length,
    amountKrw: totals.total.toString(),
    lumpSum: { count: lump.length, amountKrw: totals.lump_sum.toString() },
    installment: { count: inst.length, amountKrw: totals.installment.toString() },
    months: summarizeMonths(rows),
    ...dayBounds(rows),
    checksums,
    checksumState,
    issues,
  }
}
