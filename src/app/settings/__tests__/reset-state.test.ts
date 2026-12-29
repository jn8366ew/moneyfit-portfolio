import { expect, it, vi } from 'vitest'
import type { ResetPreviews } from '../../../domain/ledger-reset'
import type { ResetActionResult, ResetPreviewsResult } from '../../reset-actions'
import { type ResetState, checkReset, initReset, resetReducer, runReset } from '../reset-state'

const RECORDS = { entries: 3, evidence: 4, files: 3, jobs: 2, classified: 2, notes: 1 }
const NONE = { entries: 0, evidence: 0, files: 0, jobs: 0, classified: 0, notes: 0 }
const SETTINGS = { instruments: 2, periods: 0, categories: 0, categoryRules: 5, kindRules: 1 }
const previews = (generation = 1, records = RECORDS, mark = 'a'): ResetPreviews => ({
  entries: { scope: 'entries', generation, comparison: mark.repeat(64), deleted: records, kept: { ...SETTINGS, defaultCategories: 51 } },
  all: { scope: 'all', generation, comparison: 'f'.repeat(64), deleted: { ...records, ...SETTINGS }, kept: { defaultCategories: 51 } },
})
const opened = (phrase = '초기화', scope: 'entries' | 'all' = 'entries') =>
  resetReducer(resetReducer(initReset(previews()), { type: 'opened', scope, token: 1 }), { type: 'typed', phrase })

/** 상태를 이어 가며 동작을 실행한다. */
function drive(start: ResetState) {
  const box = { state: start }
  return { box, dispatch: (action: Parameters<typeof resetReducer>[1]) => void (box.state = resetReducer(box.state, action)) }
}
const run = async (start: ResetState, reply: () => Promise<ResetActionResult>) => {
  const { box, dispatch } = drive(start)
  const reset = vi.fn(reply)
  await runReset(box.state, { reset, dispatch, lock: { current: false }, newId: () => 'r1' })
  return { box, dispatch, reset }
}
const loaded = (previews: ResetPreviews, completed: 'entries' | 'all' | null = null): ResetPreviewsResult => ({ ok: true, previews, completed })
const check = async (start: ResetState, reply: ResetPreviewsResult | null) => {
  const { box, dispatch } = drive(start)
  const load = vi.fn(async () => reply ?? Promise.reject(new Error('x')))
  await checkReset(box.state, { load, dispatch })
  // 응답을 잃은 요청이 있으면 그 요청의 완료 기록을 묻는다.
  if (load.mock.calls.length > 0) expect(load).toHaveBeenCalledExactlyOnceWith(start.sent?.requestId)
  return box.state
}

it('문구가 정확할 때만 화면에서 본 세대와 비교값으로 한 번 보내고 끝나면 작업을 남긴다', async () => {
  for (const phrase of ['', '초기', '초기화 ']) expect((await run(opened(phrase), async () => ({ ok: true, status: 'reset' }))).reset).not.toHaveBeenCalled()
  const { box, reset } = await run(opened(), async () => ({ ok: true, status: 'reset' }))
  expect(reset).toHaveBeenCalledExactlyOnceWith({ scope: 'entries', generation: 1, confirmation: '초기화', comparison: 'a'.repeat(64), requestId: 'r1' })
  expect(box.state).toMatchObject({ dialog: null, done: 'response' })
})

it('처리 중에는 두 번째 클릭, 입력, 닫기와 다른 작업 열기를 무시한다', async () => {
  const { box, dispatch } = drive(opened())
  let finish: (value: ResetActionResult) => void = () => {}
  const reset = vi.fn(() => new Promise<ResetActionResult>((resolve) => (finish = resolve)))
  const lock = { current: false }
  const before = box.state
  const first = runReset(before, { reset, dispatch, lock, newId: () => 'r1' })
  // 화면이 갱신되기 전의 상태로 한 번 더 눌러도 보내지 않는다.
  await runReset(before, { reset, dispatch, lock, newId: () => 'r1' })
  const busy = box.state
  dispatch({ type: 'typed', phrase: '' })
  dispatch({ type: 'closed' })
  dispatch({ type: 'opened', scope: 'all', token: 2 })
  expect(box.state).toBe(busy)
  finish({ ok: true, status: 'reset' })
  await first
  expect(reset).toHaveBeenCalledTimes(1)
  expect(box.state.done).toBe('response')
})

it('대상이 달라지면 최신 건수로 바꾸고 문구를 다시 입력받는다', async () => {
  // 전체 초기화 카드도 같은 시점의 내용으로 함께 바뀐다.
  const latest = previews(1, { ...RECORDS, entries: 9 }, 'b')
  const { box } = await run(opened(), async () => ({ ok: true, status: 'needs_review', previews: latest }))
  expect(box.state.dialog).toMatchObject({ status: 'ready', notice: 'changed', phrase: '' })
  expect(box.state.previews).toEqual(latest)
  expect(box.state.done).toBeNull()
})

