// 거래 정리의 저장 규칙. 저장에 성공한 뒤에만 목록에 반영하고, 실패하면 행과 입력값을 남긴다.
// 응답을 잃으면 다시 저장하지 않고 대상 거래를 새로 조회해 반영됐는지부터 확인한다.
import { type EntryConditions, matchesConditions, sortEntries } from '../../domain/entry-conditions'
import { type CategoryGroup, type EntryChange, type EntryView, applyChange, hasChange, isUnresolvedOutflow } from '../../domain/entry-list'
import { type MemoryChange, type RuleView, isRemembered } from '../../domain/merchant-memory'
import type { ForgetRuleRequest, ReloadResult, SaveEntryRequest, SaveEntryResult } from '../entry-actions'
import type { LedgerActionError, LedgerActionFailure } from '../ledger-action'

export type EntrySave = {
  ids: string[]
  change: EntryChange
  /** 카테고리와 함께 소비로 바뀔 거래. 저장을 시작할 때 용도 미확인이던 은행 출금이다. 응답을 잃으면 유형도 확인한다. */
  converts?: string[]
  /**
   * failed: 저장되지 않았다. uncertain: 저장됐는지 모른다. checking: 다시 조회하는 중이다.
   * not_saved: 다시 조회해 저장되지 않은 것을 확인했다. error가 changed이면 값은 같지만 함께 바뀔 유형이나 기억이 예상과 달라 저장됐는지 단정할 수 없다. editing: 저장되지 않은 일괄 분류의 값을 다시 고르는 중이다.
   */
  status: 'saving' | 'failed' | 'uncertain' | 'checking' | 'not_saved' | 'editing'
  error: LedgerActionError | null
}

export type BulkChange = MemoryChange
/** 일괄 분류에서 고른 항목과 값. 값을 아직 고르지 않았으면 change가 null이다. remember는 적용할 때 함께 기억하겠다는 선택이다. */
export type BulkDraft = { field: BulkChange['field']; change: BulkChange | null; remember?: true }

export type EntriesState = {
  generation: number
  entries: EntryView[]
  /** 끝나지 않은 저장. 키는 saveKey 또는 BULK다. */
  saves: Record<string, EntrySave>
  /** 쓰고 있는 메모. 키는 거래 ID다. */
  drafts: Record<string, string>
  /** 적용하기 전의 일괄 분류 값. 다른 달에 다녀와도 남도록 목록 상태와 함께 둔다. */
  bulkDraft: BulkDraft | null
  /** 지금 거래처 기억 */
  rules: RuleView[]
  /** 기억과 함께 저장했거나 해제가 거절된 뒤 기억을 아직 다시 읽지 못했다. rules가 실제와 다를 수 있다. */
  rulesStale: boolean
}

export const PAGE_SIZE = 100
/** 일괄 저장의 키. 한 번에 하나만 둔다. */
export const BULK = 'bulk'
export const saveKey = (entryId: string, field: EntryChange['field']) => `${entryId}:${field}`

export type EntriesAction =
  | { type: 'started'; key: string; ids: string[]; change: EntryChange }
  | { type: 'settled'; key: string; result: SaveEntryResult }
  | { type: 'checking'; key: string }
  | { type: 'checked'; key: string; result: ReloadResult }
  | { type: 'loaded'; generation: number; entries: EntryView[]; rules: RuleView[] }
  /** 기억을 해제했다. */
  | { type: 'forgot'; id: string }
  /** 해제하려던 기억이 이미 바뀌었다. 다시 읽을 때까지 기억을 믿지 않는다. */
  | { type: 'doubted' }
  | { type: 'drafted'; id: string; note: string | null }
  /** 실패한 저장의 입력을 버린다. */
  | { type: 'dismissed'; key: string }
  /** 일괄 분류의 항목이나 값을 고른다. 저장되지 않은 일괄 분류가 있으면 고른 거래는 그대로 둔다. */
  | { type: 'revised'; draft: BulkDraft | null }

export const initEntries = ({ generation, entries, rules }: Pick<EntriesState, 'generation' | 'entries' | 'rules'>): EntriesState => ({
  generation,
  entries,
  saves: {},
  drafts: {},
  bulkDraft: null,
  rules,
  rulesStale: false,
})

/** 저장되지 않은 것이 확실하다. 고치거나 되돌릴 수 있다. */
export const isOpen = ({ status }: EntrySave) => status === 'failed' || status === 'not_saved' || status === 'editing'

