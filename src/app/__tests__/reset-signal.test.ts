import { afterEach, expect, it, vi } from 'vitest'
import type { ResetActionResult } from '../reset-actions'
import { clearResetMark, isResetHeld, readResetMarks, releaseReset, sendReset, takeResetRequest, writeResetMark } from '../reset-signal'

// 이름별로 값을 보관하는 브라우저 쿠키를 흉내 낸다.
function browser(initial: Record<string, string> = {}) {
  const jar = new Map(Object.entries(initial))
  const written: string[] = []
  const document = {
    get cookie() {
      return [...jar].map(([name, value]) => `${name}=${value}`).join('; ')
    },
    set cookie(line: string) {
      written.push(line)
      const [, name, value] = /^([^=]+)=([^;]*)/.exec(line)!
      if (/max-age=0/i.test(line)) jar.delete(name)
      else jar.set(name, value)
    },
  }
  const items = new Map<string, string>()
  const storage = { getItem: (key: string) => items.get(key) ?? null, setItem: (key: string, value: string) => void items.set(key, value), removeItem: (key: string) => void items.delete(key) }
  return { document, storage, written, items }
}
const ID = 'a0000000-0000-4000-8000-000000000001'
const OTHER_ID = 'a0000000-0000-4000-8000-000000000002'
const REQUEST = { scope: 'entries', generation: 3, confirmation: '초기화', comparison: 'c'.repeat(64), requestId: ID } as const

afterEach(releaseReset)

it('신호는 요청마다 따로 두고 세대와 보낸 시각만 담으며, 형식이 다르면 없는 것으로 본다', () => {
  const { document, written } = browser({ 'mf-sid': 'x' })
  const [mine, other] = [{ id: ID, generation: 3, at: 1700 }, { id: OTHER_ID, generation: 3, at: 1700 }]
  writeResetMark(document, mine)
  writeResetMark(document, other)
  expect(readResetMarks(document.cookie)).toEqual([mine, other])
  expect(written[0]).toMatch(new RegExp(`^${ID}\\.mf-reset=3\\.1700; Path=/; Max-Age=\\d+; SameSite=Lax`))
  clearResetMark(document, ID)
  expect(readResetMarks(document.cookie)).toEqual([other])
  clearResetMark(document, OTHER_ID)
  expect(document.cookie).toBe('mf-sid=x')
  const name = `${ID}.mf-reset`
  for (const cookie of ['', 'mf-reset=3.1', `${name}=`, `${name}=a.b`, `x${name}=3.1`, `${name}=3`, `${name}=3.1x`]) expect(readResetMarks(cookie), cookie).toEqual([])
})

it('보내기 전에 신호와 요청 ID를 남기고, 응답을 잃어도 신호가 남은 채 다른 탭에 알린다', async () => {
  for (const reply of [async () => Promise.reject(new Error('x')), async () => ({ ok: false, error: 'unavailable' }) as const]) {
    const b = browser()
    const events: string[] = []
    const reset = vi.fn(() => {
      events.push(`send ${readResetMarks(b.document.cookie)[0]?.generation} ${isResetHeld()}`)
      return reply()
    })
    const outcome = await sendReset(REQUEST, reset, { ...b, now: () => 50, announce: () => void events.push('announce') })
    expect(outcome).toEqual({ ok: false, error: 'unavailable' })
    expect(events).toEqual(['announce', 'send 3 true', 'announce'])
    expect(reset).toHaveBeenCalledExactlyOnceWith(REQUEST)
    expect(readResetMarks(b.document.cookie)).toEqual([{ id: ID, generation: 3, at: 50 }])
    // 신호를 보낸 탭은 결과를 직접 안내하므로 자신의 화면은 가리지 않는다.
    expect(isResetHeld()).toBe(true)
    expect(takeResetRequest(b.storage)).toBe(ID)
  }
})

