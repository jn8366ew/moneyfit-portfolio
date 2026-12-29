// 가져오기 취소·취소 미리보기·이력(7단계 ledger-undo)을 사용자 토큰과 서버 모듈로 검증한다.
// 금융 파일은 저장소의 가상 CSV 네 개만 쓴다. 단계마다 기대값은 남은 활성 파일의 행만으로 따로 계산한다(구현과 독립).
// 거래 원문은 출력하지 않는다.
import { randomUUID } from 'node:crypto'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import { getSpendingTotals, listEffectiveEntries, updateEntryNote } from '../../src/server/db/entries'
import {
  type CancelResult,
  type ImportHistoryItem,
  type ImportHistoryJob,
  cancelBatch,
  cancelImportJob,
  listImportHistory,
  previewCancel,
  previewImport,
  saveImport,
} from '../../src/server/db/imports'
import { registerInstrument } from '../../src/server/db/instruments'
import { type LedgerDb, openLedger } from '../../src/server/db/ledger'
import { bankBatch, cardBatch, readBankFixture, readCardFixture } from '../support/import-batch'
import { adminQuery, createAnonClient, createTestUser, issueLedger } from '../support/local-stack'

// Next.js는 서버 쪽에서 빈 모듈로 바꾼다. Vitest에는 그 조건이 없어 같은 일을 한다.
vi.mock('server-only', () => ({}))

type Row = { day: string; timeKey: string; merchant: string; amountKrw: string; kind: string; status: string; bankOutflow: boolean }
type Batch = Record<string, unknown> & { batchId: string; instrumentId: string; rows: Row[] }
type Job = { jobId: string; batches: Batch[] }

const CARD_A = readCardFixture('hyundai-card-a.csv')
const CARD_B = readCardFixture('hyundai-card-b.csv')
const BANK_A = readBankFixture('hana-bank-a.csv')
const BANK_B = readBankFixture('hana-bank-b.csv')
const CARD_A_PERIOD = { start: '2026-02-21', end: '2026-03-16' }
const CARD_B_PERIOD = { start: '2026-03-10', end: '2026-04-03' }

async function ledgerUser() {
  const user = await createTestUser()
  await issueLedger(user.userId)
  const db = await openLedger(user.accessToken)
  const card = await registerInstrument(db, db.generation, { requestId: randomUUID(), institution: 'hyundai_card', alias: '카드' })
  const bank = await registerInstrument(db, db.generation, { requestId: randomUUID(), institution: 'hana_bank', alias: '계좌' })
  return { user, db, card, bank }
}

const ids = (instrumentId: string) => ({ batchId: randomUUID(), instrumentId })
const job = (...batches: Batch[]): Job => ({ jobId: randomUUID(), batches })
const card = (instrumentId: string, file: 'a' | 'b') =>
  cardBatch(file === 'a' ? CARD_A : CARD_B, ids(instrumentId), file === 'a' ? CARD_A_PERIOD : CARD_B_PERIOD) as unknown as Batch
const bank = (instrumentId: string, file: 'a' | 'b') => bankBatch(file === 'a' ? BANK_A : BANK_B, ids(instrumentId)) as unknown as Batch
/** 같은 파일을 새 작업으로 다시 가져올 때의 배치. 내용은 같고 배치 ID만 새로 만든다. */
const again = (batch: Batch): Batch => ({ ...batch, batchId: randomUUID() })

async function previewAndSave(db: LedgerDb, input: Job) {
  const preview = await previewImport(db, input)
  return saveImport(db, db.generation, input, preview.comparison)
}

/**
 * 남은 활성 파일만으로 계산한 원장. 같은 금융수단에서 대응 키(날짜·시각·가맹점·금액·유형·상태·출금)가 같은 행은
 * 파일마다 n번째끼리 같은 거래이므로, 키마다 거래 수는 파일별 건수의 최댓값이다. 활성 근거는 남은 행의 합이다.
 * 모든 파일이 전체 조회 파일이라 활성 파일이 있으면 소비는 값이 있고(무지출이면 "0"), 은행 파일이 있으면 출금도 값이 있다.
 * (가상 파일은 모두 행이 있어 출금 행이 있는 파일을 은행 파일로 본다.)
 */
