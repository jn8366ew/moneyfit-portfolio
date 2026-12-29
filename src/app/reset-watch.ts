// 열려 있는 화면의 자료가 초기화로 지워졌는지 감시한다. 이 브라우저에서 보낸 초기화의 신호(reset-signal.ts)가
// 화면의 세대에 걸릴 때만 서버에 현재 세대를 묻는다. 신호가 없으면 탭 전환이나 파일 선택에서 아무것도 하지 않는다.
import { clearResetMark, isResetHeld, readResetMarks } from './reset-signal'

/** checking·failed 동안은 자료를 가린다. 입력은 그대로 둔다. changed는 원장이 초기화된 뒤라 화면을 닫아야 한다. */
export type CoverState = 'open' | 'checking' | 'failed' | 'changed'

export type WatchSignals = {
  window: EventTarget
  document: EventTarget & { visibilityState: DocumentVisibilityState; cookie: string }
  channel: Partial<Pick<EventTarget, 'addEventListener' | 'removeEventListener'>> | null
}

/** 보낸 초기화가 아직 처리 중일 수 있는 시간. 이 동안은 탭을 오가지 않아도 되풀이해 확인한다. */
const PENDING_MS = 60_000
const RETRY_MS = 5_000
/** 이만큼 지났는데 세대가 그대로면 그 요청은 끝내 처리되지 않았다. */
const EXPIRED_MS = 10 * 60_000

export function watchReset(
  generation: number,
  { window: win, document: doc, channel }: WatchSignals,
  { read, onState }: {
    /** 서버의 현재 세대. 확인하지 못하면 null이다. */
    read: () => Promise<number | null>
    onState: (state: CoverState) => void
  },
): { check: () => void; stop: () => void } {
  let state: CoverState = 'open'
  let stopped = false
  let latestRun = 0
  let timer: ReturnType<typeof setTimeout> | undefined
  const set = (next: CoverState) => {
    if (next === state) return
    state = next
    onState(next)
  }

  const run = async (quiet: boolean) => {
    if (stopped || state === 'changed' || isResetHeld()) return
    clearTimeout(timer)
    const id = (latestRun += 1)
    const marks = readResetMarks(doc.cookie).filter((mark) => mark.generation >= generation)
    if (marks.length === 0) return set('open')
    if (!quiet) set('checking')
    const latest = await read().catch(() => null)
    if (stopped || id !== latestRun) return
    const now = Date.now()
    if (latest === null) {
      if (!quiet) return set('failed')
    } else if (latest !== generation) {
      return set('changed')
    } else {
      set('open')
      for (const mark of marks) if (now - mark.at > EXPIRED_MS) clearResetMark(doc, mark.id)
    }
    // 여러 탭에서 보냈으면 가장 늦게 보낸 요청이 끝날 때까지 지켜본다.
    if (marks.some((mark) => now - mark.at < PENDING_MS)) timer = setTimeout(() => void run(true), RETRY_MS)
  }
  const check = () => void run(false)
  const onVisible = () => {
    if (doc.visibilityState === 'visible') check()
  }

  channel?.addEventListener?.('message', check)
  doc.addEventListener('visibilitychange', onVisible)
  win.addEventListener('focus', check)
  check()

  return {
    check,
    stop: () => {
      stopped = true
      clearTimeout(timer)
      channel?.removeEventListener?.('message', check)
      doc.removeEventListener('visibilitychange', onVisible)
      win.removeEventListener('focus', check)
    },
  }
}
