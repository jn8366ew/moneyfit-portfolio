// 가져오기 이력을 화면용으로 바꾼다. 저장 당시 결과(건수·금액)와 현재 상태(취소 여부)를 섞지 않는다.
// 읽을 수 없는 작업은 그 작업만 오류로 두고 모르는 값을 0으로 채우지 않는다. 소유자 ID는 브라우저로 보내지 않는다.
import type { ImportHistoryItem, ImportResultError } from '../server/db/imports'
import type { ImportInstrument } from '../server/import-setup'
import type { Period } from './financial-files/common'
import { reflectedAmounts } from './import-result'

type Institution = ImportInstrument['institution']

export type HistoryFile = {
  batchId: string
  institution: Institution
  alias: string
  /** 시작·끝 포함 */
  period: Period
  cancelled: boolean
  /** 저장 당시 값. amountKrw는 중복을 빼기 전 파일 원본 합계다. */
  saved: { rowCount: number; amountKrw: string; newCount: number; existingCount: number } | null
}

export type HistoryJob = {
  jobId: string
  savedAt: string
  status: ImportHistoryItem['status']
  error: ImportResultError | null
  /** 저장 당시 결과. 취소해도 바뀌지 않는다. */
  result: { newEntries: number; reusedEntries: number; existingRows: number; spendingKrw: string | null; outflowKrw: string | null } | null
  files: HistoryFile[]
}

/** 금융수단별로 지금 반영된 자료 */
export type Coverage = {
  instrumentId: string
  institution: Institution
  alias: string
  periods: Period[]
  lastImportedAt: string | null
}

export type HistoryView = { jobs: HistoryJob[]; coverage: Coverage[] }

/** 저장 계약의 끝(제외)을 화면의 종료일(포함)로 바꾼다. */
export function dayBefore(day: string): string {
  const date = new Date(`${day}T00:00:00Z`)
  date.setUTCDate(date.getUTCDate() - 1)
  return date.toISOString().slice(0, 10)
}

function toJob(item: ImportHistoryItem): HistoryJob {
  const base = { jobId: item.job_id, savedAt: item.saved_at, status: item.status }
  const file = (batch: ImportHistoryItem['batches'][number]) => ({
    batchId: batch.batchId,
    institution: batch.institution,
    alias: batch.alias,
    period: { start: batch.rangeStart, end: dayBefore(batch.rangeEnd) },
    cancelled: batch.cancelled,
  })
  if (item.result_error !== null) {
    return { ...base, error: item.result_error, result: null, files: item.batches.map((batch) => ({ ...file(batch), saved: null })) }
  }
  return {
    ...base,
    error: null,
    result: {
      newEntries: item.new_entries,
      reusedEntries: item.reused_entries,
      existingRows: item.existing_rows,
      ...reflectedAmounts({
        files: item.batches,
        added: item.new_entries + item.reused_entries,
        changed: item.changed_entries,
        unresolved: item.unresolved_entries,
        spendingDeltaKrw: item.spending_delta_krw,
        outflowDeltaKrw: item.outflow_delta_krw,
      }),
    },
    files: item.batches.map((batch) => ({
      ...file(batch),
      saved: { rowCount: batch.rowCount, amountKrw: batch.amountKrw, newCount: batch.newCount, existingCount: batch.existingCount },
    })),
  }
}

/** 끝 제외 기간들을 합친다. 맞닿은 기간은 잇고 떨어진 기간은 나눠 둔다. */
function merge(ranges: { rangeStart: string; rangeEnd: string }[]): Period[] {
  const merged: { start: string; until: string }[] = []
  for (const { rangeStart, rangeEnd } of [...ranges].sort((a, b) => (a.rangeStart < b.rangeStart ? -1 : 1))) {
    const last = merged.at(-1)
    if (last && rangeStart <= last.until) last.until = rangeEnd > last.until ? rangeEnd : last.until
    else merged.push({ start: rangeStart, until: rangeEnd })
  }
  return merged.map(({ start, until }) => ({ start, end: dayBefore(until) }))
}

export function toHistoryView(items: readonly ImportHistoryItem[], instruments: readonly ImportInstrument[]): HistoryView {
  return {
    jobs: items.map(toJob),
    coverage: instruments.map(({ instrument_id, institution, alias }) => {
      const active = items.flatMap((item) =>
        item.batches.filter((batch) => batch.instrumentId === instrument_id && !batch.cancelled).map((batch) => ({ ...batch, savedAt: item.saved_at })),
      )
      const latest = active.reduce<string | null>((last, { savedAt }) => (last === null || Date.parse(savedAt) > Date.parse(last) ? savedAt : last), null)
      return { instrumentId: instrument_id, institution, alias, periods: merge(active), lastImportedAt: latest }
    }),
  }
}