function expectedLedger(files: Batch[]) {
  const max = new Map<string, { count: number; amount: bigint; outflow: boolean; direct: boolean }>()
  for (const file of files) {
    const counts = new Map<string, number>()
    for (const row of file.rows) {
      const key = JSON.stringify([file.instrumentId, row.day, row.timeKey, row.merchant, row.amountKrw, row.kind, row.status, row.bankOutflow])
      counts.set(key, (counts.get(key) ?? 0) + 1)
    }
    for (const [key, count] of counts) {
      const [, , , merchant, amount, kind, , outflow] = JSON.parse(key) as [string, string, string, string, string, string, string, boolean]
      if (kind !== (outflow ? 'unresolved' : 'purchase')) throw new Error('가상 파일의 행 유형이 기관 계약과 다릅니다.')
      if ((max.get(key)?.count ?? 0) < count) max.set(key, { count, amount: BigInt(amount), outflow, direct: merchant === '가상분식' })
    }
  }
  const values = [...max.values()]
  const sum = (outflow: boolean) =>
    values.filter((v) => v.outflow === outflow || (!outflow && v.direct)).reduce((total, v) => total + BigInt(v.count) * v.amount, BigInt(0))
  return {
    entryCount: values.reduce((total, v) => total + v.count, 0),
    active: files.reduce((total, file) => total + file.rows.length, 0),
    spendingKrw: files.length > 0 ? String(sum(false)) : null,
    outflowKrw: files.some((file) => file.rows.some((row) => row.bankOutflow)) ? String(sum(true)) : null,
  }
}

