import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { type ResetMark, holdReset, readResetMarks, releaseReset, sendReset } from '../reset-signal'
import { type CoverState, watchReset } from '../reset-watch'

const MINUTE = 60_000

/** generation 세대로 연 화면. 응답은 순서대로 직접 돌려준다. */
function screen(generation: number, cookie = '') {
  const win = new EventTarget()
  const doc = Object.assign(new EventTarget(), { visibilityState: 'visible' as DocumentVisibilityState, cookie })
  const channel = new EventTarget()
  const states: CoverState[] = []
  const replies: ((value: number | null) => void)[] = []
  const read = vi.fn(() => new Promise<number | null>((resolve) => replies.push(resolve)))
  const watch = watchReset(generation, { window: win, document: doc, channel }, { read, onState: (state) => void states.push(state) })
  const fire = {
    message: () => channel.dispatchEvent(new MessageEvent('message', { data: 'check' })),
    focus: () => win.dispatchEvent(new Event('focus')),
    visible: () => doc.dispatchEvent(new Event('visibilitychange')),
  }
  const reply = async (value: number | null) => {
    replies.shift()!(value)
    await vi.advanceTimersByTimeAsync(0)
  }
  return { doc, states, read, watch, fire, reply }
}
const [ID, OTHER_ID] = ['a0000000-0000-4000-8000-000000000001', 'a0000000-0000-4000-8000-000000000002']
const cookies = (...marks: ResetMark[]) => ['mf-sid=x', ...marks.map(({ id, generation, at }) => `${id}.mf-reset=${generation}.${at}`)].join('; ')
const mark = (generation: number, at = Date.now()) => cookies({ id: ID, generation, at })

beforeEach(() => {
  vi.useFakeTimers({ now: 1_800_000_000_000 })
})
afterEach(() => {
  releaseReset()
  vi.useRealTimers()
})

it('초기화를 보낸 적이 없거나 그 뒤의 세대로 연 화면은 탭 전환과 파일 선택에서 아무것도 하지 않는다', () => {
  for (const s of [screen(1), screen(2, mark(1))]) {
    s.fire.message()
    s.fire.focus()
    s.fire.visible()
    expect(s.read).not.toHaveBeenCalled()
    expect(s.states).toEqual([])
  }
})

it('결과를 모르는 초기화가 있으면 돌아온 순간 가리고, 지워졌으면 닫고 그대로면 다시 보여 준다', async () => {
  for (const event of ['message', 'focus', 'visible'] as const) {
    const s = screen(1)
    s.doc.cookie = mark(1)
    s.fire[event]()
    expect(s.states).toEqual(['checking'])
    await s.reply(1)
    expect(s.states).toEqual(['checking', 'open'])
    s.fire[event]()
    await s.reply(2)
    expect(s.states).toEqual(['checking', 'open', 'checking', 'changed'])
    s.fire[event]()
    expect(s.read).toHaveBeenCalledTimes(2)
  }
})

it('뒤로 가기로 옛 화면이 다시 열리면 열리는 순간 확인한다', async () => {
  const s = screen(1, mark(1))
  expect(s.states).toEqual(['checking'])
  await s.reply(2)
  expect(s.states).toEqual(['checking', 'changed'])
})

it('확인하지 못하면 자료를 보이지 않고, 다시 확인해 그대로면 화면을 되살린다', async () => {
  const s = screen(1, mark(1))
  await s.reply(null)
  expect(s.states).toEqual(['checking', 'failed'])
  s.watch.check()
  await s.reply(1)
  expect(s.states).toEqual(['checking', 'failed', 'checking', 'open'])
})

it('아직 처리 중인 초기화가 늦게 끝나면 탭을 오가지 않아도 알아채고, 확인하는 동안 화면을 가리지 않는다', async () => {
  const s = screen(1, mark(1))
  await s.reply(1)
  await vi.advanceTimersByTimeAsync(5_000)
  expect(s.read).toHaveBeenCalledTimes(2)
  expect(s.states).toEqual(['checking', 'open'])
  // 조용한 확인의 실패는 다음 차례에 다시 확인한다.
  await s.reply(null)
  await vi.advanceTimersByTimeAsync(5_000)
  await s.reply(2)
  expect(s.states).toEqual(['checking', 'open', 'changed'])
})

