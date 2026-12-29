// 홈의 월 선택, 근거 패널과 목록 조건. 달을 바꾸면 이전 금액을 바로 지우고, 마지막에 고른 달의 응답만 쓴다.
import { DEFAULT_CONDITIONS, type EntryConditions } from '../../domain/entry-conditions'
import type { EvidenceRef } from '../../domain/evidence'
import type { MonthData } from '../../server/monthly-analysis'
import type { LedgerActionError } from '../ledger-action'
import type { MonthResult } from '../month-actions'

export type HomeState = {
  month: string
  /** 선택한 달의 분석. 읽는 중이거나 읽지 못했으면 null이다. */
  data: MonthData | null
  status: 'ready' | 'loading' | 'failed'
  error: LedgerActionError | null
  /** 저장한 변경을 합계에 반영하는 상태. failed면 화면의 합계가 저장한 변경보다 오래됐다. */
  totals: 'ready' | 'refreshing' | 'failed'
  /** 응답을 기다리는 조회. 다른 번호의 응답은 버린다. */
  request: number | null
  /** 다녀온 달의 목록. 달마다 끝나지 않은 저장과 메모 초안을 따로 보관한다. */
  lists: Record<string, MonthData>
  /** 끝나지 않은 저장이나 쓰던 메모가 있는 달 */
  unfinished: string[]
  /** 달마다 거래처 기억을 바꾸는 중인지와 그 시작·끝을 센 수. 기억은 모든 달이 함께 써서 다른 달의 목록에 알린다. */
  memory: Record<string, { pending: boolean; revision: number }>
  conditions: EntryConditions
  /** 근거 거래만 보는 중이다. previous는 들어오기 직전의 조건이며 한 번만 기억한다. */
  scope: { ref: EvidenceRef; previous: EntryConditions } | null
  /** 우측 패널에 연 항목 */
  panel: EvidenceRef | null
}

export type HomeAction =
  /** keep: 같은 달의 합계만 다시 읽는다. 읽는 동안 화면을 비우지 않는다. */
  | { type: 'requested'; month: string; request: number; keep: boolean }
  | { type: 'received'; request: number; result: MonthResult }
  /** 서버가 화면을 새로 만들었다. */
  | { type: 'served'; data: MonthData }
  /** 목록이 저장한 변경까지 들어간 자료를 다시 읽었다. */
  | { type: 'refreshed'; data: MonthData }
  | { type: 'totals'; month: string; status: 'refreshing' | 'failed' }
  | { type: 'unfinished'; month: string; unfinished: boolean }
  /** 이 달에서 기억 저장이나 해제를 시작했거나 그 결과를 알았다. */
  | { type: 'memory'; month: string; pending: boolean }
  | { type: 'narrowed'; conditions: EntryConditions }
  | { type: 'opened'; ref: EvidenceRef }
  | { type: 'closed' }
  | { type: 'scoped'; ref: EvidenceRef }
  | { type: 'unscoped' }
  | { type: 'reviewed' }

export const initHome = (data: MonthData): HomeState => ({
  month: data.month,
  data,
  status: 'ready',
  error: null,
  totals: 'ready',
  request: null,
  lists: { [data.month]: data },
  unfinished: [],
  memory: {},
  conditions: DEFAULT_CONDITIONS,
  scope: null,
  panel: null,
})

/** 선택한 달의 최신 자료를 보인다. 먼저 보낸 조회의 응답은 더 오래됐을 수 있어 버린다. */
const show = (state: HomeState, data: MonthData): HomeState => ({ ...state, data, status: 'ready', error: null, totals: 'ready', request: null })
const remember = (state: HomeState, data: MonthData): HomeState => ({ ...state, lists: { ...state.lists, [data.month]: data } })

export function homeReducer(state: HomeState, action: HomeAction): HomeState {
  switch (action.type) {
    case 'requested': {
      const { month, request } = action
      if (action.keep && month === state.month && state.data) return { ...state, request, totals: 'refreshing' }
      const { conditions, scope } = leave(state)
      return { ...state, month, request, data: null, status: 'loading', error: null, totals: 'ready', panel: null, conditions, scope }
    }
    case 'received': {
      const { result } = action
      if (action.request !== state.request) return state
      if (result.ok) return show(remember(state, result), result)
      if (state.data) return { ...state, request: null, totals: 'failed' }
      return { ...state, request: null, status: 'failed', error: result.error }
    }
    case 'served':
      return action.data.month === state.month ? show(remember(state, action.data), action.data) : state
    case 'refreshed':
      return action.data.month === state.month ? show(state, action.data) : state
    case 'totals':
      return action.month === state.month && state.data ? { ...state, totals: action.status } : state
    case 'unfinished': {
      const others = state.unfinished.filter((month) => month !== action.month)
      return { ...state, unfinished: action.unfinished ? [...others, action.month] : others }
    }
    case 'memory': {
      const { month, pending } = action
      const { pending: before, revision } = state.memory[month] ?? { pending: false, revision: 0 }
      return before === pending ? state : { ...state, memory: { ...state.memory, [month]: { pending, revision: revision + 1 } } }
    }
    case 'narrowed':
      return { ...state, conditions: action.conditions }
    case 'opened':
      return { ...state, panel: action.ref }
    case 'closed':
      return { ...state, panel: null }
    case 'scoped':
      return { ...state, panel: null, conditions: { ...DEFAULT_CONDITIONS }, scope: { ref: action.ref, previous: state.scope?.previous ?? state.conditions } }
    case 'unscoped':
      return state.scope ? { ...state, ...leave(state) } : state
    case 'reviewed':
      return { ...state, panel: null, scope: null, conditions: { ...DEFAULT_CONDITIONS, filter: 'review' } }
  }
}

/** 다른 달에서 바꾼 기억. revision이 늘었으면 그 전에 읽은 기억은 오래됐을 수 있다. */
export function otherMemory({ memory }: HomeState, month: string): { pending: boolean; revision: number } {
  const others = Object.entries(memory).flatMap(([key, value]) => (key === month ? [] : [value]))
  return { pending: others.some(({ pending }) => pending), revision: others.reduce((sum, { revision }) => sum + revision, 0) }
}

/** 근거 목록에서 나와 기억한 조건으로 돌아간다. */
function leave({ conditions, scope }: HomeState): Pick<HomeState, 'conditions' | 'scope'> {
  return { conditions: scope ? { ...scope.previous } : conditions, scope: null }
}

/** 한 번에 하나만 보내고, 그사이 들어온 요청은 마지막 것만 이어서 보낸다. */
export function latestOnly<Args extends unknown[]>(send: (...args: Args) => Promise<void>): (...args: Args) => Promise<void> {
  let busy = false
  const waiting: Args[] = []
  return async (...args) => {
    waiting.splice(0, waiting.length, args)
    if (busy) return
    busy = true
    try {
      for (let next = waiting.pop(); next; next = waiting.pop()) await send(...next)
    } finally {
      busy = false
    }
  }
}
