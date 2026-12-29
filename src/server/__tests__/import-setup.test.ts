import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { LedgerDb } from '../db/ledger'

vi.mock('server-only', () => ({}))
const instruments = vi.hoisted(() => ({ listInstruments: vi.fn(), registerInstrument: vi.fn() }))
vi.mock('../db/instruments', () => instruments)
const imports = vi.hoisted(() => ({ hasImportHistory: vi.fn(), listImportHistory: vi.fn() }))
vi.mock('../db/imports', () => imports)

const { ensureInstrument, koreanToday, loadImportHistory, loadImportSetup } = await import('../import-setup')

const db = { userId: 'u', client: {}, generation: 3 } as unknown as LedgerDb
const status = (institution: string, id: string) => ({
  instrument_id: id,
  institution,
  alias: '내 수단',
  in_use: true,
  period_start: null,
  period_end: null,
})

beforeEach(() => {
  instruments.registerInstrument.mockResolvedValue('new-id')
})
afterEach(() => {
  vi.resetAllMocks()
})

it('화면에는 원장 세대, 수단의 ID·기관·별칭과 첫 가져오기 여부만 넘긴다', async () => {
  instruments.listInstruments.mockResolvedValue([status('hyundai_card', 'c1')])
  imports.hasImportHistory.mockResolvedValue(false)
  await expect(loadImportSetup(db)).resolves.toEqual({
    generation: 3,
    instruments: [{ instrument_id: 'c1', institution: 'hyundai_card', alias: '내 수단' }],
    firstImport: true,
  })
  imports.hasImportHistory.mockResolvedValue(true)
  await expect(loadImportSetup(db)).resolves.toMatchObject({ firstImport: false })
})

it('수단이 없으면 기관마다 고정된 요청 ID로 등록해 다른 탭의 동시 요청도 한 건이 되게 한다', async () => {
  instruments.listInstruments.mockResolvedValueOnce([]).mockResolvedValueOnce([status('hyundai_card', 'c1')])
  await expect(ensureInstrument(db, 3, 'hyundai_card')).resolves.toEqual([{ instrument_id: 'c1', institution: 'hyundai_card', alias: '내 수단' }])
  instruments.listInstruments.mockResolvedValueOnce([]).mockResolvedValueOnce([])
  await ensureInstrument(db, 3, 'hyundai_card')
  instruments.listInstruments.mockResolvedValueOnce([]).mockResolvedValueOnce([])
  await ensureInstrument(db, 3, 'hana_bank')

  const [first, again, bank] = instruments.registerInstrument.mock.calls
  expect(first[1]).toBe(3)
  expect(first[2]).toMatchObject({ institution: 'hyundai_card' })
  expect(again[2]).toEqual(first[2])
  expect(bank[2].requestId).not.toBe(first[2].requestId)
})

it('같은 기관의 수단이 이미 있으면 등록하지 않고 현재 목록을 돌려준다', async () => {
  instruments.listInstruments.mockResolvedValue([status('hana_bank', 'b1')])
  await expect(ensureInstrument(db, 3, 'hana_bank')).resolves.toHaveLength(1)
  expect(instruments.registerInstrument).not.toHaveBeenCalled()
})

it('화면을 연 뒤 원장이 초기화됐으면 최신 세대로 바꿔 보내지 않고 거절한다', async () => {
  instruments.listInstruments.mockResolvedValue([])
  await expect(ensureInstrument(db, 2, 'hyundai_card')).rejects.toMatchObject({ code: 'STALE_LEDGER' })
  instruments.listInstruments.mockResolvedValue([status('hyundai_card', 'c1')])
  await expect(ensureInstrument(db, 2, 'hyundai_card')).rejects.toMatchObject({ code: 'STALE_LEDGER' })
  expect(instruments.registerInstrument).not.toHaveBeenCalled()
})

it('이력은 본인 원장과 등록한 수단으로 만들고 조회 실패를 빈 이력으로 바꾸지 않는다', async () => {
  instruments.listInstruments.mockResolvedValue([status('hyundai_card', 'c1')])
  imports.listImportHistory.mockResolvedValue([])
  await expect(loadImportHistory(db)).resolves.toEqual({
    jobs: [],
    coverage: [{ instrumentId: 'c1', institution: 'hyundai_card', alias: '내 수단', periods: [], lastImportedAt: null }],
  })
  expect(imports.listImportHistory).toHaveBeenCalledWith(db)
  imports.listImportHistory.mockRejectedValue(new Error('x'))
  await expect(loadImportHistory(db)).rejects.toThrow()
})

it('오늘은 한국 날짜다', () => {
  expect(koreanToday(new Date('2026-12-22T15:00:00Z'))).toBe('2026-12-23')
  expect(koreanToday(new Date('2026-12-22T14:59:59Z'))).toBe('2026-12-22')
})
