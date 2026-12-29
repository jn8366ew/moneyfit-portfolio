import { afterEach, expect, it, vi } from 'vitest'
import { listInstruments, listUnusedPeriods, registerInstrument, renameInstrument, setInstrumentUsage } from '../instruments'
import { openLedger, type UserDb } from '../ledger'

// Next.js는 서버 쪽에서 빈 모듈로 바꾼다. Vitest에는 그 조건이 없어 같은 일을 한다.
vi.mock('server-only', () => ({}))

const USER_ID = '00000000-0000-4000-8000-0000000000a1'
const INSTRUMENT_ID = '00000000-0000-4000-8000-0000000000c1'
const REQUEST_ID = '00000000-0000-4000-8000-0000000000d1'

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

/** Auth와 원장 조회는 성공하고 RPC는 rpcResponse를 돌려주는 가짜 API */
function stubApi(rpcResponse: () => Response) {
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'http://127.0.0.1:59999')
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY', 'sb_publishable_unit_test')
  const fetch = vi.fn(async (input: string | URL | Request) => {
    const url = String(input instanceof Request ? input.url : input)
    if (url.includes('/auth/v1/user')) return json({ id: USER_ID, aud: 'authenticated', role: 'authenticated' })
    if (url.includes('/rest/v1/ledgers')) return json([{ generation: 1 }])
    return rpcResponse()
  })
  vi.stubGlobal('fetch', fetch)
  return fetch
}

afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

it('형식이 틀린 입력은 요청하지 않고 INVALID_INPUT이다', async () => {
  const fetch = stubApi(() => json(null))
  const db = await openLedger('unit.test.token')
  fetch.mockClear()
  const calls = [
    () => registerInstrument(db, 1, { requestId: 'not-a-uuid', institution: 'hana_bank', alias: '통장' }),
    // @ts-expect-error 지원하지 않는 기관은 타입에서도 막는다.
    () => registerInstrument(db, 1, { requestId: REQUEST_ID, institution: 'kb_card', alias: '카드' }),
    () => registerInstrument(db, 1, { requestId: REQUEST_ID, institution: 'hana_bank', alias: '   ' }),
    () => renameInstrument(db, 1, 'not-a-uuid', '통장'),
    () => renameInstrument(db, 1, INSTRUMENT_ID, ''),
    () => setInstrumentUsage(db, 1, INSTRUMENT_ID, false, '2026-13-01'),
    () => setInstrumentUsage(db, 0, INSTRUMENT_ID, false, '2026-12-06'),
    () => listInstruments(db, '12/06/2026'),
    () => listUnusedPeriods(db, '2026-12-01),ends_on.gt.0001-01-01', '2027-01-01'),
    () => listUnusedPeriods(db, '2026-12-01', '2026-13-01'),
    () => listUnusedPeriods(db, '2026-12-01', '2026-12-01'),
  ]
  for (const call of calls) await expect(call()).rejects.toMatchObject({ name: 'LedgerError', code: 'INVALID_INPUT' })
  expect(fetch).not.toHaveBeenCalled()
})

it('DB 오류 코드를 LedgerError 코드로 바꾼다', async () => {
  stubApi(() => json({ code: 'MF005', message: '앞선 날짜', details: null, hint: null }, 400))
  const db = await openLedger('unit.test.token')
  await expect(setInstrumentUsage(db, 1, INSTRUMENT_ID, false, '2026-12-06')).rejects.toMatchObject({ code: 'NOT_ALLOWED' })
})

it('응답 형식이 다르면 UNAVAILABLE이다', async () => {
  stubApi(() => json([{ instrument_id: INSTRUMENT_ID, institution: 'hana_bank', alias: '통장', in_use: 'yes' }]))
  const db = await openLedger('unit.test.token')
  await expect(listInstruments(db, '2026-12-06')).rejects.toMatchObject({ code: 'UNAVAILABLE' })
})

it('사용 안 함 기간은 본인 것 중 선택한 기간과 겹치는 것만 요청한다', async () => {
  const rows = [{ instrument_id: INSTRUMENT_ID, starts_on: '2026-12-06', ends_on: null }]
  const fetch = stubApi(() => json(rows))
  const db = await openLedger('unit.test.token')
  fetch.mockClear()
  await expect(listUnusedPeriods(db, '2026-12-01', '2027-01-01')).resolves.toEqual(rows)
  expect(fetch).toHaveBeenCalledOnce()
  const [input] = fetch.mock.calls[0]
  const url = new URL(String(input instanceof Request ? input.url : input))
  expect(url.pathname).toBe('/rest/v1/instrument_periods')
  expect(Object.fromEntries(url.searchParams)).toEqual({
    select: 'instrument_id,starts_on,ends_on',
    owner_id: `eq.${USER_ID}`,
    starts_on: 'lt.2027-01-01',
    or: '(ends_on.is.null,ends_on.gt.2026-12-01)',
  })
})

it('사용 안 함 기간을 읽지 못하면 빈 목록으로 바꾸지 않고 던진다', async () => {
  stubApi(() => json([{ instrument_id: INSTRUMENT_ID, starts_on: '2026-12-06' }]))
  await expect(listUnusedPeriods(await openLedger('unit.test.token'), '2026-12-01', '2027-01-01')).rejects.toMatchObject({ code: 'UNAVAILABLE' })
  stubApi(() => json({ code: '42501', message: 'x', details: null, hint: null }, 403))
  await expect(listUnusedPeriods(await openLedger('unit.test.token'), '2026-12-01', '2027-01-01')).rejects.toMatchObject({ code: 'NOT_ALLOWED' })
})

it('금융수단 함수는 승인 확인을 거친 LedgerDb만 받는다', () => {
  const userDb = {} as UserDb
  const forged = { ...userDb, generation: 1 }
  // 각 @ts-expect-error는 npm run build의 타입 검사가 확인한다.
  const calls = [
    // @ts-expect-error 원장 확인 없이 얻은 UserDb로는 등록할 수 없다.
    () => registerInstrument(userDb, 1, { requestId: REQUEST_ID, institution: 'hana_bank', alias: '통장' }),
    // @ts-expect-error 직접 만든 객체로는 목록을 볼 수 없다.
    () => listInstruments(forged, '2026-12-06'),
    // @ts-expect-error 직접 만든 객체로는 별칭을 바꿀 수 없다.
    () => renameInstrument(forged, 1, INSTRUMENT_ID, '통장'),
    // @ts-expect-error 원장 확인 없이 얻은 UserDb로는 전환할 수 없다.
    () => setInstrumentUsage(userDb, 1, INSTRUMENT_ID, false, '2026-12-06'),
    // @ts-expect-error 직접 만든 객체로는 사용 안 함 기간을 볼 수 없다.
    () => listUnusedPeriods(forged, '2026-12-01', '2027-01-01'),
  ]
  expect(calls.map((call) => typeof call)).toEqual(Array(5).fill('function'))
})
