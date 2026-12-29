// 홈의 월 선택과 근거 목록 규칙. 늦은 응답이 최신 선택을 덮지 않고, 이전 달 금액을 남기지 않는다.
import { expect, it, vi } from 'vitest'
import { monthData } from '../../../../tests/support/month-data'
import { DEFAULT_CONDITIONS } from '../../../domain/entry-conditions'
import type { MonthResult } from '../../month-actions'
import { type HomeAction, type HomeState, homeReducer, initHome, latestOnly, otherMemory } from '../home-state'

const run = (state: HomeState, ...actions: HomeAction[]) => actions.reduce(homeReducer, state)
const december = monthData()
const november = monthData({ month: '2026-11', rows: [] })
const october = monthData({ month: '2026-10', rows: [] })
const ok = (data: typeof december): MonthResult => ({ ok: true, ...data })
const start = () => initHome(december)
const failed: MonthResult = { ok: false, error: 'unavailable' }

it('달을 바꾸는 동안 이전 금액을 남기지 않고, 늦게 온 이전 요청의 응답은 버린다', () => {
  const loading = run(start(), { type: 'requested', month: '2026-11', request: 1, keep: false })
  expect(loading).toMatchObject({ month: '2026-11', data: null, status: 'loading', panel: null })
  const newer = run(loading, { type: 'requested', month: '2026-10', request: 2, keep: false })
  expect(run(newer, { type: 'received', request: 1, result: ok(november) })).toBe(newer)
  const done = run(newer, { type: 'received', request: 2, result: ok(october) })
  expect(done).toMatchObject({ month: '2026-10', status: 'ready', data: { month: '2026-10' } })
  expect(run(done, { type: 'received', request: 1, result: ok(november) })).toBe(done)
})

it('조회에 실패하면 고른 달을 유지하고 0원 대신 실패로 둔다', () => {
  const state = run(start(), { type: 'requested', month: '2026-11', request: 1, keep: false }, { type: 'received', request: 1, result: failed })
  expect(state).toMatchObject({ month: '2026-11', data: null, status: 'failed', error: 'unavailable' })
})

it('저장한 뒤 다시 읽은 합계는 보고 있는 달에만 넣고, 그 전에 보낸 조회의 응답은 버린다', () => {
  const saved = monthData({ rows: [] })
  expect(run(start(), { type: 'refreshed', data: saved }).data).toBe(saved)
  const away = run(start(), { type: 'requested', month: '2026-11', request: 1, keep: false })
  expect(run(away, { type: 'refreshed', data: saved })).toBe(away)
  // 돌아온 달을 읽는 중에 저장이 끝나 더 새로운 자료가 먼저 왔다.
  const back = run(away, { type: 'requested', month: '2026-12', request: 2, keep: false }, { type: 'refreshed', data: saved })
  expect(back).toMatchObject({ status: 'ready', totals: 'ready' })
  expect(run(back, { type: 'received', request: 2, result: ok(december) }).data).toBe(saved)
})

it('합계만 다시 읽지 못하면 화면의 자료를 남기고 알린다. 다시 시도해 읽으면 지운다', () => {
  const stale = run(start(), { type: 'totals', month: '2026-12', status: 'failed' })
  expect(stale).toMatchObject({ data: december, totals: 'failed' })
  expect(run(start(), { type: 'totals', month: '2026-11', status: 'failed' }).totals).toBe('ready')
  const retry = run(stale, { type: 'requested', month: '2026-12', request: 3, keep: true })
  expect(retry).toMatchObject({ data: december, status: 'ready', totals: 'refreshing' })
  expect(run(retry, { type: 'received', request: 3, result: failed })).toMatchObject({ data: december, totals: 'failed' })
  expect(run(retry, { type: 'received', request: 3, result: ok(december) }).totals).toBe('ready')
})

it('다녀온 달의 목록을 기억해 끝나지 않은 입력을 보관할 자리를 남긴다', () => {
  const state = run(start(), { type: 'requested', month: '2026-11', request: 1, keep: false }, { type: 'received', request: 1, result: ok(november) }, { type: 'unfinished', month: '2026-12', unfinished: true })
  expect(Object.keys(state.lists)).toEqual(['2026-12', '2026-11'])
  expect(state.unfinished).toEqual(['2026-12'])
  expect(run(state, { type: 'unfinished', month: '2026-12', unfinished: false }).unfinished).toEqual([])
})

