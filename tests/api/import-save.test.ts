// 가져오기 저장(public.save_import)을 사용자 토큰으로 검증한다. 서버 모듈(src/server/db/imports.ts)을 거친 응답과
// 직접 RPC 응답을 함께 본다. 금융 파일은 저장소의 가상 CSV 네 개만 쓴다. 거래 원문은 출력하지 않는다.
import { suggestImport } from '../../src/domain/classification'
import { parseImportJob } from '../../src/domain/import-job'
import { listDefaultCategories } from '../../src/server/db/categories'
import { readMerchantMemory } from '../../src/server/db/merchant-rules'
import { randomUUID } from 'node:crypto'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import { getSpendingTotals } from '../../src/server/db/entries'
import { type ImportPreview, previewImport, saveImport } from '../../src/server/db/imports'
import { registerInstrument } from '../../src/server/db/instruments'
import { type LedgerDb, openLedger } from '../../src/server/db/ledger'
import { bankBatch, cardBatch, readBankFixture, readCardFixture } from '../support/import-batch'
import { adminQuery, createAnonClient, createTestUser, issueLedger } from '../support/local-stack'

// Next.js는 서버 쪽에서 빈 모듈로 바꾼다. Vitest에는 그 조건이 없어 같은 일을 한다.
vi.mock('server-only', () => ({}))

type TestUser = Awaited<ReturnType<typeof createTestUser>>
type Batch = Record<string, unknown> & { batchId: string; instrumentId: string; rows: Record<string, unknown>[] }

const CARD_A = readCardFixture('hyundai-card-a.csv')
const CARD_B = readCardFixture('hyundai-card-b.csv')
const BANK_A = readBankFixture('hana-bank-a.csv')
const BANK_B = readBankFixture('hana-bank-b.csv')
// 현대카드 파일에는 조회 기간이 없어 사용자가 입력한 기간(양끝 포함)을 쓴다.
const CARD_A_PERIOD = { start: '2026-02-21', end: '2026-03-16' }
const CARD_B_PERIOD = { start: '2026-03-10', end: '2026-04-03' }

async function ledgerUser(): Promise<{ user: TestUser; db: LedgerDb; card: string; bank: string }> {
  const user = await createTestUser()
  await issueLedger(user.userId)
  const db = await openLedger(user.accessToken)
  const card = await registerInstrument(db, db.generation, { requestId: randomUUID(), institution: 'hyundai_card', alias: '카드' })
  const bank = await registerInstrument(db, db.generation, { requestId: randomUUID(), institution: 'hana_bank', alias: '계좌' })
  return { user, db, card, bank }
}

const ids = (instrumentId: string) => ({ batchId: randomUUID(), instrumentId })
const job = (...batches: Batch[]) => ({ jobId: randomUUID(), batches })
const card = (instrumentId: string, file: 'a' | 'b') =>
  cardBatch(file === 'a' ? CARD_A : CARD_B, ids(instrumentId), file === 'a' ? CARD_A_PERIOD : CARD_B_PERIOD) as Batch
const bank = (instrumentId: string, file: 'a' | 'b') => bankBatch(file === 'a' ? BANK_A : BANK_B, ids(instrumentId)) as Batch

async function suggestions(db: LedgerDb, input: ReturnType<typeof job>) {
  const parsed = parseImportJob(input)!
  const files = parsed.batches.flatMap(({ batchId, instrumentId, batch }) => batch ? [{ batchId, instrumentId, rows: batch.rows }] : [])
  return suggestImport(files, await readMerchantMemory(db), await listDefaultCategories(db))
}

function counts(preview: ImportPreview) {
  return preview.batches.map((batch) => ({
    status: batch.status,
    new: batch.rows.filter((row) => row.outcome === 'new').length,
    existing: batch.rows.filter((row) => row.outcome === 'existing').length,
  }))
}

async function previewAndSave(db: LedgerDb, input: ReturnType<typeof job>) {
  const preview = await previewImport(db, input)
  const saved = await saveImport(db, db.generation, input, preview.comparison)
  return { preview, saved }
}

