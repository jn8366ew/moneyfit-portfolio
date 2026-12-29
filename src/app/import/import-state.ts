// 가져오기 화면의 상태 규칙. 파일·금융수단·조회 기간·전체 내역 확인이 바뀌면 이전 판정을 버리고,
// 늦게 온 응답은 지금 확인 중인 작업의 것일 때만 받는다. 저장 중이거나 결과를 모르는 동안에는 입력을 바꾸지 않는다.
// 화면(import-preview.tsx)은 이 규칙과 save-state.ts만 쓴다.
import { type ImportBatchFailure, toImportBatch } from '../../domain/import-batch'
import type { LedgerComparison } from '../../domain/import-comparison'
import { type ImportBatch, MAX_JOB_ROWS } from '../../domain/import-job'
import type { SavedImport } from '../../domain/import-result'
import { type RowChange, compareJudgements } from '../../domain/import-review'
import type { ImportInstrument } from '../../server/import-setup'
import type { CompareResult, FindSavedResult, ImportActionError, SaveResult } from '../import-actions'
import type { LoadedFile } from './load-files'
import { type PeriodInput, toPeriod } from './statement-view'

export type ImportJob = { jobId: string; batches: ImportBatch[] }

/** 한 번의 대조. batchFiles는 배치 ID와 화면 파일의 대응이다. */
export type Comparison = { job: ImportJob; batchFiles: Record<string, string> } & (
  | { status: 'checking' }
  | { status: 'done'; result: LedgerComparison }
  | { status: 'failed'; error: ImportActionError }
)

/** 비교한 작업의 저장 상태 */
export type SaveState =
  /** retry는 결과를 몰랐다가 다시 보낸 요청이다. 앞 요청이 늦게 처리될 수 있어 실패를 단정하지 않는다. */
  | { status: 'saving'; retry: boolean }
  | { status: 'saved'; saved: SavedImport }
  /** 저장됐지만 저장 당시 결과를 읽을 수 없다. */
  | { status: 'unreadable' }
  | { status: 'failed'; error: ImportActionError }
  /** 저장됐는지 모른다. error는 확인하려다 받은 오류다. */
  | { status: 'uncertain'; error: ImportActionError | null }
  | { status: 'checking' }
  /** 확인해 보니 저장되지 않았다. */
  | { status: 'not_saved' }

/** 저장하지 않고 다시 확인받는 이유. 다시 저장을 누르면 지운다. */
export type SaveReview = { reason: 'changed'; changes: RowChange[] } | { reason: 'confirm' }

export type ImportState = {
  files: LoadedFile[]
  /** 저장할 파일 선택에서 뺀 파일 ID. 정상 파일은 처음부터 선택돼 있다. */
  excluded: string[]
  instruments: ImportInstrument[]
  /** 저장한 가져오기가 없다. 이때만 전체 내역 확인을 받는다. */
  firstImport: boolean
  fullRange: boolean
  comparison: Comparison | null
  /** 되찾을지 모호한 거래를 새 거래로 저장하겠다는 확인. 지금 비교에만 효력이 있다. */
  restoreConfirmed: boolean
  review: SaveReview | null
  save: SaveState | null
}

export type ImportAction =
  | { type: 'filesAdded'; files: LoadedFile[] }
  | { type: 'fileRemoved'; id: string }
  | { type: 'periodChanged'; id: string; period: PeriodInput }
  | { type: 'instrumentsLoaded'; instruments: ImportInstrument[] }
  | { type: 'fullRangeChanged'; confirmed: boolean }
  | { type: 'compareStarted'; job: ImportJob; batchFiles: Record<string, string> }
  | { type: 'compareSettled'; jobId: string; outcome: CompareResult }
  | { type: 'selectionChanged'; id: string; selected: boolean }
  | { type: 'restoreConfirmed'; confirmed: boolean }
  | { type: 'saveStarted' }
  | { type: 'saveSettled'; jobId: string; outcome: SaveResult }
  | { type: 'saveCheckStarted' }
  | { type: 'saveCheckSettled'; jobId: string; outcome: FindSavedResult }
  /** 저장을 마치고 다른 파일을 가져온다. */
  | { type: 'restarted' }

/** 이전 판정과 그 판정에 딸린 확인·저장 상태를 버린다. */
const UNJUDGED = { comparison: null, restoreConfirmed: false, review: null, save: null } as const

export function initialImportState(setup: Pick<ImportState, 'instruments' | 'firstImport'>): ImportState {
  return { ...setup, files: [], excluded: [], fullRange: false, ...UNJUDGED }
}

