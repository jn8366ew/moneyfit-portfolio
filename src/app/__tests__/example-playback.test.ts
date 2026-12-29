import { describe, expect, it, vi } from 'vitest'
import { DURATION_MS, EXAMPLE, FINAL_FRAME, type PlaybackEnv, exampleFrame, playOnce } from '../example-playback'

const sum = (values: number[]) => values.reduce((a, b) => a + b, 0)

describe('가상 자료 검산', () => {
  it('항목 합계는 2,000,000원, 비중 합계는 100%이고 각 비중은 금액과 맞는다', () => {
    expect(EXAMPLE.categories).toEqual([
      { name: '주거', amount: 700_000 },
      { name: '식비', amount: 500_000 },
      { name: '쇼핑', amount: 360_000 },
      { name: '교통', amount: 240_000 },
      { name: '문화·여가', amount: 200_000 },
    ])
    expect(sum(EXAMPLE.categories.map((c) => c.amount))).toBe(2_000_000)
    expect(EXAMPLE.spend).toBe(2_000_000)
    expect(FINAL_FRAME.rows.map((r) => r.share)).toEqual([35, 25, 18, 12, 10])
    expect(sum(FINAL_FRAME.rows.map((r) => r.share))).toBe(100)
  })

  it('고정비 제외 일평균은 (소비 − 고정비) ÷ 30일, 증감은 지난달 같은 기간과의 차이다', () => {
    expect(new Date(2026, 6, 0).getDate()).toBe(EXAMPLE.days)
    expect(EXAMPLE.fixed).toBe(800_000)
    expect(EXAMPLE.daily).toBe(40_000)
    expect((EXAMPLE.spend - EXAMPLE.fixed) / EXAMPLE.days).toBe(EXAMPLE.daily)
    expect(EXAMPLE.previous).toBe(2_250_000)
    expect(EXAMPLE.previous - EXAMPLE.spend).toBe(250_000)
    expect((((EXAMPLE.spend - EXAMPLE.previous) / EXAMPLE.previous) * 100).toFixed(1)).toBe('-11.1')
  })
})

describe('시점별 화면 값', () => {
  const times = Array.from({ length: 101 }, (_, i) => (DURATION_MS * i) / 100)
  const frames = times.map(exampleFrame)

  it('전체 재생은 1.6초이고 모든 값이 0에서 시작해 정확한 최종값으로 끝난다', () => {
    expect(DURATION_MS).toBe(1_600)
    const start = exampleFrame(0)
    expect([start.progress, start.spend, start.fixed, start.daily]).toEqual([0, 0, 0, 0])
    expect(start.rows.every((r) => r.amount === 0 && r.share === 0)).toBe(true)
    expect(exampleFrame(-1)).toEqual(start)
    expect(exampleFrame(DURATION_MS - 100).progress).toBeLessThan(1)
    expect(exampleFrame(DURATION_MS)).toEqual(FINAL_FRAME)
    expect(exampleFrame(DURATION_MS * 10)).toEqual(FINAL_FRAME)
    expect(FINAL_FRAME).toMatchObject({ progress: 1, spend: 2_000_000, fixed: 800_000, daily: 40_000 })
    expect(FINAL_FRAME.rows.map((r) => r.amount)).toEqual(EXAMPLE.categories.map((c) => c.amount))
  })

  it('재생 초반부터 모든 지표와 다섯 항목이 함께 진행한다', () => {
    const early = exampleFrame(100)
    for (const value of [early.progress, early.spend, early.fixed, early.daily, ...early.rows.flatMap((r) => [r.amount, r.share])]) {
      expect(value).toBeGreaterThan(0)
    }
    expect(early.spend).toBeLessThan(EXAMPLE.spend)
  })

  it('모든 금액과 비중은 하나의 진행률로 계산한다', () => {
    for (const f of frames) {
      // 금액은 1,000원, 비중은 1% 단위로 반올림해 표시하므로 그 절반까지 어긋난다.
      expect(Math.abs(f.spend - EXAMPLE.spend * f.progress)).toBeLessThanOrEqual(500)
      expect(Math.abs(f.fixed - EXAMPLE.fixed * f.progress)).toBeLessThanOrEqual(500)
      expect(Math.abs(f.daily - EXAMPLE.daily * f.progress)).toBeLessThanOrEqual(500)
      f.rows.forEach((row, i) => {
        const { amount } = EXAMPLE.categories[i]
        expect(Math.abs(row.amount - amount * f.progress)).toBeLessThanOrEqual(500)
        expect(Math.abs(row.share - (amount / EXAMPLE.spend) * 100 * f.progress)).toBeLessThanOrEqual(0.5 + 1e-9)
      })
    }
  })

  it('진행률은 줄어들지 않고, 처음에 빠르고 끝으로 갈수록 느려진다', () => {
    const steps = frames.slice(1).map((f, i) => f.progress - frames[i].progress)
    for (const step of steps) expect(step).toBeGreaterThanOrEqual(0)
    for (let i = 1; i < steps.length; i++) expect(steps[i]).toBeLessThan(steps[i - 1])
    expect(exampleFrame(DURATION_MS / 2).progress).toBeGreaterThan(0.5)
    expect(steps[steps.length - 1]).toBeLessThan(steps[0] / 10)
  })
})

