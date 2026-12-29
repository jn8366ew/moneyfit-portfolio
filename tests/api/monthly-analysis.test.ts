// 월별 소비 분석(8-A)을 사용자 토큰과 서버 모듈로 검증한다. 가상 행만 쓴다.
import { randomUUID } from 'node:crypto'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import { toEntryViews, reviewSummary } from '../../src/domain/entry-list'
import type { Item } from '../../src/domain/monthly-analysis'
import { listDefaultCategories } from '../../src/server/db/categories'
import {
  countReviewEntries,
  getSpendingTotals,
  listEffectiveEntries,
  listEntriesInPeriod,
  updateEntriesCategory,
  updateEntriesKind,
} from '../../src/server/db/entries'
import { cancelBatch, previewCancel, previewImport, saveImport } from '../../src/server/db/imports'
import { listUnusedPeriods, registerInstrument, setInstrumentUsage } from '../../src/server/db/instruments'
import { type LedgerDb, openLedger } from '../../src/server/db/ledger'
import { loadMonthlyAnalysis } from '../../src/server/monthly-analysis'
import { createAnonClient, createTestUser, issueLedger } from '../support/local-stack'

vi.mock('server-only', () => ({}))

const TODAY = '2027-02-15'

beforeAll(() => {
  process.env.NEXT_PUBLIC_SUPABASE_URL = process.env.MONEYFIT_TEST_API_URL
  process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY = process.env.MONEYFIT_TEST_PUBLISHABLE_KEY
})

async function ledgerUser() {
  const user = await createTestUser()
  await issueLedger(user.userId)
  return openLedger(user.accessToken)
}
const register = (db: LedgerDb, institution: 'hyundai_card' | 'hana_bank') =>
  registerInstrument(db, db.generation, { requestId: randomUUID(), institution, alias: institution === 'hana_bank' ? '하나은행 계좌' : '현대카드' })

const withdrawal = (day: string, merchant: string, amountKrw: string) => ({
  day, timeKey: '09:30:00', merchant, kind: 'unresolved', status: 'confirmed', amountKrw,
  originalAmount: null, originalCurrency: null, bankOutflow: true, approvalNo: null,
})
const purchase = (day: string, merchant: string, amountKrw: string) => ({ ...withdrawal(day, merchant, amountKrw), timeKey: '09:30', kind: 'purchase', bankOutflow: false })

/** 파일 하나를 새 작업으로 저장한다. rangeEnd는 제외다. */
async function save(db: LedgerDb, instrumentId: string, rows: object[], rangeStart = '2026-12-01', rangeEnd = '2027-01-01') {
  const batchId = randomUUID()
  const file = { batchId, instrumentId, rangeStart, rangeEnd, fullRange: true, parserVersion: 'fixture-1', rows: rows.map((row, i) => ({ ...row, rowNo: i + 1 })) }
  const input = { jobId: randomUUID(), batches: [file] }
  const { comparison } = await previewImport(db, input)
  expect((await saveImport(db, db.generation, input, comparison)).status).toBe('saved')
  return batchId
}

async function cancel(db: LedgerDb, batchId: string) {
  const { comparison } = await previewCancel(db, { batchId })
  expect((await cancelBatch(db, db.generation, batchId, comparison)).status).toBe('cancelled')
}

const december = (db: LedgerDb) => loadMonthlyAnalysis(db, '2026-12', TODAY)
const amounts = (...items: Item[]) => items.map((item) => item.amountKrw)
type Analysis = Awaited<ReturnType<typeof december>>
const summary = ({ spending, outflow }: Analysis) => ({
  spending: amounts(spending.total, spending.card, spending.account),
  outflow: amounts(outflow.total, outflow.direct, outflow.cardPayment, outflow.ownTransfer, outflow.unresolved),
})
const idOf = ({ entries }: Analysis, merchant: string) => {
  const found = entries.find((entry) => entry.merchant === merchant)
  if (!found) throw new Error('거래가 없습니다')
  return found.id
}

const BANK_ROWS = [
  withdrawal('2026-12-01', '월세', '500000'), withdrawal('2026-12-02', '체크카드 카페', '5000'), withdrawal('2026-12-03', '카드대금', '420000'),
  withdrawal('2026-12-04', '적금', '200000'), withdrawal('2026-12-05', '이체', '30000'),
]
const CARD_ROWS = [purchase('2026-12-06', '가전', '300000')]

