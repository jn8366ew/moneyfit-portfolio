// 취소 확인창의 상태 규칙. 영향을 본 뒤에만 취소를 보내고, 영향이 달라지면 최신 내용으로 다시 확인받는다.
// 결과를 모르면 취소를 다시 보내지 않고 영향을 새로 불러와 이미 취소됐는지부터 확인한다.
import type { CancelEffect } from '../../domain/import-cancel'
import type { CancelActionResult, CancelPreviewResult, CancelRequest } from '../history-actions'
import type { LedgerActionError } from '../ledger-action'

/** 취소할 파일이나 작업. name은 확인창에 보일 이름이다. */
export type CancelSubject = { target: CancelRequest['target']; name: string }

export type CancelDialogState = CancelSubject & { token: number } & (
    | { status: 'loading' }
    | { status: 'load_failed'; error: LedgerActionError }
    /** changed: 확정하려던 사이 영향이 달라져 최신 영향으로 바꿨다. */
    | { status: 'ready'; effect: CancelEffect; changed: boolean }
    | { status: 'cancelling'; effect: CancelEffect }
    | { status: 'failed'; effect: CancelEffect; error: LedgerActionError }
    | { status: 'uncertain'; effect: CancelEffect }
  )

export type CancelState = {
  dialog: CancelDialogState | null
  /** 마지막으로 끝난 취소 */
  done: { status: 'cancelled' | 'already_cancelled'; name: string } | null
}

export type CancelAction =
  | { type: 'opened'; token: number; subject: CancelSubject }
  | { type: 'loaded'; token: number; outcome: CancelPreviewResult }
  | { type: 'started'; token: number }
  | { type: 'settled'; token: number; outcome: CancelActionResult }
  | { type: 'closed' }

export const idleCancel: CancelState = { dialog: null, done: null }

export function cancelReducer(state: CancelState, action: CancelAction): CancelState {
  const { dialog } = state
  if (action.type === 'opened') {
    if (dialog?.status === 'cancelling') return state
    const { target, name } = action.subject
    return { dialog: { target, name, token: action.token, status: 'loading' }, done: null }
  }
  if (action.type === 'closed') return dialog?.status === 'cancelling' ? state : { ...state, dialog: null }
  // 닫았거나 다른 대상을 연 뒤 도착한 응답은 버린다.
  if (!dialog || dialog.token !== action.token) return state
  const base = { target: dialog.target, name: dialog.name, token: dialog.token }
  switch (action.type) {
    case 'loaded': {
      if (dialog.status !== 'loading') return state
      const { outcome } = action
      if (!outcome.ok) return { ...state, dialog: { ...base, status: 'load_failed', error: outcome.error } }
      if (outcome.effect.fileCount === 0) return { dialog: null, done: { status: 'already_cancelled', name: base.name } }
      return { ...state, dialog: { ...base, status: 'ready', effect: outcome.effect, changed: false } }
    }
    case 'started':
      return dialog.status === 'ready' || dialog.status === 'failed'
        ? { ...state, dialog: { ...base, status: 'cancelling', effect: dialog.effect } }
        : state
    case 'settled': {
      if (dialog.status !== 'cancelling') return state
      const { outcome } = action
      if (!outcome.ok) {
        return {
          ...state,
          dialog:
            outcome.error === 'unavailable'
              ? { ...base, status: 'uncertain', effect: dialog.effect }
              : { ...base, status: 'failed', effect: dialog.effect, error: outcome.error },
        }
      }
      if (outcome.status === 'needs_review') return { ...state, dialog: { ...base, status: 'ready', effect: outcome.effect, changed: true } }
      return { dialog: null, done: { status: outcome.status, name: base.name } }
    }
  }
}

export async function openCancel(
  subject: CancelSubject,
  { preview, dispatch, newToken }: {
    preview: (target: CancelSubject['target']) => Promise<CancelPreviewResult>
    dispatch: (action: CancelAction) => void
    newToken: () => number
  },
): Promise<void> {
  const token = newToken()
  dispatch({ type: 'opened', token, subject })
  const outcome = await preview(subject.target).catch((): CancelPreviewResult => ({ ok: false, error: 'unavailable' }))
  dispatch({ type: 'loaded', token, outcome })
}

export async function runCancel(
  { dialog }: CancelState,
  { cancel, dispatch, lock }: {
    cancel: (request: CancelRequest) => Promise<CancelActionResult>
    dispatch: (action: CancelAction) => void
    /** 화면이 갱신되기 전의 두 번째 클릭을 막는다. */
    lock: { current: boolean }
  },
): Promise<void> {
  if (lock.current || (dialog?.status !== 'ready' && dialog?.status !== 'failed')) return
  lock.current = true
  try {
    const { token, target, effect } = dialog
    dispatch({ type: 'started', token })
    const outcome = await cancel({ target, generation: effect.generation, comparison: effect.comparison }).catch(
      (): CancelActionResult => ({ ok: false, error: 'unavailable' }),
    )
    dispatch({ type: 'settled', token, outcome })
  } finally {
    lock.current = false
  }
}
