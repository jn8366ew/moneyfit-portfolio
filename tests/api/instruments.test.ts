import { randomUUID } from 'node:crypto'
import { beforeAll, expect, it, vi } from 'vitest'
import { getSpendingTotals, listEffectiveEntries } from '../../src/server/db/entries'
import { listInstruments, registerInstrument, renameInstrument, setInstrumentUsage } from '../../src/server/db/instruments'
import { openLedger } from '../../src/server/db/ledger'
import { adminQuery, createTestUser, issueLedger } from '../support/local-stack'

// Next.js는 서버 쪽에서 빈 모듈로 바꾼다. Vitest에는 그 조건이 없어 같은 일을 한다.
vi.mock('server-only', () => ({}))

type TestUser = Awaited<ReturnType<typeof createTestUser>>

let a: TestUser
let b: TestUser

/** 관리자가 하듯 수단의 은행 파일 배치 하나와 확정 출금 근거를 넣는다. */
async function seedBankFile(userId: string, instrumentId: string, amounts: string[]): Promise<void> {
  const batchId = randomUUID()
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
     select $1, $2, n, entry_id, '2026-12-10', '가상상점', 'purchase', 'confirmed', amount::bigint, true, n
     from unnest($3::uuid[], $4::text[]) with ordinality as t (entry_id, amount, n)`,
    [userId, batchId, entryIds, amounts],
  )
}

beforeAll(async () => {
  process.env.NEXT_PUBLIC_SUPABASE_URL = process.env.MONEYFIT_TEST_API_URL
  process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY = process.env.MONEYFIT_TEST_PUBLISHABLE_KEY
  ;[a, b] = await Promise.all([createTestUser(), createTestUser()])
  await Promise.all([issueLedger(a.userId), issueLedger(b.userId)])
})

it('같은 별칭으로 두 수단을 등록하고 별칭을 바꾼 뒤 최초 요청을 재전송하면 처음 ID와 바꾼 별칭이 유지된다', async () => {
  const db = await openLedger(a.accessToken)
  const requestId = randomUUID()
  const first = await registerInstrument(db, db.generation, { requestId, institution: 'hyundai_card', alias: '현대카드' })
  const second = await registerInstrument(db, db.generation, {
    requestId: randomUUID(),
    institution: 'hyundai_card',
    alias: '현대카드',
  })
  expect(first).not.toBe(second)

  await renameInstrument(db, db.generation, first, '생활 카드')
  expect(await registerInstrument(db, db.generation, { requestId, institution: 'hyundai_card', alias: '현대카드' })).toBe(first)

  const list = await listInstruments(db, '2026-12-01')
  expect(list.filter((row) => row.instrument_id === first || row.instrument_id === second)).toEqual(
    expect.arrayContaining([
      { instrument_id: first, institution: 'hyundai_card', alias: '생활 카드', in_use: true, period_start: null, period_end: null },
      { instrument_id: second, institution: 'hyundai_card', alias: '현대카드', in_use: true, period_start: null, period_end: null },
    ]),
  )
})

it('사용 전환 기간이 날짜 기준 상태에 반영되고 기존 거래와 합계는 그대로다', async () => {
  const db = await openLedger(a.accessToken)
  const id = await registerInstrument(db, db.generation, { requestId: randomUUID(), institution: 'hana_bank', alias: '생활비 통장' })
  await seedBankFile(a.userId, id, ['4500', '12000'])
  const [entriesBefore, totalsBefore] = await Promise.all([listEffectiveEntries(db), getSpendingTotals(db)])

  await setInstrumentUsage(db, db.generation, id, false, '2026-12-06')
  await setInstrumentUsage(db, db.generation, id, true, '2026-12-20')

  const statusOn = async (day: string) => (await listInstruments(db, day)).find((row) => row.instrument_id === id)
  expect(await statusOn('2026-12-05')).toMatchObject({ in_use: true, period_start: null, period_end: '2026-12-06' })
  expect(await statusOn('2026-12-06')).toMatchObject({ in_use: false, period_start: '2026-12-06', period_end: '2026-12-20' })
  expect(await statusOn('2026-12-19')).toMatchObject({ in_use: false, period_start: '2026-12-06', period_end: '2026-12-20' })
  expect(await statusOn('2026-12-20')).toMatchObject({ in_use: true, period_start: '2026-12-20', period_end: null })

  await expect(setInstrumentUsage(db, db.generation, id, false, '2026-12-01')).rejects.toMatchObject({ code: 'NOT_ALLOWED' })
  expect(await listEffectiveEntries(db)).toEqual(entriesBefore)
  expect(await getSpendingTotals(db)).toEqual(totalsBefore)
  expect(totalsBefore).toMatchObject({ outflow_krw: '16500', entry_count: 2 })
})

it('남의 수단은 이름 변경과 전환이 NOT_FOUND이고 목록에 나오지 않는다', async () => {
  const dbB = await openLedger(b.accessToken)
  const theirs = await registerInstrument(dbB, dbB.generation, {
    requestId: randomUUID(),
    institution: 'hana_bank',
    alias: '남의 통장',
  })
  const db = await openLedger(a.accessToken)
  await expect(renameInstrument(db, db.generation, theirs, '가로채기')).rejects.toMatchObject({ code: 'NOT_FOUND' })
  await expect(setInstrumentUsage(db, db.generation, theirs, false, '2026-12-06')).rejects.toMatchObject({ code: 'NOT_FOUND' })
  expect((await listInstruments(db, '2026-12-06')).map((row) => row.instrument_id)).not.toContain(theirs)
  expect(await listInstruments(dbB, '2026-12-06')).toEqual([
    { instrument_id: theirs, institution: 'hana_bank', alias: '남의 통장', in_use: true, period_start: null, period_end: null },
  ])
})

it('API로 instruments와 instrument_periods에 직접 쓰면 거절된다', async () => {
  const db = await openLedger(a.accessToken)
  const id = await registerInstrument(db, db.generation, { requestId: randomUUID(), institution: 'hana_bank', alias: '직접 쓰기' })
  const attempts = await Promise.all([
    a.client.from('instruments').update({ alias: '직접' }).eq('owner_id', a.userId).eq('id', id),
    a.client
      .from('instruments')
      .insert({ owner_id: a.userId, institution: 'hana_bank', alias: '직접', request_id: randomUUID(), request_digest: 'x' }),
    a.client.from('instrument_periods').insert({ owner_id: a.userId, instrument_id: id, starts_on: '2026-12-01' }),
    a.client.from('instrument_periods').update({ ends_on: null }).eq('owner_id', a.userId),
    a.client.from('instrument_periods').delete().eq('owner_id', a.userId),
  ])
  expect(attempts.map(({ error }) => error?.code)).toEqual(['42501', '42501', '42501', '42501', '42501'])
  const { rows } = await adminQuery('select alias from public.instruments where id = $1', [id])
  expect(rows).toEqual([{ alias: '직접 쓰기' }])
  const periods = await adminQuery('select 1 from public.instrument_periods where instrument_id = $1', [id])
  expect(periods.rowCount).toBe(0)
})
