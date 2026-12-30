'use server'

// 홈의 월 조회. 세션·승인 확인과 오류 변환은 withLedger가 하고, 선택한 달만 읽는다.
import { type MonthData, loadMonthlyAnalysis } from '../server/monthly-analysis'
import { type LedgerActionFailure, withLedger } from './ledger-action'

export type MonthResult = ({ ok: true } & MonthData) | LedgerActionFailure

export async function loadMonth(input: unknown): Promise<MonthResult> {
  return withLedger<MonthResult>('월별 조회', async (db) =>
    typeof input === 'string' ? { ok: true, ...(await loadMonthlyAnalysis(db, input)) } : { ok: false, error: 'invalid' },
  )
}
