import 'server-only'
import { type SupportedStorage, createClient, isAuthApiError } from '@supabase/supabase-js'
import { z } from 'zod'
import { reportError } from '../alert/report'
import { LedgerError } from '../db/errors'
import { readConfig } from '../db/ledger'
import { type CookieJar, SESSION_COOKIES, clearPkce, clearSession, newSessionMarker, sessionMarker, setPkce, setSession } from './cookies'

// Google 로그인(Supabase Auth PKCE)과 세션 쿠키 관리. 브라우저에는 Supabase 클라이언트를 두지 않는다.
// 인증 코드·토큰·SDK 오류 원문은 돌려주지도 출력하지도 않고 결과 이름만 돌려준다.

/** 갱신 요청의 응답 대기 상한. 늦은 Auth 서버가 화면을 붙잡지 않게 한다. */
const TIMEOUT_MS = 8_000

/** SDK가 PKCE 검증값을 두는 저장소를 메모리에 만든다. 내용 형식은 SDK 몫이라 통째로 쿠키에 옮긴다. */
function memoryStorage(initial: Record<string, string> = {}): { storage: SupportedStorage; dump(): Record<string, string> } {
  const store = new Map(Object.entries(initial))
  return {
    storage: {
      getItem: (key) => store.get(key) ?? null,
      setItem: (key, value) => void store.set(key, value),
      removeItem: (key) => void store.delete(key),
    },
    dump: () => Object.fromEntries(store),
  }
}

function pkceClient(storage: SupportedStorage) {
  const { url, key } = readConfig()
  return createClient(url, key, {
    auth: { flowType: 'pkce', persistSession: true, autoRefreshToken: false, detectSessionInUrl: false, storage },
  })
}

const pkceSchema = z.record(z.string(), z.string())

function encodePkce(value: Record<string, string>): string {
  return Buffer.from(JSON.stringify(value), 'utf8').toString('base64url')
}

