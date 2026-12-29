import { NextRequest } from 'next/server'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { Access } from '../../src/server/auth/access'

// 첫 화면(/) → 보호 화면(/home·/import) → 세션 갱신(/auth/refresh)이 실제 코드로 서로 보내는 경로를 따라간다.
// Auth 서버만 가상(fetch)이고, 쿠키는 브라우저처럼 응답의 Set-Cookie를 다음 요청에 싣는다.
// 반복 이동(Codex 2차 검토 M3·m3)을 hop 수와 갱신 요청 횟수로 확인한다.
// 보호 화면의 다시 불러오기 반복(Codex 최종 검토 m4)은 SessionGuard의 비교 함수를 같은 쿠키로 실행해 홈 요청 횟수로 확인한다.

vi.mock('server-only', () => ({}))

const browser = vi.hoisted(() => new Map<string, string>())
/** 브라우저가 보내는 Cookie 헤더이자 document.cookie. 값은 저장된 문자열 그대로다. */
const cookieHeader = vi.hoisted(() => () => [...browser].map(([k, v]) => `${k}=${v}`).join('; '))
// 서버는 Next.js의 실제 요청 쿠키 해석(디코딩 포함)으로 읽는다.
vi.mock('next/headers', async () => {
  const { RequestCookies } = await import('next/dist/server/web/spec-extension/cookies')
  return { cookies: async () => new RequestCookies(new Headers({ cookie: cookieHeader() })) }
})

class Redirect extends Error {
  constructor(readonly to: string) {
    super('NEXT_REDIRECT')
  }
}
vi.mock('next/navigation', () => ({
  redirect: (to: string) => {
    throw new Redirect(to)
  },
}))

// 토큰 확인(사용자 조회)은 정상이다. exp가 지난 토큰만 Auth가 거절한다.
const user = vi.hoisted(() => ({ status: 'approved' as 'approved' | 'pending' | 'unavailable' }))
vi.mock('../../src/server/auth/access', async (original) => ({
  ...(await original()),
  checkAccess: async (token: string | undefined): Promise<Access> => {
    if (!token) return { status: 'signed-out' }
    const { exp } = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString()) as { exp: number }
    if (exp <= Math.floor(Date.now() / 1000)) return { status: 'unauthenticated' }
    if (user.status === 'unavailable') return { status: 'unavailable' }
    return user.status === 'approved' ? { status: 'approved', ledger: {} as never } : { status: 'pending', userId: 'u' }
  },
}))
vi.mock('../../src/app/actions', () => ({ signIn: async () => {} }))

const { default: Landing } = await import('../../src/app/page')
const { loadGate } = await import('../../src/app/gate')
const { GET: refreshRoute } = await import('../../src/app/auth/refresh/route')
const { endSession } = await import('../../src/server/auth/session')
const { watchSession } = await import('../../src/app/session-guard')

const MARKER = /^[A-Za-z0-9_-]{22}$/
const now = () => Math.floor(Date.now() / 1000)
function jwt(exp: number, tag = 'a'): string {
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url')
  return `${encode({ alg: 'HS256' })}.${encode({ exp, tag })}.sig`
}
const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ')

/** Auth 서버의 갱신 응답. 호출 횟수를 센다. */
let refreshReply: () => Response
let refreshCalls = 0
let issued = 0

type End = { at: 'landing'; html: string } | { at: 'home' | 'import'; marker: string | null }

/** 브라우저처럼 이동을 따라간다. 10번을 넘으면 반복 이동(ERR_TOO_MANY_REDIRECTS)으로 본다. */
async function visit(start: string): Promise<{ end: End; path: string[] }> {
  const path: string[] = []
  let to = start
  for (let hop = 0; hop < 10; hop++) {
    path.push(to)
    const url = new URL(to, 'http://127.0.0.1:3000')
    try {
      if (url.pathname === '/auth/refresh') {
        const cookie = cookieHeader()
        const response = await refreshRoute(new NextRequest(url, { headers: cookie ? { cookie } : {} }))
        for (const set of response.cookies.getAll()) {
          if (set.maxAge === 0) browser.delete(set.name)
          else browser.set(set.name, set.value)
        }
        to = response.headers.get('location') ?? ''
        continue
      }
      if (url.pathname === '/home' || url.pathname === '/import') {
        const gate = await loadGate(url.pathname === '/home' ? 'home' : 'import')
        return { end: { at: url.pathname === '/home' ? 'home' : 'import', marker: gate.marker }, path }
      }
      const searchParams = Promise.resolve(Object.fromEntries(url.searchParams))
      return { end: { at: 'landing', html: renderToStaticMarkup(await Landing({ searchParams })) }, path }
    } catch (error) {
      if (!(error instanceof Redirect)) throw error
      to = error.to
    }
  }
  throw new Error(`반복 이동: ${path.join(' → ')}`)
}

