import { afterEach, expect, it, vi } from 'vitest'
import { listDefaultCategories } from '../categories'
import { openLedger, type UserDb } from '../ledger'

// Next.js는 서버 쪽에서 빈 모듈로 바꾼다. Vitest에는 그 조건이 없어 같은 일을 한다.
vi.mock('server-only', () => ({}))

const USER_ID = '00000000-0000-4000-8000-0000000000a1'
const FOOD = { id: '00000000-0000-4000-8000-0000000000c1', parent_id: null, code: 'food', name: '식비' }
const CAFE = { id: '00000000-0000-4000-8000-0000000000c2', parent_id: FOOD.id, code: 'food.cafe', name: '카페' }

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

/** Auth와 원장 조회는 성공하고 카테고리 조회에는 정한 응답을 주는 가짜 API. 카테고리 요청 주소를 모은다. */
async function openWith(body: unknown, status = 200) {
  const requests: URL[] = []
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'http://127.0.0.1:59999')
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY', 'sb_publishable_unit_test')
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL | Request) => {
      const url = String(input instanceof Request ? input.url : input)
      if (url.includes('/auth/v1/user')) return json({ id: USER_ID, aud: 'authenticated', role: 'authenticated' })
      if (url.includes('/rest/v1/ledgers')) return json([{ generation: 1 }])
      requests.push(new URL(url))
      return json(body, status)
    }),
  )
  return { db: await openLedger('unit.test.token'), requests }
}

afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

it('본인 소유의 기본 카테고리만 요청하고 대분류와 세부의 연결을 그대로 돌려준다', async () => {
  const { db, requests } = await openWith([FOOD, CAFE])
  expect(await listDefaultCategories(db)).toEqual([FOOD, CAFE])
  expect(requests).toHaveLength(1)
  expect(requests[0].pathname).toBe('/rest/v1/categories')
  expect(requests[0].searchParams.get('owner_id')).toBe(`eq.${USER_ID}`)
  expect(requests[0].searchParams.get('is_default')).toBe('eq.true')
})

it('응답이 계약과 다르거나 조회에 실패하면 코드만 가진 오류다', async () => {
  const malformed = await openWith([{ ...FOOD, id: 'not-a-uuid' }])
  await expect(listDefaultCategories(malformed.db)).rejects.toMatchObject({ name: 'LedgerError', code: 'UNAVAILABLE' })
  const denied = await openWith({ code: '42501', message: '가상 오류' }, 403)
  await expect(listDefaultCategories(denied.db)).rejects.toMatchObject({ name: 'LedgerError', code: 'NOT_ALLOWED', message: 'NOT_ALLOWED' })
})

it('승인 확인을 거친 LedgerDb만 받는다', () => {
  // @ts-expect-error 원장 확인 없이 얻은 UserDb로는 조회할 수 없다.
  const call = () => listDefaultCategories({} as UserDb)
  expect(typeof call).toBe('function')
})
