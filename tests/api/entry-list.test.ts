// 거래 정리 화면(7-B)이 읽는 목록·요약·원본 근거를 사용자 토큰으로 검증한다. 가상 행만 쓴다.
import { randomUUID } from 'node:crypto'
import { beforeAll, expect, it, vi } from 'vitest'
import { reviewSummary, reviewType } from '../../src/domain/entry-list'
import { updateEntriesCategory, updateEntriesKind, updateEntryNote } from '../../src/server/db/entries'
import { cancelBatch, previewCancel, previewImport, saveImport } from '../../src/server/db/imports'
import { registerInstrument } from '../../src/server/db/instruments'
import { type LedgerDb, openLedger } from '../../src/server/db/ledger'
import { loadEntryEvidence, loadEntryPage } from '../../src/server/entry-list'
import { createTestUser, issueLedger } from '../support/local-stack'

vi.mock('server-only', () => ({}))

beforeAll(() => {
  process.env.NEXT_PUBLIC_SUPABASE_URL = process.env.MONEYFIT_TEST_API_URL
  process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY = process.env.MONEYFIT_TEST_PUBLISHABLE_KEY
})

async function ledgerUser() {
  const user = await createTestUser()
  await issueLedger(user.userId)
  return openLedger(user.accessToken)
}

const withdrawal = (day: string, merchant: string, amountKrw: string) => ({
  day, timeKey: '09:30:00', merchant, kind: 'unresolved', status: 'confirmed', amountKrw,
  originalAmount: null, originalCurrency: null, bankOutflow: true, approvalNo: null,
})
const purchase = (day: string, merchant: string, amountKrw: string) => ({ ...withdrawal(day, merchant, amountKrw), timeKey: '09:30', kind: 'purchase', bankOutflow: false })

async function save(db: LedgerDb, instrumentId: string, rows: object[], rangeEnd = '2027-01-01') {
  const batchId = randomUUID()
  const file = { batchId, instrumentId, rangeStart: '2026-12-01', rangeEnd, fullRange: true, parserVersion: 'fixture-1', rows: rows.map((row, i) => ({ ...row, rowNo: i + 1 })) }
  const input = { jobId: randomUUID(), batches: [file] }
  const { comparison } = await previewImport(db, input)
  expect((await saveImport(db, db.generation, input, comparison)).status).toBe('saved')
  return batchId
}

it('저장한 거래를 확인하고 정리하면 확인 필요가 줄고, 다시 열어도 정리한 값이 남는다', async () => {
  const db = await ledgerUser()
  const card = await registerInstrument(db, db.generation, { requestId: randomUUID(), institution: 'hyundai_card', alias: '현대카드' })
  const bank = await registerInstrument(db, db.generation, { requestId: randomUUID(), institution: 'hana_bank', alias: '하나은행 계좌' })
  await save(db, card, [purchase('2026-12-02', '가상 카페', '4500'), purchase('2026-12-05', '가상 서점', '12000')])
  await save(db, bank, [withdrawal('2026-12-03', '', '30000'), withdrawal('2026-12-04', '가상 이체', '200000')])

  const page = await loadEntryPage(db)
  expect(page.entries.map((entry) => entry.merchant)).toEqual(['가상 서점', '가상 이체', '', '가상 카페'])
  expect(page.categories).toHaveLength(12)
  expect(page.categories[0].name).toBe('식비')
  expect(page.categories.flatMap((group) => group.children)).toHaveLength(39)
  expect(page.entries[3].categorySource).toBe('rule')
  expect(reviewSummary((await loadEntryPage(db)).entries)).toEqual({ count: 3, amountKrw: '242000', uncategorized: 1, unresolved: 2 })

  const id = (merchant: string) => page.entries.find((entry) => entry.merchant === merchant)?.id ?? ''
  const food = page.categories[0]
  await updateEntriesKind(db, page.generation, [id('가상 이체')], 'own_transfer')
  await updateEntriesKind(db, page.generation, [id('')], 'purchase')
  await updateEntriesCategory(db, page.generation, [id('가상 서점')], food.id)
  await updateEntryNote(db, id('가상 서점'), '선물')
  expect(reviewSummary((await loadEntryPage(db)).entries)).toEqual({ count: 1, amountKrw: '30000', uncategorized: 1, unresolved: 0 })
  await updateEntriesCategory(db, page.generation, [id('가상 카페'), id('')], food.children[0].id)
  expect((reviewSummary((await loadEntryPage(db)).entries)).count).toBe(0)

  const again = await loadEntryPage(db)
  expect(again.entries.map(reviewType)).toEqual([null, null, null, null])
  expect(again.entries[3]).toMatchObject({ categoryId: food.children[0].id, categorySource: 'user' })
  expect(again.entries[0]).toMatchObject({ merchant: '가상 서점', categoryId: food.id, note: '선물', source: '현대카드' })
})

it('원본 근거는 지금 반영된 파일만 원본 유형으로 보이고, 다른 사용자의 거래는 보이지 않는다', async () => {
  const db = await ledgerUser()
  const bank = await registerInstrument(db, db.generation, { requestId: randomUUID(), institution: 'hana_bank', alias: '하나은행 계좌' })
  const row = withdrawal('2026-12-03', '가상 이체', '30000')
  await save(db, bank, [row])
  const second = await save(db, bank, [withdrawal('2026-12-02', '다른 출금', '1000'), row], '2026-12-20')
  const entry = (await loadEntryPage(db)).entries.find((item) => item.merchant === '가상 이체')
  if (!entry) throw new Error('거래가 없습니다')
  await updateEntriesKind(db, db.generation, [entry.id], 'card_payment')

  const evidence = await loadEntryEvidence(db, entry.id)
  expect(evidence.map(({ rowNo, period, kind, amountKrw, source }) => ({ rowNo, end: period?.end, kind, amountKrw, source }))).toEqual([
    { rowNo: 1, end: '2026-12-31', kind: 'unresolved', amountKrw: '30000', source: '하나은행 계좌' },
    { rowNo: 2, end: '2026-12-19', kind: 'unresolved', amountKrw: '30000', source: '하나은행 계좌' },
  ])

  const { comparison } = await previewCancel(db, { batchId: second })
  await cancelBatch(db, db.generation, second, comparison)
  expect((await loadEntryEvidence(db, entry.id)).map(({ rowNo }) => rowNo)).toEqual([1])
  // 남의 거래와 없는 거래는 같은 오류다.
  await expect(loadEntryEvidence(await ledgerUser(), entry.id)).rejects.toMatchObject({ code: 'NOT_FOUND' })
})
