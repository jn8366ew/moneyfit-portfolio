// 거래 정리의 저장 규칙. 성공한 뒤에만 목록에 반영하고, 실패하면 입력을 남기고, 결과를 모르면 다시 조회해 확인한다.
import { expect, it, vi } from 'vitest'
import { monthData, row, withdrawal } from '../../../../tests/support/month-data'
import { DEFAULT_CONDITIONS } from '../../../domain/entry-conditions'
import { type EntryView, hasChange } from '../../../domain/entry-list'
import { type EvidenceRef, findEvidence } from '../../../domain/evidence'
import type { ReloadResult, SaveEntryResult } from '../../entry-actions'
import {
  BULK,
  type EntriesAction,
  type EntriesState,
  bulkSelection,
  changesKind,
  entriesReducer,
  initEntries,
  isBulkPending,
  isLocked,
  listRows,
  memoryStatus,
  pinnedIds,
  refreshTotals,
  reloadFresh,
  runCheck,
  runForget,
  runReload,
  runSave,
  saveKey,
} from '../entries-state'

const entry = (id: string, values: Partial<EntryView> = {}): EntryView => ({
  id, day: '2026-12-10', timeKey: '09:30', merchant: '가상 상점', amountKrw: '5000', kind: 'purchase', confirmed: true, bankOutflow: false,
  instrumentId: 'card', source: '현대카드', categoryId: null, note: null, categorySource: values.categoryId ? 'user' : null, kindSource: values.bankOutflow && values.kind !== 'unresolved' ? 'user' : null, ...values,
})

function screen(entries: EntryView[] = [entry('a'), entry('b')]) {
  let state: EntriesState = initEntries({ generation: 1, entries, rules: [] })
  const dispatch = (action: EntriesAction) => {
    state = entriesReducer(state, action)
  }
  const locks = new Set<string>()
  return { get: () => state, dispatch, locks, deps: { dispatch, locks, getState: () => state } }
}
/** 응답을 시험이 정하는 저장 */
function pending() {
  let answer: (result: SaveEntryResult) => void = () => {}
  const save = vi.fn(() => new Promise<SaveEntryResult>((resolve) => (answer = resolve)))
  return { save, answer: (result: SaveEntryResult) => answer(result) }
}
const category = { field: 'category', value: 'food' } as const
const key = saveKey('a', 'category')
const target = { key, generation: 1, entryIds: ['a'], change: category }
const ok = async (): Promise<SaveEntryResult> => ({ ok: true })
const lost = async (): Promise<SaveEntryResult> => {
  throw new Error('network')
}

it('저장하는 동안은 값을 바꾸지 않고, 성공한 뒤에 그 거래의 그 항목만 바꾼다', async () => {
  const s = screen()
  const save = vi.fn(async (): Promise<SaveEntryResult> => {
    expect(s.get().saves[key].status).toBe('saving')
    expect(s.get().entries[0].categoryId).toBeNull()
    expect(isLocked(s.get(), 'a')).toBe(true)
    expect(isLocked(s.get(), 'b')).toBe(false)
    return { ok: true }
  })
  await expect(runSave(target, { ...s.deps, save })).resolves.toBe(true)
  expect(save).toHaveBeenCalledWith({ generation: 1, entryIds: ['a'], change: category })
  expect(s.get().entries).toEqual([entry('a', { categoryId: 'food' }), entry('b')])
  expect(s.get().saves).toEqual({})
})

it('같은 거래의 저장은 끝날 때까지 다시 보내지 않고, 다른 거래는 막지 않는다', async () => {
  const s = screen()
  let finish: (result: SaveEntryResult) => void = () => {}
  const save = vi.fn(() => new Promise<SaveEntryResult>((resolve) => (finish = resolve)))
  const first = runSave(target, { ...s.deps, save })
  await expect(runSave(target, { ...s.deps, save })).resolves.toBe(false)
  await expect(runSave({ key: BULK, generation: 1, entryIds: ['b', 'a'], change: category }, { ...s.deps, save })).resolves.toBe(false)
  expect(save).toHaveBeenCalledTimes(1)
  await runSave({ ...target, key: saveKey('b', 'category'), entryIds: ['b'] }, { ...s.deps, save: ok })
  expect(s.get().entries[1].categoryId).toBe('food')
  finish({ ok: true })
  await first
  expect(s.locks.size).toBe(0)
})

it('실패하면 거래는 그대로고 입력값과 행이 남아 다시 시도할 수 있다', async () => {
  const s = screen()
  await runSave(target, { ...s.deps, save: async () => ({ ok: false, error: 'invalid' }) })
  expect(s.get().entries[0].categoryId).toBeNull()
  expect(s.get().saves[key]).toMatchObject({ status: 'failed', error: 'invalid', change: category })
  expect(pinnedIds(s.get())).toEqual(new Set(['a']))
  expect(isLocked(s.get(), 'a')).toBe(false)
  await runSave(target, { ...s.deps, save: ok })
  expect(s.get().entries[0].categoryId).toBe('food')
  expect(pinnedIds(s.get()).size).toBe(0)
})

it('응답을 잃으면 다시 저장하지 않게 잠그고, 다시 조회해 저장됐으면 끝낸다', async () => {
  const s = screen()
  await expect(runSave(target, { ...s.deps, save: lost })).resolves.toBe(false)
  expect(s.get().saves[key].status).toBe('uncertain')
  expect(isLocked(s.get(), 'a')).toBe(true)
  const reload = vi.fn(async (): Promise<ReloadResult> => ({ ok: true, generation: 1, entries: [entry('a', { categoryId: 'food' }), entry('b')], rules: [] }))
  await expect(runCheck(key, s.get(), { ...s.deps, reload })).resolves.toBe('saved')
  expect(s.get().entries[0].categoryId).toBe('food')
  expect(s.get().saves).toEqual({})
})

it('다시 조회해 저장되지 않았으면 입력값을 남기고 다시 저장할 수 있게 한다', async () => {
  const s = screen()
  await runSave(target, { ...s.deps, save: async () => ({ ok: false, error: 'unavailable' }) })
  expect(s.get().saves[key].status).toBe('uncertain')
  await expect(runCheck(key, s.get(), { ...s.deps, reload: async () => ({ ok: true, generation: 1, entries: [entry('a'), entry('b')], rules: [] }) })).resolves.toBe('not_saved')
  expect(s.get().saves[key]).toMatchObject({ status: 'not_saved', change: category })
  expect(isLocked(s.get(), 'a')).toBe(false)
})

