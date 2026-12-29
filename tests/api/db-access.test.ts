import { randomUUID } from 'node:crypto'
import { afterEach, beforeAll, expect, it, vi } from 'vitest'
import { getSpendingTotals, listEffectiveEntries, updateEntriesCategory, updateEntryNote } from '../../src/server/db/entries'
import { getUserDb, openLedger } from '../../src/server/db/ledger'
import { adminQuery, createTestUser, issueLedger, resignToken } from '../support/local-stack'

// Next.js는 서버 쪽에서 빈 모듈로 바꾼다. Vitest에는 그 조건이 없어 같은 일을 한다.
vi.mock('server-only', () => ({}))

type TestUser = Awaited<ReturnType<typeof createTestUser>>

const BIG = '9007199254740993'

// a와 b는 거래가 있고, empty는 빈 원장, noLedger는 로그인만 했다.
let a: TestUser
let b: TestUser
let empty: TestUser
let noLedger: TestUser
let entries: { big: string; small: string; theirs: string }

/** 관리자가 하듯 은행 파일 배치 하나와 그 근거를 넣는다. 거래 ID를 돌려준다. */
async function seedBankFile(userId: string, amounts: string[]): Promise<string[]> {
  const instrumentId = randomUUID()
  const batchId = randomUUID()
  await adminQuery(
    `insert into public.instruments (owner_id, id, institution, alias, request_id, request_digest)
     values ($1, $2, 'hana_bank', '가상 통장', gen_random_uuid(), 'x')`,
    [userId, instrumentId],
  )
  await adminQuery(`insert into public.import_jobs (owner_id, id, request_digest, result) values ($1, $2, '\\x00', '{}')`, [
    userId,
    batchId,
  ])
  await adminQuery(
    `insert into public.batches (owner_id, id, source, job_id, instrument_id, content_digest, active)
     values ($1, $2, 'file', $2, $3, '\\x00', true)`,
    [userId, batchId, instrumentId],
  )
  const entryIds = amounts.map(() => randomUUID())
  await adminQuery('insert into public.entries (owner_id, id) select $1, unnest($2::uuid[])', [userId, entryIds])
  await adminQuery(
    `insert into public.evidence (owner_id, batch_id, row_no, entry_id, day, merchant, kind, status, amount_krw, bank_outflow, occurrence)
     select $1, $2, n, entry_id, '2026-03-15', '가상상점', 'purchase', 'confirmed', amount::bigint, true, n
     from unnest($3::uuid[], $4::text[]) with ordinality as t (entry_id, amount, n)`,
    [userId, batchId, entryIds, amounts],
  )
  return entryIds
}

async function readEntry(id: string) {
  const { rows } = await adminQuery(
    'select owner_id, kind_override, category_id, category_source, note, is_fixed from public.entries where id = $1',
    [id],
  )
  return rows[0]
}

async function categoryId(userId: string, name: string): Promise<string> {
  const { rows } = await adminQuery<{ id: string }>('select id from public.categories where owner_id = $1 and name = $2', [
    userId,
    name,
  ])
  return rows[0].id
}

beforeAll(async () => {
  process.env.NEXT_PUBLIC_SUPABASE_URL = process.env.MONEYFIT_TEST_API_URL
  process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY = process.env.MONEYFIT_TEST_PUBLISHABLE_KEY
  ;[a, b, empty, noLedger] = await Promise.all([createTestUser(), createTestUser(), createTestUser(), createTestUser()])
  await Promise.all([issueLedger(a.userId), issueLedger(b.userId), issueLedger(empty.userId)])
  const [[big, small], [theirs]] = await Promise.all([seedBankFile(a.userId, [BIG, '2']), seedBankFile(b.userId, ['4500'])])
  entries = { big, small, theirs }
})

afterEach(() => {
  vi.restoreAllMocks()
})