async function classify(db: LedgerDb) {
  const month = await december(db)
  await updateEntriesKind(db, month.generation, [idOf(month, '월세'), idOf(month, '체크카드 카페')], 'purchase')
  await updateEntriesKind(db, month.generation, [idOf(month, '카드대금')], 'card_payment')
  await updateEntriesKind(db, month.generation, [idOf(month, '적금')], 'own_transfer')
}

describe('PRD 4장 가상 사례', () => {
  it('하나은행만 505,000원, 현대카드를 더하면 805,000원, 미확인을 소비로 바꾸면 835,000원이고 출금은 1,155,000원 그대로다', async () => {
    const db = await ledgerUser()
    const bank = await register(db, 'hana_bank')
    await save(db, bank, BANK_ROWS)
    await classify(db)
    const outflow = ['1155000', '505000', '420000', '200000', '30000']
    expect(summary(await december(db))).toEqual({ spending: ['505000', null, '505000'], outflow })

    const card = await register(db, 'hyundai_card')
    await save(db, card, CARD_ROWS)
    const both = { spending: ['805000', '300000', '505000'], outflow }
    expect(summary(await december(db))).toEqual(both)
    // 같은 파일과 기간이 겹치는 파일을 다시 가져와도 그대로다.
    await save(db, bank, BANK_ROWS)
    await save(db, card, CARD_ROWS, '2026-11-15', '2026-12-20')
    expect(summary(await december(db))).toEqual(both)

    const month = await december(db)
    await updateEntriesKind(db, month.generation, [idOf(month, '이체')], 'purchase')
    expect(summary(await december(db))).toEqual({ spending: ['835000', '300000', '535000'], outflow: ['1155000', '535000', '420000', '200000', '0'] })
    // 거래가 모두 12월에 있어 전체 기간 합계와도 같다.
    expect(await getSpendingTotals(db)).toMatchObject({ spend_krw: '835000', outflow_krw: '1155000' })
  })

  it.each([['개별', '대분류', 'food'], ['개별', '세부 항목', 'food.cafe'], ['일괄', '대분류', 'food'], ['일괄', '세부 항목', 'food.cafe']])(
    '미확인 30,000원에 식비를 %s로 %s 지정하면 소비·계좌 직접 소비·식비가 30,000원 늘고 확인 필요가 0건이 된다', async (mode, _, code) => {
      const db = await ledgerUser()
      await save(db, await register(db, 'hana_bank'), BANK_ROWS)
      await save(db, await register(db, 'hyundai_card'), CARD_ROWS)
      await classify(db)
      const categories = await listDefaultCategories(db)
      const category = (value: string) => categories.find((item) => item.code === value)?.id ?? ''
      const month = await december(db)
      for (const [merchant, value] of [['월세', 'housing'], ['체크카드 카페', 'food.cafe'], ['가전', 'shopping']]) {
        await updateEntriesCategory(db, month.generation, [idOf(month, merchant)], category(value))
      }
      const figures = async () => {
        const data = await december(db)
        const food = data.spending.categories.find((item) => item.code === 'food')
        return { ...summary(data), food: [food?.amountKrw, food?.count], review: [data.review.count, data.review.amountKrw, data.review.totalCount] }
      }
      expect(await figures()).toEqual({
        spending: ['805000', '300000', '505000'], outflow: ['1155000', '505000', '420000', '200000', '30000'], food: ['5000', 1], review: [1, '30000', 1],
      })
      // 일괄은 이미 유형이 정해진 거래를 함께 고른다. 카페는 이미 식비다.
      const targets = mode === '개별' ? ['이체'] : ['이체', '체크카드 카페', '적금', '카드대금']
      expect(await updateEntriesCategory(db, month.generation, targets.map((merchant) => idOf(month, merchant)), category(code))).toBe(targets.length)
      expect(await figures()).toEqual({
        spending: ['835000', '300000', '535000'], outflow: ['1155000', '535000', '420000', '200000', '0'], food: ['35000', 2], review: [0, '0', 0],
      })
      const [before, after] = [month, await december(db)].map(({ entries }) => entries.map(({ id, day, amountKrw }) => [id, day, amountKrw]))
      expect(after).toEqual(before)
    },
  )

  it('카드를 먼저, 은행 행을 거꾸로 넣어도 같다', async () => {
    const db = await ledgerUser()
    await save(db, await register(db, 'hyundai_card'), CARD_ROWS)
    expect(summary(await december(db))).toEqual({ spending: ['300000', '300000', null], outflow: [null, null, null, null, null] })
    await save(db, await register(db, 'hana_bank'), BANK_ROWS.toReversed())
    await classify(db)
    expect(summary(await december(db))).toEqual({ spending: ['805000', '300000', '505000'], outflow: ['1155000', '505000', '420000', '200000', '30000'] })
  })
})