/** 저장 중이거나 저장 여부를 모르는 거래. 끝날 때까지 바꾸지 못한다. */
export const isLocked = (state: EntriesState, id: string) => Object.values(state.saves).some((save) => !isOpen(save) && save.ids.includes(id))

/** 끝나지 않은 저장이나 쓰던 메모가 있는 거래. 필터에 맞지 않아도 목록에 남긴다. */
export const pinnedIds = (state: EntriesState) => new Set([...Object.values(state.saves).flatMap((save) => save.ids), ...Object.keys(state.drafts)])

/** 일괄 저장이 진행 중이거나 저장 여부를 모른다. 끝날 때까지 다른 일괄 저장을 시작하지 않는다. */
export const isBulkPending = ({ saves }: EntriesState) => saves[BULK] !== undefined && !isOpen(saves[BULK])

export type ListView = EntryConditions & {
  categories: readonly CategoryGroup[]
  /** 근거 거래만 볼 때의 거래 ID */
  within?: ReadonlySet<string>
  limit: number
}

/**
 * 조건에 맞는 거래 중 앞의 limit건을 보인다. 저장이 끝나지 않은 거래는 조건이나 순서와 관계없이 보인다.
 * 근거 거래만 볼 때 근거 밖의 거래는 저장이 끝나지 않았어도 보이지 않는다.
 * more는 더 보기로 새로 나올 건수, nextLimit은 그때의 limit이다.
 */
export function listRows(state: EntriesState, { categories, within, limit, ...conditions }: ListView) {
  const pinned = pinnedIds(state)
  const inScope = within ? state.entries.filter(({ id }) => within.has(id)) : state.entries
  const rows = sortEntries(inScope.filter((entry) => pinned.has(entry.id) || matchesConditions(entry, conditions, categories)), conditions.sort)
  const isShown = (entry: EntryView, index: number) => index < limit || pinned.has(entry.id)
  const next = rows.flatMap((entry, index) => (isShown(entry, index) ? [] : [index])).slice(0, PAGE_SIZE)
  return { shown: rows.filter(isShown), total: rows.length, more: next.length, nextLimit: (next.at(-1) ?? limit - 1) + 1 }
}

/**
 * 보이는 거래와 일괄 분류의 대상. 저장이 끝나지 않은 일괄 분류는 그 대상을 그대로 둔다.
 * 근거 거래만 볼 때 대상에 근거 밖의 거래가 있는 일괄 분류는 여기서 이어 가거나 덮어쓰지 못한다.
 */
export function bulkSelection(state: EntriesState, view: ListView, picked: ReadonlySet<string>) {
  const { within } = view
  const isOutside = (id: string) => within !== undefined && !within.has(id)
  const rows = listRows(state, view)
  const held = state.saves[BULK] as EntrySave | undefined
  const foreign = held?.ids.some(isOutside) ?? false
  const bulk = foreign ? undefined : held
  const blocked = foreign || isBulkPending(state)
  const chosen: ReadonlySet<string> = foreign ? new Set() : bulk ? new Set(bulk.ids) : picked
  return {
    ...rows,
    bulk,
    /** 다른 거래를 고를 수 없다. */
    blocked,
    /** 보이지 않는 거래는 고른 것으로 치지 않는다. */
    selected: rows.shown.filter(({ id }) => chosen.has(id)),
    selectable: blocked ? [] : rows.shown.filter(({ id }) => !isLocked(state, id)),
    /** 근거 밖에 쓰던 메모나 끝나지 않은 저장이 있다. */
    outside: [...pinnedIds(state)].some(isOutside),
  }
}

const without = <T>(record: Record<string, T>, key: string) => Object.fromEntries(Object.entries(record).filter(([name]) => name !== key))

/** 저장이 끝났다. 목록은 이미 최신이다. */
function finish(state: EntriesState, key: string): EntriesState {
  const { ids, change } = state.saves[key]
  return { ...state, saves: without(state.saves, key), drafts: change.field === 'note' ? without(state.drafts, ids[0]) : state.drafts }
}

/** 저장된 것을 확인했다. 일괄 저장이면 대상 거래의 같은 항목에 남은 개별 실패도 지운다. 다른 항목의 실패와 메모는 둔다. */
function complete(state: EntriesState, key: string): EntriesState {
  const done = finish(state, key)
  if (key !== BULK) return done
  const { ids, change } = state.saves[key]
  const replaced = new Set(ids.map((id) => saveKey(id, change.field)))
  return { ...done, saves: Object.fromEntries(Object.entries(done.saves).filter(([name, save]) => !(replaced.has(name) && isOpen(save)))) }
}