/** 남은 활성 파일만으로 계산한 합계를 미리보기 totals와 같은 모양으로 */
function expectedLedgerTotals(files: Batch[]) {
  const { entryCount, spendingKrw, outflowKrw } = expectedLedger(files)
  return { entryCount, spendingKrw, outflowKrw }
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

/** 한 사용자의 원장 표 전체 내용의 지문 */
async function snapshot(userId: string): Promise<string> {
  const { rows } = await adminQuery<{ md5: string }>(
    `select md5(coalesce(string_agg(x, '|' order by x), '')) from (
       select t::text as x from public.ledgers t where owner_id = $1
       union all select t::text from public.import_jobs t where owner_id = $1
       union all select t::text from public.batches t where owner_id = $1
       union all select t::text from public.entries t where owner_id = $1
       union all select t::text from public.evidence t where owner_id = $1) s`,
    [userId],
  )
  return rows[0].md5
}

/** 사용자 토큰으로 본 합계를 미리보기 totals와 같은 모양으로 */
async function viewedTotals(db: LedgerDb) {
  const totals = await getSpendingTotals(db)
  return { entryCount: totals.entry_count, spendingKrw: totals.spend_krw, outflowKrw: totals.outflow_krw }
}

/**
 * 취소 한 단계. 미리보기 → 원장 불변 확인 → 실제 취소 → 미리보기와 실제 결과·취소 뒤 원장·독립 기대값 비교.
 * 사라질 거래 목록은 취소 전후 유효 거래 ID의 차이와 같아야 한다.
 */
async function cancelStep(
  db: LedgerDb,
  userId: string,
  target: { batchId: string } | { jobId: string },
  remaining: Batch[],
): Promise<CancelResult> {
  const beforeIds = (await listEffectiveEntries(db)).map((entry) => entry.entry_id)
  const beforeSnapshot = await snapshot(userId)
  const preview = await previewCancel(db, target)
  expect(await snapshot(userId)).toBe(beforeSnapshot)
  const result =
    'batchId' in target
      ? await cancelBatch(db, db.generation, target.batchId, preview.comparison)
      : await cancelImportJob(db, db.generation, target.jobId, preview.comparison)
  expect(result).toEqual({ ...preview, status: 'cancelled' })

  const afterIds = new Set((await listEffectiveEntries(db)).map((entry) => entry.entry_id))
  expect(preview.removed.map((entry) => entry.entryId).sort()).toEqual(beforeIds.filter((id) => !afterIds.has(id)).sort())
  expect(preview.changed).toEqual([])

  const expected = expectedLedger(remaining)
  const viewed = await viewedTotals(db)
  expect(viewed).toEqual(preview.totals.after)
  expect(viewed).toEqual({ entryCount: expected.entryCount, spendingKrw: expected.spendingKrw, outflowKrw: expected.outflowKrw })
  expect((await tableCounts(userId)).active).toBe(expected.active)
  return result
}

/** 결과를 읽을 수 있는 작업의 이력. 이 시험은 정상 저장만 하므로 읽을 수 없는 작업이 있으면 실패다. */
function historyOf(history: ImportHistoryItem[], jobId: string): ImportHistoryJob {
  const found = history.find((row) => row.job_id === jobId)
  if (!found) throw new Error('이력에 작업이 없습니다.')
  if (found.result_error !== null) throw new Error('이력의 저장 결과를 읽을 수 없습니다.')
  return found
}

beforeAll(() => {
  process.env.NEXT_PUBLIC_SUPABASE_URL = process.env.MONEYFIT_TEST_API_URL
  process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY = process.env.MONEYFIT_TEST_PUBLISHABLE_KEY
})

describe('5.8 가상 CSV 네 개의 취소와 재가져오기', () => {
  it('파일 취소 → 작업 취소 → 전체 취소 → 새 작업 재가져오기의 거래·근거·소비·출금을 단계마다 독립 검산한다', async () => {
    const { user, db, card: c, bank: w } = await ledgerUser()
    const cardA = card(c, 'a')
    const bankA = bank(w, 'a')
    const cardB = card(c, 'b')
    const bankB = bank(w, 'b')
    const jobA = job(cardA, bankA)
    const jobB = job(cardB, bankB)
    const savedA = await previewAndSave(db, jobA)
    const savedB = await previewAndSave(db, jobB)
    expect([savedA.status, savedB.status]).toEqual(['saved', 'saved'])

    // 취소 전 기준값(6단계 결과)과 독립 계산이 같다.
    const all = expectedLedger([cardA, bankA, cardB, bankB])
    expect(all).toEqual({ entryCount: 30, active: 41, spendingKrw: '2260900', outflowKrw: '2681800' })
    expect(await viewedTotals(db)).toEqual({ entryCount: 30, spendingKrw: '2260900', outflowKrw: '2681800' })
    expect(await tableCounts(user.userId)).toEqual({ jobs: 2, batches: 4, evidence: 41, active: 41, entries: 30 })

    // A 카드 파일에만 있는 거래 하나에 메모를 남긴다(테이블 API로 허용된 수정).
    const onlyA = await adminQuery<{ entry_id: string }>(
      `select e.entry_id from public.evidence e where e.owner_id = $1 and e.batch_id = $2
         and not exists (select from public.evidence o where o.owner_id = e.owner_id and o.entry_id = e.entry_id and o.batch_id <> $2)
       order by e.row_no limit 1`,
      [user.userId, cardA.batchId],
    )
    const notedId = onlyA.rows[0].entry_id
    await updateEntryNote(db, notedId, '취소 뒤에도 남을 메모')

    const history0 = await listImportHistory(db)
    expect(history0.map((row) => row.job_id)).toEqual([jobB.jobId, jobA.jobId])

    // 1. 파일 하나(A 카드)만 취소
    const step1 = await cancelStep(db, user.userId, { batchId: cardA.batchId }, [bankA, cardB, bankB])
    expect(step1).toMatchObject({ batchIds: [cardA.batchId], jobId: jobA.jobId, jobStatus: { before: 'active', after: 'partially_cancelled' } })
    const history1 = await listImportHistory(db)
    expect(historyOf(history1, jobA.jobId)).toMatchObject({
      status: 'partially_cancelled',
      row_count: 23,
      new_entries: 23,
      spending_delta_krw: '1789100',
      outflow_delta_krw: '2081500',
      batches: [
        { batchId: cardA.batchId, institution: 'hyundai_card', rowCount: 10, amountKrw: '1773100', cancelled: true },
        { batchId: bankA.batchId, institution: 'hana_bank', rowCount: 13, amountKrw: '2081500', cancelled: false },
      ],
    })
    expect(historyOf(history1, jobB.jobId)).toEqual(historyOf(history0, jobB.jobId))

    // 2. 일부를 취소한 작업 A 전체 취소: 남은 은행 파일만 비활성화한다.
    const step2 = await cancelStep(db, user.userId, { jobId: jobA.jobId }, [cardB, bankB])
    expect(step2).toMatchObject({ batchIds: [bankA.batchId], jobStatus: { before: 'partially_cancelled', after: 'cancelled' } })

    // 3. 작업 B 전체 취소: 원장에 활성 자료가 없다.
    await cancelStep(db, user.userId, { jobId: jobB.jobId }, [])
    expect(await viewedTotals(db)).toEqual({ entryCount: 0, spendingKrw: null, outflowKrw: null })

    // 반복 취소와 원래 요청의 재전송은 아무것도 바꾸지 않는다. 이미 취소한 대상은 그때 보낸 비교값을 다시 보내도 already_cancelled다.
    const frozen = await snapshot(user.userId)
    expect(await cancelImportJob(db, db.generation, jobA.jobId, step2.comparison)).toMatchObject({
      status: 'already_cancelled',
      batchIds: [],
      removed: [],
    })
    expect(await cancelBatch(db, db.generation, cardB.batchId, step1.comparison)).toMatchObject({
      status: 'already_cancelled',
      batchIds: [],
    })
    const resent = await saveImport(db, db.generation, jobA, (await previewImport(db, jobA)).comparison)
    expect(resent.status).toBe('already_saved')
    expect(await snapshot(user.userId)).toBe(frozen)
    const history3 = await listImportHistory(db)
    // 저장 당시 결과(건수·금액·월별 값)는 취소 뒤에도 그대로다.
    for (const [jobId, saved] of [
      [jobA.jobId, savedA],
      [jobB.jobId, savedB],
    ] as const) {
      if (saved.status !== 'saved') throw new Error('저장되지 않았습니다.')
      expect(historyOf(history3, jobId)).toMatchObject({
        status: 'cancelled',
        new_entries: saved.total.newEntries,
        existing_rows: saved.total.existingRows,
        spending_delta_krw: saved.total.spendingDeltaKrw,
        outflow_delta_krw: saved.total.outflowDeltaKrw,
        periods: saved.periods,
      })
    }

    // 4. 같은 파일을 새 작업으로 다시 가져오면 기존 거래를 되찾고 거래가 늘지 않는다.
    const reA = job(again(cardA), again(bankA))
    const savedReA = await previewAndSave(db, reA)
    expect(savedReA).toMatchObject({ status: 'saved', total: { newEntries: 0, reusedEntries: 23 } })
    const expectedReA = expectedLedger(reA.batches)
    expect(await viewedTotals(db)).toEqual({
      entryCount: expectedReA.entryCount,
      spendingKrw: expectedReA.spendingKrw,
      outflowKrw: expectedReA.outflowKrw,
    })
    const reB = job(again(cardB), again(bankB))
    const savedReB = await previewAndSave(db, reB)
    expect(savedReB).toMatchObject({ status: 'saved', total: { newEntries: 0, reusedEntries: 7, existingRows: 11 } })
    expect(await viewedTotals(db)).toEqual({ entryCount: 30, spendingKrw: '2260900', outflowKrw: '2681800' })
    expect(await tableCounts(user.userId)).toEqual({ jobs: 4, batches: 8, evidence: 82, active: 41, entries: 30 })
    const noted = (await listEffectiveEntries(db)).find((entry) => entry.entry_id === notedId)
    expect(noted?.note).toBe('취소 뒤에도 남을 메모')
  }, 60_000)
})

describe('5.7 권한과 사용자 격리', () => {
  it('남의 파일·작업의 취소와 미리보기는 NOT_FOUND이고 이력도 보이지 않으며 익명·직접 쓰기·낡은 generation은 거절된다', async () => {
    const owner = await ledgerUser()
    const other = await ledgerUser()
    const cardA = card(owner.card, 'a')
    const bankA = bank(owner.bank, 'a')
    const jobA = job(cardA, bankA)
    await previewAndSave(owner.db, jobA)
    const before = await snapshot(owner.user.userId)
    const seen = await previewCancel(owner.db, { batchId: cardA.batchId })
    const seenJob = await previewCancel(owner.db, { jobId: jobA.jobId })

    const attempts = [
      () => previewCancel(other.db, { batchId: cardA.batchId }),
      () => previewCancel(other.db, { jobId: jobA.jobId }),
      () => cancelBatch(other.db, other.db.generation, cardA.batchId, seen.comparison),
      () => cancelImportJob(other.db, other.db.generation, jobA.jobId, seenJob.comparison),
    ]
    for (const attempt of attempts) await expect(attempt()).rejects.toMatchObject({ code: 'NOT_FOUND' })
    expect(await listImportHistory(other.db)).toEqual([])
    const { data: otherRows } = await other.db.client.from('import_history').select('job_id')
    expect(otherRows).toEqual([])

    await expect(cancelBatch(owner.db, owner.db.generation + 1, cardA.batchId, seen.comparison)).rejects.toMatchObject({
      code: 'STALE_LEDGER',
    })

    const anon = createAnonClient()
    const anonCancel = await anon.rpc('cancel_batch', { p_generation: 1, p_batch_id: cardA.batchId, p_comparison: seen.comparison })
    const anonPreview = await anon.rpc('preview_cancel', { p_batch_id: cardA.batchId, p_job_id: null })
    const anonHistory = await anon.from('import_history').select('job_id')
    expect([anonCancel.error?.code, anonPreview.error?.code, anonHistory.error?.code]).toEqual(['42501', '42501', '42501'])

    const direct = await owner.db.client.from('batches').update({ active: false }).eq('owner_id', owner.user.userId).select('id')
    expect(direct.error?.code).toBe('42501')
    expect(await snapshot(owner.user.userId)).toBe(before)

    // 본인 이력은 사용자 토큰으로 보인다.
    expect((await listImportHistory(owner.db)).map((row) => [row.job_id, row.status])).toEqual([[jobA.jobId, 'active']])
  })
})

/** 현대카드 4,500원 결제 한 건. 조회 범위만 다르게 해 서로 다른 파일을 만든다. */
const cafeFile = (instrumentId: string, rangeStart: string): Batch =>
  ({
    batchId: randomUUID(),
    instrumentId,
    rangeStart,
    rangeEnd: '2026-12-22',
    fullRange: true,
    parserVersion: 'fixture-1',
    rows: [
      {
        rowNo: 1,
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
      },
    ],
  }) as unknown as Batch

describe('B안 취소 직전 재확인(2026-12-21 오너 결정)', () => {
  it('Codex 재현: B를 따로 취소한 뒤 처음 본 값으로 A를 취소하면 needs_review, 새 값으로 취소, 재전송은 무변경이다', async () => {
    const { user, db, card: c } = await ledgerUser()
    const fileA = cafeFile(c, '2026-12-08')
    const fileB = cafeFile(c, '2026-12-09')
    const jobA = job(fileA)
    const jobB = job(fileB)
    await previewAndSave(db, jobA)
    await previewAndSave(db, jobB)

    // 1. A 미리보기: 사라질 거래 0건, 소비 4,500원 유지. 이 값을 따로 보관한다.
    const firstA = await previewCancel(db, { batchId: fileA.batchId })
    expect(firstA).toMatchObject({ removed: [], totals: { before: { entryCount: 1, spendingKrw: '4500' }, after: { entryCount: 1, spendingKrw: '4500' } } })
    expect(await tableCounts(user.userId)).toMatchObject({ active: 2, entries: 1 })

    // 2. B를 따로 미리보고 취소한다.
    await cancelStep(db, user.userId, { batchId: fileB.batchId }, [fileA])
    expect(await viewedTotals(db)).toEqual({ entryCount: 1, spendingKrw: '4500', outflowKrw: null })
    expect(await tableCounts(user.userId)).toMatchObject({ active: 1 })

    // 3. 1에서 본 값으로 A 취소를 확정하면 아무것도 쓰지 않고 최신 미리보기와 새 비교값을 돌려준다.
    const before3 = await snapshot(user.userId)
    const history3 = await listImportHistory(db)
    const review = await cancelBatch(db, db.generation, fileA.batchId, firstA.comparison)
    expect(review.status).toBe('needs_review')
    expect(await snapshot(user.userId)).toBe(before3)
    expect(await listImportHistory(db)).toEqual(history3)
    const latest = await previewCancel(db, { batchId: fileA.batchId })
    expect(review).toEqual({ ...latest, status: 'needs_review' })
    expect(review.comparison).not.toBe(firstA.comparison)
    expect(review.removed.map((entry) => entry.amountKrw)).toEqual(['4500'])
    expect(review.totals.after).toEqual({ entryCount: 0, spendingKrw: null, outflowKrw: null })

    // 4. 최신 영향을 확인한 뒤 새 비교값으로 취소한다.
    const cancelled = await cancelBatch(db, db.generation, fileA.batchId, review.comparison)
    expect(cancelled).toEqual({ ...latest, status: 'cancelled' })
    expect(await viewedTotals(db)).toEqual({ entryCount: 0, spendingKrw: null, outflowKrw: null })
    expect(await tableCounts(user.userId)).toMatchObject({ active: 0 })

    // 5. 응답 유실을 가정해 4와 같은 요청을 다시 보낸다.
    const before5 = await snapshot(user.userId)
    const history5 = await listImportHistory(db)
    expect(await cancelBatch(db, db.generation, fileA.batchId, review.comparison)).toMatchObject({
      status: 'already_cancelled',
      batchIds: [],
      removed: [],
    })
    expect(await snapshot(user.userId)).toBe(before5)
    expect(await listImportHistory(db)).toEqual(history5)
  })

  it('작업 일부를 먼저 취소하면 처음 본 작업 취소 값은 needs_review이고, 무관한 파일 추가·메모 수정은 재확인하지 않는다', async () => {
    const { user, db, card: c, bank: w } = await ledgerUser()
    const cardA = card(c, 'a')
    const bankA = bank(w, 'a')
    const jobA = job(cardA, bankA)
    await previewAndSave(db, jobA)
    const firstJob = await previewCancel(db, { jobId: jobA.jobId })
    await cancelStep(db, user.userId, { batchId: cardA.batchId }, [bankA])

    const frozen = await snapshot(user.userId)
    const review = await cancelImportJob(db, db.generation, jobA.jobId, firstJob.comparison)
    expect(review).toMatchObject({ status: 'needs_review', batchIds: [bankA.batchId] })
    expect(await snapshot(user.userId)).toBe(frozen)

    // 무관한 파일(카드 B) 추가와 남은 거래의 메모 수정 뒤에도 확인한 값으로 바로 취소된다.
    // 카드 B는 취소한 카드 A와 기간이 겹치고 같은 조건의 반복 결제가 있어, 2026-12-21 오너 결정 Q1에 따라
    // 확인 없이는 저장하지 않는다(needs_confirmation). 사용자가 확인하고 저장한다.
    const cardB = card(c, 'b')
    const inputB = job(cardB)
    const previewB = await previewImport(db, inputB)
    expect(previewB.restore.required).toBe(true)
    expect(await saveImport(db, db.generation, inputB, previewB.comparison)).toMatchObject({ status: 'needs_confirmation' })
    expect(await saveImport(db, db.generation, inputB, previewB.comparison, { confirmUnrestored: true })).toMatchObject({
      status: 'saved',
    })
    const someEntry = (await listEffectiveEntries(db))[0].entry_id
    await updateEntryNote(db, someEntry, '재확인 사유가 아닌 메모')
    const done = await cancelImportJob(db, db.generation, jobA.jobId, review.comparison)
    expect(done).toMatchObject({ status: 'cancelled', batchIds: [bankA.batchId], comparison: review.comparison })
    expect(done.totals.before).toEqual(expectedLedgerTotals([bankA, cardB]))
    expect(await viewedTotals(db)).toEqual(expectedLedgerTotals([cardB]))
  })

  it('비교값 없는 이전 호출과 형식이 틀린 비교값은 원장을 바꾸지 않고 거절된다', async () => {
    const { user, db, card: c } = await ledgerUser()
    const fileA = cafeFile(c, '2026-12-08')
    const jobA = job(fileA)
    await previewAndSave(db, jobA)
    const frozen = await snapshot(user.userId)

    // 서버 모듈은 요청 전에 거절한다.
    await expect(cancelBatch(db, db.generation, fileA.batchId, undefined as never)).rejects.toMatchObject({ code: 'INVALID_INPUT' })
    await expect(cancelImportJob(db, db.generation, jobA.jobId, 'x')).rejects.toMatchObject({ code: 'INVALID_INPUT' })
    // 사용자 토큰으로 API를 직접 불러도 비교값 없는 2인자 함수는 없고, null·형식 오류는 MF001이다.
    const legacy = await Promise.all([
      db.client.rpc('cancel_batch', { p_generation: db.generation, p_batch_id: fileA.batchId }),
      db.client.rpc('cancel_import_job', { p_generation: db.generation, p_job_id: jobA.jobId }),
      db.client.rpc('cancel_batch', { p_generation: db.generation, p_batch_id: fileA.batchId, p_comparison: null }),
      db.client.rpc('cancel_import_job', { p_generation: db.generation, p_job_id: jobA.jobId, p_comparison: 'abc' }),
    ])
    expect(legacy.map((r) => r.error?.code)).toEqual(['PGRST202', 'PGRST202', 'MF001', 'MF001'])
    expect(await snapshot(user.userId)).toBe(frozen)
  })
})