it('확인도 실패하면 저장 여부를 단정하지 않는다', async () => {
  const s = screen()
  await runSave(target, { ...s.deps, save: lost })
  await expect(runCheck(key, s.get(), { ...s.deps, reload: async () => ({ ok: false, error: 'signed_out' }) })).resolves.toBe('unknown')
  expect(s.get().saves[key]).toMatchObject({ status: 'uncertain', error: 'signed_out' })
})

it('일괄 분류는 고른 거래 전체를 한 번에 바꾸고, 결과를 모르면 모두 바뀌었는지 확인한다', async () => {
  const s = screen([entry('a'), entry('b'), entry('c')])
  const bulk = { key: BULK, generation: 1, entryIds: ['a', 'b'], change: category }
  await runSave(bulk, { ...s.deps, save: lost })
  expect(['a', 'b', 'c'].map((id) => isLocked(s.get(), id))).toEqual([true, true, false])
  const partly = [entry('a', { categoryId: 'food' }), entry('b'), entry('c')]
  await expect(runCheck(BULK, s.get(), { ...s.deps, reload: async () => ({ ok: true, generation: 1, entries: partly, rules: [] }) })).resolves.toBe('not_saved')
  await runSave(bulk, { ...s.deps, save: ok })
  expect(s.get().entries.map((e) => e.categoryId)).toEqual(['food', 'food', null])
})

it('거래가 바뀌었으면 목록을 다시 불러오고, 사라진 거래의 입력은 버린다', async () => {
  const s = screen()
  await runSave(target, { ...s.deps, save: async () => ({ ok: false, error: 'changed' }) })
  s.dispatch({ type: 'drafted', id: 'a', note: '쓰던 메모' })
  s.dispatch({ type: 'drafted', id: 'b', note: '남은 메모' })
  await runReload({ ...s.deps, reload: async () => ({ ok: true, generation: 2, entries: [entry('b')], rules: [] }) })
  expect(s.get()).toEqual({ generation: 2, entries: [entry('b')], saves: {}, drafts: { b: '남은 메모' }, bulkDraft: null, rules: [], rulesStale: false })
})

it('다시 불러오지 못하면 목록과 입력을 그대로 둔다', async () => {
  const s = screen()
  await runSave(target, { ...s.deps, save: async () => ({ ok: false, error: 'changed' }) })
  const before = s.get()
  await expect(runReload({ ...s.deps, reload: async () => Promise.reject(new Error('x')) })).resolves.toBe(false)
  expect(s.get()).toEqual(before)
})

it('쓰던 메모가 있는 행은 다른 항목을 저장해 필터를 벗어나도 남는다', async () => {
  const s = screen()
  s.dispatch({ type: 'drafted', id: 'a', note: '쓰던 메모' })
  await runSave(target, { ...s.deps, save: ok })
  expect(pinnedIds(s.get())).toEqual(new Set(['a']))
  await runSave({ key: saveKey('a', 'note'), generation: 1, entryIds: ['a'], change: { field: 'note', value: '쓰던 메모' } }, { ...s.deps, save: ok })
  expect(s.get().entries[0].note).toBe('쓰던 메모')
  expect(pinnedIds(s.get()).size).toBe(0)
})

it('메모 저장이 실패하면 쓰던 메모가 남고, 취소하면 실패 안내와 함께 버린다', async () => {
  const s = screen()
  const note = { key: saveKey('a', 'note'), generation: 1, entryIds: ['a'], change: { field: 'note', value: '메모' } as const }
  s.dispatch({ type: 'drafted', id: 'a', note: '메모' })
  await runSave(note, { ...s.deps, save: async () => ({ ok: false, error: 'invalid' }) })
  expect(s.get().drafts).toEqual({ a: '메모' })
  s.dispatch({ type: 'dismissed', key: note.key })
  expect(s.get()).toMatchObject({ saves: {}, drafts: {} })
})

it('결과를 모르는 저장은 닫아서 잊을 수 없다', async () => {
  const s = screen()
  await runSave(target, { ...s.deps, save: lost })
  s.dispatch({ type: 'dismissed', key })
  expect(s.get().saves[key].status).toBe('uncertain')
})

it('다시 조회하는 사이에 다른 저장이 시작되거나 끝났으면 옛 목록일 수 있어 한 번 더 조회한다', async () => {
  const writes = { current: 0 }
  const list = (generation: number): ReloadResult => ({ ok: true, generation, entries: [], rules: [] })
  const reload = vi.fn(async () => {
    if (reload.mock.calls.length === 1) writes.current += 1
    return list(reload.mock.calls.length)
  })
  await expect(reloadFresh(reload, writes)).resolves.toEqual(list(2))
  await reloadFresh(reload, writes)
  expect(reload).toHaveBeenCalledTimes(3)

  // 계속 겹치면 옛 목록을 쓰지 않고 실패로 알린다.
  const busy = vi.fn(async () => {
    writes.current += 1
    return list(1)
  })
  await expect(reloadFresh(busy, writes)).resolves.toEqual({ ok: false, error: 'unavailable' })
  expect(busy).toHaveBeenCalledTimes(3)
})

// ── 일괄 저장 한 건씩(M1) ──

const many = () => [...Array.from({ length: 100 }, (_, i) => entry(`e${i}`)), entry('t1', { merchant: '찾는 상점' }), entry('t2', { merchant: '찾는 상점' })]
const bulkOf = (entryIds: string[], value: string) => ({ key: BULK, generation: 1, entryIds, change: { field: 'category', value } as const })
const all = { ...DEFAULT_CONDITIONS, categories: [], limit: 100 }

it('일괄 저장의 응답을 기다리는 동안 다른 거래의 일괄 저장을 보내지 않고, 응답은 그 요청의 대상과 값에만 반영한다', async () => {
  const s = screen(many())
  const first = pending()
  const second = vi.fn(async (): Promise<SaveEntryResult> => ({ ok: false, error: 'invalid' }))
  const sent = runSave(bulkOf(['t1', 't2'], 'food'), { ...s.deps, save: first.save })
  await expect(runSave(bulkOf(['e0'], 'cafe'), { ...s.deps, save: second })).resolves.toBe(false)
  expect(second).not.toHaveBeenCalled()
  expect(s.get().saves[BULK]).toMatchObject({ status: 'saving', ids: ['t1', 't2'], change: { value: 'food' } })
  first.answer({ ok: true })
  await expect(sent).resolves.toBe(true)
  expect(s.get().entries.filter((e) => e.categoryId !== null).map((e) => [e.id, e.categoryId])).toEqual([['t1', 'food'], ['t2', 'food']])

  // 앞의 요청이 끝난 뒤의 실패는 뒤의 요청에만 남는다.
  await runSave(bulkOf(['e0'], 'cafe'), { ...s.deps, save: second })
  expect(second).toHaveBeenCalledTimes(1)
  expect(s.get().saves[BULK]).toMatchObject({ status: 'failed', error: 'invalid', ids: ['e0'], change: { value: 'cafe' } })
  expect(s.get().entries.find((e) => e.id === 't1')?.categoryId).toBe('food')
})