beforeEach(() => {
  browser.clear()
  user.status = 'approved'
  refreshCalls = 0
  issued = 0
  refreshReply = () => {
    issued += 1
    return Response.json({ access_token: jwt(now() + 3600, `n${issued}`), refresh_token: `r${issued}` })
  }
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'http://127.0.0.1:59999')
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY', 'sb_publishable_unit_test')
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const target = String(input instanceof Request ? input.url : input)
      if (target.includes('/auth/v1/token')) {
        refreshCalls += 1
        return refreshReply()
      }
      if (target.includes('/auth/v1/logout')) return new Response(null, { status: 204 })
      throw new Error(`예상하지 못한 요청 ${target}`)
    }),
  )
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

/** 유효한 접근 토큰과 갱신 토큰이 있는 세션. 표식은 인자로 정한다(undefined면 쿠키 없음). */
function signedIn(marker?: string) {
  browser.set('mf-access', jwt(now() + 600))
  browser.set('mf-refresh', 'r0')
  if (marker !== undefined) browser.set('mf-sid', marker)
}

function expectUnavailableLanding(end: End) {
  expect(end.at).toBe('landing')
  if (end.at !== 'landing') return
  expect(text(end.html)).toContain('확인하지 못했어요')
  expect(end.html).toContain('href="/"')
}

it('승인 사용자 · 표식 없음 · 갱신 503: 한 번만 갱신하고 장애 안내와 다시 시도에서 멈춘다', async () => {
  signedIn()
  refreshReply = () => Response.json({ msg: 'down' }, { status: 503 })
  for (const start of ['/home', '/import', '/']) {
    refreshCalls = 0
    const { end, path } = await visit(start)
    expectUnavailableLanding(end)
    expect(refreshCalls, path.join(' → ')).toBe(1)
    // 일시 장애라 세션은 그대로 둔다.
    expect(browser.get('mf-refresh')).toBe('r0')
  }
})

it('미승인 사용자 · 표식 없음 · 갱신 429: 한 번만 갱신하고 장애 안내와 다시 시도에서 멈춘다', async () => {
  user.status = 'pending'
  signedIn()
  refreshReply = () => Response.json({ msg: 'slow down' }, { status: 429 })
  for (const start of ['/home', '/']) {
    refreshCalls = 0
    const { end, path } = await visit(start)
    expectUnavailableLanding(end)
    expect(refreshCalls, path.join(' → ')).toBe(1)
  }
})

it('갱신 장애로 멈춘 뒤 사용자가 다시 시도를 누르면 한 번 갱신해 복구한다', async () => {
  signedIn()
  refreshReply = () => Response.json({ msg: 'down' }, { status: 503 })
  expectUnavailableLanding((await visit('/home')).end)

  // Auth가 회복된 뒤 안내의 다시 시도(href="/")를 누른다.
  refreshCalls = 0
  refreshReply = () => Response.json({ access_token: jwt(now() + 3600, 'n'), refresh_token: 'r1' })
  const { end } = await visit('/')
  expect(end.at).toBe('home')
  if (end.at === 'home') expect(end.marker).toMatch(MARKER)
  expect(refreshCalls).toBe(1)
  expect(browser.get('mf-refresh')).toBe('r1')
})

it('표식 없음 · 갱신 성공: 한 번 갱신해 새 표식을 받고 화면을 연다', async () => {
  for (const status of ['approved', 'pending'] as const) {
    user.status = status
    browser.clear()
    signedIn()
    refreshCalls = 0
    const { end } = await visit('/home')
    expect(end.at).toBe('home')
    if (end.at === 'home') expect(end.marker).toMatch(MARKER)
    expect(browser.get('mf-sid')).toMatch(MARKER)
    expect(refreshCalls).toBe(1)
  }
})

it('빈 표식 · 갱신 성공: 빈 값을 표식 없음과 같이 보고 새 유효 표식을 받아 한 번에 연다', async () => {
  signedIn('')
  const { end, path } = await visit('/home')
  expect(end.at, path.join(' → ')).toBe('home')
  if (end.at === 'home') expect(end.marker).toMatch(MARKER)
  expect(refreshCalls).toBe(1)
})

