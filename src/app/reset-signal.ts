// 초기화를 보냈다는 신호. 응답을 잃으면 서버가 주는 새 세션 표식을 받지 못하므로, 보내기 전에 브라우저가 직접 남긴다.
// 신호를 보낸 세대까지 열린 화면은 서버에 현재 세대를 확인한다(reset-watch.ts). 그 뒤에 새로 연 화면은 영향을 받지 않는다.
// 요청마다 쿠키를 따로 둔다. 하나를 함께 쓰면 먼저 보낸 요청의 응답이 다른 탭에서 나중에 보낸 요청의 신호를 지운다.
// 지우기 전에 값을 대조해도 읽고 지우는 사이에 다른 탭이 쓸 수 있어 충분하지 않다.
// 쿠키의 이름에는 요청 ID, 값에는 세대와 시각만 담는다. 권한 판단에는 쓰지 않는다.
import type { ResetScope } from '../domain/ledger-reset'
import type { ResetActionResult } from './reset-actions'

export type ResetMark = { /** 요청 ID */ id: string; generation: number; /** 보낸 시각(ms) */ at: number }
type CookieDocument = { cookie: string }
type RequestStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>

/** 로그인 유지 기간과 같다. 그 안에 돌아온 탭은 확인을 거친다. */
const MAX_AGE = 7 * 24 * 60 * 60
const REQUEST_KEY = 'mf-reset-request'

export function readResetMarks(cookie: string): ResetMark[] {
  return cookie.split(/; */).flatMap((pair) => {
    const found = /^([\da-f-]{36})\.mf-reset=(\d{1,10})\.(\d{1,15})$/.exec(pair)
    return found ? [{ id: found[1], generation: Number(found[2]), at: Number(found[3]) }] : []
  })
}

function writeCookie(document: CookieDocument, id: string, value: string, maxAge: number) {
  const secure = typeof location !== 'undefined' && location.protocol === 'https:' ? '; Secure' : ''
  document.cookie = `${id}.mf-reset=${value}; Path=/; Max-Age=${maxAge}; SameSite=Lax${secure}`
}
export const writeResetMark = (document: CookieDocument, { id, generation, at }: ResetMark) => writeCookie(document, id, `${generation}.${at}`, MAX_AGE)
export const clearResetMark = (document: CookieDocument, id: string) => writeCookie(document, id, '', 0)

let held = false
/** 이 탭이 초기화 결과를 직접 안내하는 동안 자신의 화면을 가리지 않게 한다. */
export const holdReset = () => void (held = true)
export const releaseReset = () => void (held = false)
export const isResetHeld = () => held

/** 이 탭에서 보낸 초기화의 요청 ID를 꺼낸다. 완료 안내를 한 번만 하도록 꺼내면서 지운다. */
export function takeResetRequest(storage: RequestStorage): string | null {
  try {
    const id = storage.getItem(REQUEST_KEY)
    storage.removeItem(REQUEST_KEY)
    return id
  } catch {
    return null
  }
}

function rememberRequest(storage: RequestStorage, id: string) {
  try {
    storage.setItem(REQUEST_KEY, id)
  } catch {
    // 저장소를 쓸 수 없으면 완료 안내만 생략된다.
  }
}

export type ResetSendRequest = { scope: ResetScope; generation: number; confirmation: string; comparison: string; requestId: string }

/** 신호를 남기고 초기화를 한 번 보낸다. 응답을 잃으면 unavailable이다. 다시 보내지 않는다. */
export async function sendReset(
  request: ResetSendRequest,
  reset: (request: ResetSendRequest) => Promise<ResetActionResult>,
  { document, storage, announce, now }: {
    document: CookieDocument
    storage: RequestStorage
    /** 다른 탭에 확인하라고 알린다. */
    announce: () => void
    now: () => number
  },
): Promise<ResetActionResult> {
  const { requestId: id, generation } = request
  holdReset()
  writeResetMark(document, { id, generation, at: now() })
  rememberRequest(storage, request.requestId)
  announce()
  const outcome = await reset(request).catch((): ResetActionResult => ({ ok: false, error: 'unavailable' }))
  // 이 요청이 지우지 않은 것이 확실하면 자신의 신호만 거둔다. 다른 요청의 신호는 그 결과를 모르므로 남긴다.
  if (outcome.ok ? outcome.status === 'needs_review' : outcome.error === 'invalid') {
    takeResetRequest(storage)
    clearResetMark(document, id)
  } else if (outcome.ok) {
    // 끝난 초기화의 신호가 이 세대까지의 화면을 모두 확인하게 하므로 겹치는 신호는 쌓아 두지 않는다.
    for (const mark of readResetMarks(document.cookie)) if (mark.id !== id && mark.generation <= generation) clearResetMark(document, mark.id)
  }
  announce()
  return outcome
}