it('사례 21(API 경로): 9,007,199,254,740,993원이 거래 목록과 합계에서 문자열 그대로 돌아온다', async () => {
  const db = await openLedger(a.accessToken)
  const list = await listEffectiveEntries(db)
  expect(list.find((row) => row.entry_id === entries.big)).toMatchObject({ amount_krw: BIG, outflow_krw: BIG })
  expect(await getSpendingTotals(db)).toEqual({
    owner_id: a.userId,
    spend_krw: '9007199254740995',
    outflow_krw: '9007199254740995',
    entry_count: 2,
  })
})

it('본인 자료를 조회하고 메모와 카테고리를 수정한다', async () => {
  const db = await openLedger(a.accessToken)
  expect(db.userId).toBe(a.userId)
  expect(db.generation).toBe(1)
  const list = await listEffectiveEntries(db)
  expect(new Set(list.map((row) => row.entry_id))).toEqual(new Set([entries.big, entries.small]))
  expect(list.every((row) => row.owner_id === a.userId)).toBe(true)

  const cafe = await categoryId(a.userId, '카페')
  expect(await updateEntryNote(db, entries.small, '가상 메모')).toEqual({
    entry_id: entries.small,
    category_id: null,
    category_source: null,
    note: '가상 메모',
  })
  expect(await updateEntriesCategory(db, db.generation, [entries.small], cafe)).toBe(1)
  expect(await readEntry(entries.small)).toMatchObject({ category_id: cafe, category_source: 'user', note: '가상 메모' })
  expect(await updateEntriesCategory(db, db.generation, [entries.small], null)).toBe(1)
  expect(await readEntry(entries.small)).toMatchObject({ category_id: null, category_source: null, note: '가상 메모' })
  expect(await updateEntryNote(db, entries.small, null)).toMatchObject({ note: null })
})