it('일괄 저장의 응답을 잃으면 저장 여부를 확인할 때까지 다른 일괄 저장을 막고, 무관한 개별 저장은 막지 않는다', async () => {
  const s = screen(many())
  await runSave(bulkOf(['t1', 't2'], 'food'), { ...s.deps, save: lost })
  const save = vi.fn(ok)
  await expect(runSave(bulkOf(['e0'], 'cafe'), { ...s.deps, save })).resolves.toBe(false)
  expect(save).not.toHaveBeenCalled()
  expect(s.get().saves[BULK]).toMatchObject({ status: 'uncertain', ids: ['t1', 't2'] })
  await expect(runSave({ ...target, key: saveKey('e1', 'category'), entryIds: ['e1'] }, { ...s.deps, save })).resolves.toBe(true)

  const saved = s.get().entries.map((e) => (e.id.startsWith('t') ? { ...e, categoryId: 'food', categorySource: 'user' as const } : e))
  await expect(runCheck(BULK, s.get(), { ...s.deps, reload: async () => ({ ok: true, generation: 1, entries: saved, rules: [] }) })).resolves.toBe('saved')
  await expect(runSave(bulkOf(['e0'], 'cafe'), { ...s.deps, save })).resolves.toBe(true)
})

it('일괄 저장이 진행 중이거나 결과를 모를 때만 끝나지 않은 것으로 본다', async () => {
  const s = screen()
  expect(isBulkPending(s.get())).toBe(false)
  const wait = pending()
  const sent = runSave(bulkOf(['a'], 'food'), { ...s.deps, save: wait.save })
  expect(isBulkPending(s.get())).toBe(true)
  wait.answer({ ok: false, error: 'unavailable' })
  await sent
  expect(isBulkPending(s.get())).toBe(true)
  await runCheck(BULK, s.get(), { ...s.deps, reload: async () => ({ ok: true, generation: 1, entries: s.get().entries, rules: [] }) })
  expect(s.get().saves[BULK].status).toBe('not_saved')
  expect(isBulkPending(s.get())).toBe(false)
  await runSave({ ...target, key: saveKey('b', 'category'), entryIds: ['b'] }, { ...s.deps, save: lost })
  expect(isBulkPending(s.get())).toBe(false)
})

it('저장이 끝나지 않은 거래는 검색을 지우거나 필터를 바꿔 첫 100건 밖으로 밀려도 보인다', async () => {
  const s = screen(many())
  const ids = (view: Parameters<typeof listRows>[1]) => listRows(s.get(), view).shown.map((e) => e.id)
  expect(ids({ ...all, query: '찾는' })).toEqual(['t1', 't2'])
  expect(listRows(s.get(), all)).toMatchObject({ total: 102, more: 2, nextLimit: 102 })
  expect(ids(all)).toHaveLength(100)

  await runSave(bulkOf(['t2'], 'food'), { ...s.deps, save: lost })
  expect(ids(all)).toHaveLength(101)
  expect(ids(all).at(-1)).toBe('t2')
  expect(listRows(s.get(), all)).toMatchObject({ total: 102, more: 1, nextLimit: 101 })
  expect(ids({ ...all, filter: 'unresolved' })).toEqual(['t2'])
  expect(ids({ ...all, limit: 200 })).toHaveLength(102)
})

it('더 보기는 이미 보이는 거래를 빼고 다음 100건을 센다', async () => {
  const s = screen(Array.from({ length: 250 }, (_, i) => entry(`e${i}`)))
  await runSave(bulkOf(Array.from({ length: 100 }, (_, i) => `e${100 + i}`), 'food'), { ...s.deps, save: lost })
  const rows = listRows(s.get(), all)
  expect(rows).toMatchObject({ more: 50, nextLimit: 250 })
  expect(rows.shown).toHaveLength(200)
  expect(listRows(s.get(), { ...all, limit: 250 })).toMatchObject({ more: 0 })
})

// ── 개별 실패와 일괄 저장(M2) ──

const kindChange = { field: 'kind', value: 'own_transfer' } as const
const failed = async (): Promise<SaveEntryResult> => ({ ok: false, error: 'conflict' })
const withdrawals = () => [entry('a', { kind: 'unresolved', bankOutflow: true }), entry('b', { kind: 'unresolved', bankOutflow: true })]

it.each([
  { field: 'category', before: category, after: { field: 'category', value: 'cafe' } as const, other: kindChange },
  { field: 'kind', before: { field: 'kind', value: 'purchase' } as const, after: kindChange, other: category },
] as const)('일괄 저장에 성공하면 같은 항목($field)의 개별 실패만 지우고, 다른 항목의 실패와 쓰던 메모는 남긴다', async ({ before, after, other }) => {
  const bulk = { key: BULK, generation: 1, entryIds: ['a', 'b'], change: after }
  const prepare = async () => {
    const s = screen(withdrawals())
    const one = { generation: 1, entryIds: ['a'] }
    // 응답을 잃고 저장되지 않은 것까지 확인한 개별 수정
    await runSave({ ...one, key: saveKey('a', before.field), change: before }, { ...s.deps, save: lost })
    await runCheck(saveKey('a', before.field), s.get(), { ...s.deps, reload: async () => ({ ok: true, generation: 1, entries: withdrawals(), rules: [] }) })
    await runSave({ ...one, key: saveKey('a', other.field), change: other }, { ...s.deps, save: failed })
    s.dispatch({ type: 'drafted', id: 'a', note: '쓰던 메모' })
    await runSave({ ...one, key: saveKey('a', 'note'), change: { field: 'note', value: '쓰던 메모' } }, { ...s.deps, save: failed })
    expect(s.get().saves[saveKey('a', before.field)].status).toBe('not_saved')
    return s
  }
  const expectCleared = (s: ReturnType<typeof screen>) => {
    expect(Object.keys(s.get().saves).sort()).toEqual([saveKey('a', other.field), saveKey('a', 'note')].sort())
    expect(s.get().drafts).toEqual({ a: '쓰던 메모' })
  }

  const direct = await prepare()
  await expect(runSave(bulk, { ...direct.deps, save: ok })).resolves.toBe(true)
  expectCleared(direct)

  // 응답을 잃었지만 다시 조회해 저장된 것을 확인한 경우
  const checked = await prepare()
  await runSave(bulk, { ...checked.deps, save: lost })
  expect(checked.get().saves[saveKey('a', before.field)].status).toBe('not_saved')
  const values = after.field === 'kind' ? { kind: after.value, kindSource: 'user' as const } : { categoryId: after.value, categorySource: 'user' as const, kind: 'purchase' as const, kindSource: 'user' as const }
  const saved = withdrawals().map((e) => ({ ...e, ...values }))
  await expect(runCheck(BULK, checked.get(), { ...checked.deps, reload: async () => ({ ok: true, generation: 1, entries: saved, rules: [] }) })).resolves.toBe('saved')
  expectCleared(checked)
})