it('분류를 바꾸면 카테고리와 근거가 함께 바뀌고 소비 합계는 그대로다. 취소하면 거래와 자료 범위가 함께 빠진다', async () => {
  const db = await ledgerUser()
  const card = await register(db, 'hyundai_card')
  // 미분류에서 시작하도록 자동 분류 단서가 없는 상호를 쓴다.
  const batchId = await save(db, card, [purchase('2026-12-02', '상점 A', '12000'), purchase('2026-12-03', '상점 B', '18000'), purchase('2026-12-04', '상점 C', '4000')])
  const month = await december(db)
  expect(month.spending.uncategorized).toMatchObject({ amountKrw: '34000', count: 3, percent: 100 })
  const code = async (value: string) => (await listDefaultCategories(db)).find((category) => category.code === value)?.id ?? ''
  await updateEntriesCategory(db, month.generation, [idOf(month, '상점 A')], await code('food'))
  await updateEntriesCategory(db, month.generation, [idOf(month, '상점 B')], await code('food.delivery'))

  const edited = await december(db)
  expect(edited.spending.total.amountKrw).toBe('34000')
  const [food] = edited.spending.categories
  expect(food).toMatchObject({ code: 'food', amountKrw: '30000', count: 2 })
  expect(food.children.map(({ name, amountKrw, lines }) => [name, amountKrw, lines.map((line) => line.entry.merchant)])).toEqual([
    ['배달', '18000', ['상점 B']], ['세부 미지정', '12000', ['상점 A']],
  ])
  expect(edited.review).toMatchObject({ count: 1, amountKrw: '4000', totalCount: 1 })

  await cancel(db, batchId)
  const cancelled = await december(db)
  expect(cancelled).toMatchObject({ entries: [], spending: { total: { amountKrw: null, status: 'missing' } }, review: { count: 0, totalCount: 0 } })
  expect(cancelled.coverage).toMatchObject([{ instrumentId: card, status: 'missing', covered: [], lastImportedAt: null }])
})

it('연말 경계의 거래와 확인 필요를 각자의 달에만 넣고 전체 건수는 모든 달을 센다', async () => {
  const db = await ledgerUser()
  await save(db, await register(db, 'hyundai_card'), [purchase('2026-12-31', '말일', '1000'), purchase('2027-01-01', '새해', '2000')], '2026-12-01', '2027-02-01')
  await save(db, await register(db, 'hana_bank'), [withdrawal('2026-12-31', '말일 출금', '4000'), withdrawal('2027-01-01', '새해 출금', '8000')], '2026-12-01', '2027-02-01')
  const [dec, jan, nov] = await Promise.all(['2026-12', '2027-01', '2026-11'].map((month) => loadMonthlyAnalysis(db, month, TODAY)))
  expect([dec, jan].map(({ spending, outflow, review }) => [spending.total.amountKrw, outflow.total.amountKrw, review.count, review.amountKrw, review.totalCount])).toEqual([
    ['1000', '4000', 2, '5000', 4], ['2000', '8000', 2, '10000', 4],
  ])
  expect([nov.entries.length, nov.spending.total.amountKrw, nov.review.count, nov.review.totalCount]).toEqual([0, null, 0, 4])
})