it('지우지 않은 것이 확실할 때만 신호를 거둔다. 앞서 결과를 모르는 요청의 신호는 그대로 둔다', async () => {
  const review = { ok: true, status: 'needs_review', previews: {} } as unknown as ResetActionResult
  const send = async (b: ReturnType<typeof browser>, outcome: ResetActionResult) => sendReset(REQUEST, async () => outcome, { ...b, now: () => 50, announce: () => {} })
  for (const outcome of [review, { ok: false, error: 'invalid' }] as ResetActionResult[]) {
    const b = browser()
    await send(b, outcome)
    expect(readResetMarks(b.document.cookie)).toEqual([])
    expect(takeResetRequest(b.storage)).toBeNull()
    // 앞선 신호는 시각까지 그대로다. 세대가 더 낮아도 그 세대의 화면이 남아 있을 수 있다.
    const earlier = [{ id: OTHER_ID, generation: 3, at: 1 }, { id: OTHER_ID.replace(/2$/, '3'), generation: 2, at: 1 }]
    for (const mark of earlier) writeResetMark(b.document, mark)
    await send(b, outcome)
    expect(readResetMarks(b.document.cookie)).toEqual(earlier)
  }
  // 성공했거나 세대가 이미 달라졌으면 옛 화면을 닫아야 한다.
  for (const outcome of [{ ok: true, status: 'reset' }, { ok: false, error: 'changed' }] as ResetActionResult[]) {
    const b = browser()
    await send(b, outcome)
    expect(readResetMarks(b.document.cookie)).toEqual([{ id: ID, generation: 3, at: 50 }])
  }
})

// 두 탭이 같은 쿠키를 쓴다. A의 응답이 오기 전에 B가 보내고, B의 응답은 잃는다.
const crossing = async (settled: ResetActionResult, { sameTime = false, otherGeneration = 3 } = {}) => {
  const b = browser()
  const signals = { ...b, announce: () => {} }
  let answer!: (outcome: ResetActionResult) => void
  const first = sendReset(REQUEST, () => new Promise((resolve) => (answer = resolve)), { ...signals, now: () => 50 })
  await sendReset({ ...REQUEST, generation: otherGeneration, requestId: OTHER_ID }, () => Promise.reject(new Error('x')), { ...signals, storage: browser().storage, now: () => (sameTime ? 50 : 60) })
  const sent = readResetMarks(b.document.cookie)
  answer(settled)
  await first
  return { sent, left: readResetMarks(b.document.cookie) }
}
const NEEDS_REVIEW = { ok: true, status: 'needs_review', previews: {} } as unknown as ResetActionResult

it('먼저 보낸 요청의 늦은 응답이 나중에 보낸 요청의 신호를 지우지 않는다. 보낸 시각이 같아도 같다', async () => {
  for (const settled of [NEEDS_REVIEW, { ok: false, error: 'invalid' }] as ResetActionResult[]) {
    for (const sameTime of [false, true]) {
      const { sent, left } = await crossing(settled, { sameTime })
      expect(sent.map(({ id }) => id)).toEqual([ID, OTHER_ID])
      expect(left).toEqual([{ id: OTHER_ID, generation: 3, at: sameTime ? 50 : 60 }])
    }
  }
})

it('이전 세대로 보낸 요청이 최신 세대로 보낸 요청의 신호를 가리지 않는다', async () => {
  const { left } = await crossing({ ok: false, error: 'unavailable' }, { otherGeneration: 2 })
  expect(left.map(({ generation }) => generation)).toEqual([3, 2])
})

it('초기화가 끝나면 그 신호가 대신하는 같은 세대까지의 신호를 정리하고, 더 새로운 세대의 신호는 둔다', async () => {
  const same = await crossing({ ok: true, status: 'reset' })
  expect(same.left).toEqual([{ id: ID, generation: 3, at: 50 }])
  const newer = await crossing({ ok: true, status: 'reset' }, { otherGeneration: 4 })
  expect(newer.left.map(({ id }) => id)).toEqual([ID, OTHER_ID])
})

it('요청 ID는 한 번만 꺼낼 수 있고, 저장소를 쓸 수 없어도 초기화는 보낸다', async () => {
  const b = browser()
  await sendReset(REQUEST, async () => ({ ok: true, status: 'reset' }), { ...b, now: () => 1, announce: () => {} })
  expect(takeResetRequest(b.storage)).toBe(ID)
  expect(takeResetRequest(b.storage)).toBeNull()
  const blocked = () => {
    throw new Error('x')
  }
  const storage = { getItem: blocked, setItem: blocked, removeItem: blocked }
  await expect(sendReset(REQUEST, async () => ({ ok: true, status: 'reset' }), { ...b, storage, now: () => 1, announce: () => {} })).resolves.toMatchObject({ ok: true })
  expect(takeResetRequest(storage)).toBeNull()
})
