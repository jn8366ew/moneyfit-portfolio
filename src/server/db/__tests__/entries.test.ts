import { afterEach, expect, it, vi } from 'vitest'
import {
  countReviewEntries,
  getSpendingTotals,
  listEffectiveEntries,
  listEntriesInPeriod,
  listEntryEvidence,
  updateEntriesCategory,
  updateEntriesKind,
  updateEntryNote,
} from '../entries'
import { LedgerError } from '../errors'
import { openLedger, type UserDb } from '../ledger'

// Next.js는 서버 쪽에서 빈 모듈로 바꾼다. Vitest에는 그 조건이 없어 같은 일을 한다.
vi.mock('server-only', () => ({}))

const USER_ID = '00000000-0000-4000-8000-0000000000a1'
const ENTRY_ID = '00000000-0000-4000-8000-0000000000e1'
const MERCHANT = '가상상점비밀거래처'

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

/** Auth와 원장 조회는 성공하고 그 밖의 요청은 거래처명이 든 DB 오류로 실패하는 가짜 API */
function stubApi(code: string) {
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'http://127.0.0.1:59999')
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY', 'sb_publishable_unit_test')
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL | Request) => {
      const url = String(input instanceof Request ? input.url : input)
      if (url.includes('/auth/v1/user')) return json({ id: USER_ID, aud: 'authenticated', role: 'authenticated' })
      if (url.includes('/rest/v1/ledgers')) return json([{ generation: 1 }])
      return json(
        {
          code,
          message: `거래처 ${MERCHANT}의 9007199254740993원 행이 잘못됐습니다.`,
          details: `Key (merchant)=(${MERCHANT}) is invalid`,
          hint: `${MERCHANT} 메모를 확인하세요`,
        },
        400,
      )
    }),
  )
}

afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

it('DB 오류 메시지의 거래처명이 LedgerError의 어떤 속성이나 console 출력에도 나타나지 않는다', async () => {
  stubApi('MF001')
  const printed: unknown[] = []
  for (const method of ['log', 'info', 'warn', 'error', 'debug', 'trace'] as const) {
    vi.spyOn(console, method).mockImplementation((...args: unknown[]) => void printed.push(...args))
  }

  const db = await openLedger('unit.test.token')
  const calls = [
    () => listEffectiveEntries(db),
    () => listEntriesInPeriod(db, '2026-12-01', '2027-01-01'),
    () => countReviewEntries(db),
    () => getSpendingTotals(db),
    () => listEntryEvidence(db, ENTRY_ID),
    () => updateEntryNote(db, ENTRY_ID, '메모'),
    () => updateEntriesCategory(db, 1, [ENTRY_ID], null),
    () => updateEntriesKind(db, 1, [ENTRY_ID], 'purchase'),
  ]
  for (const call of calls) {
    const error = await call().then(
      () => expect.unreachable('실패해야 한다'),
      (caught: unknown) => caught,
    )
    expect(error).toBeInstanceOf(LedgerError)
    const ledgerError = error as LedgerError
    expect(ledgerError.code).toBe('INVALID_INPUT')
    const exposed = [
      String(ledgerError),
      ledgerError.stack,
      JSON.stringify(ledgerError),
      ...Object.getOwnPropertyNames(ledgerError).map((name) => String(Reflect.get(ledgerError, name))),
      String(ledgerError.cause),
    ].join('\n')
    expect(exposed).not.toContain(MERCHANT)
    expect(exposed).not.toContain('9007199254740993')
  }
  expect(printed).toEqual([])
})

it('형식이 틀린 거래 ID는 요청하지 않고 INVALID_INPUT이다', async () => {
  stubApi('MF001')
  const db = await openLedger('unit.test.token')
  const fetch = vi.mocked(globalThis.fetch)
  fetch.mockClear()
  await expect(listEntryEvidence(db, 'not-a-uuid')).rejects.toMatchObject({ code: 'INVALID_INPUT' })
  await expect(updateEntryNote(db, 'not-a-uuid', '메모')).rejects.toMatchObject({ code: 'INVALID_INPUT' })
  expect(fetch).not.toHaveBeenCalled()
})