/** 새로 조회한 목록으로 바꾼다. 사라진 거래의 입력은 버린다. */
function load(state: EntriesState, { generation, entries, rules }: Pick<EntriesState, 'generation' | 'entries' | 'rules'>): EntriesState {
  const ids = new Set(entries.map((entry) => entry.id))
  return {
    ...state,
    generation,
    entries,
    rules,
    rulesStale: false,
    saves: Object.fromEntries(Object.entries(state.saves).filter(([, save]) => save.status === 'saving' || save.ids.every((id) => ids.has(id)))),
    drafts: Object.fromEntries(Object.entries(state.drafts).filter(([id]) => ids.has(id))),
  }
}

export function entriesReducer(state: EntriesState, action: EntriesAction): EntriesState {
  switch (action.type) {
    case 'loaded':
      return load(state, action)
    case 'forgot':
      return { ...state, rules: state.rules.filter(({ id }) => id !== action.id) }
    case 'doubted':
      return { ...state, rulesStale: true }
    case 'drafted':
      return { ...state, drafts: action.note === null ? without(state.drafts, action.id) : { ...state.drafts, [action.id]: action.note } }
    case 'started': {
      const { ids, change } = action
      const converts = state.entries.filter((entry) => ids.includes(entry.id) && isUnresolvedOutflow(entry)).map(({ id }) => id)
      const saving: EntrySave = { ids, change, status: 'saving', error: null }
      return { ...state, saves: { ...state.saves, [action.key]: change.field === 'category' && change.value !== null && converts.length > 0 ? { ...saving, converts } : saving } }
    }
    case 'revised': {
      if (isBulkPending(state)) return state
      const bulk = state.saves[BULK] as EntrySave | undefined
      return { ...state, bulkDraft: action.draft, saves: bulk ? { ...state.saves, [BULK]: { ...bulk, status: 'editing', error: null } } : state.saves }
    }
  }
  const save = state.saves[action.key]
  if (!save) return state
  const update = (values: Partial<EntrySave>): EntriesState => ({ ...state, saves: { ...state.saves, [action.key]: { ...save, ...values } } })
  switch (action.type) {
    case 'settled': {
      const { result } = action
      if (!result.ok) return update({ status: result.error === 'unavailable' ? 'uncertain' : 'failed', error: result.error === 'unavailable' ? null : result.error })
      const ids = new Set(save.ids)
      const rulesStale = state.rulesStale || wantsMemory(save.change)
      return complete({ ...state, rulesStale, entries: state.entries.map((entry) => (ids.has(entry.id) ? applyChange(entry, save.change) : entry)) }, action.key)
    }
    case 'checking':
      return save.status === 'uncertain' ? update({ status: 'checking', error: null }) : state
    case 'checked': {
      const { result } = action
      if (!result.ok) return update({ status: 'uncertain', error: result.error })
      const loaded = load(state, result)
      // 대상 거래가 사라졌으면 남길 입력이 없다.
      if (!loaded.saves[action.key]) return loaded
      const outcome = checkApplied(save, result)
      if (outcome === 'applied') return complete(loaded, action.key)
      return { ...loaded, saves: { ...loaded.saves, [action.key]: { ...save, status: 'not_saved', error: outcome === 'changed' ? 'changed' : null } } }
    }
    case 'dismissed':
      return isOpen(save) ? finish(state, action.key) : state
  }
}

/**
 * entries는 서버에서 방금 읽은 목록이다.
 * 값이 같아도 사용자가 직접 정한 값이 아니면 저장되지 않은 것이다.
 * changed: 고른 값은 모두 있지만 함께 바뀔 유형이나 기억이 예상과 다르다. 저장된 뒤 다른 탭에서 바꾸거나 해제했을 수도,
 * 저장되지 않았는데 같은 값이 원래 있었을 수도 있어 어느 쪽으로도 단정하지 않는다.
 */