it('월별·전체 확인 필요는 기존 거래 목록의 판정과 같다', async () => {
  const db = await ledgerUser()
  await save(db, await register(db, 'hyundai_card'), [purchase('2026-12-02', '미분류', '1000'), purchase('2026-12-03', '분류함', '2000')])
  await save(db, await register(db, 'hana_bank'), BANK_ROWS)
  await classify(db)
  const month = await december(db)
  const [category] = await listDefaultCategories(db)
  // 카페는 자동 분류되고 이체는 직접 분류하면 소비가 된다. 미분류 카드 한 건만 남는다.
  await updateEntriesCategory(db, month.generation, [idOf(month, '분류함'), idOf(month, '이체'), idOf(month, '월세')], category.id)

  const existing = reviewSummary(toEntryViews(await listEffectiveEntries(db), []))
  expect(existing).toEqual({ count: 1, amountKrw: '1000', uncategorized: 1, unresolved: 0 })
  expect((await december(db)).review).toMatchObject({ ...existing, totalCount: 1 })
  expect(await countReviewEntries(db)).toBe(1)
})

it('자료 없음, 일부 자료, 확보된 무지출 0원을 활성 파일의 조회 기간으로 구분한다', async () => {
  const db = await ledgerUser()
  expect((await december(db)).spending.total).toMatchObject({ amountKrw: null, status: 'missing' })
  const card = await register(db, 'hyundai_card')
  const outside = [purchase('2026-11-30', '지난달', '1000')]
  const first = await save(db, card, outside, '2026-11-01', '2026-12-11')
  const partial = await december(db)
  expect(partial.spending.total).toMatchObject({ amountKrw: null, count: 0, status: 'partial' })
  expect(partial.coverage).toMatchObject([
    { covered: [{ start: '2026-12-01', end: '2026-12-10' }], missing: [{ start: '2026-12-11', end: '2026-12-31' }], lastImportedAt: expect.any(String) },
  ])
  await save(db, card, [purchase('2027-01-05', '다음 달', '1000')], '2026-12-11', '2027-02-01')
  expect((await december(db)).spending.total).toMatchObject({ amountKrw: '0', count: 0, status: 'complete' })
  await cancel(db, first)
  expect((await december(db)).spending.total).toMatchObject({ amountKrw: null, status: 'partial' })
})