it('일괄 분류와 소비 유형 변경은 잘못된 입력을 요청하지 않고 INVALID_INPUT이다', async () => {
  stubApi('MF001')
  const db = await openLedger('unit.test.token')
  const fetch = vi.mocked(globalThis.fetch)
  fetch.mockClear()
  const calls = [
    updateEntriesCategory(db, 1, [], null),
    updateEntriesCategory(db, 1, [ENTRY_ID, 'not-a-uuid'], null),
    updateEntriesCategory(db, 1, [ENTRY_ID], 'not-a-uuid'),
    updateEntriesCategory(db, 0, [ENTRY_ID], null),
    updateEntriesKind(db, 1, [], 'purchase'),
    updateEntriesKind(db, 1, ['not-a-uuid'], 'purchase'),
    updateEntriesKind(db, 0, [ENTRY_ID], null),
    // 환불은 MVP 1에서 지정하지 않고, 미확인으로 되돌리는 방법은 null 하나다.
    updateEntriesKind(db, 1, [ENTRY_ID], 'refund' as 'purchase'),
    updateEntriesKind(db, 1, [ENTRY_ID], 'unresolved' as 'purchase'),
  ]
  for (const call of calls) await expect(call).rejects.toMatchObject({ code: 'INVALID_INPUT' })
  expect(fetch).not.toHaveBeenCalled()
})

it('일괄 변경은 받은 generation과 선택한 거래 ID, 바꿀 항목 하나만 DB 함수로 보내고 적용 건수를 돌려준다', async () => {
  stubApi('MF001')
  const db = await openLedger('unit.test.token')
  const requests: { path: string; body: unknown }[] = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      requests.push({ path: new URL(String(input instanceof Request ? input.url : input)).pathname, body: JSON.parse(String(init?.body)) })
      return json(1)
    }),
  )
  // 화면이 거래를 조회했을 때의 generation이다. db의 최신 값으로 바꾸지 않는다.
  expect(await updateEntriesCategory(db, 7, [ENTRY_ID], null)).toBe(1)
  expect(await updateEntriesKind(db, 7, [ENTRY_ID], 'own_transfer')).toBe(1)
  expect(await updateEntriesKind(db, 7, [ENTRY_ID], null)).toBe(1)
  expect(await updateEntriesCategory(db, 7, [ENTRY_ID], ENTRY_ID, true)).toBe(1)
  expect(await updateEntriesKind(db, 7, [ENTRY_ID], 'purchase', true)).toBe(1)
  expect(requests).toEqual([
    { path: '/rest/v1/rpc/set_entries_category', body: { p_generation: 7, p_entry_ids: [ENTRY_ID], p_category_id: null, p_remember: false } },
    { path: '/rest/v1/rpc/set_entries_kind', body: { p_generation: 7, p_entry_ids: [ENTRY_ID], p_kind: 'own_transfer', p_remember: false } },
    { path: '/rest/v1/rpc/set_entries_kind', body: { p_generation: 7, p_entry_ids: [ENTRY_ID], p_kind: null, p_remember: false } },
    { path: '/rest/v1/rpc/set_entries_category', body: { p_generation: 7, p_entry_ids: [ENTRY_ID], p_category_id: ENTRY_ID, p_remember: true } },
    { path: '/rest/v1/rpc/set_entries_kind', body: { p_generation: 7, p_entry_ids: [ENTRY_ID], p_kind: 'purchase', p_remember: true } },
  ])
})

/** 원장을 연 뒤의 조회 요청 주소를 모으고 respond의 응답을 준다. */
async function recordQueries(respond: (query: URLSearchParams) => Response = () => json([])) {
  stubApi('MF001')
  const db = await openLedger('unit.test.token')
  const queries: URLSearchParams[] = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL | Request) => {
      const query = new URL(String(input instanceof Request ? input.url : input)).searchParams
      queries.push(query)
      return respond(query)
    }),
  )
  return { db, queries }
}

