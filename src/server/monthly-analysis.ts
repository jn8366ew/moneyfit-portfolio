import 'server-only'
import { type CategoryGroup, buildCategories } from '../domain/entry-list'
import { type RuleView, toRuleViews } from '../domain/merchant-memory'
import { type MonthlyAnalysis, analyzeMonth, monthPeriod } from '../domain/monthly-analysis'
import { listDefaultCategories } from './db/categories'
import { countReviewEntries, listEntriesInPeriod } from './db/entries'
import { LedgerError } from './db/errors'
import { listUnusedPeriods } from './db/instruments'
import type { LedgerDb } from './db/ledger'
import { readMerchantMemory } from './db/merchant-rules'
import { koreanToday, loadImportHistory } from './import-setup'

export type MonthData = MonthlyAnalysis & {
  /** 거래를 조회한 원장의 값. 거래 수정 요청에 그대로 보낸다. */
  generation: number
  /** 파일을 저장한 적이 있는지. 모두 취소했어도 참이다. */
  imported: boolean
  /** 분류 선택지 */
  categoryGroups: CategoryGroup[]
  /** 지금 거래처 기억. 달과 관계없이 전체다. */
  rules: RuleView[]
}

/**
 * 선택한 달(YYYY-MM)의 소비·출금 분석. 달을 고르지 않으면 한국 시간의 이번 달이다.
 * 조회가 하나라도 실패하면 0원이나 빈 결과로 바꾸지 않고 던진다.
 */
export async function loadMonthlyAnalysis(db: LedgerDb, month?: string, today = koreanToday()): Promise<MonthData> {
  const selected = month ?? today.slice(0, 7)
  const period = monthPeriod(selected)
  if (!period || period.from > today) throw new LedgerError('INVALID_INPUT')
  const [rows, { jobs, coverage }, unused, categories, reviewTotal, memory] = await Promise.all([
    listEntriesInPeriod(db, period.from, period.until),
    loadImportHistory(db),
    listUnusedPeriods(db, period.from, period.until),
    listDefaultCategories(db),
    countReviewEntries(db),
    readMerchantMemory(db),
  ])
  return {
    generation: db.generation,
    imported: jobs.length > 0,
    categoryGroups: buildCategories(categories),
    rules: toRuleViews(memory.rules, coverage.map(({ instrumentId, alias }) => ({ instrument_id: instrumentId, alias }))),
    ...analyzeMonth({ month: selected, today, rows, categories, coverage, unused, reviewTotal }),
  }
}