it('근거 목록은 들어가기 직전 조건을 한 번만 기억하고, 돌아가면 그 조건을 다시 쓴다', () => {
  const mine = { ...DEFAULT_CONDITIONS, query: '가상', filter: 'uncategorized' as const, sort: { key: 'amount' as const, descending: false } }
  const first = run(start(), { type: 'narrowed', conditions: mine }, { type: 'opened', ref: { type: 'category', id: 'food' } }, { type: 'scoped', ref: { type: 'category', id: 'food' } })
  expect(first).toMatchObject({ conditions: DEFAULT_CONDITIONS, panel: null, scope: { ref: { type: 'category', id: 'food' }, previous: mine } })
  // 근거 목록 안에서 찾거나 다른 근거로 옮겨도 처음 조건을 지킨다.
  const second = run(first, { type: 'narrowed', conditions: { ...DEFAULT_CONDITIONS, query: '카페' } }, { type: 'scoped', ref: { type: 'spending', part: 'total' } })
  expect(second.scope?.previous).toEqual(mine)
  const back = run(second, { type: 'unscoped' })
  expect(back).toMatchObject({ scope: null, conditions: mine })
  expect(run(back, { type: 'unscoped' })).toBe(back)
})

it('검토하기는 확인 필요만 남기고, 달을 바꾸면 근거 목록에서 나와 이전 조건으로 돌아간다', () => {
  const mine = { ...DEFAULT_CONDITIONS, query: '가상' }
  const scoped = run(start(), { type: 'narrowed', conditions: mine }, { type: 'scoped', ref: { type: 'spending', part: 'card' } })
  expect(run(scoped, { type: 'reviewed' })).toMatchObject({ scope: null, conditions: { ...DEFAULT_CONDITIONS, filter: 'review' } })
  expect(run(scoped, { type: 'requested', month: '2026-11', request: 1, keep: false })).toMatchObject({ scope: null, conditions: mine })
})

it('조회가 끝나기 전에 여러 번 옮기면 기다리던 요청 중 마지막 하나만 보낸다', async () => {
  const answers: (() => void)[] = []
  const send = vi.fn((month: string) => new Promise<void>((resolve) => answers.push(() => resolve(void month))))
  const go = latestOnly(send)
  void go('2026-11')
  void go('2026-10')
  void go('2026-09')
  expect(send.mock.calls).toEqual([['2026-11']])
  answers[0]()
  await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2))
  expect(send).toHaveBeenLastCalledWith('2026-09')
  answers[1]()
  await Promise.resolve()
  await vi.waitFor(() => {
    void go('2026-08')
    expect(send).toHaveBeenLastCalledWith('2026-08')
  })
})

it('서버가 화면을 새로 만들면 보고 있는 달일 때만 바꾼다', () => {
  const next = monthData({ rows: [] })
  expect(run(start(), { type: 'served', data: next })).toMatchObject({ data: next, lists: { '2026-12': next } })
  const away = run(start(), { type: 'requested', month: '2026-11', request: 1, keep: false })
  expect(run(away, { type: 'served', data: next })).toBe(away)
})

it('한 달에서 시작하거나 끝낸 기억 변경을 다른 달에 알린다. 바꾼 달은 스스로 확인한다', () => {
  const quiet = start()
  expect(otherMemory(quiet, '2026-11')).toEqual({ pending: false, revision: 0 })
  const writing = run(quiet, { type: 'memory', month: '2026-12', pending: true })
  expect(otherMemory(writing, '2026-11')).toEqual({ pending: true, revision: 1 })
  expect(otherMemory(writing, '2026-12')).toEqual({ pending: false, revision: 0 })
  const done = run(writing, { type: 'memory', month: '2026-12', pending: false })
  expect(otherMemory(done, '2026-11')).toEqual({ pending: false, revision: 2 })
  // 같은 상태를 다시 알려도 새 변경으로 세지 않는다.
  expect(run(done, { type: 'memory', month: '2026-12', pending: false })).toBe(done)
  expect(run(quiet, { type: 'memory', month: '2026-12', pending: false })).toBe(quiet)
})