it('월 조회는 본인 거래 중 거래일이나 출금일이 기간에 든 것만 요청하고 1,000건이 넘어도 모두 이어 받는다', async () => {
  const rows = Array.from({ length: 1205 }, (_, i) => ({
    owner_id: USER_ID, entry_id: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`, day: '2026-12-31', time_key: '09:30', merchant: MERCHANT, amount_krw: '1000', original_amount: null,
    original_currency: null, status: 'confirmed', kind: 'purchase', source: 'file', instrument_id: null, category_id: null, category_source: null,
    note: null, is_fixed: false, hold_state: null, hold_reason: null, outflow_krw: null, outflow_day: null, outflow_instrument_id: null, kind_source: 'rule',
    kind_cleared: false, category_cleared: false,
  }))
  // 서버의 최대 행 수가 요청한 크기보다 작아도 빠뜨리지 않는다.
  const { db, queries } = await recordQueries((query) => json(rows.slice(Number(query.get('offset')), Number(query.get('offset')) + 700)))
  await expect(listEntriesInPeriod(db, '2026-12-01', '2027-01-01')).resolves.toEqual(rows)
  expect(queries.map((query) => query.get('offset'))).toEqual(['0', '700', '1205'])
  for (const query of queries) {
    expect(query.get('owner_id')).toBe(`eq.${USER_ID}`)
    expect(query.get('or')).toBe('(and(day.gte.2026-12-01,day.lt.2027-01-01),and(outflow_day.gte.2026-12-01,outflow_day.lt.2027-01-01))')
  }
})

it('월 조회의 기간이 날짜가 아니거나 비어 있으면 요청하지 않고 INVALID_INPUT이다', async () => {
  const { db, queries } = await recordQueries()
  for (const [from, until] of [['2026-12-01', '2026-12-01'], ['2026-12-32', '2027-01-01'], ['2026-12-01', '2027-01-01),day.gte.0001-01-01']]) {
    await expect(listEntriesInPeriod(db, from, until)).rejects.toMatchObject({ code: 'INVALID_INPUT' })
  }
  expect(queries).toEqual([])
})

it('전체 확인 필요는 거래를 받지 않고 정확한 건수만 읽는다. 건수가 없으면 0으로 바꾸지 않는다', async () => {
  const headers = { 'content-type': 'application/json', 'content-range': '*/1234' }
  const { db, queries } = await recordQueries(() => new Response('[]', { status: 206, headers }))
  await expect(countReviewEntries(db)).resolves.toBe(1234)
  expect(Object.fromEntries(queries[0])).toEqual({
    select: 'entry_id',
    limit: '0',
    owner_id: `eq.${USER_ID}`,
    // reviewType과 같은 대상: 확정·미보류이고, 분류 없는 소비이거나 용도를 모르는 은행 출금이다.
    status: 'eq.confirmed',
    hold_state: 'is.null',
    or: '(and(kind.eq.purchase,category_id.is.null),and(kind.eq.unresolved,outflow_krw.not.is.null))',
  })
  const { db: uncounted } = await recordQueries()
  await expect(countReviewEntries(uncounted)).rejects.toMatchObject({ code: 'UNAVAILABLE' })
})

it('원장 자료 함수는 승인 확인을 거친 LedgerDb만 받는다', () => {
  const userDb = {} as UserDb
  // generation을 붙여 직접 만든 객체도 openLedger를 거치지 않았으므로 받지 않는다.
  const forged = { ...userDb, generation: 1 }
  // 각 @ts-expect-error는 npm run build의 타입 검사가 확인한다. 함수가 UserDb를 받게 바뀌면 빌드가 실패한다.
  const calls = [
    // @ts-expect-error 원장 확인 없이 얻은 UserDb로는 조회할 수 없다.
    () => listEffectiveEntries(userDb),
    // @ts-expect-error 직접 만든 객체로는 조회할 수 없다.
    () => listEffectiveEntries(forged),
    // @ts-expect-error 원장 확인 없이 얻은 UserDb로는 월 거래를 조회할 수 없다.
    () => listEntriesInPeriod(userDb, '2026-12-01', '2027-01-01'),
    // @ts-expect-error 원장 확인 없이 얻은 UserDb로는 확인 필요 건수를 볼 수 없다.
    () => countReviewEntries(userDb),
    // @ts-expect-error 원장 확인 없이 얻은 UserDb로는 합계를 볼 수 없다.
    () => getSpendingTotals(userDb),
    // @ts-expect-error 직접 만든 객체로는 합계를 볼 수 없다.
    () => getSpendingTotals(forged),
    // @ts-expect-error 원장 확인 없이 얻은 UserDb로는 메모를 바꿀 수 없다.
    () => updateEntryNote(userDb, ENTRY_ID, '메모'),
    // @ts-expect-error 직접 만든 객체로는 메모를 바꿀 수 없다.
    () => updateEntryNote(forged, ENTRY_ID, '메모'),
    // @ts-expect-error 원장 확인 없이 얻은 UserDb로는 일괄 분류할 수 없다.
    () => updateEntriesCategory(userDb, 1, [ENTRY_ID], null),
    // @ts-expect-error 원장 확인 없이 얻은 UserDb로는 소비 유형을 바꿀 수 없다.
    () => updateEntriesKind(userDb, 1, [ENTRY_ID], null),
  ]
  expect(calls.map((call) => typeof call)).toEqual(Array(10).fill('function'))
})
