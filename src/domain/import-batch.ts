// CSV 한 파일의 미리보기 결과를 원장 대조·저장 입력(ImportBatch)으로 바꾼다. 브라우저에서 쓰는 순수 함수다.
// 배치 ID는 호출자가 만든다. 재시도할 때 같은 ID를 써야 하기 때문이다.
import type { InstrumentStatus } from '../server/db/instruments'
import { type Period, nextDay, parseDay } from './financial-files/common'
import type { FinancialStatement } from './financial-files/read'
import { statementStatus } from './financial-files/status'
import { type ImportBatch, type ImportBatchError, importBatchSchema } from './import-job'

const PARSER_VERSION = 'csv-1'

export type ImportBatchInput = {
  statement: FinancialStatement
  batchId: string
  /** 본인 금융수단 전체. 사용 여부로 미리 거르지 않는다. */
  instruments: readonly Pick<InstrumentStatus, 'instrument_id' | 'institution'>[]
  /** 현대카드에서 사용자가 입력한 조회 기간(양끝 포함). 하나은행은 파일의 기간을 쓰므로 무시한다. */
  period: Period | null
  /** 지정 기간의 전체 내역인지. 호출자가 반드시 정한다. */
  fullRange: boolean
}

/** no_instrument: 같은 기관의 수단 없음, multiple_instruments: 같은 기관의 수단이 둘 이상 */
export type ImportBatchFailure = 'no_instrument' | 'multiple_instruments' | ImportBatchError

export type ImportBatchResult = { ok: true; batch: ImportBatch } | { ok: false; reason: ImportBatchFailure }

const fail = (reason: ImportBatchFailure): ImportBatchResult => ({ ok: false, reason })

/** 실제로 있는 YYYY-MM-DD 날짜인지. nextDay는 없는 날짜를 다른 날짜로 바꾸므로 그 전에 확인한다. */
const isRealDay = (day: string) => parseDay(day) === day

export function toImportBatch({ statement, batchId, instruments, period, fullRange }: ImportBatchInput): ImportBatchResult {
  const matches = instruments.filter((instrument) => instrument.institution === statement.institution)
  if (matches.length === 0) return fail('no_instrument')
  if (matches.length > 1) return fail('multiple_instruments')
  if (!fullRange) return fail('partial_range')

  const range = statement.institution === 'hana_bank' ? statement.range : period
  if (!range) {
    // 하나은행은 기간 칸이 있는데 읽지 못한 경우에도 range가 null이다. 그때는 누락이 아니라 오류다.
    return fail(statement.issues.some((issue) => issue.code === 'invalid_range') ? 'invalid' : 'missing_range')
  }
  if (!isRealDay(range.start) || !isRealDay(range.end)) return fail('invalid')
  if (statementStatus(statement, range).state !== 'ready') return fail('invalid')

  const content = importBatchSchema.safeParse({
    batchId,
    instrumentId: matches[0].instrument_id,
    rangeStart: range.start,
    rangeEnd: nextDay(range.end),
    fullRange: true,
    parserVersion: PARSER_VERSION,
    rows: statement.rows.map((row) => ({
      rowNo: row.rowNo,
      day: row.day,
      timeKey: row.timeKey,
      merchant: row.merchant,
      kind: row.kind,
      status: row.status,
      amountKrw: row.amountKrw,
      originalAmount: null,
      originalCurrency: null,
      bankOutflow: row.bankOutflow,
      approvalNo: 'approvalNo' in row ? row.approvalNo : null,
    })),
  })
  return content.success ? { ok: true, batch: content.data } : fail('invalid')
}