it('일괄 저장이 실패하면 앞선 개별 실패와 대상이 아닌 거래의 실패를 남긴다', async () => {
  const s = screen()
  await runSave(target, { ...s.deps, save: failed })
  await runSave(bulkOf(['a', 'b'], 'cafe'), { ...s.deps, save: failed })
  expect(s.get().saves[key]).toMatchObject({ status: 'failed', change: category })
  await runSave(bulkOf(['b'], 'cafe'), { ...s.deps, save: ok })
  expect(s.get().saves[key]).toMatchObject({ status: 'failed', change: category })
})

it('일괄 저장의 결과를 모르는 동안 그 거래의 이전 실패를 다시 시도할 수 없다', async () => {
  const s = screen(withdrawals())
  await runSave(target, { ...s.deps, save: failed })
  await runSave({ ...target, key: saveKey('a', 'kind'), change: kindChange }, { ...s.deps, save: failed })
  await runSave(bulkOf(['a', 'b'], 'cafe'), { ...s.deps, save: lost })
  const save = vi.fn(ok)
  await expect(runSave(target, { ...s.deps, save })).resolves.toBe(false)
  await expect(runSave({ ...target, key: saveKey('a', 'kind'), change: kindChange }, { ...s.deps, save })).resolves.toBe(false)
  expect(save).not.toHaveBeenCalled()
  expect(s.get().saves[BULK].status).toBe('uncertain')
  expect(s.get().saves[key]).toMatchObject({ status: 'failed', change: category })
})

it('개별 저장의 결과를 모르는 거래가 있으면 그 거래를 포함한 일괄 저장도 보내지 않는다', async () => {
  const s = screen()
  await runSave(target, { ...s.deps, save: lost })
  const save = vi.fn(ok)
  await expect(runSave(bulkOf(['a', 'b'], 'cafe'), { ...s.deps, save })).resolves.toBe(false)
  expect(save).not.toHaveBeenCalled()
})

it('실패한 일괄 저장의 값을 다시 고르면 검색어나 필터가 바뀌어도 대상 거래가 선택과 목록에 남는다', async () => {
  const s = screen([entry('a'), entry('b'), entry('c')])
  await runSave({ key: BULK, generation: 1, entryIds: ['a', 'b'], change: category }, { ...s.deps, save: async () => ({ ok: false, error: 'conflict' }) })
  s.dispatch({ type: 'revised', draft: { field: 'category', change: null } })
  expect(s.get().saves[BULK]).toMatchObject({ ids: ['a', 'b'], status: 'editing', error: null })
  expect(pinnedIds(s.get())).toEqual(new Set(['a', 'b']))
  // 새로 고른 값을 저장할 수 있고, 선택을 해제하면 남지 않는다.
  expect(isBulkPending(s.get())).toBe(false)
  expect(isLocked(s.get(), 'a')).toBe(false)
  await runSave({ key: BULK, generation: 1, entryIds: ['a', 'b'], change: { field: 'category', value: 'cafe' } }, { ...s.deps, save: ok })
  expect(s.get().entries.map((e) => e.categoryId)).toEqual(['cafe', 'cafe', null])
  expect(s.get().saves).toEqual({})
})

it('끝나지 않았거나 결과를 모르는 일괄 저장은 값을 다시 고를 수 없다', async () => {
  const s = screen()
  const draft = { field: 'category', change: { field: 'category', value: 'cafe' } } as const
  s.dispatch({ type: 'revised', draft: null })
  expect(s.get().saves).toEqual({})
  await runSave({ key: BULK, generation: 1, entryIds: ['a'], change: category }, { ...s.deps, save: lost })
  s.dispatch({ type: 'revised', draft })
  expect(s.get().saves[BULK].status).toBe('uncertain')
  expect(s.get().bulkDraft).toBeNull()
})

it('목록은 상세 필터와 정렬을 적용하고, 근거 거래만 볼 때는 근거 밖의 거래를 끝나지 않은 입력이 있어도 넣지 않는다', () => {
  const s = screen([entry('a', { amountKrw: '900' }), entry('b', { amountKrw: '10000' }), entry('c', { instrumentId: 'bank' }), entry('d')])
  const ids = (view: Partial<Parameters<typeof listRows>[1]>) => listRows(s.get(), { ...all, ...view }).shown.map((e) => e.id)
  expect(ids({ sort: { key: 'amount', descending: true } })).toEqual(['b', 'c', 'd', 'a'])
  expect(ids({ instrumentId: 'bank' })).toEqual(['c'])
  expect(ids({ within: new Set(['a', 'c']) })).toEqual(['a', 'c'])
  expect(ids({ within: new Set(['a', 'c']), instrumentId: 'bank' })).toEqual(['c'])
  s.dispatch({ type: 'drafted', id: 'd', note: '쓰던 메모' })
  expect(ids({ within: new Set(['a']) })).toEqual(['a'])
  // 근거 안의 거래는 검색에 맞지 않아도 쓰던 메모와 함께 남는다. 일반 목록에서는 그대로 보인다.
  expect(ids({ within: new Set(['a', 'd']), query: '없는 상점' })).toEqual(['d'])
  expect(ids({ query: '없는 상점' })).toEqual(['d'])
})