describe('사용 안 함으로 바꾼 수단', () => {
  const setUsage = (db: LedgerDb, id: string, inUse: boolean, day: string) => setInstrumentUsage(db, db.generation, id, inUse, day)
  /** 12월 1~5일을 조회했지만 12월 출금은 없는 계좌 */
  async function quietAccount(db: LedgerDb) {
    const bank = await register(db, 'hana_bank')
    await save(db, bank, [withdrawal('2026-11-30', '지난달', '1000')], '2026-11-01', '2026-12-06')
    return bank
  }
  const covered = [{ start: '2026-12-01', end: '2026-12-05' }]

  it('중지한 날부터 자료를 요구하지 않고, 다시 사용한 날부터 다시 요구한다', async () => {
    const db = await ledgerUser()
    const bank = await quietAccount(db)
    const before = await december(db)
    expect(before.outflow.total).toMatchObject({ amountKrw: null, status: 'partial' })
    expect(before.coverage).toMatchObject([{ covered, missing: [{ start: '2026-12-06', end: '2026-12-31' }] }])

    await setUsage(db, bank, false, '2026-12-06')
    const stopped = await december(db)
    expect(stopped.outflow.total).toMatchObject({ amountKrw: '0', count: 0, status: 'complete' })
    expect(stopped.coverage).toMatchObject([{ status: 'complete', covered, missing: [] }])
    // 중지하기 전인 11월에는 영향이 없다.
    expect((await loadMonthlyAnalysis(db, '2026-11', TODAY)).outflow.total).toMatchObject({ amountKrw: '1000', status: 'complete' })

    await setUsage(db, bank, true, '2026-12-20')
    const resumed = await december(db)
    expect(resumed.outflow.total).toMatchObject({ amountKrw: null, status: 'partial' })
    expect(resumed.coverage).toMatchObject([{ covered, missing: [{ start: '2026-12-20', end: '2026-12-31' }] }])
  })

  it('중지하기 전의 누락은 남는다', async () => {
    const db = await ledgerUser()
    await setUsage(db, await quietAccount(db), false, '2026-12-17')
    const month = await december(db)
    expect(month.outflow.total).toMatchObject({ amountKrw: null, status: 'partial' })
    expect(month.coverage).toMatchObject([{ covered, missing: [{ start: '2026-12-06', end: '2026-12-16' }] }])
  })

  it('달 내내 쓰지 않은 수단은 다른 수단의 완전성을 낮추지 않는다. 자료가 전혀 없으면 0원으로 바꾸지 않는다', async () => {
    const db = await ledgerUser()
    const card = await register(db, 'hyundai_card')
    await setUsage(db, card, false, '2026-12-01')
    const empty = await december(db)
    expect(empty.spending.total).toMatchObject({ amountKrw: null, status: 'missing' })
    expect(empty.coverage).toMatchObject([{ instrumentId: card, status: 'missing', covered: [], missing: [] }])

    await save(db, await register(db, 'hana_bank'), [withdrawal('2026-11-30', '지난달', '1000')], '2026-11-01', '2027-01-01')
    const { spending } = await december(db)
    expect(spending.total).toMatchObject({ amountKrw: '0', status: 'complete' })
    expect(spending.card).toMatchObject({ amountKrw: null, status: 'missing' })
  })

  it('이미 있는 거래와 금액은 그대로다', async () => {
    const db = await ledgerUser()
    const [bank, card] = [await register(db, 'hana_bank'), await register(db, 'hyundai_card')]
    await save(db, bank, BANK_ROWS)
    await save(db, card, CARD_ROWS)
    await classify(db)
    const before = await december(db)
    expect(before.spending.total.amountKrw).toBe('805000')
    for (const id of [bank, card]) await setUsage(db, id, false, '2026-12-01')
    expect(await december(db)).toEqual(before)
  })

  it('본인의 겹친 기간만 읽는다. 다른 사용자의 중지는 보이지 않는다', async () => {
    const [mine, theirs] = await Promise.all([ledgerUser(), ledgerUser()])
    const bank = await quietAccount(mine)
    await quietAccount(theirs)
    await setUsage(mine, bank, false, '2026-12-06')
    await setUsage(mine, bank, true, '2027-01-01')
    const periods = [{ instrument_id: bank, starts_on: '2026-12-06', ends_on: '2027-01-01' }]
    expect(await listUnusedPeriods(mine, '2026-12-01', '2027-01-01')).toEqual(periods)
    // 시작 포함, 끝 제외라 맞닿은 달과는 겹치지 않는다.
    expect(await listUnusedPeriods(mine, '2026-12-01', '2026-12-06')).toEqual([])
    expect(await listUnusedPeriods(mine, '2027-01-01', '2027-02-01')).toEqual([])

    expect((await december(theirs)).outflow.total).toMatchObject({ amountKrw: null, status: 'partial' })
    // 소유자 조건을 바꿔 요청해도 행 보안이 막는다.
    expect(await listUnusedPeriods({ ...theirs, userId: mine.userId } as LedgerDb, '2026-12-01', '2027-01-01')).toEqual([])
    const anonymous = { ...mine, client: createAnonClient() } as LedgerDb
    await expect(listUnusedPeriods(anonymous, '2026-12-01', '2027-01-01')).rejects.toMatchObject({ code: 'NOT_ALLOWED' })
  })
})

it('다른 사용자의 거래·범위·건수는 섞이지 않고, 토큰이 없거나 원장이 없으면 읽을 수 없다', async () => {
  const [mine, theirs] = await Promise.all([ledgerUser(), ledgerUser()])
  await save(mine, await register(mine, 'hyundai_card'), CARD_ROWS)
  const other = await december(theirs)
  expect(other).toMatchObject({ entries: [], coverage: [], spending: { total: { amountKrw: null } }, review: { count: 0, totalCount: 0 } })
  // 소유자 조건을 바꿔 요청해도 행 보안이 막는다.
  const forged = { ...theirs, userId: mine.userId } as LedgerDb
  expect(await listEntriesInPeriod(forged, '2026-12-01', '2027-01-01')).toEqual([])
  expect(await countReviewEntries(forged)).toBe(0)
  const anonymous = { ...mine, client: createAnonClient() } as LedgerDb
  await expect(listEntriesInPeriod(anonymous, '2026-12-01', '2027-01-01')).rejects.toMatchObject({ code: 'NOT_ALLOWED' })
  await expect(countReviewEntries(anonymous)).rejects.toMatchObject({ code: 'NOT_ALLOWED' })
  await expect(openLedger((await createTestUser()).accessToken)).rejects.toMatchObject({ code: 'NO_LEDGER' })
})