function checkApplied({ ids, change, converts = [] }: EntrySave, { entries, rules }: Pick<EntriesState, 'entries' | 'rules'>): 'applied' | 'changed' | 'missing' {
  const byId = new Map(entries.map((entry) => [entry.id, entry]))
  const targets = ids.flatMap((id) => byId.get(id) ?? [])
  const hasValue = (entry: EntryView) =>
    change.field === 'category'
      ? entry.categoryId === change.value && (change.value === null || entry.categorySource === 'user')
      : hasChange(entry, change.field === 'kind' ? { field: 'kind', value: change.value } : change)
  if (targets.length < ids.length || !targets.every(hasValue)) return 'missing'
  if (change.field !== 'note' && change.remember && !isRemembered(targets, change, rules)) return 'changed'
  if (change.field !== 'category' || change.value === null) return 'applied'
  return targets.some(isUnresolvedOutflow) || converts.some((id) => byId.get(id)?.kind !== 'purchase') ? 'changed' : 'applied'
}

/** 기억과 함께 저장하는 변경인지. 저장한 뒤 기억 목록도 다시 읽는다. */
export const wantsMemory = (change: EntryChange) => change.field !== 'note' && change.remember === true

/** 기억과 함께 보낸 저장이 진행 중이거나 저장 여부를 모른다. */
export const isMemoryPending = ({ saves }: EntriesState) => Object.values(saves).some((save) => !isOpen(save) && wantsMemory(save.change))

/**
 * 보이는 기억이 최신인지. ready가 아니면 기억을 저장·교체·해제하지 못한다. 값만 바꾸는 저장은 막지 않는다.
 * pending: 기억 저장이나 해제가 끝나지 않았다. checking: 다시 읽는 중이다. failed: 다시 읽지 못했다.
 */
export type MemoryStatus = 'ready' | 'pending' | 'checking' | 'failed'

export function memoryStatus(state: EntriesState, { forget, readFailed, others }: {
  forget: ForgetState | null
  /** 마지막으로 목록을 다시 읽는 데 실패했다. */
  readFailed: boolean
  /** 다른 달의 목록. pending: 끝나지 않은 기억 변경이 있다. outdated: 여기서 읽은 뒤 기억을 바꿨다. */
  others: { pending: boolean; outdated: boolean }
}): MemoryStatus {
  if (isMemoryPending(state) || isForgetPending(forget) || others.pending) return 'pending'
  if (forget?.error === 'changed') return 'failed'
  if (!state.rulesStale && !others.outdated) return 'ready'
  return readFailed ? 'failed' : 'checking'
}

/**
 * 저장하면서 DB가 유형까지 바꿀 수 있는 변경인지. 화면의 유형이 오래됐으면 결과를 짐작할 수 없으므로,
 * 은행 출금에 카테고리를 지정했으면 저장한 뒤 목록을 다시 읽는다. 앞서 유형을 확인하지 못한 거래는 분류를 해제한 뒤에도 읽는다.
 */
export function changesKind(entries: readonly EntryView[], ids: readonly string[], change: EntryChange): boolean {
  if (change.field !== 'category') return false
  return entries.some((entry) => ids.includes(entry.id) && entry.bankOutflow && (change.value !== null || entry.kindUnverified))
}

type Deps = {
  dispatch: (action: EntriesAction) => void
  /** 저장 중인 거래 ID와 BULK. 화면이 갱신되기 전의 두 번째 클릭을 막는다. */
  locks: Set<string>
}

/**
 * 저장했으면 true. 고른 거래 중 하나라도 저장 중이거나 저장 여부를 모르면 보내지 않는다.
 * 끝나지 않은 일괄 저장이 있으면 대상이 달라도 다른 일괄 저장을 보내지 않는다.
 * 최신 기억을 확인하지 못했으면 기억과 함께 저장하지 않는다.
 */
export async function runSave(
  { key, ...request }: SaveEntryRequest & { key: string },
  { save, dispatch, locks, getState }: Deps & { getState: () => EntriesState; save: (request: SaveEntryRequest) => Promise<SaveEntryResult> },
): Promise<boolean> {
  const { entryIds, change } = request
  const held = key === BULK ? [BULK, ...entryIds] : entryIds
  const state = getState()
  if (entryIds.length === 0 || held.some((id) => locks.has(id)) || entryIds.some((id) => isLocked(state, id))) return false
  if (key === BULK && isBulkPending(state)) return false
  if (wantsMemory(change) && (state.rulesStale || isMemoryPending(state))) return false
  for (const id of held) locks.add(id)
  try {
    dispatch({ type: 'started', key, ids: entryIds, change })
    const result = await save(request).catch((): SaveEntryResult => ({ ok: false, error: 'unavailable' }))
    dispatch({ type: 'settled', key, result })
    return result.ok
  } finally {
    for (const id of held) locks.delete(id)
  }
}