it('저장한 뒤 합계를 다시 읽는 동안 다른 저장이 시작되면 그 응답을 쓰지 않는다. 남은 저장이 있으면 읽지 않는다', async () => {
  const list: ReloadResult = { ok: true, generation: 1, entries: [], rules: [] }
  const writes = { current: 2 }
  const reload = vi.fn(async (): Promise<ReloadResult> => list)
  const onStale = vi.fn()
  await expect(refreshTotals({ reload, writes, locks: new Set(['a']), onStale })).resolves.toBeNull()
  expect(reload).not.toHaveBeenCalled()
  // 다른 저장을 기다리느라 아직 읽지 않아도, 합계와 근거가 저장한 변경보다 오래됐음은 바로 알린다.
  expect(onStale).toHaveBeenCalledTimes(1)
  await expect(refreshTotals({ reload, writes, locks: new Set(), onStale })).resolves.toEqual(list)
  const late = async (): Promise<ReloadResult> => {
    writes.current += 1
    return list
  }
  await expect(refreshTotals({ reload: late, writes, locks: new Set(), onStale })).resolves.toBeNull()
  // 연결이 끊기면 실패로 알린다. 저장한 변경은 그대로다.
  const broken = async (): Promise<ReloadResult> => {
    throw new Error('network')
  }
  await expect(refreshTotals({ reload: broken, writes, locks: new Set(), onStale })).resolves.toEqual({ ok: false, error: 'unavailable' })
})

// ── 근거 거래의 대상(8-B 검토 M1) ──

const MONTH = monthData({
  rows: [
    withdrawal('월세', '500000', 'purchase', { category_id: 'housing' }), withdrawal('카페', '5000', 'purchase', { category_id: 'cafe' }),
    row('밥', '7000', { category_id: 'food' }), row('가구', '300000', { category_id: 'shopping' }), withdrawal('적금', '200000', 'own_transfer'),
  ],
})
const EVIDENCE: { name: string; ref: EvidenceRef; ids: string[]; outside: string }[] = [
  { name: '카테고리', ref: { type: 'category', id: 'food' }, ids: ['밥', '카페'], outside: '월세' },
  { name: '세부 카테고리', ref: { type: 'category', id: 'food', sub: 'cafe' }, ids: ['카페'], outside: '밥' },
  { name: '세부 미지정', ref: { type: 'category', id: 'food', sub: null }, ids: ['밥'], outside: '카페' },
  { name: '소비 구성', ref: { type: 'spending', part: 'card' }, ids: ['가구', '밥'], outside: '월세' },
  { name: '출금 구성', ref: { type: 'outflow', part: 'ownTransfer', instrumentId: null }, ids: ['적금'], outside: '월세' },
  { name: '계좌별 출금 구성', ref: { type: 'outflow', part: 'direct', instrumentId: 'bank' }, ids: ['월세', '카페'], outside: '적금' },
]
const scopeOf = (ref: EvidenceRef) => ({ ...all, within: new Set(findEvidence(MONTH, MONTH.categoryGroups, ref).item.lines.map((line) => line.entry.id)) })
const idsOf = (entries: readonly EntryView[]) => entries.map(({ id }) => id).sort()

it.each(EVIDENCE)('$name 근거에서 전체 선택해 적용하면 근거 밖의 쓰던 메모와 실패한 저장은 요청에 넣지 않고 그대로 둔다', async ({ ref, ids, outside }) => {
  const s = screen(MONTH.entries)
  s.dispatch({ type: 'drafted', id: outside, note: '쓰던 메모' })
  const failure = { key: saveKey(outside, 'category'), generation: 1, entryIds: [outside], change: category }
  await runSave(failure, { ...s.deps, save: async () => ({ ok: false, error: 'conflict' }) })

  const view = scopeOf(ref)
  expect(listRows(s.get(), view).total).toBe(ids.length)
  const { selectable, outside: kept } = bulkSelection(s.get(), view, new Set())
  expect(idsOf(selectable)).toEqual([...ids].sort())
  expect(kept).toBe(true)
  // 화면에서 고른 적이 있어도 근거 밖의 거래는 대상이 아니다.
  const { selected } = bulkSelection(s.get(), view, new Set([...selectable.map(({ id }) => id), outside]))
  const save = vi.fn(ok)
  await runSave({ key: BULK, generation: 1, entryIds: idsOf(selected), change: { field: 'category', value: 'transport' } }, { ...s.deps, save })
  expect(save.mock.calls).toEqual([[{ generation: 1, entryIds: [...ids].sort(), change: { field: 'category', value: 'transport' } }]])

  // 이전 목록으로 돌아가면 근거 밖의 입력이 그대로 있다.
  expect(s.get().drafts).toEqual({ [outside]: '쓰던 메모' })
  expect(s.get().saves[failure.key]).toMatchObject({ status: 'failed', change: category })
  expect(listRows(s.get(), all).shown.map(({ id }) => id)).toContain(outside)
  expect(bulkSelection(s.get(), all, new Set()).outside).toBe(false)
})

it.each(['failed', 'uncertain'] as const)('근거 밖의 거래가 든 일괄 저장(%s)이 남아 있으면 근거 안에서 고르거나 덮어쓰지 않고, 돌아가면 이어서 한다', async (status) => {
  const s = screen(MONTH.entries)
  const bulk = { key: BULK, generation: 1, entryIds: ['월세', '카페'], change: category }
  await runSave(bulk, { ...s.deps, save: status === 'failed' ? async () => ({ ok: false, error: 'conflict' }) : lost })
  const inside = bulkSelection(s.get(), scopeOf({ type: 'category', id: 'food' }), new Set(['월세', '카페']))
  expect(inside).toMatchObject({ bulk: undefined, selected: [], selectable: [], blocked: true, outside: true })
  expect(idsOf(inside.shown)).toEqual(['밥', '카페'])
  expect(s.get().saves[BULK]).toMatchObject({ status, ids: ['월세', '카페'], change: category })

  const back = bulkSelection(s.get(), all, new Set())
  expect(idsOf(back.selected)).toEqual(['월세', '카페'])
  expect(back).toMatchObject({ bulk: { status }, blocked: status === 'uncertain' })
})

