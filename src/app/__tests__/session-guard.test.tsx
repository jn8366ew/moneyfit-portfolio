import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { SESSION_CHANNEL, SessionBeacon, SessionGuard, announceCheck, announceSession, openPageChannel, readMarker, watchSession } from '../session-guard'

// 브라우저 대신 이벤트만 흉내 낸다. 다른 탭의 신호는 채널 메시지로, 탭 복귀는 visibilitychange·focus로 들어온다.
function browser(cookie: string) {
  const win = new EventTarget()
  const doc = Object.assign(new EventTarget(), { visibilityState: 'visible' as DocumentVisibilityState, cookie })
  const channel = Object.assign(new EventTarget(), { postMessage: vi.fn(), close: vi.fn() })
  const fire = {
    message: () => channel.dispatchEvent(new MessageEvent('message', { data: 'check' })),
    visible: () => {
      doc.visibilityState = 'visible'
      doc.dispatchEvent(new Event('visibilitychange'))
    },
    hidden: () => {
      doc.visibilityState = 'hidden'
      doc.dispatchEvent(new Event('visibilitychange'))
    },
    focus: () => win.dispatchEvent(new Event('focus')),
    pageshow: (persisted: boolean) => win.dispatchEvent(Object.assign(new Event('pageshow'), { persisted })),
  }
  return { win, doc, channel, fire }
}

const A1 = 'A1aaaaaaaaaaaaaaaaaaaa'
const B9 = 'B9bbbbbbbbbbbbbbbbbbbb'

describe('세션 표식 읽기', () => {
  it('쿠키 문자열에서 유효한 mf-sid 값만 읽고, 없거나 형식이 다르면 null이다', () => {
    expect(readMarker(`a=1; mf-sid=${A1}; b=2`)).toBe(A1)
    expect(readMarker('mf-sid=x')).toBeNull()
    expect(readMarker(`xmf-sid=${A1}; a=1`)).toBeNull()
    expect(readMarker('')).toBeNull()
    expect(readMarker('mf-sid=')).toBeNull()
  })
})

describe('서버와 같은 기준으로 비교 (Codex 최종 검토 m4)', () => {
  it('형식이 잘못된 표식이 남아 서버가 표식 없음으로 판정한 화면은 다시 불러오지 않는다', () => {
    const b = browser('mf-sid=bad')
    const onBlock = vi.fn()
    watchSession(null, { window: b.win, document: b.doc, channel: b.channel }, onBlock)
    b.fire.message()
    b.fire.focus()
    b.fire.visible()
    b.fire.pageshow(false)
    expect(onBlock).not.toHaveBeenCalled()
  })

  it('URL 인코딩된 표식은 서버처럼 디코딩해 비교한다', () => {
    const b = browser('mf-sid=%41' + A1.slice(1))
    const onBlock = vi.fn()
    watchSession(A1, { window: b.win, document: b.doc, channel: b.channel }, onBlock)
    b.fire.focus()
    expect(onBlock).not.toHaveBeenCalled()
  })

  it('잘못된 표식이 있어도 다른 탭의 로그인으로 유효한 표식이 생기면 차단한다', () => {
    const b = browser('mf-sid=bad')
    const onBlock = vi.fn()
    watchSession(null, { window: b.win, document: b.doc, channel: b.channel }, onBlock)
    b.doc.cookie = `mf-sid=${B9}`
    b.fire.message()
    expect(onBlock).toHaveBeenCalledTimes(1)
  })
})

