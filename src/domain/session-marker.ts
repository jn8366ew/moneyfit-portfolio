/**
 * 세션 표식(mf-sid)의 판정 기준. 서버(보호 화면·랜딩·세션 갱신)와 브라우저(SessionGuard)가 이 파일 하나를 함께 쓴다.
 * 두 곳의 판정이 다르면 보호 화면이 세션 변경으로 오인해 다시 불러오기를 반복한다(Codex 최종 검토 m4).
 * 표식은 탭 간 확인용 무작위 값이다. 권한 판단에는 쓰지 않는다.
 */

export const MARKER_COOKIE = 'mf-sid'

const MARKER_SHAPE = /^[A-Za-z0-9_-]{22}$/

/**
 * 값이 세션 표식인지. 새로 만든 형식(128비트 base64url, 22자)만 인정한다.
 * 빈 문자열·누락·다른 형식은 모두 null(표식 없음)이다.
 */
export function sessionMarker(value: string | null | undefined): string | null {
  return typeof value === 'string' && MARKER_SHAPE.test(value) ? value : null
}

/**
 * 브라우저의 쿠키 문자열(document.cookie)에서 표식을 읽는다.
 * Next.js 요청 쿠키(cookies())와 같은 규칙으로 해석한다.
 * - `; `로 나누고 첫 `=` 뒤를 값으로 본다.
 * - 값을 URL 디코딩한다. 디코딩할 수 없는 값은 버린다.
 * - 같은 이름이 여러 개면 마지막 값을 쓴다.
 */
export function readMarkerCookie(cookie: string): string | null {
  let value: string | undefined
  for (const pair of cookie.split(/; */)) {
    if (!pair) continue
    const at = pair.indexOf('=')
    const name = at === -1 ? pair : pair.slice(0, at)
    if (name !== MARKER_COOKIE) continue
    if (at === -1) {
      value = 'true'
      continue
    }
    try {
      value = decodeURIComponent(pair.slice(at + 1))
    } catch {
      // Next.js와 같이 이 값만 버리고 앞의 값을 유지한다.
    }
  }
  return sessionMarker(value)
}
