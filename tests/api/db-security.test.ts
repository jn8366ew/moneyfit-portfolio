import { randomUUID } from 'node:crypto'
import { beforeAll, expect, it } from 'vitest'
import { adminQuery, createAnonClient, createTestUser, issueLedger } from '../support/local-stack'

type TestUser = Awaited<ReturnType<typeof createTestUser>>

// a와 b는 원장이 있고 c는 로그인만 했다.
let a: TestUser
let b: TestUser
let c: TestUser

beforeAll(async () => {
  ;[a, b, c] = await Promise.all([createTestUser(), createTestUser(), createTestUser()])
  await Promise.all([issueLedger(a.userId), issueLedger(b.userId)])
})

function register(
  client: TestUser['client'],
  input: { generation?: number | null; requestId?: string; institution?: string; alias?: string } = {},
) {
  return client.rpc('register_instrument', {
    p_generation: input.generation === undefined ? 1 : input.generation,
    p_request_id: input.requestId ?? randomUUID(),
    p_institution: input.institution ?? 'hana_bank',
    p_alias: input.alias ?? '생활비 통장',
  })
}

async function countInstruments(userId: string): Promise<number> {
  const { rows } = await adminQuery<{ count: number }>(
    'select count(*)::integer as count from public.instruments where owner_id = $1',
    [userId],
  )
  return rows[0].count
}

const instrumentRow = (ownerId: string) => ({
  owner_id: ownerId,
  institution: 'hana_bank',
  alias: '직접 쓰기',
  request_id: randomUUID(),
  request_digest: 'x',
})

it('register_instrument로 본인 원장에 등록되고 본인만 조회된다', async () => {
  const first = await register(a.client, { alias: '사용자 A 통장' })
  expect(first.error).toBeNull()
  expect(first.data).toMatch(/^[0-9a-f-]{36}$/)
  const second = await register(b.client, { institution: 'hyundai_card', alias: '사용자 B 카드' })
  expect(second.error).toBeNull()

  const mine = await a.client.from('instruments').select('id, owner_id, institution, alias').eq('id', first.data)
  expect(mine.data).toEqual([{ id: first.data, owner_id: a.userId, institution: 'hana_bank', alias: '사용자 A 통장' }])

  // 소유자 조건 없이 조회해도 본인 행만 나온다.
  const all = await a.client.from('instruments').select('owner_id')
  expect(all.error).toBeNull()
  expect(new Set(all.data?.map((row) => row.owner_id))).toEqual(new Set([a.userId]))
  const others = await a.client.from('instruments').select('id').eq('id', second.data)
  expect(others.data).toEqual([])
  const ledgers = await a.client.from('ledgers').select('owner_id, generation')
  expect(ledgers.data).toEqual([{ owner_id: a.userId, generation: 1 }])
})

it('로그인 사용자가 instruments와 ledgers에 직접 insert·update·delete하면 거절된다', async () => {
  const own = await register(a.client)
  const before = await countInstruments(a.userId)

  const attempts = await Promise.all([
    a.client.from('instruments').insert(instrumentRow(a.userId)),
    a.client.from('instruments').update({ alias: '바꿈' }).eq('id', own.data),
    a.client.from('instruments').delete().eq('id', own.data),
    a.client.from('ledgers').insert({ owner_id: c.userId }),
    a.client.from('ledgers').update({ generation: 2 }).eq('owner_id', a.userId),
    a.client.from('ledgers').delete().eq('owner_id', a.userId),
  ])
  expect(attempts.map(({ error }) => error?.code)).toEqual(Array(6).fill('42501'))

  expect(await countInstruments(a.userId)).toBe(before)
  const { rows } = await adminQuery('select owner_id, generation from public.ledgers where owner_id = any($1)', [
    [a.userId, c.userId],
  ])
  expect(rows).toEqual([{ owner_id: a.userId, generation: 1 }])
})