it('정상 표식: 갱신 없이 열고, 접근 토큰이 만료되면 같은 세션 갱신에서 표식을 유지한다', async () => {
  const marker = 'Abcdefghijklmnopqrstuv'
  signedIn(marker)
  expect((await visit('/home')).end).toEqual({ at: 'home', marker })
  expect(refreshCalls).toBe(0)

  browser.set('mf-access', jwt(now() - 60))
  expect((await visit('/import')).end).toEqual({ at: 'import', marker })
  expect(refreshCalls).toBe(1)
  expect(browser.get('mf-refresh')).toBe('r1')
})

it('로그인 취소와 로그아웃은 그대로 랜딩에서 멈추고 갱신하지 않는다', async () => {
  const cancelled = await visit('/?login=cancelled')
  expect(cancelled.end.at).toBe('landing')
  if (cancelled.end.at === 'landing') expect(text(cancelled.end.html)).toContain('로그인을 취소했어요')

  signedIn('Abcdefghijklmnopqrstuv')
  const jar = {
    get: (name: string) => browser.get(name),
    set: (name: string, value: string) => void browser.set(name, value),
    delete: (name: string) => void browser.delete(name),
  }
  await endSession(jar)
  expect(browser.size).toBe(0)
  const after = await visit('/home')
  expect(after.path).toEqual(['/home', '/?login=required'])
  expect(after.end.at).toBe('landing')
  expect(refreshCalls).toBe(0)
})

/** 열린 보호 화면에서 SessionGuard가 지금 쿠키로 차단(다시 불러오기)하는지. */
function guardBlocks(marker: string | null): boolean {
  let blocked = false
  const document = Object.assign(new EventTarget(), { visibilityState: 'visible' as DocumentVisibilityState, cookie: cookieHeader() })
  const stop = watchSession(marker, { window: new EventTarget(), document, channel: null }, () => {
    blocked = true
  })
  stop()
  return blocked
}

/** 브라우저처럼 화면을 열고, SessionGuard가 차단하면 다시 불러온다. 홈 요청이 10번을 넘으면 반복으로 본다. */
async function load(start: string): Promise<{ end: End; homeRequests: number }> {
  let homeRequests = 0
  for (let load = 0; load < 10; load++) {
    const { end, path } = await visit(start)
    homeRequests += path.filter((to) => to === start).length
    if (end.at === 'landing' || !guardBlocks(end.marker)) return { end, homeRequests }
  }
  throw new Error(`다시 불러오기 반복: 홈 요청 ${homeRequests}회`)
}

it('m4 · 잘못된 표식 · 사용자 조회 503: 오류 화면을 한 번만 열고 다시 불러오지 않는다', async () => {
  user.status = 'unavailable'
  for (const bad of ['bad', 'sid-a', '%E0%A4%A']) {
    browser.clear()
    signedIn(bad)
    refreshCalls = 0
    const { end, homeRequests } = await load('/home')
    expect(end).toEqual({ at: 'home', marker: null })
    expect(homeRequests, bad).toBe(1)
    expect(refreshCalls).toBe(0)
  }
})

it('m4 · URL 인코딩된 유효 표식: 서버와 같이 디코딩해 한 번에 열고 갱신하지 않는다', async () => {
  signedIn('%41bcdefghijklmnopqrstuv')
  const { end, homeRequests } = await load('/home')
  expect(end).toEqual({ at: 'home', marker: 'Abcdefghijklmnopqrstuv' })
  expect(homeRequests).toBe(1)
  expect(refreshCalls).toBe(0)
})

it('m4 · 잘못된 표식 · 사용자 조회 정상: 한 번 갱신해 새 표식을 받고 다시 불러오지 않는다', async () => {
  signedIn('bad')
  const { end } = await load('/home')
  expect(end.at).toBe('home')
  if (end.at === 'home') expect(end.marker).toMatch(MARKER)
  expect(refreshCalls).toBe(1)
  expect(guardBlocks(end.at === 'home' ? end.marker : null)).toBe(false)
})

it('m4 · 표식 비교를 고쳐도 다른 탭의 로그아웃과 계정 전환은 차단한다', async () => {
  const marker = 'Abcdefghijklmnopqrstuv'
  signedIn(marker)
  expect((await load('/home')).end).toEqual({ at: 'home', marker })

  // 다른 탭에서 다른 계정으로 로그인했다.
  browser.set('mf-sid', 'Zbcdefghijklmnopqrstuv')
  expect(guardBlocks(marker)).toBe(true)

  // 다른 탭에서 로그아웃했다.
  browser.clear()
  expect(guardBlocks(marker)).toBe(true)
  const after = await visit('/home')
  expect(after.path).toEqual(['/home', '/?login=required'])
})