/** 활성 근거 수와 표별 행 수. 관리자 연결은 검증에만 쓴다. */
async function tableCounts(userId: string) {
  const { rows } = await adminQuery<{ jobs: number; batches: number; evidence: number; active: number; entries: number }>(
    `select (select count(*) from public.import_jobs where owner_id = $1)::int as jobs,
       (select count(*) from public.batches where owner_id = $1)::int as batches,
       (select count(*) from public.evidence where owner_id = $1)::int as evidence,
       (select count(*) from public.evidence e join public.batches b on b.owner_id = e.owner_id and b.id = e.batch_id
         where e.owner_id = $1 and b.active)::int as active,
       (select count(*) from public.entries where owner_id = $1)::int as entries`,
    [userId],
  )
  return rows[0]
}

beforeAll(() => {
  process.env.NEXT_PUBLIC_SUPABASE_URL = process.env.MONEYFIT_TEST_API_URL
  process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY = process.env.MONEYFIT_TEST_PUBLISHABLE_KEY
})

describe('4.2 가상 CSV 네 개', () => {
  it('A 작업(카드·계좌) 뒤 B 작업을 저장하면 겹치는 거래는 한 번만 반영되고 B 재저장은 0원이다', async () => {
    const { user, db, card: c, bank: w } = await ledgerUser()

    const first = await previewAndSave(db, job(card(c, 'a'), bank(w, 'a')))
    expect(counts(first.preview)).toEqual([
      { status: 'ok', new: 10, existing: 0 },
      { status: 'ok', new: 13, existing: 0 },
    ])
    expect(first.saved).toMatchObject({
      status: 'saved',
      batches: [
        { rowCount: 10, amountKrw: '1773100' },
        { rowCount: 13, amountKrw: '2081500' },
      ],
      total: { spendingDeltaKrw: '1789100', outflowDeltaKrw: '2081500', newEntries: 23, reusedEntries: 0, existingRows: 0 },
    })

    const second = await previewAndSave(db, job(card(c, 'b'), bank(w, 'b')))
    expect(counts(second.preview)).toEqual([
      { status: 'ok', new: 4, existing: 5 },
      { status: 'ok', new: 3, existing: 6 },
    ])
    expect(second.saved).toMatchObject({
      status: 'saved',
      batches: [
        { rowCount: 9, amountKrw: '1739800' },
        { rowCount: 9, amountKrw: '1273800' },
      ],
      total: { spendingDeltaKrw: '471800', outflowDeltaKrw: '600300', newEntries: 7, reusedEntries: 0, existingRows: 11 },
    })

    expect(await tableCounts(user.userId)).toEqual({ jobs: 2, batches: 4, evidence: 41, active: 41, entries: 30 })
    expect(await getSpendingTotals(db)).toMatchObject({ spend_krw: '2260900', outflow_krw: '2681800', entry_count: 30 })
    const { rows: perInstrument } = await adminQuery<{ instrument_id: string; entries: number }>(
      `select b.instrument_id, count(distinct e.entry_id)::int as entries
       from public.evidence e join public.batches b on b.owner_id = e.owner_id and b.id = e.batch_id
       where e.owner_id = $1 group by b.instrument_id`,
      [user.userId],
    )
    expect(Object.fromEntries(perInstrument.map((row) => [row.instrument_id, row.entries]))).toEqual({ [c]: 14, [w]: 16 })

    // B를 새 작업으로 다시 저장해도 거래·소비·출금이 늘지 않는다.
    const again = await previewAndSave(db, job(card(c, 'b'), bank(w, 'b')))
    expect(counts(again.preview)).toEqual([
      { status: 'ok', new: 0, existing: 9 },
      { status: 'ok', new: 0, existing: 9 },
    ])
    expect(again.saved).toMatchObject({ status: 'saved', total: { spendingDeltaKrw: '0', outflowDeltaKrw: '0', newEntries: 0 } })
    expect(await getSpendingTotals(db)).toMatchObject({ spend_krw: '2260900', outflow_krw: '2681800', entry_count: 30 })
  })

  it('새 원장에서 B 뒤 A를 저장해도 같은 거래 수와 합계다', async () => {
    const { user, db, card: c, bank: w } = await ledgerUser()
    const first = await previewAndSave(db, job(card(c, 'b'), bank(w, 'b')))
    expect(counts(first.preview)).toEqual([
      { status: 'ok', new: 9, existing: 0 },
      { status: 'ok', new: 9, existing: 0 },
    ])
    const second = await previewAndSave(db, job(card(c, 'a'), bank(w, 'a')))
    expect(counts(second.preview)).toEqual([
      { status: 'ok', new: 5, existing: 5 },
      { status: 'ok', new: 7, existing: 6 },
    ])
    expect(await tableCounts(user.userId)).toEqual({ jobs: 2, batches: 4, evidence: 41, active: 41, entries: 30 })
    expect(await getSpendingTotals(db)).toMatchObject({ spend_krw: '2260900', outflow_krw: '2681800', entry_count: 30 })
  })
})

