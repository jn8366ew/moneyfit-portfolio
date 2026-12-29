// 저장 요청의 규칙. 사용자가 확인한 비교를 그대로 한 번만 보낸다. 재확인이 필요하거나 결과를 모르면 스스로 다시 보내지 않는다.
import type { FindSavedResult, SaveRequest, SaveResult } from '../import-actions'
import { type ImportAction, type ImportState, saveLocked } from './import-state'

export type SaveBlocker = 'not_compared' | 'file_error' | 'confirm_restore'

/** 화면이 갱신되기 전의 두 번째 클릭을 막는다. */
type Lock = { current: boolean }

export function saveBlocker({ comparison, restoreConfirmed }: Pick<ImportState, 'comparison' | 'restoreConfirmed'>): SaveBlocker | null {
  if (comparison?.status !== 'done') return 'not_compared'
  if (comparison.result.files.some((file) => file.error !== null || file.errorRows > 0)) return 'file_error'
  return comparison.result.restore.required && !restoreConfirmed ? 'confirm_restore' : null
}

export async function runSave(
  state: ImportState,
  { save, dispatch, lock }: { save: (request: SaveRequest) => Promise<SaveResult>; dispatch: (action: ImportAction) => void; lock: Lock },
): Promise<void> {
  const { comparison } = state
  if (lock.current || saveLocked(state) || saveBlocker(state) || comparison?.status !== 'done') return
  lock.current = true
  try {
    const { job, result } = comparison
    dispatch({ type: 'saveStarted' })
    const outcome = await save({
      job,
      generation: result.generation,
      comparison: result.comparison,
      confirmUnrestored: result.restore.required,
    }).catch((): SaveResult => ({ ok: false, error: 'unavailable' }))
    dispatch({ type: 'saveSettled', jobId: job.jobId, outcome })
  } finally {
    lock.current = false
  }
}

/** 응답을 잃은 저장이 처리됐는지 확인한다. 저장을 다시 보내지 않는다. */
export async function runSaveCheck(
  state: ImportState,
  { find, dispatch, lock }: { find: (jobId: string) => Promise<FindSavedResult>; dispatch: (action: ImportAction) => void; lock: Lock },
): Promise<void> {
  if (lock.current || state.save?.status !== 'uncertain' || !state.comparison) return
  lock.current = true
  try {
    const { jobId } = state.comparison.job
    dispatch({ type: 'saveCheckStarted' })
    const outcome = await find(jobId).catch((): FindSavedResult => ({ ok: false, error: 'unavailable' }))
    dispatch({ type: 'saveCheckSettled', jobId, outcome })
  } finally {
    lock.current = false
  }
}