it('거절된 요청은 이유를 남기고, 다시 불러온 뒤에만 다시 보낼 수 있다', async () => {
  const { box } = await run(opened(), async () => ({ ok: false, error: 'changed' }))
  expect(box.state.dialog).toMatchObject({ status: 'failed', error: 'changed' })
  expect((await run(box.state, async () => ({ ok: true, status: 'reset' }))).reset).not.toHaveBeenCalled()
  const state = await check(box.state, loaded(previews(2, RECORDS, 'c')))
  expect(state.dialog).toMatchObject({ status: 'ready', notice: 'changed', phrase: '' })
  expect(state.previews.entries.generation).toBe(2)
})

it('응답을 잃으면 다시 보내지 않고 내 요청의 완료 기록을 확인한 뒤에만 끝났다고 한다', async () => {
  for (const reply of [async () => Promise.reject(new Error('x')), async () => ({ ok: false, error: 'unavailable' }) as const]) {
    const { box, reset } = await run(opened(), reply)
    expect(reset).toHaveBeenCalledTimes(1)
    expect(box.state).toMatchObject({ dialog: { status: 'uncertain' }, done: null })
    expect((await run(box.state, reply)).reset).not.toHaveBeenCalled()

    // 조회도 실패하면 모르는 상태를 유지한다.
    expect(await check(box.state, null)).toMatchObject({ dialog: { status: 'uncertain', checkFailed: true }, done: null })
    expect(await check(box.state, loaded(previews(2, NONE), 'entries'))).toMatchObject({ dialog: null, sent: null, done: 'check' })
    // 세대가 오르고 자료가 비었어도 내 요청의 기록이 없으면 끝났다고 하지 않는다.
    expect(await check(box.state, loaded(previews(2, NONE)))).toMatchObject({ dialog: { status: 'ready', notice: 'unknown', phrase: '' }, done: null })
    expect(await check(box.state, loaded(previews(1)))).toMatchObject({ dialog: { status: 'ready', notice: 'not_done', phrase: '' }, done: null, sent: null })
    expect(await check(box.state, loaded(previews(2)))).toMatchObject({ dialog: { status: 'ready', notice: 'unknown', phrase: '' }, done: null })
  }
})

it('모르는 상태에서 닫았다가 어느 작업을 열어도 결과 확인부터 하고, 보낸 요청으로 결과를 판단한다', async () => {
  const { box, dispatch } = await run(opened(), async () => ({ ok: false, error: 'unavailable' }))
  dispatch({ type: 'closed' })
  expect(box.state.dialog).toBeNull()
  dispatch({ type: 'opened', scope: 'all', token: 5 })
  expect(box.state.dialog).toMatchObject({ scope: 'all', status: 'uncertain' })
  expect((await check(box.state, loaded(previews(2, NONE), 'entries'))).done).toBe('check')
})

it('닫은 뒤 도착한 조회 결과로 확인창을 다시 열지 않는다', async () => {
  const { box, dispatch } = await run(opened(), async () => ({ ok: false, error: 'changed' }))
  let finish: (value: ResetPreviewsResult) => void = () => {}
  const loading = checkReset(box.state, { load: () => new Promise((resolve) => (finish = resolve)), dispatch })
  expect(box.state.dialog).toMatchObject({ status: 'checking' })
  dispatch({ type: 'closed' })
  finish(loaded(previews(2)))
  await loading
  expect(box.state.dialog).toBeNull()
})

it('최신 내용을 불러오지 못했으면 닫았다가 어느 작업을 다시 열어도 옛 비교값으로 실행할 수 없다', async () => {
  const { box } = await run(opened(), async () => ({ ok: false, error: 'changed' }))
  const failed = await check(box.state, null)
  expect(failed.dialog).toMatchObject({ status: 'failed', error: 'unavailable' })
  for (const scope of ['entries', 'all'] as const) {
    const again = drive(resetReducer(failed, { type: 'closed' }))
    again.dispatch({ type: 'opened', scope, token: 9 })
    again.dispatch({ type: 'typed', phrase: '초기화' })
    expect(again.box.state.dialog).toMatchObject({ scope, status: 'failed', phrase: '' })
    expect((await run(again.box.state, async () => ({ ok: true, status: 'reset' }))).reset).not.toHaveBeenCalled()
    // 다시 불러온 뒤에는 새 내용으로 확인받는다.
    const fresh = await check(again.box.state, loaded(previews(2, RECORDS, 'd')))
    expect(fresh).toMatchObject({ stale: null, dialog: { status: 'ready', notice: 'changed', phrase: '' } })
    const reopened = drive(resetReducer(fresh, { type: 'closed' }))
    reopened.dispatch({ type: 'opened', scope, token: 10 })
    expect(reopened.box.state.dialog).toMatchObject({ status: 'ready', notice: null })
  }
})
