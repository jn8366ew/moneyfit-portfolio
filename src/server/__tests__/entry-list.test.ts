// 거래 정리 화면이 여는 자료. 본인 거래만 읽고 소유자 ID를 화면으로 보내지 않는다.
import { afterEach, expect, it, vi } from 'vitest'
import type { LedgerDb } from '../db/ledger'

vi.mock('server-only', () => ({}))
const entries = vi.hoisted(() => ({ listEffectiveEntries: vi.fn(), listEntryEvidence: vi.fn() }))
vi.mock('../db/entries', () => entries)
const instruments = vi.hoisted(() => ({ listInstruments: vi.fn() }))
vi.mock('../db/instruments', () => instruments)
const categories = vi.hoisted(() => ({ listDefaultCategories: vi.fn() }))
vi.mock('../db/categories', () => categories)
const memory = vi.hoisted(() => ({ readMerchantMemory: vi.fn() }))
vi.mock('../db/merchant-rules', () => memory)

const { loadEntryEvidence, loadEntryList, loadEntryPage } = await import('../entry-list')

const db = { userId: 'owner', client: {}, generation: 3 } as unknown as LedgerDb
const row = {
  owner_id: 'owner', entry_id: 'e1', day: '2026-12-10', time_key: '09:30:00', merchant: '김가상', amount_krw: '30000', original_amount: null,
  original_currency: null, status: 'confirmed', kind: 'unresolved', source: 'file', instrument_id: 'b', category_id: null, category_source: null,
  note: null, is_fixed: false, hold_state: null, hold_reason: null, outflow_krw: '30000', outflow_day: '2026-12-10', outflow_instrument_id: 'b', kind_source: null,
}
const instrument = { instrument_id: 'b', institution: 'hana_bank', alias: '하나은행 계좌', in_use: true, period_start: null, period_end: null }

afterEach(() => {
  vi.resetAllMocks()
})

it('조회한 시점의 generation과 거래, 분류를 함께 준다. 소유자 ID는 없다', async () => {
  entries.listEffectiveEntries.mockResolvedValue([row])
  instruments.listInstruments.mockResolvedValue([instrument])
  memory.readMerchantMemory.mockResolvedValue({ digest: 'd', rules: [{ id: 'r', field: 'kind', merchant: '적금', instrumentId: 'b', kind: 'own_transfer' }] })
  categories.listDefaultCategories.mockResolvedValue([{ id: 'f', parent_id: null, code: 'food', name: '식비' }])
  const page = await loadEntryPage(db)
  expect(page).toMatchObject({ generation: 3, categories: [{ id: 'f', name: '식비', children: [] }] })
  expect(page.entries).toMatchObject([{ id: 'e1', source: '하나은행 계좌', bankOutflow: true }])
  expect(JSON.stringify(page)).not.toContain('owner')
  await expect(loadEntryList(db)).resolves.toEqual({ generation: 3, entries: page.entries, rules: page.rules })
  expect(page.rules).toEqual([{ id: 'r', field: 'kind', merchant: '적금', instrumentId: 'b', kind: 'own_transfer', source: '하나은행 계좌' }])
})

it('원본 근거는 출처의 별칭과 끝을 포함한 조회 기간으로 바꾼다', async () => {
  entries.listEntryEvidence.mockResolvedValue([
    {
      row_no: 2, day: '2026-12-10', time_key: '09:30:00', merchant: '', kind: 'unresolved', amount_krw: '30000',
      batch: { id: 'x', source: 'file', instrument_id: 'b', range_start: '2026-12-01', range_end: '2027-01-01', imported_at: '2026-12-20T00:00:00+00:00' },
    },
  ])
  instruments.listInstruments.mockResolvedValue([instrument])
  await expect(loadEntryEvidence(db, 'e1')).resolves.toEqual([
    {
      key: 'x/2', source: '하나은행 계좌', day: '2026-12-10', timeKey: '09:30:00', merchant: '', kind: 'unresolved', amountKrw: '30000', rowNo: 2,
      period: { start: '2026-12-01', end: '2026-12-31' }, importedAt: '2026-12-20T00:00:00+00:00',
    },
  ])
  expect(entries.listEntryEvidence).toHaveBeenCalledWith(db, 'e1')
})

it('조회가 실패하면 빈 목록으로 바꾸지 않고 던진다', async () => {
  entries.listEffectiveEntries.mockRejectedValue(new Error('x'))
  instruments.listInstruments.mockResolvedValue([])
  categories.listDefaultCategories.mockResolvedValue([])
  memory.readMerchantMemory.mockResolvedValue({ digest: 'd', rules: [] })
  await expect(loadEntryPage(db)).rejects.toThrow()
  entries.listEffectiveEntries.mockResolvedValue([])
  memory.readMerchantMemory.mockRejectedValue(new Error('x'))
  await expect(loadEntryPage(db)).rejects.toThrow('x')
})
