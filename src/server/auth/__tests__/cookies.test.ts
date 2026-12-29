import { afterEach, expect, it, vi } from 'vitest'
import { type CookieJar, type CookieOptions, clearPkce, clearSession, newSessionMarker, sessionMarker, setMarker, setPkce, setSession } from '../cookies'

// Next.js는 서버 쪽에서 빈 모듈로 바꾼다. Vitest에는 그 조건이 없어 같은 일을 한다.
vi.mock('server-only', () => ({}))

afterEach(() => {
  vi.unstubAllEnvs()
})

function recorder() {
  const sets: { name: string; value: string; options: CookieOptions }[] = []
  const deletes: { name: string; path: string }[] = []
  const jar: CookieJar = {
    get: () => undefined,
    set: (name, value, options) => void sets.push({ name, value, options }),
    delete: (name, path) => void deletes.push({ name, path }),
  }
  return { jar, sets, deletes }
}

it('세션 쿠키는 httpOnly·SameSite=Lax·전체 경로이고 배포 빌드에서만 Secure다', () => {
  for (const [env, secure] of [
    ['production', true],
    ['development', false],
  ] as const) {
    vi.stubEnv('NODE_ENV', env)
    const { jar, sets } = recorder()
    setSession(jar, { access_token: 'a.b.c', refresh_token: 'r' }, 'm')
    expect(sets.map((s) => [s.name, s.value])).toEqual([
      ['mf-access', 'a.b.c'],
      ['mf-refresh', 'r'],
      ['mf-sid', 'm'],
    ])
    for (const { name, options } of sets) {
      // 세션 표식만 탭 간 확인용으로 스크립트가 읽는다. 토큰은 계속 httpOnly다.
      expect(options).toMatchObject({ httpOnly: name !== 'mf-sid', sameSite: 'lax', path: '/', secure })
      expect(options.maxAge).toBeGreaterThan(0)
      expect(options.maxAge).toBeLessThanOrEqual(7 * 24 * 60 * 60)
    }
  }
})

it('PKCE 쿠키는 콜백 경로에만 10분 이내로 보내고 같은 경로로 지운다', () => {
  const { jar, sets, deletes } = recorder()
  setPkce(jar, '{}')
  clearPkce(jar)
  expect(sets[0]).toMatchObject({ name: 'mf-pkce', options: { httpOnly: true, path: '/auth/callback' } })
  expect(sets[0].options.maxAge).toBeLessThanOrEqual(600)
  expect(deletes).toEqual([{ name: 'mf-pkce', path: '/auth/callback' }])
})

it('세션을 지우면 토큰과 세션 표식을 같은 경로로 지운다', () => {
  const { jar, deletes } = recorder()
  clearSession(jar)
  expect(deletes).toEqual([
    { name: 'mf-access', path: '/' },
    { name: 'mf-refresh', path: '/' },
    { name: 'mf-sid', path: '/' },
  ])
})

it('세션 표식은 로그인마다 새로 만드는 무작위 값이고 토큰·사용자 정보를 담지 않는다', () => {
  const a = newSessionMarker()
  const b = newSessionMarker()
  expect(a).toMatch(/^[A-Za-z0-9_-]{22}$/)
  expect(a).not.toBe(b)
})

it('표식으로 인정하는 값은 새로 만든 형식뿐이고, 빈 문자열·누락·다른 형식은 모두 표식 없음이다', () => {
  const made = newSessionMarker()
  expect(sessionMarker(made)).toBe(made)
  for (const value of [undefined, '', ' ', 'sid-a', `${made} `, `${made}x`, 'a.b.c']) expect(sessionMarker(value)).toBeNull()
})

it('표식만 바꾸면 토큰은 그대로 두어 로그인이 유지된다', () => {
  const { jar, sets, deletes } = recorder()
  setMarker(jar, newSessionMarker())
  expect(sets.map((s) => s.name)).toEqual(['mf-sid'])
  expect(sets[0].options).toMatchObject({ httpOnly: false, sameSite: 'lax', path: '/' })
  expect(deletes).toEqual([])
})