const reloadSafely = (reload: () => Promise<ReloadResult>) => reload().catch((): ReloadResult => ({ ok: false, error: 'unavailable' }))

/**
 * 새로 조회한 목록. 조회하는 사이에 다른 저장이 시작되거나 끝났으면 그 저장이 빠진 목록일 수 있어 다시 조회한다.
 * writes는 저장을 시작할 때와 끝날 때 하나씩 늘어난다.
 */
export async function reloadFresh<T extends { ok: boolean }>(
  reload: () => Promise<T | LedgerActionFailure>,
  writes: { readonly current: number },
): Promise<T | LedgerActionFailure> {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const before = writes.current
    const result = await reload()
    if (!result.ok || writes.current === before) return result
  }
  return { ok: false, error: 'unavailable' }
}

/**
 * 저장한 뒤 합계를 다시 읽는다. 남은 저장이 있거나 조회하는 사이에 다른 저장이 시작됐으면 null이다.
 * 그때는 마지막 저장이 끝난 뒤 다시 부른다. onStale은 읽기를 미룰 때도 불러 합계와 근거가 오래됐음을 알린다.
 */
export async function refreshTotals<T extends { ok: boolean }>({ reload, writes, locks, onStale }: {
  reload: () => Promise<T | LedgerActionFailure>
  writes: { readonly current: number }
  locks: ReadonlySet<string>
  onStale: () => void
}): Promise<T | LedgerActionFailure | null> {
  onStale()
  if (locks.size > 0) return null
  const before = writes.current
  const result = await reload().catch((): LedgerActionFailure => ({ ok: false, error: 'unavailable' }))
  return writes.current === before ? result : null
}

/** 저장 여부 확인. 저장 요청을 다시 보내지 않는다. unclear: 유형이나 기억이 예상과 달라 단정할 수 없다. gone: 대상 거래가 목록에서 사라졌다. */
export async function runCheck(
  key: string,
  { saves }: EntriesState,
  { reload, dispatch }: Deps & { reload: () => Promise<ReloadResult> },
): Promise<'saved' | 'not_saved' | 'unclear' | 'gone' | 'unknown'> {
  const save = saves[key]
  if (save?.status !== 'uncertain') return 'unknown'
  dispatch({ type: 'checking', key })
  const result = await reloadSafely(reload)
  dispatch({ type: 'checked', key, result })
  if (!result.ok) return 'unknown'
  const outcome = checkApplied(save, result)
  if (outcome !== 'missing') return outcome === 'applied' ? 'saved' : 'unclear'
  const ids = new Set(result.entries.map((entry) => entry.id))
  return save.ids.every((id) => ids.has(id)) ? 'not_saved' : 'gone'
}

/** 목록 다시 불러오기. 실패하면 지금 목록과 입력을 그대로 둔다. */
export async function runReload({ reload, dispatch }: Deps & { reload: () => Promise<ReloadResult> }): Promise<boolean> {
  const result = await reloadSafely(reload)
  if (result.ok) dispatch({ type: 'loaded', generation: result.generation, entries: result.entries, rules: result.rules })
  return result.ok
}

/**
 * 끝나지 않은 기억 해제. uncertain: 해제됐는지 모른다. checking: 다시 조회하는 중이다.
 * failed: 해제되지 않았다. error가 null이면 다시 조회해 확인한 것이다.
 */
export type ForgetState = { id: string; status: 'sending' | 'uncertain' | 'checking' | 'failed'; error: LedgerActionError | null }

/** 해제가 진행 중이거나 해제됐는지 모른다. */
export const isForgetPending = (forget: ForgetState | null) => forget !== null && forget.status !== 'failed'

/** 기억 하나를 해제한다. 끝났으면 null이다. 응답을 잃으면 다시 보내지 않고 결과를 모른다고 알린다. */
export async function runForget(
  id: string,
  { forget, dispatch, getState }: Deps & { getState: () => EntriesState; forget: (request: ForgetRuleRequest) => Promise<SaveEntryResult> },
): Promise<ForgetState | null> {
  const result = await forget({ generation: getState().generation, ruleId: id }).catch((): SaveEntryResult => ({ ok: false, error: 'unavailable' }))
  if (!result.ok) {
    if (result.error === 'unavailable') return { id, status: 'uncertain', error: null }
    if (result.error === 'changed') dispatch({ type: 'doubted' })
    return { id, status: 'failed', error: result.error }
  }
  dispatch({ type: 'forgot', id })
  return null
}