/** 저장 중이거나, 결과를 모르거나, 이미 저장한 작업이면 입력을 바꾸거나 다시 비교하지 않는다. */
export const saveLocked = ({ save }: Pick<ImportState, 'save'>) => save !== null && save.status !== 'failed' && save.status !== 'not_saved'

const JOB_ACTIONS: readonly ImportAction['type'][] = ['saveSettled', 'saveCheckStarted', 'saveCheckSettled', 'restarted']
/** 이 오류로는 앞서 보낸 요청이 저장됐는지 알 수 없다. */
const INCONCLUSIVE: readonly ImportActionError[] = ['signed_out', 'not_approved', 'unavailable', 'query_canceled']

function settleSave(state: ImportState, outcome: SaveResult): ImportState {
  const { comparison, save } = state
  if (save?.status !== 'saving' || comparison?.status !== 'done') return state
  if (!outcome.ok) {
    const { error } = outcome
    if (save.retry && INCONCLUSIVE.includes(error)) return { ...state, save: { status: 'uncertain', error } }
    return { ...state, save: error === 'unavailable' ? { status: 'uncertain', error: null } : { status: 'failed', error } }
  }
  switch (outcome.status) {
    case 'saved':
      return { ...state, review: null, save: { status: 'saved', saved: outcome.saved } }
    case 'unreadable':
      return { ...state, review: null, save: { status: 'unreadable' } }
    case 'needs_review':
    case 'needs_confirmation':
      // 작업과 입력은 그대로 두고 판정만 최신으로 바꾼다. 앞선 확인은 새 비교값에 쓰지 않는다.
      return {
        ...state,
        comparison: { ...comparison, result: outcome.comparison },
        restoreConfirmed: false,
        save: null,
        review:
          outcome.status === 'needs_review'
            ? { reason: 'changed', changes: compareJudgements(comparison.result, outcome.comparison) }
            : { reason: 'confirm' },
      }
  }
}

function settleCheck(state: ImportState, outcome: FindSavedResult): ImportState {
  if (state.save?.status !== 'checking') return state
  if (!outcome.ok) return { ...state, save: { status: 'uncertain', error: outcome.error } }
  return { ...state, save: outcome.status === 'saved' ? { status: 'saved', saved: outcome.saved } : { status: outcome.status } }
}

export function importReducer(state: ImportState, action: ImportAction): ImportState {
  if (saveLocked(state) && !JOB_ACTIONS.includes(action.type)) return state
  switch (action.type) {
    case 'filesAdded':
      return { ...state, files: [...state.files, ...action.files], ...UNJUDGED }
    case 'fileRemoved': {
      const files = state.files.filter((file) => file.id !== action.id)
      // 확인은 고른 파일에 대한 것이다. 파일이 모두 빠지면 다음 파일에서 다시 받는다.
      return {
        ...state,
        files,
        excluded: state.excluded.filter((id) => id !== action.id),
        fullRange: files.length > 0 && state.fullRange,
        ...UNJUDGED,
      }
    }
    case 'selectionChanged': {
      const others = state.excluded.filter((id) => id !== action.id)
      return { ...state, excluded: action.selected ? others : [...others, action.id], ...UNJUDGED }
    }
    case 'periodChanged':
      return {
        ...state,
        files: state.files.map((file) => (file.id === action.id ? { ...file, period: action.period } : file)),
        ...UNJUDGED,
      }
    case 'instrumentsLoaded':
      return { ...state, instruments: action.instruments, ...UNJUDGED }
    case 'fullRangeChanged':
      return { ...state, fullRange: action.confirmed, ...UNJUDGED }
    case 'restoreConfirmed':
      return { ...state, restoreConfirmed: action.confirmed }
    case 'saveStarted':
      if (state.comparison?.status !== 'done') return state
      // 재확인 안내는 앞선 요청의 것이다. 다시 보내면 결과를 모를 수 있어 저장하지 않았다는 안내를 남기지 않는다.
      return { ...state, review: null, save: { status: 'saving', retry: state.save?.status === 'not_saved' } }
    case 'saveSettled':
      return state.comparison?.job.jobId === action.jobId ? settleSave(state, action.outcome) : state
    case 'saveCheckStarted':
      return state.save?.status === 'uncertain' ? { ...state, save: { status: 'checking' } } : state
    case 'saveCheckSettled':
      return state.comparison?.job.jobId === action.jobId ? settleCheck(state, action.outcome) : state
    case 'restarted':
      if (state.save?.status !== 'saved' && state.save?.status !== 'unreadable') return state
      return initialImportState({ instruments: state.instruments, firstImport: false })
    case 'compareStarted':
      return { ...state, ...UNJUDGED, comparison: { status: 'checking', job: action.job, batchFiles: action.batchFiles } }
    case 'compareSettled': {
      const current = state.comparison
      if (current?.status !== 'checking' || current.job.jobId !== action.jobId) return state
      const { job, batchFiles } = current
      return {
        ...state,
        comparison: action.outcome.ok
          ? { status: 'done', job, batchFiles, result: action.outcome.comparison }
          : { status: 'failed', job, batchFiles, error: action.outcome.error },
      }
    }
  }
}

