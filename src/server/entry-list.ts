import 'server-only'
import {
  type CategoryGroup,
  type EntryView,
  buildCategories,
  sourceName,
  toEntryViews,
} from '../domain/entry-list'
import { type RuleView, toRuleViews } from '../domain/merchant-memory'
import type { Period } from '../domain/financial-files/common'
import { dayBefore } from '../domain/import-history'
import { listDefaultCategories } from './db/categories'
import { type Evidence, listEffectiveEntries, listEntryEvidence } from './db/entries'
import { listInstruments } from './db/instruments'
import type { LedgerDb } from './db/ledger'
import { readMerchantMemory } from './db/merchant-rules'
import { koreanToday } from './import-setup'

// 전체 거래 화면이 여는 자료. 조회가 실패하면 빈 목록으로 바꾸지 않고 던진다.

/** generation은 거래를 조회한 원장의 값이다. 일괄 분류와 유형 변경 요청에 그대로 보낸다. rules는 지금 거래처 기억이다. */
export type EntryList = { generation: number; entries: EntryView[]; rules: RuleView[] }

export async function loadEntryList(db: LedgerDb): Promise<EntryList> {
  const [rows, instruments, memory] = await Promise.all([listEffectiveEntries(db), listInstruments(db, koreanToday()), readMerchantMemory(db)])
  return { generation: db.generation, entries: toEntryViews(rows, instruments), rules: toRuleViews(memory.rules, instruments) }
}

export async function loadEntryPage(db: LedgerDb): Promise<EntryList & { categories: CategoryGroup[] }> {
  const [list, categories] = await Promise.all([loadEntryList(db), listDefaultCategories(db)])
  return { ...list, categories: buildCategories(categories) }
}

/** 거래의 원본 근거 한 줄. 사용자가 바꾼 값이 아니라 파일에 있던 값이다. */
export type EntryEvidence = {
  key: string
  source: string
  day: string
  timeKey: string
  merchant: string
  kind: Evidence['kind']
  amountKrw: string | null
  /** 파일 안의 거래 순서 */
  rowNo: number
  /** 파일의 조회 기간. 시작·끝 포함. 직접 등록한 거래는 null이다. */
  period: Period | null
  importedAt: string
}

export async function loadEntryEvidence(db: LedgerDb, entryId: string): Promise<EntryEvidence[]> {
  const [rows, instruments] = await Promise.all([listEntryEvidence(db, entryId), listInstruments(db, koreanToday())])
  return rows.map(({ batch, ...row }) => ({
    key: `${batch.id}/${row.row_no}`,
    source: sourceName(batch.source, batch.instrument_id, instruments),
    day: row.day,
    timeKey: row.time_key,
    merchant: row.merchant,
    kind: row.kind,
    amountKrw: row.amount_krw,
    rowNo: row.row_no,
    period: batch.range_start && batch.range_end ? { start: batch.range_start, end: dayBefore(batch.range_end) } : null,
    importedAt: batch.imported_at,
  }))
}
