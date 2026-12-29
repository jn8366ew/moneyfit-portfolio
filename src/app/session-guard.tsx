'use client'

import { type ReactNode, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { readMarkerCookie } from '../domain/session-marker'
import { isResetHeld } from './reset-signal'
import { type CoverState, watchReset } from './reset-watch'

// 같은 브라우저의 다른 탭에서 로그아웃하거나 다른 계정으로 로그인하면, 열려 있던 보호 화면의 내용을 즉시 지우고
// 다시 불러와 서버가 현재 세션과 승인 상태를 판정하게 한다. 이 파일은 권한을 판단하지 않는다.
// 신호에는 고정 문자열만 싣고, 비교하는 세션 표식(mf-sid)은 토큰·사용자 ID가 아닌 무작위 값이다.

export const SESSION_CHANNEL = 'mf-session'
const SIGNAL = 'check'
/**
 * document.cookie에서 세션 표식을 읽는다. 없거나 형식이 다르면 null이다.
 * 서버(loadGate)와 같은 해석·판정 기준을 써야 같은 세션을 다르게 보지 않는다(Codex 최종 검토 m4).
 */
export function readMarker(cookie: string): string | null {
  return readMarkerCookie(cookie)
}

type Channel = Pick<BroadcastChannel, 'postMessage' | 'close'> & Partial<Pick<EventTarget, 'addEventListener' | 'removeEventListener'>>

export type SessionSignals = {
  window: EventTarget
  document: EventTarget & { visibilityState: DocumentVisibilityState; cookie: string }
  /** BroadcastChannel을 지원하지 않으면 null. 그때는 탭 복귀로만 확인한다. */
  channel: Channel | null
}

/**
 * 화면을 연 세션의 표식(marker)과 지금 브라우저의 표식을 비교해 다르면 onBlock을 한 번 부른다.
 * 확인 시점: 화면이 열릴 때, 다른 탭의 신호, 탭 복귀(visibilitychange·focus). 뒤로 가기 캐시 복원은 표식과 무관하게 차단한다.
 * 같은 세션의 갱신은 표식을 유지하므로 탭을 오가거나 파일 선택창에서 돌아와도 화면을 유지한다.
 */
export function watchSession(marker: string | null, signals: SessionSignals, onBlock: () => void): () => void {
  const { window: win, document: doc, channel } = signals
  let blocked = false
  const block = () => {
    if (blocked) return
    blocked = true
    onBlock()
  }
  const check = () => {
    if (readMarker(doc.cookie) !== marker) block()
  }
  const onVisible = () => {
    if (doc.visibilityState === 'visible') check()
  }
  const onShow = (event: Event) => {
    if ((event as PageTransitionEvent).persisted) block()
    else check()
  }

  channel?.addEventListener?.('message', check)
  doc.addEventListener('visibilitychange', onVisible)
  win.addEventListener('focus', check)
  win.addEventListener('pageshow', onShow)
  // 이 탭이 새 세션으로 열렸다면 다른 탭이 바로 확인하게 알린다.
  channel?.postMessage(SIGNAL)
  check()

  return () => {
    channel?.removeEventListener?.('message', check)
    doc.removeEventListener('visibilitychange', onVisible)
    win.removeEventListener('focus', check)
    win.removeEventListener('pageshow', onShow)
    channel?.close()
  }
}

/** 랜딩 등 보호 화면이 아닌 곳에서 세션이 바뀌었을 수 있음을 다른 탭에 알린다(로그아웃 직후 랜딩 등). */
export function announceSession(channel: Pick<BroadcastChannel, 'postMessage' | 'close'>): void {
  channel.postMessage(SIGNAL)
  channel.close()
}

function openChannel(): BroadcastChannel | null {
  return typeof BroadcastChannel === 'function' ? new BroadcastChannel(SESSION_CHANNEL) : null
}

let pageChannel: BroadcastChannel | null = null

/** 이 화면이 신호를 듣는 채널. release는 화면을 닫을 때 부른다. BroadcastChannel을 지원하지 않으면 null이다. */
export function openPageChannel(): { channel: BroadcastChannel; release: () => void } | null {
  const channel = openChannel()
  if (!channel) return null
  pageChannel = channel
  return { channel, release: () => void (pageChannel === channel && (pageChannel = null)) }
}

/**
 * 다른 탭의 보호 화면이 세션과 초기화 신호를 다시 확인하게 한다. 이 화면의 채널로 보내면 자신은 받지 않는다.
 * 자신이 받으면 새 표식을 아직 그리지 않은 화면을 새로고침해, 초기화 뒤 홈으로 가는 이동을 취소한다.
 */
export function announceCheck(): void {
  if (pageChannel) return pageChannel.postMessage(SIGNAL)
  const channel = openChannel()
  if (channel) announceSession(channel)
}

/** 원장의 현재 세대. 로그인 만료나 연결 문제로 확인하지 못하면 null이다. */
async function readGeneration(): Promise<number | null> {
  const response = await fetch('/ledger-generation', { cache: 'no-store', signal: AbortSignal.timeout(8_000) })
  if (!response.ok) return null
  const { generation } = (await response.json()) as { generation?: unknown }
  return typeof generation === 'number' ? generation : null
}

const BLOCKED_TEXT = {
  session: '로그인 상태가 바뀌어 화면을 닫았어요. 다시 확인하고 있어요.',
  reset: '원장이 초기화돼 이전 화면을 닫았어요. 새로 불러오고 있어요.',
}

/**
 * 보호 화면을 감싼다. 차단되면 내용을 즉시 숨긴 뒤 언마운트해 브라우저 메모리의 미리보기·파일명·합계를 버리고,
 * 다시 불러와 서버가 판정하게 한다(비로그인 → 랜딩, 미승인 → 승인 대기).
 * generation은 화면의 자료를 읽은 원장 세대다. 결과를 모르는 초기화가 있으면 내용을 가린 채 현재 세대를 확인하고,
 * 달라졌을 때만 차단한다. 그대로면 입력을 유지한 채 다시 보여 준다.
 */
export function SessionGuard({ marker, generation, children }: { marker: string | null; generation?: number; children: ReactNode }) {
  const box = useRef<HTMLDivElement>(null)
  const cover = useRef<HTMLDialogElement>(null)
  const recheck = useRef(() => {})
  const [opened] = useState(generation)
  const [blocked, setBlocked] = useState<keyof typeof BLOCKED_TEXT | null>(null)
  const [state, setState] = useState<CoverState>('open')
  // 뒤로 가기로 되살아난 옛 화면이 한 번이라도 그려지지 않게 그리기 전에 확인한다.
  useLayoutEffect(() => {
    const page = openPageChannel()
    const signals = { window, document, channel: page?.channel ?? null }
    let watch: ReturnType<typeof watchReset> | null = null
    const block = (reason: keyof typeof BLOCKED_TEXT) => {
      watch?.stop()
      // 리렌더를 기다리지 않고 바로 가리고 조작을 막는다.
      if (box.current) {
        box.current.style.display = 'none'
        box.current.inert = true
      }
      cover.current?.close()
      setBlocked(reason)
      window.location.reload()
    }
    const onState = (next: CoverState) => {
      if (next === 'changed') return block('reset')
      setState(next)
      const [content, dialog] = [box.current, cover.current]
      if (!content || !dialog) return
      // 화면에 열린 확인창보다 위에 덮도록 dialog를 쓴다. 내용은 남겨 두어 입력과 스크롤이 유지된다.
      if (next === 'open') {
        content.style.visibility = ''
        dialog.close()
      } else {
        if (!dialog.open) dialog.showModal()
        content.style.visibility = 'hidden'
      }
    }
    const stopSession = watchSession(marker, signals, () => block('session'))
    // 같은 화면이 새 세대의 자료로 다시 그려졌다. 화면 안에 남은 이전 세대의 상태까지 버리게 새로 연다.
    if (generation !== opened && !isResetHeld()) block('reset')
    else if (generation !== undefined) {
      watch = watchReset(generation, signals, { read: readGeneration, onState })
      recheck.current = watch.check
    }
    return () => {
      watch?.stop()
      page?.release()
      stopSession()
    }
  }, [marker, generation, opened])
  if (blocked) {
    return (
      <main className="px-6">
        <p className="lf-inline" role="status">
          {BLOCKED_TEXT[blocked]}
        </p>
      </main>
    )
  }
  return (
    <>
      <div ref={box} className="contents">
        {children}
      </div>
      <dialog
        ref={cover}
        aria-label="원장 확인"
        className="m-0 h-dvh max-h-none w-screen max-w-none content-center justify-items-center gap-4 border-0 bg-[var(--canvas-soft)] p-6 text-[var(--ink)] open:grid"
        onCancel={(e) => e.preventDefault()}
        onClose={(e) => {
          // 브라우저가 Esc로 닫아도 확인이 끝나기 전에는 내용을 조작할 수 없게 다시 연다.
          if (box.current?.style.visibility === 'hidden') e.currentTarget.showModal()
        }}
      >
        {state === 'failed' ? (
          <>
            <p className="lf-inline lf-inline--error" role="alert">
              원장이 초기화됐는지 확인하지 못해 화면을 가렸어요. 입력한 내용은 그대로 있어요.
            </p>
            <div className="lf-dialog__actions">
              <button className="lf-btn lf-btn--tertiary" type="button" onClick={() => window.location.reload()}>
                새로 불러오기
              </button>
              <button className="lf-btn lf-btn--primary" type="button" onClick={() => recheck.current()}>
                다시 확인
              </button>
            </div>
          </>
        ) : state === 'checking' ? (
          <p className="body-sm m-0" role="status">
            원장이 바뀌었는지 확인하고 있어요…
          </p>
        ) : null}
      </dialog>
    </>
  )
}

/** 랜딩에 둔다. 아무것도 그리지 않고 열릴 때 다른 탭에 확인 신호만 보낸다. */
export function SessionBeacon() {
  useEffect(announceCheck, [])
  return null
}