describe('다른 탭의 로그아웃·계정 전환 감시', () => {
  it('같은 세션이면 다른 탭 신호·탭 복귀·파일 선택창 복귀(focus)에도 화면을 유지한다', () => {
    const b = browser(`mf-sid=${A1}`)
    const onBlock = vi.fn()
    watchSession(A1, { window: b.win, document: b.doc, channel: b.channel }, onBlock)
    b.fire.message()
    b.fire.hidden()
    b.fire.visible()
    b.fire.focus()
    b.fire.pageshow(false)
    expect(onBlock).not.toHaveBeenCalled()
  })

  it('다른 탭에서 로그아웃해 표식이 사라지면 신호를 받는 즉시 한 번만 차단한다', () => {
    const b = browser(`mf-sid=${A1}`)
    const onBlock = vi.fn()
    watchSession(A1, { window: b.win, document: b.doc, channel: b.channel }, onBlock)
    b.doc.cookie = ''
    b.fire.message()
    b.fire.focus()
    b.fire.visible()
    expect(onBlock).toHaveBeenCalledTimes(1)
  })

  it('다른 계정으로 바뀌어 표식이 달라지면 탭에 돌아오는 순간 차단한다(신호를 놓친 경우)', () => {
    const b = browser(`mf-sid=${A1}`)
    const onBlock = vi.fn()
    watchSession(A1, { window: b.win, document: b.doc, channel: b.channel }, onBlock)
    b.fire.hidden()
    b.doc.cookie = `mf-sid=${B9}`
    expect(onBlock).not.toHaveBeenCalled()
    b.fire.visible()
    expect(onBlock).toHaveBeenCalledTimes(1)
  })

  it('뒤로 가기 캐시에서 복원되면 표식이 같아도 차단하고 서버 확인을 받는다', () => {
    const b = browser(`mf-sid=${A1}`)
    const onBlock = vi.fn()
    watchSession(A1, { window: b.win, document: b.doc, channel: b.channel }, onBlock)
    b.fire.pageshow(true)
    expect(onBlock).toHaveBeenCalledTimes(1)
  })

  it('화면이 열릴 때 이미 표식이 다르면 바로 차단한다', () => {
    const b = browser(`mf-sid=${B9}`)
    const onBlock = vi.fn()
    watchSession(A1, { window: b.win, document: b.doc, channel: b.channel }, onBlock)
    expect(onBlock).toHaveBeenCalledTimes(1)
  })

  it('열릴 때 다른 탭에 확인 신호를 보내며 신호에는 표식·토큰·사용자 정보가 없다', () => {
    const b = browser(`mf-sid=${A1}`)
    watchSession(A1, { window: b.win, document: b.doc, channel: b.channel }, vi.fn())
    expect(b.channel.postMessage).toHaveBeenCalledWith('check')
    expect(JSON.stringify(b.channel.postMessage.mock.calls)).not.toContain(A1)
  })

  it('정리하면 더 이상 반응하지 않고 채널을 닫는다', () => {
    const b = browser(`mf-sid=${A1}`)
    const onBlock = vi.fn()
    const stop = watchSession(A1, { window: b.win, document: b.doc, channel: b.channel }, onBlock)
    stop()
    b.doc.cookie = ''
    b.fire.message()
    b.fire.visible()
    b.fire.focus()
    b.fire.pageshow(true)
    expect(onBlock).not.toHaveBeenCalled()
    expect(b.channel.close).toHaveBeenCalled()
  })

  it('채널을 지원하지 않는 브라우저에서도 탭 복귀로 확인한다', () => {
    const b = browser(`mf-sid=${A1}`)
    const onBlock = vi.fn()
    watchSession(A1, { window: b.win, document: b.doc, channel: null }, onBlock)
    b.doc.cookie = ''
    b.fire.focus()
    expect(onBlock).toHaveBeenCalledTimes(1)
  })
})

describe('초기화 알림', () => {
  it('다른 탭에만 알린다. 자신의 화면이 받으면 완료 뒤 홈으로 가는 이동을 새로고침이 가로챈다', async () => {
    const page = openPageChannel()!
    const [own, other] = [vi.fn(), vi.fn()]
    page.channel.addEventListener('message', own)
    const tab = new BroadcastChannel(SESSION_CHANNEL)
    tab.addEventListener('message', other)
    announceCheck()
    await vi.waitFor(() => expect(other).toHaveBeenCalledTimes(1))
    // 화면이 닫힌 뒤에도 알릴 수 있다.
    page.release()
    page.channel.close()
    announceCheck()
    await vi.waitFor(() => expect(other).toHaveBeenCalledTimes(2))
    expect(own).not.toHaveBeenCalled()
    tab.close()
  })
})

describe('화면 요소', () => {
  it('랜딩 등 비보호 화면의 신호는 고정된 문자열 하나다', () => {
    const channel = { postMessage: vi.fn(), close: vi.fn() }
    announceSession(channel)
    expect(channel.postMessage).toHaveBeenCalledWith('check')
    expect(channel.close).toHaveBeenCalled()
    expect(SESSION_CHANNEL).toBe('mf-session')
  })

  it('보호 화면은 감시 중에 내용을 그대로 그리고, 신호 요소는 아무것도 그리지 않는다', () => {
    const html = renderToStaticMarkup(
      <SessionGuard marker={A1}>
        <p>미리보기</p>
      </SessionGuard>,
    )
    expect(html).toContain('<p>미리보기</p>')
    expect(html).not.toContain(A1)
    expect(renderToStaticMarkup(<SessionBeacon />)).toBe('')
  })

  it('세대를 감시하는 화면도 결과를 모르는 초기화가 없으면 안내 없이 내용을 그대로 그린다', () => {
    const html = renderToStaticMarkup(
      <SessionGuard marker={A1} generation={1}>
        <p>미리보기</p>
      </SessionGuard>,
    )
    expect(html).toContain('<p>미리보기</p>')
    expect(html).not.toMatch(/다시 확인|초기화|<dialog[^>]* open=/)
  })
})