describe('4.1 반복 거래와 재시도', () => {
  const row = (rowNo: number) => ({
    rowNo,
    day: '2026-12-10',
    timeKey: '09:30',
    merchant: 'cafe',
    kind: 'purchase',
    status: 'confirmed',
    amountKrw: '4500',
    originalAmount: null,
    originalCurrency: null,
    bankOutflow: false,
    approvalNo: null,
  })
  const same = (instrumentId: string, count: number, start: string, end: string): Batch => ({
    ...ids(instrumentId),
    rangeStart: start,
    rangeEnd: end,
    fullRange: true,
    parserVersion: 'fixture-1',
    rows: Array.from({ length: count }, (_, i) => row(i + 1)),
  })

  it('A 2건·B 3건·C 1건·B 재업로드·재전송의 신규·근거·거래·소비가 기대값과 같다', async () => {
    const { user, db, card: c } = await ledgerUser()
    const b = same(c, 3, '2026-12-08', '2026-12-22')
    const steps = [
      job(same(c, 2, '2026-12-01', '2026-12-15')),
      job(b),
      job(same(c, 1, '2026-12-01', '2027-01-01')),
      job({ ...b, batchId: randomUUID() }),
    ]
    const measured = []
    for (const input of steps) {
      const { preview, saved } = await previewAndSave(db, input)
      const [batch] = counts(preview)
      measured.push({
        new: batch.new,
        existing: batch.existing,
        status: saved.status,
        ...(await tableCounts(user.userId)),
        spend: (await getSpendingTotals(db)).spend_krw,
      })
    }
    expect(measured.map(({ new: n, existing, active, entries, spend }) => ({ n, existing, active, entries, spend }))).toEqual([
      { n: 2, existing: 0, active: 2, entries: 2, spend: '9000' },
      { n: 1, existing: 2, active: 5, entries: 3, spend: '13500' },
      { n: 0, existing: 1, active: 6, entries: 3, spend: '13500' },
      { n: 0, existing: 3, active: 9, entries: 3, spend: '13500' },
    ])

    // 같은 요청의 재전송은 비교값과 관계없이 저장 당시 결과이고 원장이 그대로다.
    const before = await tableCounts(user.userId)
    const resent = await saveImport(db, db.generation, steps[3], 'f'.repeat(64))
    expect(resent).toMatchObject({ status: 'already_saved', total: { newEntries: 0, existingRows: 3, spendingDeltaKrw: '0' } })
    expect(await tableCounts(user.userId)).toEqual(before)
    expect((await getSpendingTotals(db)).spend_krw).toBe('13500')

    // 같은 작업 ID를 다른 내용으로 보내면 CONFLICT다.
    const changed = { ...steps[3], batches: [{ ...steps[3].batches[0], rows: [row(1)] }] }
    await expect(saveImport(db, db.generation, changed, 'f'.repeat(64))).rejects.toMatchObject({ code: 'CONFLICT' })
  })
})

