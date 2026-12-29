import 'server-only'
import { randomBytes } from 'node:crypto'
import { MARKER_COOKIE } from '../../domain/session-marker'

/**
 * 로그인 상태를 담는 쿠키. 토큰(access·refresh)과 PKCE 검증값은 httpOnly라 브라우저 스크립트가 읽지 못하고 서버만 읽는다.
 * 세션 표식(marker)만 httpOnly가 아니다. 권한 판단에는 쓰지 않는 탭 간 확인용 무작위 값이다.
 * 세션 토큰은 서버가 요청마다 Auth로 다시 확인하므로 쿠키 값 자체를 신뢰하지 않는다.
 */
export const SESSION_COOKIES = {
  access: 'mf-access',
  refresh: 'mf-refresh',
  /** Google 로그인 시작부터 콜백까지만 쓰는 PKCE 검증값. 콜백 경로에만 보낸다. */
  pkce: 'mf-pkce',
  /**
   * 세션 표식. 로그인마다 새로 만드는 무작위 값으로 토큰·사용자 ID·거래 정보를 담지 않는다.
   * 열린 보호 화면이 다른 탭의 로그아웃·계정 전환을 알아채도록 이것만 스크립트가 읽는다. 권한 판단에는 쓰지 않는다.
   */
  marker: MARKER_COOKIE,
} as const

export type CookieOptions = {
  httpOnly: boolean
  secure: boolean
  sameSite: 'lax'
  path: string
  maxAge: number
}

/** Next.js의 cookies()나 응답 쿠키를 감싼 최소 인터페이스. 시험에서는 가상 저장소를 넘긴다. */
export interface CookieJar {
  get(name: string): string | undefined
  set(name: string, value: string, options: CookieOptions): void
  delete(name: string, path: string): void
}

export const PKCE_PATH = '/auth/callback'
const PKCE_MAX_AGE = 10 * 60
/** 갱신 토큰이 살아 있는 동안만 다시 들어올 수 있다. 개인용 MVP 1은 7일로 둔다. */
const SESSION_MAX_AGE = 7 * 24 * 60 * 60

function options(path: string, maxAge: number, httpOnly = true): CookieOptions {
  // 로컬 http 개발 서버에서도 쿠키가 동작하도록 배포 빌드에서만 Secure를 건다.
  return { httpOnly, secure: process.env.NODE_ENV === 'production', sameSite: 'lax', path, maxAge }
}

/** 새 세션 표식. 128비트 무작위 값이다. */
export function newSessionMarker(): string {
  return randomBytes(16).toString('base64url')
}

/**
 * 쿠키 값이 세션 표식인지. 판정 기준은 브라우저의 SessionGuard와 함께 쓰는 src/domain/session-marker.ts에 있다.
 * 보호 화면(표식이 없으면 갱신으로 보냄)과 세션 갱신(표식이 없으면 새로 만듦)도 이 기준 하나를 써야 둘 사이를 오가지 않는다.
 */
export { sessionMarker } from '../../domain/session-marker'

/** 토큰 두 개는 httpOnly, 세션 표식은 탭 간 확인용으로 스크립트가 읽을 수 있게 둔다. */
export function setSession(jar: CookieJar, session: { access_token: string; refresh_token: string }, marker: string): void {
  jar.set(SESSION_COOKIES.access, session.access_token, options('/', SESSION_MAX_AGE))
  jar.set(SESSION_COOKIES.refresh, session.refresh_token, options('/', SESSION_MAX_AGE))
  setMarker(jar, marker)
}

/** 표식만 바꾼다. 다른 탭의 보호 화면이 닫히고 새로 열린다. 토큰은 그대로라 로그인이 유지된다. */
export function setMarker(jar: Pick<CookieJar, 'set'>, marker: string): void {
  jar.set(SESSION_COOKIES.marker, marker, options('/', SESSION_MAX_AGE, false))
}

export function clearSession(jar: CookieJar): void {
  jar.delete(SESSION_COOKIES.access, '/')
  jar.delete(SESSION_COOKIES.refresh, '/')
  jar.delete(SESSION_COOKIES.marker, '/')
}

export function setPkce(jar: CookieJar, value: string): void {
  jar.set(SESSION_COOKIES.pkce, value, options(PKCE_PATH, PKCE_MAX_AGE))
}

export function clearPkce(jar: CookieJar): void {
  jar.delete(SESSION_COOKIES.pkce, PKCE_PATH)
}
