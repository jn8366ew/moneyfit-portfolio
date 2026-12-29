// 초기화 확인창의 상태 규칙. 화면에서 본 대상만 지우게 하고, 대상이 달라지면 문구를 다시 입력받는다.
// 결과를 모르면 초기화를 다시 보내지 않고 보낸 요청의 완료 기록부터 확인한다.
import { type ResetPreviews, type ResetScope, canReset, resetOutcome } from '../../domain/ledger-reset'
import type { LedgerActionError } from '../ledger-action'
import type { ResetActionResult, ResetPreviewsResult } from '../reset-actions'
import type { ResetSendRequest } from '../reset-signal'

/** changed: 대상이 달라졌다. not_done: 조회해 보니 아직 지우지 않았다. unknown: 세대는 바뀌었는데 보낸 요청의 기록이 없다. */
export type ResetNotice = 'changed' | 'not_done' | 'unknown'

export type ResetDialogState = { scope: ResetScope; token: number; phrase: string } & (
  | { status: 'ready'; notice: ResetNotice | null }
  | { status: 'resetting'; requestId: string }
  | { status: 'failed'; error: LedgerActionError }
  | { status: 'uncertain'; checkFailed: boolean }
  | { status: 'checking' }
)

export type ResetState = {
  previews: ResetPreviews
  dialog: ResetDialogState | null
  /** 보냈지만 결과를 모르는 초기화. 창을 닫아도 남아 다음에 열 때 결과부터 확인한다. */
  sent: { requestId: string; generation: number } | null
  /** 화면의 건수와 비교값이 옛 내용일 수 있는 이유. 최신 내용을 불러오기 전에는 실행하지 않는다. */
  stale: LedgerActionError | null
  /** 끝난 초기화. response는 응답으로, check는 조회로 확인했다. */
  done: 'response' | 'check' | null
}

export type ResetAction =
  | { type: 'opened'; scope: ResetScope; token: number }
  | { type: 'typed'; phrase: string }
  | { type: 'started'; token: number; requestId: string }
  | { type: 'settled'; token: number; outcome: ResetActionResult }
  | { type: 'checking'; token: number }
  | { type: 'checked'; token: number; outcome: ResetPreviewsResult }
  | { type: 'closed' }

export const initReset = (previews: ResetPreviews): ResetState => ({ previews, dialog: null, sent: null, stale: null, done: null })

export function resetReducer(state: ResetState, action: ResetAction): ResetState {
  const { dialog, previews, sent, stale } = state
  if (state.done || (dialog?.status === 'resetting' && action.type !== 'settled')) return state
  if (action.type === 'opened') {
    const base = { scope: action.scope, token: action.token, phrase: '' }
    if (sent) return { ...state, dialog: { ...base, status: 'uncertain', checkFailed: false } }
    return { ...state, dialog: stale ? { ...base, status: 'failed', error: stale } : { ...base, status: 'ready', notice: null } }
  }
  if (!dialog) return state
  if (action.type === 'closed') return { ...state, dialog: null }
  if (action.type === 'typed') return dialog.status === 'ready' ? { ...state, dialog: { ...dialog, phrase: action.phrase } } : state
  // 닫았거나 다시 연 뒤 도착한 응답은 버린다.
  if (dialog.token !== action.token) return state
  const base = { scope: dialog.scope, token: dialog.token, phrase: '' }
  switch (action.type) {
    case 'started':
      return dialog.status === 'ready' && canReset(dialog.phrase) ? { ...state, dialog: { ...base, phrase: dialog.phrase, status: 'resetting', requestId: action.requestId } } : state
    case 'settled': {
      if (dialog.status !== 'resetting') return state
      const { outcome } = action
      if (!outcome.ok) {
        return outcome.error === 'unavailable'
          ? { ...state, sent: { requestId: dialog.requestId, generation: previews[dialog.scope].generation }, dialog: { ...base, status: 'uncertain', checkFailed: false } }
          : { ...state, stale: outcome.error, dialog: { ...base, status: 'failed', error: outcome.error } }
      }
      if (outcome.status === 'reset') return { ...state, dialog: null, done: 'response' }
      return { ...state, previews: outcome.previews, dialog: { ...base, status: 'ready', notice: 'changed' } }
    }
    case 'checking':
      return dialog.status === 'uncertain' || dialog.status === 'failed' ? { ...state, dialog: { ...base, status: 'checking' } } : state
    case 'checked': {
      if (dialog.status !== 'checking') return state
      const { outcome } = action
      if (!outcome.ok) {
        if (sent) return { ...state, dialog: { ...base, status: 'uncertain', checkFailed: true } }
        return { ...state, stale: outcome.error, dialog: { ...base, status: 'failed', error: outcome.error } }
      }
      const fresh = { ...state, previews: outcome.previews, stale: null, sent: null }
      if (!sent) return { ...fresh, dialog: { ...base, status: 'ready', notice: 'changed' } }
      const result = resetOutcome(sent.generation, outcome.previews.entries.generation, outcome.completed)
      if (result === 'done') return { ...fresh, dialog: null, done: 'check' }
      return { ...fresh, dialog: { ...base, status: 'ready', notice: result } }
    }
  }
}

export type SendReset = (request: ResetSendRequest) => Promise<ResetActionResult>

export async function runReset(
  { dialog, previews }: ResetState,
  { reset, dispatch, lock, newId }: {
    reset: SendReset
    dispatch: (action: ResetAction) => void
    /** 화면이 갱신되기 전의 두 번째 클릭을 막는다. */
    lock: { current: boolean }
    newId: () => string
  },
): Promise<void> {
  if (lock.current || dialog?.status !== 'ready' || !canReset(dialog.phrase)) return
  lock.current = true
  try {
    const { scope, token, phrase } = dialog
    const { generation, comparison } = previews[scope]
    const requestId = newId()
    dispatch({ type: 'started', token, requestId })
    const outcome = await reset({ scope, generation, confirmation: phrase, comparison, requestId }).catch((): ResetActionResult => ({ ok: false, error: 'unavailable' }))
    dispatch({ type: 'settled', token, outcome })
  } finally {
    lock.current = false
  }
}

/** 최신 건수를 불러온다. 초기화를 보내지 않는다. */
export async function checkReset(
  { dialog, sent }: ResetState,
  { load, dispatch }: { load: (sentId?: string) => Promise<ResetPreviewsResult>; dispatch: (action: ResetAction) => void },
): Promise<void> {
  if (dialog?.status !== 'uncertain' && dialog?.status !== 'failed') return
  const { token } = dialog
  dispatch({ type: 'checking', token })
  const outcome = await load(sent?.requestId).catch((): ResetPreviewsResult => ({ ok: false, error: 'unavailable' }))
  dispatch({ type: 'checked', token, outcome })
}
