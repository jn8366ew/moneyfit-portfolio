import { randomUUID } from 'node:crypto'
import { beforeAll, expect, it } from 'vitest'
import { adminQuery, createAnonClient, createTestUser, issueLedger } from '../support/local-stack'

type TestUser = Awaited<ReturnType<typeof createTestUser>>

const BIG = '9007199254740993'

let a: TestUser
let b: TestUser
// 사용자별 거래 ID. a.big은 사례 21의 큰 금액, a.cancelled는 취소된 파일의 거래다.
let entries: { big: string; small: string; cancelled: string; theirs: string }

/** 관리자가 하듯 은행 파일 배치 하나와 그 근거를 넣는다. 거래 ID를 돌려준다. */
async function seedBankFile(userId: string, amounts: string[], active = true): Promise<string[]> {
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
     values ($1, $2, 'file', $2, $3, '\\x00', $4)`,
    [userId, batchId, instrumentId, active],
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

beforeAll(async () => {
  ;[a, b] = await Promise.all([createTestUser(), createTestUser()])
  await Promise.all([issueLedger(a.userId), issueLedger(b.userId)])
  const [[big, small], [cancelled], [theirs]] = await Promise.all([
    seedBankFile(a.userId, [BIG, '2']),
    seedBankFile(a.userId, ['700'], false),
    seedBankFile(b.userId, ['4500']),
  ])
  entries = { big, small, cancelled, theirs }
})

async function readEntry(id: string) {
  const { rows } = await adminQuery(
    'select owner_id, kind_override, category_id, category_source, note, is_fixed from public.entries where id = $1',
    [id],
  )
  return rows[0]
}

it('사례 21: 9,007,199,254,740,993원이 API의 유효 거래와 합계에서 정확한 문자열로 나온다', async () => {
  const entry = await a.client
    .from('effective_entries')
    .select('owner_id, entry_id, amount_krw, outflow_krw, status, kind, source')
    .eq('entry_id', entries.big)
  expect(entry.error).toBeNull()
  expect(entry.data).toEqual([
    { owner_id: a.userId, entry_id: entries.big, amount_krw: BIG, outflow_krw: BIG, status: 'confirmed', kind: 'purchase', source: 'file' },
  ])

  const totals = await a.client.from('spending_totals').select('*')
  expect(totals.error).toBeNull()
  expect(totals.data).toEqual([
    { owner_id: a.userId, spend_krw: '9007199254740995', outflow_krw: '9007199254740995', entry_count: 2 },
  ])
})

it('원장을 발급받은 사용자는 본인의 기본 카테고리와 유효 거래만 조회한다', async () => {
  const categories = await a.client.from('categories').select('owner_id, parent_id, is_default')
  expect(categories.error).toBeNull()
  expect(categories.data).toHaveLength(51)
  expect(categories.data?.filter((row) => row.parent_id === null)).toHaveLength(12)
  expect(categories.data?.every((row) => row.owner_id === a.userId && row.is_default)).toBe(true)

  const visible = await a.client.from('effective_entries').select('entry_id')
  expect(new Set(visible.data?.map((row) => row.entry_id))).toEqual(new Set([entries.big, entries.small]))
  for (const table of ['entries', 'evidence', 'batches', 'import_jobs']) {
    const theirs = await a.client.from(table).select('owner_id').eq('owner_id', b.userId)
    expect(theirs.data, table).toEqual([])
  }
})

it('본인 거래의 카테고리와 메모는 테이블 API로 수정되고 출처는 DB가 user로 정한다', async () => {
  const category = await a.client.from('categories').select('id').eq('name', '카페').single()
  const updated = await a.client
    .from('entries')
    .update({ category_id: category.data?.id, note: '가상 메모' })
    .eq('owner_id', a.userId)
    .eq('id', entries.small)
    .select('category_id, category_source, note')
  expect(updated.error).toBeNull()
  expect(updated.data).toEqual([{ category_id: category.data?.id, category_source: 'user', note: '가상 메모' }])

  const cleared = await a.client.from('entries').update({ category_id: null }).eq('id', entries.small).select('category_id, category_source, note')
  expect(cleared.data).toEqual([{ category_id: null, category_source: null, note: '가상 메모' }])
})

it('허용하지 않은 열과 남의 카테고리로는 거래를 수정할 수 없다', async () => {
  const before = await readEntry(entries.big)
  const theirCategory = await b.client.from('categories').select('id').eq('name', '카페').single()
  const target = () => a.client.from('entries')
  const attempts = await Promise.all([
    target().update({ owner_id: b.userId }).eq('id', entries.big),
    target().update({ kind_override: 'own_transfer' }).eq('id', entries.big),
    target().update({ is_fixed: true }).eq('id', entries.big),
    target().update({ id: randomUUID() }).eq('id', entries.big),
    target().update({ category_source: 'memory' }).eq('id', entries.big),
    target().update({ note: '함께 보낸 메모', is_fixed: true }).eq('id', entries.big),
  ])
  expect(attempts.map(({ error }) => error?.code)).toEqual(Array(6).fill('42501'))

  const foreign = await target().update({ category_id: theirCategory.data?.id }).eq('id', entries.big)
  expect(foreign.error?.code).toBe('23503')
  expect(await readEntry(entries.big)).toEqual(before)
})

it('다른 사용자의 거래와 활성 근거가 없는 거래의 수정은 0건이다', async () => {
  const before = await Promise.all([readEntry(entries.theirs), readEntry(entries.cancelled)])
  const theirs = await a.client.from('entries').update({ note: '남의 거래' }).eq('id', entries.theirs).select('id')
  expect(theirs.error).toBeNull()
  expect(theirs.data).toEqual([])
  const cancelled = await a.client.from('entries').update({ note: '취소된 거래' }).eq('id', entries.cancelled).select('id')
  expect(cancelled.error).toBeNull()
  expect(cancelled.data).toEqual([])
  expect(await Promise.all([readEntry(entries.theirs), readEntry(entries.cancelled)])).toEqual(before)
})

it('근거·배치·작업·카테고리에 직접 쓰면 거절되고 anon은 조회도 할 수 없다', async () => {
  const evidence = await a.client.from('evidence').select('*').eq('entry_id', entries.small).single()
  const batchId = evidence.data?.batch_id
  const attempts = await Promise.all([
    a.client.from('evidence').insert({ ...evidence.data, row_no: 99 }),
    a.client.from('evidence').update({ amount_krw: 1 }).eq('entry_id', entries.small),
    a.client.from('evidence').delete().eq('entry_id', entries.small),
    a.client.from('batches').insert({ owner_id: a.userId, id: randomUUID(), source: 'manual' }),
    a.client.from('batches').update({ active: false }).eq('id', batchId),
    a.client.from('batches').delete().eq('id', batchId),
    a.client.from('import_jobs').insert({ owner_id: a.userId, id: randomUUID(), request_digest: '\\x00', result: {} }),
    a.client.from('import_jobs').update({ result: {} }).eq('id', batchId),
    a.client.from('entries').insert({ owner_id: a.userId }),
    a.client.from('entries').delete().eq('id', entries.small),
    a.client.from('categories').insert({ owner_id: a.userId, code: 'test.direct', name: '직접 추가' }),
    a.client.from('categories').delete().eq('owner_id', a.userId),
  ])
  expect(attempts.map(({ error }) => error?.code)).toEqual(Array(12).fill('42501'))

  const anon = createAnonClient()
  for (const table of ['entries', 'evidence', 'batches', 'import_jobs', 'categories', 'effective_entries', 'spending_totals']) {
    expect((await anon.from(table).select('owner_id')).error?.code, table).toBe('42501')
  }
  const totals = await a.client.from('spending_totals').select('entry_count')
  expect(totals.data).toEqual([{ entry_count: 2 }])
})