function decodePkce(raw: string | undefined): Record<string, string> | null {
  if (!raw) return null
  try {
    const parsed = pkceSchema.safeParse(JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')))
    return parsed.success ? parsed.data : null
  } catch {
    return null
  }
}

/**
 * Google 인증 주소를 만들고 PKCE 검증값을 콜백 전용 쿠키에 둔다.
 * origin은 이 앱의 출처다. Supabase가 허용 목록에 없는 돌아올 주소를 거절하므로 외부로 보낼 수 없다.
 */
export async function beginSignIn(jar: CookieJar, origin: string): Promise<string> {
  let base: URL
  try {
    base = new URL(origin)
  } catch {
    throw new LedgerError('UNAVAILABLE')
  }
  if (base.protocol !== 'http:' && base.protocol !== 'https:') throw new LedgerError('UNAVAILABLE')
  const memory = memoryStorage()
  const { data, error } = await pkceClient(memory.storage)
    .auth.signInWithOAuth({
      provider: 'google',
      options: { redirectTo: new URL('/auth/callback', base.origin).toString(), skipBrowserRedirect: true },
    })
    .catch(() => ({ data: null, error: true }))
  if (error || !data?.url) throw new LedgerError('UNAVAILABLE')
  setPkce(jar, encodePkce(memory.dump()))
  return data.url
}

export type SignInResult = 'signed-in' | 'cancelled' | 'failed'

/** OAuth 콜백의 쿼리로 세션을 교환한다. 어떤 결과든 PKCE 쿠키는 지운다. */
export async function completeSignIn(jar: CookieJar, params: URLSearchParams): Promise<SignInResult> {
  const saved = decodePkce(jar.get(SESSION_COOKIES.pkce))
  clearPkce(jar)
  const error = params.get('error')
  // Google 동의 화면에서 취소하면 Supabase가 access_denied로 돌려보낸다.
  if (error === 'access_denied') return 'cancelled'
  const code = params.get('code')
  if (error || !code || !saved) return 'failed'
  try {
    const { data, error: exchangeError } = await pkceClient(memoryStorage(saved).storage).auth.exchangeCodeForSession(code)
    if (exchangeError || !data.session) {
      // 만료되거나 이미 쓴 코드는 Auth가 4xx로 거절한다. 연결 실패·요청 제한·서버 오류만 알린다.
      const rejected = isAuthApiError(exchangeError) && exchangeError.status < 500 && exchangeError.status !== 429
      if (!rejected) void reportError(new LedgerError('UNAVAILABLE'), '로그인')
      return 'failed'
    }
    // 새 로그인은 새 표식을 받는다. 다른 탭에 열린 이전 사용자의 화면은 표식이 달라 닫힌다.
    setSession(jar, data.session, newSessionMarker())
    return 'signed-in'
  } catch (error) {
    void reportError(error, '로그인')
    return 'failed'
  }
}

const tokenSchema = z.object({ access_token: z.string().min(1), refresh_token: z.string().min(1) })

export type RefreshResult = 'refreshed' | 'expired' | 'unavailable'

/**
 * 갱신 토큰으로 새 세션을 받는다. Auth가 거절하면(만료·폐기·재사용) 세션 쿠키를 지우고 expired다.
 * 연결 실패·요청 제한·서버 오류는 세션을 그대로 두고 unavailable이다.
 */
export async function refreshSignIn(jar: CookieJar): Promise<RefreshResult> {
  const refreshToken = jar.get(SESSION_COOKIES.refresh)
  if (!refreshToken) {
    clearSession(jar)
    return 'expired'
  }
  const { url, key } = readConfig()
  let response: Response
  try {
    response = await fetch(`${url}/auth/v1/token?grant_type=refresh_token`, {
      method: 'POST',
      headers: { apikey: key, 'content-type': 'application/json' },
      body: JSON.stringify({ refresh_token: refreshToken }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
      cache: 'no-store',
    })
  } catch (error) {
    void reportError(error, '세션 갱신')
    return 'unavailable'
  }
  if (response.status >= 400 && response.status < 500 && response.status !== 429) {
    clearSession(jar)
    return 'expired'
  }
  const parsed = tokenSchema.safeParse(response.ok ? await response.json().catch(() => null) : null)
  if (!parsed.success) {
    void reportError(new LedgerError('UNAVAILABLE'), '세션 갱신')
    return 'unavailable'
  }
  // 같은 세션의 갱신이라 유효한 표식은 유지해 다른 탭의 화면을 닫지 않는다. 빈 값·다른 형식은 새로 만든다.
  setSession(jar, parsed.data, sessionMarker(jar.get(SESSION_COOKIES.marker)) ?? newSessionMarker())
  return 'refreshed'
}

const JWT_SHAPE = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/

/** 이 기기의 세션을 끝낸다. 서버 요청이 실패해도 쿠키는 반드시 지운다. */
export async function endSession(jar: CookieJar): Promise<void> {
  const accessToken = jar.get(SESSION_COOKIES.access)
  const hadSession = accessToken !== undefined || jar.get(SESSION_COOKIES.refresh) !== undefined
  clearSession(jar)
  if (!hadSession || !accessToken || !JWT_SHAPE.test(accessToken)) return
  try {
    const { url, key } = readConfig()
    // scope=local: 이 세션의 갱신 토큰만 폐기한다. 다른 기기의 로그인은 그대로다.
    const response = await fetch(`${url}/auth/v1/logout?scope=local`, {
      method: 'POST',
      headers: { apikey: key, authorization: `Bearer ${accessToken}` },
      signal: AbortSignal.timeout(TIMEOUT_MS),
      cache: 'no-store',
    })
    // 나머지 4xx는 이미 만료되거나 폐기된 세션의 거절이다.
    if (response.status === 429 || response.status >= 500) void reportError(new LedgerError('UNAVAILABLE'), '로그아웃')
  } catch (error) {
    // 쿠키는 이미 지웠다. 서버 쪽 세션은 갱신 토큰 만료로 끝난다.
    void reportError(error, '로그아웃')
  }
}

/**
 * 액세스 토큰의 exp가 지났거나 skew초 안에 지나는지. 서명은 확인하지 않는다.
 * 갱신을 시도할지 고르는 데만 쓰고 접근 허용 판단에는 쓰지 않는다(그것은 Auth 확인 몫).
 */
export function isExpired(accessToken: string, nowSeconds: number, skew = 60): boolean {
  const payload = accessToken.split('.')[1]
  if (!payload) return true
  try {
    const exp = (JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as { exp?: unknown }).exp
    return typeof exp !== 'number' || exp - skew <= nowSeconds
  } catch {
    return true
  }
}