it('사용자 A로 조회·등록·직접 쓰기를 해도 사용자 B의 자료가 보이거나 바뀌지 않는다', async () => {
  const theirs = await register(b.client, { alias: '사용자 B 통장' })
  const snapshot = () => adminQuery('select * from public.instruments where owner_id = $1 order by id', [b.userId])
  const before = await snapshot()

  await register(a.client)
  const read = await a.client.from('instruments').select('id').eq('owner_id', b.userId)
  expect(read.data).toEqual([])
  const ledger = await a.client.from('ledgers').select('owner_id').eq('owner_id', b.userId)
  expect(ledger.data).toEqual([])
  const writes = await Promise.all([
    a.client.from('instruments').insert(instrumentRow(b.userId)),
    a.client.from('instruments').update({ alias: '바꿈' }).eq('id', theirs.data),
    a.client.from('instruments').delete().eq('id', theirs.data),
    a.client.from('ledgers').update({ generation: 2 }).eq('owner_id', b.userId),
  ])
  expect(writes.map(({ error }) => error?.code)).toEqual(Array(4).fill('42501'))

  expect((await snapshot()).rows).toEqual(before.rows)
  const { rows } = await adminQuery('select generation from public.ledgers where owner_id = $1', [b.userId])
  expect(rows).toEqual([{ generation: 1 }])
})

it('사례 13: anon 키만 쓴 호출은 등록도 조회도 거절된다', async () => {
  const anon = createAnonClient()
  expect((await register(anon)).error?.code).toBe('42501')
  expect((await anon.from('instruments').select('id')).error?.code).toBe('42501')
  expect((await anon.from('ledgers').select('owner_id')).error?.code).toBe('42501')
})

it('원장이 발급되지 않은 로그인 사용자의 호출은 MF006이고 원장이 생기지 않는다', async () => {
  expect((await register(c.client)).error?.code).toBe('MF006')
  const { rows } = await adminQuery('select 1 from public.ledgers where owner_id = $1', [c.userId])
  expect(rows).toEqual([])
  expect(await countInstruments(c.userId)).toBe(0)
})

it('private.register_instrument와 private.lock_ledger를 API로 직접 부를 수 없다', async () => {
  const before = await countInstruments(a.userId)
  const direct = await a.client.schema('private').rpc('register_instrument', {
    p_generation: 1,
    p_request_id: randomUUID(),
    p_institution: 'hana_bank',
    p_alias: '직접 호출',
  })
  // PGRST106: API에 노출되지 않은 스키마
  expect(direct.error?.code).toBe('PGRST106')
  const lock = await a.client.schema('private').rpc('lock_ledger', { p_generation: 1 })
  expect(lock.error?.code).toBe('PGRST106')
  // PGRST202: 노출된 스키마에 그런 함수가 없다
  const unqualified = await a.client.rpc('lock_ledger', { p_generation: 1 })
  expect(unqualified.error?.code).toBe('PGRST202')
  expect(await countInstruments(a.userId)).toBe(before)
})

it('generation이 다르면 MF003, null이면 MF001이고 변경이 없다', async () => {
  const before = await countInstruments(a.userId)
  expect((await register(a.client, { generation: 2 })).error?.code).toBe('MF003')
  expect((await register(a.client, { generation: null })).error?.code).toBe('MF001')
  expect((await register(a.client, { alias: '   ' })).error?.code).toBe('MF001')
  expect((await register(a.client, { institution: 'other_bank' })).error?.code).toBe('MF001')
  expect(await countInstruments(a.userId)).toBe(before)
})

it('같은 요청 ID의 재전송은 처음 만든 ID를 돌려주고, 다른 내용이면 MF002이며, 다른 사용자와는 서로 영향이 없다', async () => {
  const requestId = randomUUID()
  const first = await register(a.client, { requestId, alias: '재전송 통장' })
  expect(first.error).toBeNull()
  const before = await countInstruments(a.userId)

  const again = await register(a.client, { requestId, alias: '재전송 통장' })
  expect(again.error).toBeNull()
  expect(again.data).toBe(first.data)
  expect((await register(a.client, { requestId, alias: '다른 별칭' })).error?.code).toBe('MF002')
  expect(await countInstruments(a.userId)).toBe(before)

  // 다른 사용자가 같은 요청 ID를 다른 내용으로 써도 각자 등록된다.
  const other = await register(b.client, { requestId, alias: '사용자 B의 것' })
  expect(other.error).toBeNull()
  expect(other.data).not.toBe(first.data)
  const mine = await a.client.from('instruments').select('alias').eq('request_id', requestId)
  expect(mine.data).toEqual([{ alias: '재전송 통장' }])
})