it('근거 안의 거래만 든 일괄 저장은 근거 안에서 이어서 한다', async () => {
  const s = screen(MONTH.entries)
  await runSave({ key: BULK, generation: 1, entryIds: ['카페'], change: category }, { ...s.deps, save: async () => ({ ok: false, error: 'conflict' }) })
  const inside = bulkSelection(s.get(), scopeOf({ type: 'category', id: 'food' }), new Set())
  expect(inside).toMatchObject({ bulk: { status: 'failed' }, blocked: false, outside: false })
  expect(idsOf(inside.selected)).toEqual(['카페'])
})

// ── 다시 고른 일괄 분류 값(8-B 검토 m2) ──

it.each([
  { field: 'category', sent: category, next: { field: 'category', value: 'cafe' } as const },
  { field: 'kind', sent: { field: 'kind', value: 'purchase' } as const, next: kindChange },
] as const)('실패한 뒤 다시 고른 값($field)은 목록을 새로 읽어도 대상 거래와 함께 남고, 저장은 다시 보내지 않는다', async ({ field, sent, next }) => {
  const s = screen(withdrawals())
  const save = vi.fn(failed)
  await runSave({ key: BULK, generation: 1, entryIds: ['a', 'b'], change: sent }, { ...s.deps, save })
  s.dispatch({ type: 'revised', draft: { field, change: next } })
  s.dispatch({ type: 'loaded', generation: 2, entries: withdrawals(), rules: [] })
  expect(s.get().bulkDraft).toEqual({ field, change: next })
  expect(s.get().saves[BULK]).toMatchObject({ ids: ['a', 'b'], status: 'editing' })
  expect(save).toHaveBeenCalledTimes(1)
})

// ── 카테고리 지정과 소비 확정(8-B 후속 P0) ──

const spend = (id: string, values: Partial<EntryView> = {}) => entry(id, { kind: 'unresolved', bankOutflow: true, ...values })
const mixed = () => [spend('a'), spend('b', { categoryId: 'food' }), spend('own', { kind: 'own_transfer' }), spend('bill', { kind: 'card_payment' }), entry('card')]
const reloaded = (entries: EntryView[]) => async (): Promise<ReloadResult> => ({ ok: true, generation: 1, entries, rules: [] })
const convert = { key: BULK, generation: 1, entryIds: ['a', 'b', 'own', 'bill', 'card'], change: category }

it('일괄 지정에 성공하면 은행 출금의 유형은 다시 읽을 때까지 확인 전이고, 다시 읽은 값으로 확정한다', async () => {
  const s = screen(mixed())
  const save = vi.fn(ok)
  await runSave(convert, { ...s.deps, save })
  // 유형을 따로 저장하지 않는다.
  expect(save).toHaveBeenCalledTimes(1)
  expect(s.get().entries.map((e) => [e.id, e.kindUnverified ?? false, e.categoryId])).toEqual([
    ['a', true, 'food'], ['b', true, 'food'], ['own', true, 'food'], ['bill', true, 'food'], ['card', false, 'food'],
  ])
  const now = mixed().map((e) => ({ ...e, categoryId: 'food', categorySource: 'user' as const, kind: e.kind === 'unresolved' ? ('purchase' as const) : e.kind }))
  await expect(runReload({ ...s.deps, reload: reloaded(now) })).resolves.toBe(true)
  expect(s.get().entries).toEqual(now)
  expect(save).toHaveBeenCalledTimes(1)
})

// 화면에는 용도 미확인으로 보이지만 다른 탭에서 이미 kind로 지정했다. 저장은 성공하고 다시 읽기는 실패한다.
it.each([
  { kind: 'own_transfer', bulk: false }, { kind: 'own_transfer', bulk: true },
  { kind: 'card_payment', bulk: false }, { kind: 'card_payment', bulk: true },
] as const)('저장한 뒤 다시 읽지 못하면 다른 탭에서 유형을 정했을 수 있는 거래를 소비로 확정하지 않고, 고른 유형을 저장할 수 있게 한다($kind, 일괄: $bulk)', async ({ kind, bulk }) => {
  const s = screen([spend('a'), spend('b'), spend('other', { kind: 'own_transfer', note: '메모' })])
  s.dispatch({ type: 'drafted', id: 'other', note: '쓰던 메모' })
  const entryIds = bulk ? ['a', 'b'] : ['a']
  const save = vi.fn(ok)
  await runSave({ key: bulk ? BULK : key, generation: 1, entryIds, change: category }, { ...s.deps, save })
  await expect(runReload({ ...s.deps, reload: lost as () => Promise<ReloadResult> })).resolves.toBe(false)

  for (const id of entryIds) {
    const shown = s.get().entries.find((e) => e.id === id)!
    expect(shown).toMatchObject({ categoryId: 'food', kindUnverified: true })
    for (const value of ['purchase', 'own_transfer', 'card_payment', null] as const) expect(hasChange(shown, { field: 'kind', value })).toBe(false)
    expect(isLocked(s.get(), id)).toBe(false)
  }
  // 다른 거래와 쓰던 입력은 그대로다.
  expect(s.get().entries.find((e) => e.id === 'other')).toEqual(spend('other', { kind: 'own_transfer', note: '메모' }))
  expect(s.get().drafts).toEqual({ other: '쓰던 메모' })

  // 조회만 다시 해 실제 유형을 받는다.
  const now = s.get().entries.map((e) => (entryIds.includes(e.id) ? { ...e, kind, kindUnverified: undefined } : e))
  await runReload({ ...s.deps, reload: reloaded(now) })
  expect(save).toHaveBeenCalledTimes(1)
  expect(s.get().entries).toEqual(now)
  expect(s.get().drafts).toEqual({ other: '쓰던 메모' })
})

it('유형을 확인하지 못한 거래에 유형을 직접 저장하면 그 값으로 확정한다', async () => {
  const s = screen([spend('a')])
  await runSave(target, { ...s.deps, save: ok })
  await runSave({ key: saveKey('a', 'kind'), generation: 1, entryIds: ['a'], change: { field: 'kind', value: 'purchase' } }, { ...s.deps, save: ok })
  expect(s.get().entries[0]).toMatchObject({ kind: 'purchase', categoryId: 'food' })
  expect(s.get().entries[0].kindUnverified ?? false).toBe(false)
})

it('저장하지 못하면 유형과 카테고리가 모두 그대로다', async () => {
  const s = screen(mixed())
  await runSave(convert, { ...s.deps, save: failed })
  expect(s.get().entries).toEqual(mixed())
})