it('토큰이 없거나 서명이 변조됐거나 만료됐으면 UNAUTHENTICATED이고 자료를 조회하지 않는다', async () => {
  const [header, payload, signature] = a.accessToken.split('.')
  const forgedPayload = Buffer.from(
    JSON.stringify({ ...JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')), sub: b.userId }),
  ).toString('base64url')
  const now = Math.floor(Date.now() / 1000)
  // 같은 방법으로 서명한 유효 토큰이 통과해야 만료 토큰의 거절이 만료 때문임을 알 수 있다.
  const fresh = await resignToken(a.accessToken, { iat: now, exp: now + 600 })
  expect((await getUserDb(fresh)).userId).toBe(a.userId)

  const fetchSpy = vi.spyOn(globalThis, 'fetch')
  const tokens = {
    missing: '',
    tamperedSignature: `${header}.${payload}.${signature.slice(0, -4)}${signature.endsWith('AAAA') ? 'BBBB' : 'AAAA'}`,
    tamperedPayload: `${header}.${forgedPayload}.${signature}`,
    expired: await resignToken(a.accessToken, { iat: now - 7200, exp: now - 3600 }),
  }
  for (const [name, token] of Object.entries(tokens)) {
    for (const open of [getUserDb, openLedger]) {
      await expect(open(token), name).rejects.toMatchObject({ name: 'LedgerError', code: 'UNAUTHENTICATED' })
    }
  }
  const restCalls = fetchSpy.mock.calls.filter(([input]) => String(input instanceof Request ? input.url : input).includes('/rest/v1/'))
  expect(restCalls).toEqual([])
})

it('원장이 없는 사용자는 NO_LEDGER이고 빈 원장의 빈 결과와 구분된다', async () => {
  await expect(openLedger(noLedger.accessToken)).rejects.toMatchObject({ name: 'LedgerError', code: 'NO_LEDGER' })
  // 로그인 확인은 통과한다. 원장 자료 함수는 openLedger가 만든 LedgerDb만 받는다.
  expect((await getUserDb(noLedger.accessToken)).userId).toBe(noLedger.userId)

  const db = await openLedger(empty.accessToken)
  expect(await listEffectiveEntries(db)).toEqual([])
  expect(await getSpendingTotals(db)).toEqual({ owner_id: empty.userId, spend_krw: null, outflow_krw: null, entry_count: 0 })
})

it('다른 사용자의 거래 ID로 수정하면 없는 ID와 같은 NOT_FOUND이고 자료가 그대로다', async () => {
  const db = await openLedger(a.accessToken)
  const before = await readEntry(entries.theirs)
  const ownCafe = await categoryId(a.userId, '카페')
  const attempts: Promise<unknown>[] = [
    updateEntryNote(db, entries.theirs, '남의 거래'),
    updateEntriesCategory(db, db.generation, [entries.theirs], ownCafe),
    updateEntryNote(db, randomUUID(), '없는 거래'),
    updateEntriesCategory(db, db.generation, [randomUUID()], null),
  ]
  const errors = await Promise.all(attempts.map((attempt) => attempt.then(() => null, (error: unknown) => error)))
  expect(errors.map((error) => ({ ...(error as object), name: (error as Error).name, message: (error as Error).message }))).toEqual(
    Array(4).fill({ name: 'LedgerError', code: 'NOT_FOUND', message: 'NOT_FOUND' }),
  )
  expect(await readEntry(entries.theirs)).toEqual(before)
})

it('사례 22(토큰 기준): A와 B의 요청을 번갈아, 그리고 동시에 보내도 각자 본인 자료만 나온다', async () => {
  const users = [a, b]
  const expected = new Map([
    [a.userId, new Set([entries.big, entries.small])],
    [b.userId, new Set([entries.theirs])],
  ])
  async function check(user: TestUser) {
    const db = await openLedger(user.accessToken)
    const [list, totals] = await Promise.all([listEffectiveEntries(db), getSpendingTotals(db)])
    expect(db.userId).toBe(user.userId)
    expect(new Set(list.map((row) => row.entry_id))).toEqual(expected.get(user.userId))
    expect(list.every((row) => row.owner_id === user.userId)).toBe(true)
    expect(totals.owner_id).toBe(user.userId)
  }
  for (let i = 0; i < 6; i += 1) await check(users[i % 2])
  await Promise.all(Array.from({ length: 20 }, (_, i) => check(users[i % 2])))
})

it('API를 직접 불러 허용하지 않은 열(owner_id, is_fixed, kind_override)을 바꾸면 거절된다', async () => {
  const before = await readEntry(entries.big)
  const attempts = await Promise.all([
    a.client.from('entries').update({ owner_id: b.userId }).eq('owner_id', a.userId).eq('id', entries.big),
    a.client.from('entries').update({ is_fixed: true }).eq('owner_id', a.userId).eq('id', entries.big),
    a.client.from('entries').update({ kind_override: 'own_transfer' }).eq('owner_id', a.userId).eq('id', entries.big),
  ])
  expect(attempts.map(({ error }) => error?.code)).toEqual(['42501', '42501', '42501'])
  expect(await readEntry(entries.big)).toEqual(before)
})

it('유효 거래가 API 응답 상한(1,000행)을 넘어도 목록이 합계와 같은 전체 거래를 순서대로 돌려준다', async () => {
  const many = await createTestUser()
  await issueLedger(many.userId)
  const ids = await seedBankFile(many.userId, Array.from({ length: 1001 }, () => '1'))
  const db = await openLedger(many.accessToken)
  const [list, totals] = await Promise.all([listEffectiveEntries(db), getSpendingTotals(db)])
  expect(totals).toMatchObject({ entry_count: 1001, spend_krw: '1001' })
  expect(list).toHaveLength(1001)
  // 같은 날짜이므로 거래 ID 순서다. 페이지 경계에서 빠지거나 겹치지 않는다.
  expect(list.map((row) => row.entry_id)).toEqual([...ids].sort())
  expect(list.every((row) => row.owner_id === many.userId)).toBe(true)
})
