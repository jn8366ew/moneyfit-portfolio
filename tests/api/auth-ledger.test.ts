// 로그인과 원장 승인 흐름(요청서 docs/review/claude-google-login-ledger.md 4장)을 로컬 스택에서 확인한다.
// Google OAuth 자체는 로컬 스택에 없어 가상 이메일 사용자로 받은 실제 세션 토큰을 쓴다.
import { readFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { beforeAll, expect, it, vi } from 'vitest'
import { checkAccess, routeFor } from '../../src/server/auth/access'
import { type CookieJar, SESSION_COOKIES, newSessionMarker } from '../../src/server/auth/cookies'
import { completeSignIn, endSession, isExpired, refreshSignIn } from '../../src/server/auth/session'
import { adminQuery, createTestUser, resignToken } from '../support/local-stack'

// Next.js는 서버 쪽에서 빈 모듈로 바꾼다. Vitest에는 그 조건이 없어 같은 일을 한다.
vi.mock('server-only', () => ({}))

type TestUser = Awaited<ReturnType<typeof createTestUser>>

const ISSUE_SQL = readFileSync(new URL('../../supabase/admin/issue-ledger.sql', import.meta.url), 'utf8')

let a: TestUser
let b: TestUser

beforeAll(async () => {
  process.env.NEXT_PUBLIC_SUPABASE_URL = process.env.MONEYFIT_TEST_API_URL
  process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY = process.env.MONEYFIT_TEST_PUBLISHABLE_KEY
  ;[a, b] = await Promise.all([createTestUser(), createTestUser()])
})

/** 관리자가 SQL 편집기에서 하듯 자리 표시에 대상 ID를 넣어 발급 SQL 전체를 실행하고 마지막 결과(검산)를 돌려준다. */
async function runIssueSql(userId: string) {
  const results = (await adminQuery(ISSUE_SQL.replaceAll('<USER_ID>', userId))) as unknown
  const list = Array.isArray(results) ? results : [results]
  return (list.at(-1) as { rows: Record<string, unknown>[] }).rows
}

async function countLedgerRows(userId: string) {
  const { rows } = await adminQuery<{ ledgers: string; major: string; minor: string }>(
    `select (select count(*) from public.ledgers where owner_id = $1) as ledgers,
            (select count(*) from public.categories where owner_id = $1 and parent_id is null) as major,
            (select count(*) from public.categories where owner_id = $1 and parent_id is not null) as minor`,
    [userId],
  )
  return { ledgers: Number(rows[0].ledgers), major: Number(rows[0].major), minor: Number(rows[0].minor) }
}

function memoryJar(initial: Record<string, string>): CookieJar & { values: Map<string, string> } {
  const values = new Map(Object.entries(initial))
  return {
    values,
    get: (name) => values.get(name),
    set: (name, value) => void values.set(name, value),
    delete: (name) => void values.delete(name),
  }
}

it('흐름 1 · 발급 전: A는 승인 대기이고 확인을 반복해도 원장이 생기지 않으며 앱 사용자는 스스로 발급할 수 없다', async () => {
  for (let i = 0; i < 3; i++) {
    await expect(checkAccess(a.accessToken)).resolves.toEqual({ status: 'pending', userId: a.userId })
    expect(routeFor({ status: 'pending', userId: a.userId }, 'import', { canRefresh: false })).toEqual({ redirect: '/home' })
  }
  expect(await countLedgerRows(a.userId)).toEqual({ ledgers: 0, major: 0, minor: 0 })

  const insert = await a.client.from('ledgers').insert({ owner_id: a.userId })
  expect(insert.error?.code).toBe('42501')
  const categories = await a.client.from('categories').insert({ owner_id: a.userId, code: 'x', name: 'x' })
  expect(categories.error).not.toBeNull()
  expect(await countLedgerRows(a.userId)).toEqual({ ledgers: 0, major: 0, minor: 0 })
})

it('발급 SQL은 자리 표시를 바꾸지 않았거나 없는 사용자 ID면 아무것도 발급하지 않는다', async () => {
  await expect(adminQuery(ISSUE_SQL)).rejects.toMatchObject({ code: '22P02' })
  const unknown = randomUUID()
  expect(await runIssueSql(unknown)).toEqual([])
  expect(await countLedgerRows(unknown)).toEqual({ ledgers: 0, major: 0, minor: 0 })
})

it('흐름 2 · 발급 후: A에게만 원장 1개와 기본 분류 12·39개를 만들고 재실행해도 늘지 않으며 같은 세션으로 홈이 열린다', async () => {
  const first = await runIssueSql(a.userId)
  expect(first).toEqual([
    expect.objectContaining({ user_id: a.userId, ledger_issued: true, generation: 1, major_categories: '12', minor_categories: '39' }),
  ])
  expect(await runIssueSql(a.userId)).toEqual(first)
  expect(await countLedgerRows(a.userId)).toEqual({ ledgers: 1, major: 12, minor: 39 })
  expect(await countLedgerRows(b.userId)).toEqual({ ledgers: 0, major: 0, minor: 0 })

  // 재로그인 없이 같은 토큰으로 다시 확인하면 승인된다.
  const access = await checkAccess(a.accessToken)
  expect(access.status).toBe('approved')
  if (access.status !== 'approved') throw new Error('unreachable')
  expect(access.ledger.userId).toBe(a.userId)
  expect(routeFor(access, 'import', { canRefresh: false })).toEqual({ view: 'approved' })
  const own = await a.client.from('categories').select('id')
  expect(own.data).toHaveLength(51)
})

it('흐름 3 · 계정 전환: B는 승인 대기이고 A의 원장·분류를 읽을 수 없다', async () => {
  await expect(checkAccess(b.accessToken)).resolves.toEqual({ status: 'pending', userId: b.userId })
  const ledgers = await b.client.from('ledgers').select('owner_id')
  expect(ledgers.error).toBeNull()
  expect(ledgers.data).toEqual([])
  const categories = await b.client.from('categories').select('id').eq('owner_id', a.userId)
  expect(categories.error).toBeNull()
  expect(categories.data).toEqual([])
})

it('흐름 4 · 세션 만료: 만료 토큰은 재로그인 대상이고 같은 세션의 갱신 토큰으로 복구하면 같은 사용자로 다시 승인 상태를 확인한다', async () => {
  // 한 번의 로그인으로 받은 토큰 쌍을 쓰고, 접근 토큰만 만료시킨다(서명 키는 로컬 스택 것).
  const user = await createTestUser()
  await runIssueSql(user.userId)
  const now = Math.floor(Date.now() / 1000)
  const expired = await resignToken(user.accessToken, { iat: now - 7200, exp: now - 3600 })
  const claims = (token: string) => JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8')) as { sub: string; session_id?: string }
  expect(claims(expired).sub).toBe(user.userId)
  expect(claims(user.accessToken).session_id).toMatch(/^[0-9a-f-]{36}$/)
  expect(isExpired(expired, now)).toBe(true)
  await expect(checkAccess(expired)).resolves.toEqual({ status: 'unauthenticated' })
  expect(routeFor({ status: 'unauthenticated' }, 'import', { canRefresh: true })).toEqual({ redirect: '/auth/refresh?next=import' })

  const marker = newSessionMarker()
  const jar = memoryJar({ [SESSION_COOKIES.access]: expired, [SESSION_COOKIES.refresh]: user.refreshToken, [SESSION_COOKIES.marker]: marker })
  await expect(refreshSignIn(jar)).resolves.toBe('refreshed')
  const renewed = jar.values.get(SESSION_COOKIES.access) ?? ''
  expect(renewed).not.toBe(expired)
  expect(jar.values.get(SESSION_COOKIES.refresh)).not.toBe(user.refreshToken)
  // 갱신 전후 같은 사용자·같은 세션이고, 다른 탭의 화면을 닫지 않도록 세션 표식도 유지한다.
  expect(claims(renewed).sub).toBe(user.userId)
  expect(claims(renewed).session_id).toBe(claims(user.accessToken).session_id)
  expect(jar.values.get(SESSION_COOKIES.marker)).toBe(marker)

  const access = await checkAccess(renewed)
  expect(access.status).toBe('approved')
  if (access.status !== 'approved') throw new Error('unreachable')
  expect(access.ledger.userId).toBe(user.userId)
  const { rows } = await adminQuery<{ owner_id: string }>('select owner_id from public.ledgers where owner_id = $1', [user.userId])
  expect(rows.map((r) => r.owner_id)).toEqual([user.userId])
})

it('로그아웃하면 그 세션의 토큰과 갱신 토큰이 더는 통하지 않는다', async () => {
  const user = await createTestUser()
  await runIssueSql(user.userId)
  const jar = memoryJar({ [SESSION_COOKIES.access]: user.accessToken, [SESSION_COOKIES.refresh]: user.refreshToken })
  await endSession(jar)
  expect(jar.values.size).toBe(0)
  await expect(checkAccess(user.accessToken)).resolves.toEqual({ status: 'unauthenticated' })
  const reused = memoryJar({ [SESSION_COOKIES.refresh]: user.refreshToken })
  await expect(refreshSignIn(reused)).resolves.toBe('expired')
})

it('콜백에 가짜 인증 코드가 오면 세션 없이 실패한다', async () => {
  const jar = memoryJar({
    [SESSION_COOKIES.pkce]: Buffer.from(
      JSON.stringify({ [`sb-${new URL(process.env.MONEYFIT_TEST_API_URL ?? '').hostname.split('.')[0]}-auth-token-code-verifier`]: JSON.stringify('0'.repeat(64)) }),
    ).toString('base64url'),
  })
  await expect(completeSignIn(jar, new URLSearchParams({ code: randomUUID() }))).resolves.toBe('failed')
  expect(jar.values.has(SESSION_COOKIES.access)).toBe(false)
})
