// 저장 결과를 화면에 필요한 만큼만 줄인다. 건수·금액은 저장 당시 DB가 계산한 값 그대로다.
import type { ImportHistoryJob, ImportSaveResult } from '../server/db/imports'

export type SavedImport = {
  /** saved: 이번 요청이 저장했다. already_saved: 전에 저장한 작업의 처음 결과다. */
  status: 'saved' | 'already_saved'
  newEntries: number
  reusedEntries: number
  existingRows: number
  spendingDeltaKrw: string
  outflowDeltaKrw: string
  /** 달마다 저장 직전과 직후의 확인된 소비. 저장 전 자료가 없으면 null이다. */
  periods: { month: string; spendingBeforeKrw: string | null; spendingAfterKrw: string }[]
  /** 현재 취소 상태. 이력에서 찾은 작업만 안다. */
  jobStatus: 'active' | 'partially_cancelled' | 'cancelled' | null
}

/** 결과를 읽을 수 있는 저장 응답 */
export type ReadableSaveResult = Extract<ImportSaveResult, { total: unknown }>

export function savedFromResult({ status, total, periods }: ReadableSaveResult): SavedImport {
  return {
    status,
    newEntries: total.newEntries,
    reusedEntries: total.reusedEntries,
    existingRows: total.existingRows,
    spendingDeltaKrw: total.spendingDeltaKrw,
    outflowDeltaKrw: total.outflowDeltaKrw,
    periods,
    jobStatus: null,
  }
}

export function savedFromHistory(job: ImportHistoryJob): SavedImport {
  return {
    status: 'already_saved',
    newEntries: job.new_entries,
    reusedEntries: job.reused_entries,
    existingRows: job.existing_rows,
    spendingDeltaKrw: job.spending_delta_krw,
    outflowDeltaKrw: job.outflow_delta_krw,
    periods: job.periods,
    jobStatus: job.status,
  }
}

/**
 * 이력에 보일 반영 금액. 저장 결과의 증감은 용도를 모르는 출금만 있어도 소비가 "0"이다. 그때는 0원이 아니라 모르는 값(null)이다.
 * 저장 화면(summarizeComparison)과 같은 거래 집합을 본다. 반영한 거래가 모두 용도 미확인일 때만 모르는 값이다.
 * 저장 당시 건수가 없는 과거 결과는 카드의 새 거래가 없으면 모르는 값으로 두던 기존 표시를 유지한다.
 * 계좌 거래가 없으면 출금은 해당 없음(null)이다.
 */
export function reflectedAmounts({ files, added, changed, unresolved, spendingDeltaKrw, outflowDeltaKrw }: {
  /** newCount는 새로 반영했거나 되찾은 행 수다. */
  files: readonly { institution: 'hyundai_card' | 'hana_bank'; rowCount: number; newCount: number }[]
  /** 새로 반영했거나 되찾은 거래 수 */
  added: number
  /** 이미 있었고 값이 바뀐 거래 수 */
  changed: number
  /** 반영한 거래(added + changed) 중 저장 당시 용도 미확인인 수. 과거 결과는 모른다(null). */
  unresolved: number | null
  spendingDeltaKrw: string
  outflowDeltaKrw: string
}): { spendingKrw: string | null; outflowKrw: string | null } {
  const hasBank = files.some((file) => file.institution === 'hana_bank' && file.rowCount > 0)
  const reflected = added + changed
  const onlyUnresolved =
    unresolved === null
      ? added > 0 && !files.some((file) => file.institution === 'hyundai_card' && file.newCount > 0)
      : reflected > 0 && unresolved === reflected
  const unknown = onlyUnresolved && spendingDeltaKrw === '0'
  return { spendingKrw: unknown ? null : spendingDeltaKrw, outflowKrw: hasBank ? outflowDeltaKrw : null }
}
