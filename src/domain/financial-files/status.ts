// 미리보기 파일의 상태. 현대카드는 사용자가 입력한 조회 기간, 하나은행은 파일의 조회 기간을 쓴다.
// 첫·마지막 거래일로 기간을 추정하지 않는다.
import { type FileIssue, type Period, issue, rangeIssues } from './common'
import type { HanaBankStatement } from './hana-bank'
import type { HyundaiCardStatement } from './hyundai-card'

export type StatementStatus = { state: 'ready' } | { state: 'needs_period' } | { state: 'error'; issues: FileIssue[] }

const SEOUL_DAY = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Seoul' })

/** 월별 다운로드용 선택지다. 사용자가 적용하기 전에는 조회 기간으로 쓰지 않는다. */
export function cardPeriodSuggestion(statement: HyundaiCardStatement, today = SEOUL_DAY.format()): Period | null {
  const { firstDay, lastDay, issues, checksumState } = statement
  if (!firstDay || !lastDay || issues.length || checksumState !== 'matched' || lastDay > today) return null
  const month = firstDay.slice(0, 7)
  if (month !== lastDay.slice(0, 7)) return null
  const [year, number] = month.split('-').map(Number)
  const monthEnd = new Date(Date.UTC(year, number, 0)).toISOString().slice(0, 10)
  return { start: `${month}-01`, end: monthEnd < today ? monthEnd : today }
}

export function periodIssues(rows: { line: number; day: string }[], period: Period): FileIssue[] {
  if (period.start > period.end) return [issue(null, 'invalid_range', '조회 시작일이 종료일보다 늦어요.')]
  return rangeIssues(rows, period)
}

export function statementStatus(statement: HyundaiCardStatement | HanaBankStatement, period: Period | null): StatementStatus {
  if (statement.issues.length > 0) return { state: 'error', issues: statement.issues }
  if (statement.institution === 'hana_bank') return { state: 'ready' }
  if (!period) return { state: 'needs_period' }
  const issues = periodIssues(statement.rows, period)
  return issues.length > 0 ? { state: 'error', issues } : { state: 'ready' }
}