describe('4.3 재확인·전체 미반영·격리', () => {
  it('Minor 2: 소수 행 번호가 있는 파일과 정상 파일을 섞어 미리보면 서버 모듈을 거쳐 정상 파일만 판정된다', async () => {
    const { db, card: c, bank: w } = await ledgerUser()
    const broken = bank(w, 'a')
    broken.rows = broken.rows.map((row, i) => (i === 0 ? { ...row, rowNo: 1.5 } : row))
    const input = job(card(c, 'a'), broken)
    const preview = await previewImport(db, input)
    expect(preview.batches[0]).toMatchObject({ status: 'ok' })
    expect(counts(preview)[0]).toEqual({ status: 'ok', new: 10, existing: 0 })
    expect(preview.batches[1]).toMatchObject({ status: 'error', reason: 'invalid_row' })
    expect(preview.batches[1].rows[0].rowNo).toBeNull()
    expect(preview.batches[1].rows[1].rowNo).toBe(2)
    // 저장은 오류 파일이 섞인 작업을 보내지 않는다. DB도 같은 작업을 MF001로 거절한다.
    await expect(saveImport(db, db.generation, input, preview.comparison)).rejects.toMatchObject({ code: 'INVALID_INPUT' })
    const direct = await db.client.rpc('save_import', { p_generation: db.generation, p_job: input, p_comparison: preview.comparison })
    expect(direct.error?.code).toBe('MF001')
  })

  it('Major 1: 두 기관의 정상·오류 조합은 서버 모듈과 직접 RPC에서 오류 파일만 오류이고 저장은 전체를 거절한다', async () => {
    const { user, db, card: c, bank: w } = await ledgerUser()
    const minuteBank = bank(w, 'a')
    minuteBank.rows = minuteBank.rows.map((row) => ({ ...row, timeKey: String(row.timeKey).slice(0, 5) }))
    const secondCard = card(c, 'a')
    secondCard.rows = secondCard.rows.map((row) => ({ ...row, timeKey: `${String(row.timeKey)}:00` }))
    for (const input of [job(card(c, 'a'), minuteBank), job(bank(w, 'a'), secondCard)]) {
      const viaServer = await previewImport(db, input)
      const direct = await db.client.rpc('preview_import', { p_job: input, p_suggestions: await suggestions(db, input) })
      expect(direct.error).toBeNull()
      expect(direct.data).toEqual(viaServer)
      expect(viaServer.batches.map((batch) => [batch.status, batch.reason])).toEqual([
        ['ok', null],
        ['error', 'invalid_row'],
      ])
      const saved = await db.client.rpc('save_import', { p_generation: db.generation, p_job: input, p_comparison: viaServer.comparison })
      expect(saved.error?.code).toBe('MF001')
    }
    // 기관 형식이 다른 행을 다른 수단에 보내도 오류다(클라이언트가 말하는 기관을 믿지 않는다).
    const swapped = { ...bank(w, 'a'), instrumentId: c }
    const wrong = await previewImport(db, job(swapped))
    expect(wrong.batches[0]).toMatchObject({ status: 'error', reason: 'invalid_row' })
    expect(await tableCounts(user.userId)).toEqual({ jobs: 0, batches: 0, evidence: 0, active: 0, entries: 0 })
  })

  it('같은 금융수단의 파일 두 개는 한 작업에서 거절하고 별도 작업에서는 중복 합산을 막는다', async () => {
    const { db, card: c } = await ledgerUser()
    const both = job(card(c, 'a'), card(c, 'b'))
    await expect(previewImport(db, both)).rejects.toMatchObject({ code: 'INVALID_INPUT' })
    const direct = await db.client.rpc('preview_import', { p_job: both })
    expect(direct.error?.code).toBe('MF001')

    await previewAndSave(db, job(card(c, 'a')))
    const second = await previewAndSave(db, job(card(c, 'b')))
    expect(counts(second.preview)).toEqual([{ status: 'ok', new: 4, existing: 5 }])
    expect(await getSpendingTotals(db)).toMatchObject({ spend_krw: '2244900', entry_count: 14 })
  })

  it('미리보기 뒤 다른 작업이 먼저 저장하면 needs_review이고 새 비교값으로 다시 보내면 한 번만 반영된다', async () => {
    const { user, db, card: c, bank: w } = await ledgerUser()
    const input = job(card(c, 'b'), bank(w, 'b'))
    const preview = await previewImport(db, input)
    await previewAndSave(db, job(card(c, 'a')))
    const before = await tableCounts(user.userId)

    const review = await saveImport(db, db.generation, input, preview.comparison)
    expect(review.status).toBe('needs_review')
    if (review.status !== 'needs_review') throw new Error('unreachable')
    expect(review.comparison).not.toBe(preview.comparison)
    expect(counts(review)).toEqual([
      { status: 'ok', new: 4, existing: 5 },
      { status: 'ok', new: 9, existing: 0 },
    ])
    expect(await tableCounts(user.userId)).toEqual(before)

    const saved = await saveImport(db, db.generation, input, review.comparison)
    expect(saved).toMatchObject({ status: 'saved', total: { spendingDeltaKrw: '471800', outflowDeltaKrw: '1273800' } })
    expect(await getSpendingTotals(db)).toMatchObject({ spend_krw: '2244900', outflow_krw: '1273800', entry_count: 23 })
  })

  it('무관한 메모 수정과 다른 수단의 저장은 재확인을 만들지 않고, 사용자 판단은 재업로드 뒤에도 남는다', async () => {
    const { user, db, card: c, bank: w } = await ledgerUser()
    await previewAndSave(db, job(bank(w, 'a')))
    const input = job(card(c, 'a'))
    const preview = await previewImport(db, input)
    const { rows } = await adminQuery<{ id: string }>('select id from public.entries where owner_id = $1 limit 1', [user.userId])
    const memo = await user.client.from('entries').update({ note: '가상 메모' }).eq('owner_id', user.userId).eq('id', rows[0].id)
    expect(memo.error).toBeNull()
    await previewAndSave(db, job(bank(w, 'b')))
    const saved = await saveImport(db, db.generation, input, preview.comparison)
    expect(saved.status).toBe('saved')

    // 은행 출금 하나를 소비로 바꾼 상태(9단계 기능이라 관리자로 준비)에서 같은 파일을 새 작업으로 다시 저장한다.
    await adminQuery("update public.entries set auto_kind = null, kind_override = 'purchase' where owner_id = $1 and id = $2", [user.userId, rows[0].id])
    const totals = await getSpendingTotals(db)
    const again = await previewAndSave(db, job(bank(w, 'a')))
    expect(again.saved).toMatchObject({ status: 'saved', total: { spendingDeltaKrw: '0', outflowDeltaKrw: '0', newEntries: 0 } })
    expect(await getSpendingTotals(db)).toEqual(totals)
    const { rows: kept } = await adminQuery<{ note: string; kind_override: string }>(
      'select note, kind_override from public.entries where owner_id = $1 and id = $2',
      [user.userId, rows[0].id],
    )
    expect(kept).toEqual([{ note: '가상 메모', kind_override: 'purchase' }])
  })

  it('남의 수단은 NOT_FOUND, 원장 없음은 NO_LEDGER, 낡은 generation은 재전송도 STALE_LEDGER, 익명·직접 쓰기는 거절된다', async () => {
    const mine = await ledgerUser()
    const theirs = await ledgerUser()
    const input = job(card(theirs.card, 'a'))
    await expect(previewImport(mine.db, input)).rejects.toMatchObject({ code: 'NOT_FOUND' })
    const direct = await mine.db.client.rpc('save_import', { p_generation: 1, p_job: input, p_comparison: 'x' })
    expect(direct.error?.code).toBe('MF004')

    const orphan = await createTestUser()
    const noLedger = await orphan.client.rpc('save_import', { p_generation: 1, p_job: job(card(mine.card, 'a')), p_comparison: 'x' })
    expect(noLedger.error?.code).toBe('MF006')

    const anon = await createAnonClient().rpc('save_import', { p_generation: 1, p_job: job(card(mine.card, 'a')), p_comparison: 'x' })
    expect(anon.error?.code).toBe('42501')

    const saved = job(card(mine.card, 'a'))
    await previewAndSave(mine.db, saved)
    await adminQuery('update public.ledgers set generation = generation + 1 where owner_id = $1', [mine.user.userId])
    await expect(saveImport(mine.db, mine.db.generation, saved, 'f'.repeat(64))).rejects.toMatchObject({ code: 'STALE_LEDGER' })

    const jobWrite = await mine.user.client
      .from('import_jobs')
      .insert({ owner_id: mine.user.userId, id: randomUUID(), request_digest: '\\x00', result: {} })
    expect(jobWrite.error?.code).toBe('42501')
    const entryWrite = await mine.user.client.from('entries').insert({ owner_id: mine.user.userId })
    expect(entryWrite.error?.code).toBe('42501')
    expect(await tableCounts(theirs.user.userId)).toEqual({ jobs: 0, batches: 0, evidence: 0, active: 0, entries: 0 })
  })
})

