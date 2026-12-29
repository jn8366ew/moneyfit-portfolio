// 비로그인 랜딩 월간 예시(UI 가이드 D1)의 고정된 가상 자료와 1회 재생 규칙.
// 사용자 정보나 거래를 조회하지 않는다. 화면 요소는 monthly-example.tsx가 그린다.

export const EXAMPLE = {
  month: '2026년 6월',
  days: 30,
  spend: 2_000_000,
  /** 고정비는 아래 대분류 금액에 이미 들어 있다. */
  fixed: 800_000,
  daily: 40_000,
  /** 지난달 같은 기간의 확인된 소비. */
  previous: 2_250_000,
  /** 금액이 큰 순서이며 도넛 조각과 행의 순서다. */
  categories: [
    { name: '주거', amount: 700_000 },
    { name: '식비', amount: 500_000 },
    { name: '쇼핑', amount: 360_000 },
    { name: '교통', amount: 240_000 },
    { name: '문화·여가', amount: 200_000 },
  ],
} as const

export const DURATION_MS = 1_600

export type ExampleRow = { name: string; amount: number; share: number }
/** 모든 금액·비중과 도넛 조각, 증감 표시는 하나의 진행률(0~1)을 함께 쓴다. */
export type ExampleFrame = { progress: number; spend: number; fixed: number; daily: number; rows: ExampleRow[] }

/** 처음에 빠르게 움직이고 끝에서 부드럽게 감속한다. */
const easeOut = (t: number) => 1 - (1 - t) ** 3
/** 끝자리가 계속 바뀌어 어지럽지 않도록 1,000원 단위로 올린다. */
const won = (value: number) => Math.round(value / 1_000) * 1_000

/** 재생을 시작하고 elapsed(ms)가 지난 시점의 화면 값. */
export function exampleFrame(elapsed: number): ExampleFrame {
  const progress = easeOut(Math.min(1, Math.max(0, elapsed / DURATION_MS)))
  return {
    progress,
    spend: won(EXAMPLE.spend * progress),
    fixed: won(EXAMPLE.fixed * progress),
    daily: won(EXAMPLE.daily * progress),
    rows: EXAMPLE.categories.map(({ name, amount }) => ({
      name,
      amount: won(amount * progress),
      share: Math.round((amount / EXAMPLE.spend) * 100 * progress),
    })),
  }
}

export const FINAL_FRAME = exampleFrame(DURATION_MS)

export type Visibility = { isIntersecting: boolean; intersectionRatio: number; visibleHeight: number; rootHeight: number }
export type PlaybackEnv = {
  reducedMotion: () => boolean
  /** 예시가 화면에 들어온 정도를 알린다. 지원하지 않는 브라우저면 null이다. 돌려준 함수로 관찰을 끝낸다. */
  observe: ((onChange: (entry: Visibility) => void) => () => void) | null
  requestFrame: (run: (now: number) => void) => number
  cancelFrame: (handle: number) => void
}

/** 예시의 30%가 보이거나, 화면이 낮으면 화면 절반을 예시가 채울 때 보인 것으로 본다. */
const seen = (entry: Visibility) =>
  entry.isIntersecting && (entry.intersectionRatio >= 0.3 || entry.visibleHeight >= entry.rootHeight / 2)

/**
 * 처음 보일 때 한 번만 재생하고 지난 시간을 onElapsed로 알린다. 시작하면 관찰을 끝내 다시 재생하지 않는다.
 * 동작 줄이기 설정이거나 관찰할 수 없으면 바로 최종 시점을 알린다. 돌려준 함수로 정리한다.
 */
export function playOnce(env: PlaybackEnv, onElapsed: (elapsed: number) => void): () => void {
  if (env.reducedMotion() || !env.observe) {
    onElapsed(DURATION_MS)
    return () => {}
  }
  let frame: number | null = null
  let start: number | null = null
  let started = false

  const step = (now: number) => {
    frame = null
    start ??= now
    const elapsed = env.reducedMotion() ? DURATION_MS : Math.min(now - start, DURATION_MS)
    onElapsed(elapsed)
    if (elapsed < DURATION_MS) frame = env.requestFrame(step)
  }

  onElapsed(0)
  const disconnect = env.observe((entry) => {
    if (started || !seen(entry)) return
    started = true
    disconnect()
    if (env.reducedMotion()) onElapsed(DURATION_MS)
    else frame = env.requestFrame(step)
  })
  return () => {
    disconnect()
    if (frame !== null) env.cancelFrame(frame)
  }
}