it('응답을 잃으면 소비로 바뀔 거래의 카테고리와 유형을 함께 확인한다', async () => {
  const applied = mixed().map((e) => ({ ...e, categoryId: 'food', categorySource: 'user' as const, kind: e.kind === 'unresolved' ? ('purchase' as const) : e.kind }))
  const lose = async () => {
    const s = screen(mixed())
    await runSave(convert, { ...s.deps, save: lost })
    return s
  }
  const saved = await lose()
  await expect(runCheck(BULK, saved.get(), { ...saved.deps, reload: reloaded(applied) })).resolves.toBe('saved')
  expect(saved.get()).toMatchObject({ saves: {}, entries: applied })

  // 카테고리는 모두 같지만 한 건이 용도 미확인이다. 저장된 뒤 다른 탭에서 유형을 해제했을 수 있다.
  const partly = applied.map((e) => (e.id === 'b' ? { ...e, kind: 'unresolved' as const } : e))
  const kept = await lose()
  await expect(runCheck(BULK, kept.get(), { ...kept.deps, reload: reloaded(partly) })).resolves.toBe('unclear')
  expect(kept.get().saves[BULK]).toMatchObject({ status: 'not_saved', error: 'changed', change: category })

  // 카테고리가 다르면 저장되지 않은 것이다.
  const none = await lose()
  await expect(runCheck(BULK, none.get(), { ...none.deps, reload: reloaded(mixed()) })).resolves.toBe('not_saved')
  expect(none.get().saves[BULK]).toMatchObject({ status: 'not_saved', error: null, change: category })
})

it.each([false, true])('응답을 잃은 사이 소비 유형이 해제됐으면 성공도 실패도 단정하지 않고, 다시 보내지 않는다(일괄: %s)', async (bulk) => {
  const s = screen([spend('a'), spend('b')])
  const entryIds = bulk ? ['a', 'b'] : ['a']
  const name = bulk ? BULK : key
  const save = vi.fn(lost)
  await runSave({ key: name, generation: 1, entryIds, change: category }, { ...s.deps, save })
  const now = [spend('a', { categoryId: 'food' }), spend('b', bulk ? { categoryId: 'food', kind: 'purchase' } : {})]
  await expect(runCheck(name, s.get(), { ...s.deps, reload: reloaded(now) })).resolves.toBe('unclear')
  expect(s.get().saves[name]).toMatchObject({ status: 'not_saved', error: 'changed' })
  expect(s.get().entries).toEqual(now)
  expect(save).toHaveBeenCalledTimes(1)
  // 지금 값을 확인한 뒤 사용자가 다시 지정할 수 있다.
  expect(isLocked(s.get(), 'a')).toBe(false)
  expect(hasChange(s.get().entries[0], category)).toBe(false)
})

it('응답을 잃은 사이 소비로 바뀔 거래가 본인 이체가 됐으면, 목록을 먼저 새로 읽었어도 저장됐다고 단정하지 않는다', async () => {
  const s = screen([spend('a')])
  await runSave(target, { ...s.deps, save: lost })
  const now = [spend('a', { kind: 'own_transfer', categoryId: 'food' })]
  s.dispatch({ type: 'loaded', generation: 1, entries: now, rules: [] })
  await expect(runCheck(key, s.get(), { ...s.deps, reload: reloaded(now) })).resolves.toBe('unclear')
  expect(s.get().saves[key]).toMatchObject({ status: 'not_saved', error: 'changed' })
  expect(isLocked(s.get(), 'a')).toBe(false)
})

it('처음부터 본인 이체이던 거래는 카테고리만 확인한다', async () => {
  const s = screen([spend('a', { kind: 'own_transfer' })])
  await runSave(target, { ...s.deps, save: lost })
  await expect(runCheck(key, s.get(), { ...s.deps, reload: reloaded([spend('a', { kind: 'own_transfer', categoryId: 'food' })]) })).resolves.toBe('saved')
})

it('은행 출금에 카테고리를 지정하면 다른 탭에서 유형이 바뀌었을 수 있어 저장한 결과를 다시 읽는다', () => {
  expect(changesKind(mixed(), ['a'], category)).toBe(true)
  // 화면에는 본인 이체로 보여도 이미 해제됐으면 소비로 바뀐다.
  expect(changesKind(mixed(), ['card', 'own'], category)).toBe(true)
  expect(changesKind(mixed(), ['card'], category)).toBe(false)
  expect(changesKind(mixed(), ['a'], { field: 'category', value: null })).toBe(false)
  // 유형을 아직 확인하지 못했으면 분류를 해제한 뒤에도 다시 읽는다.
  expect(changesKind([spend('a', { kindUnverified: true })], ['a'], { field: 'category', value: null })).toBe(true)
  expect(changesKind(mixed(), ['a'], { field: 'note', value: '메모' })).toBe(false)
})

// ── 기억 ──

const RULE = { id: 'r', field: 'category', merchant: '가상 상점', categoryId: 'food', source: null } as const
const remember = { ...category, remember: true } as const

it('기억과 함께 저장하면 기억 목록이 오래됐다고 표시하고, 다시 읽으면 바로잡는다', async () => {
  const s = screen()
  await runSave({ ...target, change: remember }, { ...s.deps, save: ok })
  expect(s.get()).toMatchObject({ saves: {}, rulesStale: true })
  await runReload({ ...s.deps, reload: async () => ({ ok: true, generation: 1, entries: s.get().entries, rules: [RULE] }) })
  expect(s.get()).toMatchObject({ rules: [RULE], rulesStale: false })
})

it.each([
  ['값·출처·기억이 모두 있으면 저장됐다', { categoryId: 'food' }, [RULE], 'saved'],
  ['값이 같아도 출처가 자동이면 저장되지 않았다', { categoryId: 'food', categorySource: 'memory' }, [RULE], 'not_saved'],
  ['값은 있지만 기억이 없으면 단정하지 않는다', { categoryId: 'food' }, [], 'unclear'],
  ['다른 값으로 기억돼 있으면 단정하지 않는다', { categoryId: 'food' }, [{ ...RULE, categoryId: 'cafe' }], 'unclear'],
] as const)('응답을 잃으면 다시 보내지 않고 확인한다: %s', async (_, values, rules, expected) => {
  const s = screen()
  const save = vi.fn(lost)
  await runSave({ ...target, change: remember }, { ...s.deps, save })
  const reload = async (): Promise<ReloadResult> => ({ ok: true, generation: 1, entries: [entry('a', values), entry('b')], rules: [...rules] })
  await expect(runCheck(key, s.get(), { ...s.deps, reload })).resolves.toBe(expected)
  expect(save).toHaveBeenCalledOnce()
  expect(s.get().rulesStale).toBe(false)
})

