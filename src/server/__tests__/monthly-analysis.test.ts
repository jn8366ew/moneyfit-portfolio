// 월별 분석이 읽는 자료. 선택한 달만 조회하고 전체 확인 필요는 건수만 읽는다.
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { LedgerDb } from '../db/ledger'

vi.mock('server-only', () => ({}))
const entries = vi.hoisted(() => ({ listEntriesInPeriod: vi.fn(), countReviewEntries: vi.fn(), listEffectiveEntries: vi.fn() }))
vi.mock('../db/entries', () => entries)
const setup = vi.hoisted(() => ({ loadImportHistory: vi.fn() }))
vi.mock('../import-setup', async (original) => ({ koreanToday: (await original<typeof import('../import-setup')>()).koreanToday, ...setup }))
const categories = vi.hoisted(() => ({ listDefaultCategories: vi.fn() }))
vi.mock('../db/categories', () => categories)
const instruments = vi.hoisted(() => ({ listUnusedPeriods: vi.fn() }))
vi.mock('../db/instruments', () => instruments)
const memory = vi.hoisted(() => ({ readMerchantMemory: vi.fn() }))
vi.mock('../db/merchant-rules', () => memory)

const { loadMonthlyAnalysis } = await import('../monthly-analysis')

const db = { userId: 'owner', client: {}, generation: 3 } as unknown as LedgerDb

beforeEach(() => {
  entries.listEntriesInPeriod.mockResolvedValue([])
  entries.countReviewEntries.mockResolvedValue(7)
  setup.loadImportHistory.mockResolvedValue({
    jobs: [],
    coverage: [{ instrumentId: 'c', institution: 'hyundai_card', alias: '현대카드', periods: [{ start: '2026-12-01', end: '2026-12-31' }], lastImportedAt: '2027-01-02T00:00:00Z' }],
  })
  categories.listDefaultCategories.mockResolvedValue([])
  instruments.listUnusedPeriods.mockResolvedValue([])
  memory.readMerchantMemory.mockResolvedValue({ digest: 'd', rules: [{ id: 'r', field: 'kind', merchant: '적금', instrumentId: 'c', kind: 'own_transfer' }] })
})
afterEach(() => {
  vi.useRealTimers()
  vi.resetAllMocks()
})

it('선택한 달의 거래만 조회하고 전체 확인 필요 건수와 조회한 원장의 generation을 함께 준다', async () => {
  const result = await loadMonthlyAnalysis(db, '2026-12', '2027-01-15')
  expect(entries.listEntriesInPeriod).toHaveBeenCalledExactlyOnceWith(db, '2026-12-01', '2027-01-01')
  expect(entries.listEffectiveEntries).not.toHaveBeenCalled()
  expect(result).toMatchObject({ generation: 3, month: '2026-12', review: { count: 0, totalCount: 7 }, spending: { total: { amountKrw: '0', status: 'complete' } }, rules: [{ id: 'r', source: '현대카드' }] })
})

it('선택한 달의 사용 안 함 기간을 자료 판정에 반영한다', async () => {
  setup.loadImportHistory.mockResolvedValue({
    jobs: [],
    coverage: [{ instrumentId: 'c', institution: 'hyundai_card', alias: '현대카드', periods: [{ start: '2026-12-01', end: '2026-12-05' }], lastImportedAt: '2027-01-02T00:00:00Z' }],
  })
  expect((await loadMonthlyAnalysis(db, '2026-12', '2027-01-15')).spending.total).toMatchObject({ amountKrw: null, status: 'partial' })
  instruments.listUnusedPeriods.mockResolvedValue([{ instrument_id: 'c', starts_on: '2026-12-06', ends_on: null }])
  expect((await loadMonthlyAnalysis(db, '2026-12', '2027-01-15')).spending.total).toMatchObject({ amountKrw: '0', status: 'complete' })
  expect(instruments.listUnusedPeriods).toHaveBeenLastCalledWith(db, '2026-12-01', '2027-01-01')
})

it('달을 고르지 않으면 한국 시간의 이번 달이다', async () => {
  vi.useFakeTimers()
  // UTC로는 12월 31일이지만 한국은 2027년 1월 1일 0시다.
  vi.setSystemTime('2026-12-31T15:00:00Z')
  expect((await loadMonthlyAnalysis(db)).month).toBe('2027-01')
  vi.setSystemTime('2026-12-31T14:59:59Z')
  expect((await loadMonthlyAnalysis(db)).month).toBe('2026-12')
})

it('월 형식이 틀렸거나 아직 오지 않은 달이면 조회하지 않고 INVALID_INPUT이다', async () => {
  for (const month of ['2026-13', '12월', '', '2027-02']) {
    await expect(loadMonthlyAnalysis(db, month, '2027-01-15')).rejects.toMatchObject({ code: 'INVALID_INPUT' })
  }
  expect(entries.listEntriesInPeriod).not.toHaveBeenCalled()
})

it('조회가 하나라도 실패하면 0원이나 빈 결과로 바꾸지 않고 던진다', async () => {
  for (const query of [entries.listEntriesInPeriod, entries.countReviewEntries, setup.loadImportHistory, categories.listDefaultCategories, instruments.listUnusedPeriods, memory.readMerchantMemory]) {
    query.mockRejectedValueOnce(new Error('x'))
    await expect(loadMonthlyAnalysis(db, '2026-12', '2027-01-15')).rejects.toThrow('x')
  }
})

it('첫 사용과 모두 취소한 원장을 구분할 이력 유무와 분류 선택지를 같은 조회로 준다', async () => {
  categories.listDefaultCategories.mockResolvedValue([{ id: 'food', parent_id: null, code: 'food', name: '식비' }])
  expect(await loadMonthlyAnalysis(db, '2026-12', '2027-01-15')).toMatchObject({ imported: false, categoryGroups: [{ id: 'food', name: '식비', children: [] }] })
  setup.loadImportHistory.mockResolvedValue({ jobs: [{ status: 'cancelled' }], coverage: [] })
  setup.loadImportHistory.mockClear()
  expect(await loadMonthlyAnalysis(db, '2026-12', '2027-01-15')).toMatchObject({ imported: true })
  expect(setup.loadImportHistory).toHaveBeenCalledTimes(1)
  expect(categories.listDefaultCategories).toHaveBeenCalledTimes(2)
})