// 응답 전체에서 키 이름을 모은다. 철회한 보류 필드가 어느 깊이에도 남지 않았는지 본다.
function keysDeep(value: unknown, found = new Set<string>()): Set<string> {
  if (Array.isArray(value)) for (const item of value) keysDeep(item, found)
  else if (value && typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) {
      found.add(key)
      keysDeep(item, found)
    }
  }
  return found
}
const RETRACTED = ['review', 'holdKrw', 'holdState', 'holds', 'candidates', 'notices']
const retracted = (value: unknown) => RETRACTED.filter((key) => keysDeep(value).has(key))

describe('독립 리뷰 후속 m1·m2', () => {
  it('m1: U+FEFF 가맹점명·0000년 조회 시작일 파일은 서버와 DB가 같이 거절하고 섞인 정상 파일의 판정은 유지된다', async () => {
    const { user, db, card: c, bank: w } = await ledgerUser()
    const feff = card(c, 'a')
    feff.rows = feff.rows.map((row, i) => (i === 0 ? { ...row, merchant: '\ufeff' } : row))
    const yearZero = { ...card(c, 'a'), rangeStart: '0000-01-01' }
    for (const [broken, reason] of [
      [feff, 'invalid_row'],
      [yearZero, 'invalid_range'],
    ] as const) {
      const input = job(bank(w, 'a'), broken)
      const viaServer = await previewImport(db, input)
      const direct = await db.client.rpc('preview_import', { p_job: input, p_suggestions: await suggestions(db, input) })
      expect(direct.error).toBeNull()
      expect(direct.data).toEqual(viaServer)
      expect(viaServer.batches.map((batch) => [batch.status, batch.reason])).toEqual([
        ['ok', null],
        ['error', reason],
      ])
      expect(counts(viaServer)[0]).toEqual({ status: 'ok', new: 13, existing: 0 })
      await expect(saveImport(db, db.generation, input, viaServer.comparison)).rejects.toMatchObject({ code: 'INVALID_INPUT' })
      const saved = await db.client.rpc('save_import', { p_generation: db.generation, p_job: input, p_comparison: viaServer.comparison })
      expect(saved.error?.code).toBe('MF001')
    }
    expect(await tableCounts(user.userId)).toEqual({ jobs: 0, batches: 0, evidence: 0, active: 0, entries: 0 })
  })

  it('m2: 미리보기·needs_review·saved·already_saved와 저장 이력에 철회한 보류 필드가 없고 재확인은 그대로다', async () => {
    const { user, db, card: c, bank: w } = await ledgerUser()
    const input = job(card(c, 'b'), bank(w, 'b'))
    const args = (comparison: string) => ({ p_generation: db.generation, p_job: input, p_comparison: comparison })

    const preview = await previewImport(db, input)
    const directPreview = await db.client.rpc('preview_import', { p_job: input, p_suggestions: await suggestions(db, input) })
    expect(directPreview.data).toEqual(preview)
    await previewAndSave(db, job(card(c, 'a')))

    const directReview = await db.client.rpc('save_import', args(preview.comparison))
    const review = await saveImport(db, db.generation, input, preview.comparison)
    expect([directReview.data?.status, review.status]).toEqual(['needs_review', 'needs_review'])
    if (review.status !== 'needs_review') throw new Error('unreachable')
    expect(counts(review)).toEqual([
      { status: 'ok', new: 4, existing: 5 },
      { status: 'ok', new: 9, existing: 0 },
    ])

    const saved = await saveImport(db, db.generation, input, review.comparison)
    const again = await saveImport(db, db.generation, input, 'f'.repeat(64))
    const directAgain = await db.client.rpc('save_import', args('f'.repeat(64)))
    const { rows } = await adminQuery<{ result: unknown }>('select result from public.import_jobs where owner_id = $1 and id = $2', [
      user.userId,
      input.jobId,
    ])
    const responses = {
      preview,
      directPreview: directPreview.data,
      review,
      directReview: directReview.data,
      saved,
      again,
      directAgain: directAgain.data,
      history: rows[0].result,
    }
    expect(Object.fromEntries(Object.entries(responses).map(([name, value]) => [name, retracted(value)]))).toEqual(
      Object.fromEntries(Object.keys(responses).map((name) => [name, []])),
    )
    expect([saved.status, again.status, directAgain.data?.status]).toEqual(['saved', 'already_saved', 'already_saved'])
    expect(Object.keys(preview.totals.before).sort()).toEqual(['outflowKrw', 'pendingForeign', 'pendingKrw', 'spendingKrw'])
    expect(saved).toMatchObject({
      summary: { new: { count: 13 }, existing: { count: 5 }, error: { count: 0 } },
      total: { spendingDeltaKrw: '471800', outflowDeltaKrw: '1273800' },
    })
  })
})