it('기억을 해제하면 그 기억만 목록에서 빼고 거래는 그대로 둔다', async () => {
  const s = screen([entry('a', { categoryId: 'food', categorySource: 'memory' })])
  s.dispatch({ type: 'loaded', generation: 1, entries: s.get().entries, rules: [RULE, { ...RULE, id: 'r2' }] })
  const before = s.get().entries
  await expect(runForget('r', { ...s.deps, forget: async () => ({ ok: true }) })).resolves.toBeNull()
  expect(s.get().rules.map(({ id }) => id)).toEqual(['r2'])
  expect(s.get().entries).toBe(before)
})

it('해제의 응답을 잃으면 결과를 모른다고 하고, 거절되면 이유를 준다', async () => {
  const s = screen()
  s.dispatch({ type: 'loaded', generation: 1, entries: [], rules: [RULE] })
  const forget = vi.fn(lost)
  await expect(runForget('r', { ...s.deps, forget })).resolves.toEqual({ id: 'r', status: 'uncertain', error: null })
  expect(forget).toHaveBeenCalledOnce()
  await expect(runForget('r', { ...s.deps, forget: async () => ({ ok: false, error: 'changed' }) })).resolves.toEqual({ id: 'r', status: 'failed', error: 'changed' })
  expect(s.get().rules).toEqual([RULE])
})

const NO_ISSUE = { forget: null, readFailed: false, others: { pending: false, outdated: false } }

it('기억을 저장한 뒤 다시 읽지 못하면 확인할 때까지 기억을 쓰는 저장을 보내지 않는다. 일반 수정은 보낸다', async () => {
  const s = screen()
  s.dispatch({ type: 'loaded', generation: 1, entries: s.get().entries, rules: [{ ...RULE, categoryId: 'cafe' }] })
  expect(memoryStatus(s.get(), NO_ISSUE)).toBe('ready')
  await runSave({ ...target, change: remember }, { ...s.deps, save: ok })
  expect(memoryStatus(s.get(), NO_ISSUE)).toBe('checking')
  await runReload({ ...s.deps, reload: async () => ({ ok: false, error: 'unavailable' }) })
  expect(memoryStatus(s.get(), { ...NO_ISSUE, readFailed: true })).toBe('failed')

  const save = vi.fn(ok)
  const other = { ...target, key: saveKey('b', 'category'), entryIds: ['b'] }
  await expect(runSave({ ...other, change: remember }, { ...s.deps, save })).resolves.toBe(false)
  await expect(runSave({ ...other, key: BULK, change: remember }, { ...s.deps, save })).resolves.toBe(false)
  expect(save).not.toHaveBeenCalled()
  await expect(runSave(other, { ...s.deps, save })).resolves.toBe(true)

  await runReload({ ...s.deps, reload: async () => ({ ok: true, generation: 1, entries: s.get().entries, rules: [RULE] }) })
  expect(memoryStatus(s.get(), NO_ISSUE)).toBe('ready')
  await expect(runSave({ ...other, change: remember }, { ...s.deps, save })).resolves.toBe(true)
  expect(save).toHaveBeenCalledTimes(2)
})

it('기억 저장이 진행 중이거나 응답을 잃었으면 결과를 확인할 때까지 다른 기억 저장을 막는다', async () => {
  const s = screen()
  const { save, answer } = pending()
  const sending = runSave({ ...target, change: remember }, { ...s.deps, save })
  expect(memoryStatus(s.get(), NO_ISSUE)).toBe('pending')
  answer({ ok: false, error: 'unavailable' })
  await sending
  expect(s.get().saves[key].status).toBe('uncertain')
  expect(memoryStatus(s.get(), NO_ISSUE)).toBe('pending')
  const again = vi.fn(ok)
  await expect(runSave({ ...target, key: saveKey('b', 'category'), entryIds: ['b'], change: remember }, { ...s.deps, save: again })).resolves.toBe(false)
  expect(again).not.toHaveBeenCalled()
  await runCheck(key, s.get(), { ...s.deps, reload: async () => ({ ok: true, generation: 1, entries: [entry('a', { categoryId: 'food' }), entry('b')], rules: [RULE] }) })
  expect(memoryStatus(s.get(), NO_ISSUE)).toBe('ready')
  expect(save).toHaveBeenCalledOnce()
})

it('기억과 상관없는 저장은 결과를 몰라도 기억을 막지 않는다', async () => {
  const s = screen()
  await runSave(target, { ...s.deps, save: lost })
  expect(memoryStatus(s.get(), NO_ISSUE)).toBe('ready')
})

it('해제의 결과를 모르거나 이미 바뀐 기억이면 다시 확인할 때까지 막고, 확실히 거절됐으면 막지 않는다', async () => {
  const s = screen()
  for (const status of ['sending', 'uncertain', 'checking'] as const) {
    expect(memoryStatus(s.get(), { ...NO_ISSUE, forget: { id: 'r', status, error: null } })).toBe('pending')
  }
  expect(memoryStatus(s.get(), { ...NO_ISSUE, forget: { id: 'r', status: 'failed', error: 'conflict' } })).toBe('ready')
  const forget = await runForget('r', { ...s.deps, forget: async () => ({ ok: false, error: 'changed' }) })
  expect(memoryStatus(s.get(), { ...NO_ISSUE, forget })).toBe('failed')
  // 안내를 지워도 목록을 다시 읽기 전에는 최신이 아니다.
  expect(memoryStatus(s.get(), NO_ISSUE)).toBe('checking')
})

it('다른 달에서 기억을 바꾸는 중이거나 바꾼 뒤 아직 읽지 않았으면 막는다', () => {
  const s = screen()
  expect(memoryStatus(s.get(), { ...NO_ISSUE, others: { pending: true, outdated: true } })).toBe('pending')
  expect(memoryStatus(s.get(), { ...NO_ISSUE, others: { pending: false, outdated: true } })).toBe('checking')
  expect(memoryStatus(s.get(), { ...NO_ISSUE, readFailed: true, others: { pending: false, outdated: true } })).toBe('failed')
  // 목록을 읽지 못했어도 기억이 그대로인 것을 알면 막지 않는다.
  expect(memoryStatus(s.get(), { ...NO_ISSUE, readFailed: true })).toBe('ready')
})