it('요청이 끝났을 시간이 지나면 되풀이해 확인하지 않고, 오래 지나도 그대로면 신호를 거둔다', async () => {
  const s = screen(1, mark(1, Date.now() - 2 * MINUTE))
  await s.reply(1)
  await vi.advanceTimersByTimeAsync(MINUTE)
  expect(s.read).toHaveBeenCalledTimes(1)
  expect(s.doc.cookie).toContain('mf-reset=1.')
  const old = screen(1, mark(1, Date.now() - 11 * MINUTE))
  await old.reply(1)
  expect(old.doc.cookie).toMatch(new RegExp(`^${ID}\\.mf-reset=; .*Max-Age=0`))
})

it('신호가 여러 개면 가장 늦게 보낸 것까지 지켜보고, 오래된 신호만 거둔다', async () => {
  const s = screen(1, cookies({ id: ID, generation: 1, at: Date.now() - 11 * MINUTE }, { id: OTHER_ID, generation: 1, at: Date.now() }))
  await s.reply(1)
  expect(s.doc.cookie).toMatch(new RegExp(`^${ID}\\.mf-reset=; .*Max-Age=0`))
  s.doc.cookie = cookies({ id: OTHER_ID, generation: 1, at: Date.now() })
  await vi.advanceTimersByTimeAsync(5_000)
  await s.reply(2)
  expect(s.states).toEqual(['checking', 'open', 'changed'])
  // 이전 세대의 신호가 함께 있어도 최신 세대의 신호에 걸린 화면은 확인한다.
  const mixed = screen(2, cookies({ id: ID, generation: 2, at: Date.now() }, { id: OTHER_ID, generation: 1, at: Date.now() }))
  expect(mixed.states).toEqual(['checking'])
})

it('먼저 보낸 탭이 지우지 않았다는 응답을 받은 뒤에도, 나중 요청이 끝나면 다른 탭의 이전 자료를 닫는다', async () => {
  const c = screen(1)
  const jar = new Map<string, string>()
  Object.defineProperty(c.doc, 'cookie', {
    get: () => [...jar].map(([name, value]) => `${name}=${value}`).join('; '),
    set: (line: string) => {
      const [, name, value] = /^([^=]+)=([^;]*)/.exec(line)!
      if (/max-age=0/i.test(line)) jar.delete(name)
      else jar.set(name, value)
    },
  })
  const tab = () => ({ document: c.doc, storage: { getItem: () => null, setItem: () => {}, removeItem: () => {} }, now: Date.now, announce: () => {} })
  const request = { scope: 'entries', generation: 1, confirmation: '초기화', comparison: 'c'.repeat(64) } as const
  let answer!: (outcome: never) => void
  const a = sendReset({ ...request, requestId: ID }, () => new Promise((resolve) => (answer = resolve)), tab())
  await sendReset({ ...request, requestId: OTHER_ID }, () => Promise.reject(new Error('x')), tab())
  answer({ ok: true, status: 'needs_review', previews: {} } as never)
  await a
  // C는 두 요청을 보낸 탭이 아니다. 이 시험은 한 모듈을 함께 쓰므로 가림 보류를 푼다.
  releaseReset()
  expect(readResetMarks(c.doc.cookie).map(({ id }) => id)).toEqual([OTHER_ID])
  c.fire.focus()
  await c.reply(1)
  await vi.advanceTimersByTimeAsync(5_000)
  await c.reply(2)
  expect(c.states).toEqual(['checking', 'open', 'changed'])
})

it('늦게 온 앞선 확인 결과는 버리고, 정리한 뒤에는 반응하지 않는다', async () => {
  const s = screen(1, mark(1))
  s.fire.focus()
  await s.reply(1)
  expect(s.states).toEqual(['checking'])
  await s.reply(2)
  expect(s.states).toEqual(['checking', 'changed'])
  const stopped = screen(1, mark(1))
  stopped.watch.stop()
  await stopped.reply(2)
  stopped.fire.focus()
  expect(stopped.states).toEqual(['checking'])
  expect(stopped.read).toHaveBeenCalledTimes(1)
})

it('초기화를 보내고 결과를 안내하는 탭은 자신의 화면을 가리지 않는다', () => {
  holdReset()
  const s = screen(1, mark(1))
  s.fire.message()
  expect(s.states).toEqual([])
  releaseReset()
  s.fire.focus()
  expect(s.states).toEqual(['checking'])
})
