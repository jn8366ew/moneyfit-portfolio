import { RequestCookies } from 'next/dist/server/web/spec-extension/cookies'
import { describe, expect, it } from 'vitest'
import { MARKER_COOKIE, readMarkerCookie, sessionMarker } from '../session-marker'

const VALID = 'Abcdefghijklmnopqrstuv'

/** 서버가 보는 표식: Next.js 요청 쿠키(cookies())의 해석 결과에 형식 판정을 적용한다. */
function serverMarker(header: string): string | null {
  return sessionMarker(new RequestCookies(new Headers({ cookie: header })).get(MARKER_COOKIE)?.value)
}

describe('세션 표식 판정', () => {
  it('newSessionMarker 형식(22자 base64url)만 표식으로 인정한다', () => {
    expect(sessionMarker(VALID)).toBe(VALID)
    expect(sessionMarker('A1-_aaaaaaaaaaaaaaaaaa')).toBe('A1-_aaaaaaaaaaaaaaaaaa')
    for (const bad of [undefined, null, '', 'sid-a', `${VALID}x`, 'Abcdefghijklmnopqrstu=', 'Abcdefghijk lmnopqrstu'])
      expect(sessionMarker(bad)).toBeNull()
  })
})

describe('브라우저 쿠키 문자열에서 표식 읽기', () => {
  it('Next.js 요청 쿠키와 같은 규칙으로 디코딩·중복·오류를 처리한다', () => {
    const headers = [
      '',
      `mf-sid=${VALID}`,
      `a=1; mf-sid=${VALID}; b=2`,
      'mf-sid=',
      'mf-sid=bad',
      'mf-sid=sid-a',
      `xmf-sid=${VALID}`,
      // URL 인코딩된 값은 서버가 디코딩한다.
      `mf-sid=%41bcdefghijklmnopqrstuv`,
      `mf-sid=${VALID.slice(0, 21)}%3D`,
      // 디코딩할 수 없는 값은 서버가 버린다.
      'mf-sid=%E0%A4%A',
      `mf-sid=${VALID}; mf-sid=%E0%A4%A`,
      // 같은 이름이 여러 개면 서버는 마지막 값을 쓴다.
      `mf-sid=${VALID}; mf-sid=Zbcdefghijklmnopqrstuv`,
      `mf-sid=Zbcdefghijklmnopqrstuv; mf-sid=bad`,
      `mf-sid=${VALID};mf-sid=bad`,
      `mf-sid`,
    ]
    for (const header of headers) expect(readMarkerCookie(header), header).toBe(serverMarker(header))
  })

  it('잘못된 표식과 빈 표식은 서버와 같이 표식 없음(null)이다', () => {
    expect(readMarkerCookie('mf-sid=bad')).toBeNull()
    expect(readMarkerCookie('mf-sid=')).toBeNull()
    expect(readMarkerCookie('a=1')).toBeNull()
  })

  it('URL 인코딩된 유효 표식은 서버와 같이 디코딩한 값이다', () => {
    expect(readMarkerCookie('mf-sid=%41bcdefghijklmnopqrstuv')).toBe(VALID)
  })
})