export type FilePlan =
  | { fileId: string; state: 'ready'; batch: ImportBatch }
  | { fileId: string; state: 'blocked'; reason: ImportBatchFailure | 'unreadable' | 'duplicate_institution' | 'not_selected' }

/** 요청할 때 새 ID로 바꾸기 전의 자리 표시 */
const NO_ID = '00000000-0000-4000-8000-000000000000'

/** 파일마다 따로 판단한다. 전체 내역 확인은 작업 전체의 조건이라 compareBlocker가 본다. */
export function planFiles({ files, instruments, excluded = [] }: Pick<ImportState, 'files' | 'instruments'> & Partial<Pick<ImportState, 'excluded'>>): FilePlan[] {
  const plans = files.map(({ id: fileId, result, period }): FilePlan => {
    if (!result.ok) return { fileId, state: 'blocked', reason: 'unreadable' }
    const { statement } = result
    if (statement.issues.length > 0) return { fileId, state: 'blocked', reason: 'invalid' }
    const converted = toImportBatch({ statement, batchId: NO_ID, instruments, period: toPeriod(period), fullRange: true })
    if (!converted.ok) return { fileId, state: 'blocked', reason: converted.reason }
    return excluded.includes(fileId) ? { fileId, state: 'blocked', reason: 'not_selected' } : { fileId, state: 'ready', batch: converted.batch }
  })
  // 비교할 수 있는 파일끼리만 중복을 본다. 기관마다 수단이 하나일 때만 변환되므로 수단이 같으면 같은 기관이다.
  const used = plans.flatMap((plan) => (plan.state === 'ready' ? [plan.batch.instrumentId] : []))
  return plans.map((plan): FilePlan =>
    plan.state === 'ready' && used.filter((id) => id === plan.batch.instrumentId).length > 1
      ? { fileId: plan.fileId, state: 'blocked', reason: 'duplicate_institution' }
      : plan,
  )
}

export const plannedRows = (plans: readonly FilePlan[]) =>
  plans.reduce((total, plan) => total + (plan.state === 'ready' ? plan.batch.rows.length : 0), 0)

export type CompareBlocker = 'no_file' | 'confirm_full_range' | 'too_large'

export function compareBlocker(state: Pick<ImportState, 'firstImport' | 'fullRange'>, plans: readonly FilePlan[]): CompareBlocker | null {
  if (!plans.some((plan) => plan.state === 'ready')) return 'no_file'
  if (plannedRows(plans) > MAX_JOB_ROWS) return 'too_large'
  if (state.firstImport && !state.fullRange) return 'confirm_full_range'
  return null
}

type CompareDeps = {
  compare: (job: ImportJob) => Promise<CompareResult>
  dispatch: (action: ImportAction) => void
  newId: () => string
}

/** 정상 파일만 묶어 한 번 대조한다. 실패 뒤 입력이 그대로면 같은 작업을 다시 보낸다. */
export async function runCompare(state: ImportState, { compare, dispatch, newId }: CompareDeps): Promise<void> {
  const plans = planFiles(state)
  if (state.comparison?.status === 'checking' || saveLocked(state) || compareBlocker(state, plans)) return
  let job: ImportJob
  let batchFiles: Record<string, string>
  if (state.comparison?.status === 'failed') {
    ;({ job, batchFiles } = state.comparison)
  } else {
    batchFiles = {}
    job = { jobId: newId(), batches: [] }
    for (const plan of plans) {
      if (plan.state !== 'ready') continue
      const batchId = newId()
      batchFiles[batchId] = plan.fileId
      job.batches.push({ ...plan.batch, batchId })
    }
  }
  dispatch({ type: 'compareStarted', job, batchFiles })
  const outcome = await compare(job).catch((): CompareResult => ({ ok: false, error: 'unavailable' }))
  dispatch({ type: 'compareSettled', jobId: job.jobId, outcome })
}