// 브라우저 대신 교차 관찰·프레임·동작 줄이기 설정만 흉내 낸다.
function browser({ reduced = false, observer = true } = {}) {
  let notify: ((entry: { isIntersecting: boolean; intersectionRatio: number; visibleHeight: number; rootHeight: number }) => void) | null = null
  const disconnect = vi.fn(() => {
    notify = null
  })
  const queue = new Map<number, (now: number) => void>()
  let id = 0
  const motion = { reduced }
  const env: PlaybackEnv = {
    reducedMotion: () => motion.reduced,
    observe: observer
      ? (onChange) => {
          notify = onChange
          return disconnect
        }
      : null,
    requestFrame: (run) => {
      queue.set(++id, run)
      return id
    },
    cancelFrame: (handle) => void queue.delete(handle),
  }
  return {
    env,
    motion,
    disconnect,
    pending: () => queue.size,
    observing: () => notify !== null,
    see: (ratio: number, visibleHeight = ratio * 600, rootHeight = 800) =>
      notify?.({ isIntersecting: ratio > 0, intersectionRatio: ratio, visibleHeight, rootHeight }),
    tick: (now: number) => {
      const runs = [...queue.values()]
      queue.clear()
      for (const run of runs) run(now)
    },
  }
}

describe('처음 보일 때 한 번 재생', () => {
  it('보이기 전에는 0에서 기다리고, 보이면 시작·중간·종료 순서로 진행한다', () => {
    const b = browser()
    const onElapsed = vi.fn()
    playOnce(b.env, onElapsed)
    expect(onElapsed.mock.calls).toEqual([[0]])
    b.see(0)
    b.see(0.05)
    expect(b.pending()).toBe(0)
    b.see(0.5)
    b.tick(5_000)
    b.tick(5_800)
    expect(onElapsed).toHaveBeenLastCalledWith(800)
    b.tick(6_616)
    expect(onElapsed).toHaveBeenLastCalledWith(DURATION_MS)
    expect(b.pending()).toBe(0)
  })

  it('시작하면 관찰을 끝내 다시 보여도 재생하지 않는다', () => {
    const b = browser()
    const onElapsed = vi.fn()
    playOnce(b.env, onElapsed)
    b.see(1)
    expect(b.disconnect).toHaveBeenCalledTimes(1)
    expect(b.observing()).toBe(false)
    b.tick(0)
    b.tick(DURATION_MS)
    const calls = onElapsed.mock.calls.length
    b.see(0)
    b.see(1)
    b.tick(9_000)
    expect(onElapsed).toHaveBeenCalledTimes(calls)
  })

  it('화면이 낮아 예시가 다 들어오지 않아도 화면 절반을 채우면 재생한다', () => {
    const b = browser()
    playOnce(b.env, vi.fn())
    b.see(0.15, 135, 300)
    expect(b.pending()).toBe(0)
    b.see(0.2, 180, 300)
    expect(b.pending()).toBe(1)
  })

  it('동작 줄이기 설정이거나 관찰을 지원하지 않으면 움직이지 않고 최종값을 보여 준다', () => {
    for (const b of [browser({ reduced: true }), browser({ observer: false })]) {
      const onElapsed = vi.fn()
      playOnce(b.env, onElapsed)
      expect(onElapsed.mock.calls).toEqual([[DURATION_MS]])
      expect(b.pending()).toBe(0)
      expect(b.observing()).toBe(false)
    }
  })

  it('재생 중이나 대기 중에 동작 줄이기를 켜면 최종값에서 멈춘다', () => {
    const b = browser()
    const onElapsed = vi.fn()
    playOnce(b.env, onElapsed)
    b.see(1)
    b.tick(0)
    b.motion.reduced = true
    b.tick(16)
    expect(onElapsed).toHaveBeenLastCalledWith(DURATION_MS)
    expect(b.pending()).toBe(0)

    const waiting = browser()
    const onWaiting = vi.fn()
    playOnce(waiting.env, onWaiting)
    waiting.motion.reduced = true
    waiting.see(1)
    expect(onWaiting.mock.calls).toEqual([[0], [DURATION_MS]])
    expect(waiting.pending()).toBe(0)
  })

  it('정리하면 관찰과 예약한 프레임을 모두 멈춘다', () => {
    const waiting = browser()
    playOnce(waiting.env, vi.fn())()
    expect(waiting.observing()).toBe(false)

    const playing = browser()
    const stop = playOnce(playing.env, vi.fn())
    playing.see(1)
    playing.tick(0)
    stop()
    expect(playing.pending()).toBe(0)
  })
})
