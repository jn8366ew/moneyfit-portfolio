import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, expect, it, vi } from 'vitest'

vi.mock('server-only', () => ({}))
const gate = vi.hoisted(() => ({ loadGate: vi.fn() }))
vi.mock('../../gate', () => gate)
const db = vi.hoisted(() => ({ previewResets: vi.fn() }))
vi.mock('../../../server/db/reset', () => db)
vi.mock('../../actions', () => ({ signOut: async () => {} }))
vi.mock('../../reset-actions', () => ({ resetData: async () => {}, loadResetPreviews: async () => {}, closeOtherTabs: async () => {}, confirmReset: async () => null }))

const { default: SettingsPage } = await import('../page')
const render = async () => renderToStaticMarkup(await SettingsPage())
const RECORDS = { entries: 7, evidence: 0, files: 0, jobs: 0, classified: 0, notes: 0 }
const SETTINGS = { instruments: 0, periods: 0, categories: 0, categoryRules: 0, kindRules: 0 }

afterEach(() => {
  vi.resetAllMocks()
})

it('승인된 본인 원장의 두 범위를 읽어 연다', async () => {
  const ledger = { userId: 'u', generation: 1 }
  gate.loadGate.mockResolvedValue({ view: 'approved', ledger, marker: 'm' })
  const base = { generation: 1, comparison: 'a'.repeat(64) }
  db.previewResets.mockResolvedValue({
    entries: { ...base, scope: 'entries', deleted: RECORDS, kept: { ...SETTINGS, defaultCategories: 51 } },
    all: { ...base, scope: 'all', deleted: { ...RECORDS, ...SETTINGS }, kept: { defaultCategories: 51 } },
  })
  expect(await render()).toContain('7건')
  expect(gate.loadGate).toHaveBeenCalledWith('settings')
  expect(db.previewResets.mock.calls).toEqual([[ledger]])
})

it('승인되지 않았거나 조회가 실패하면 0건으로 보이지 않고 다시 시도하게 한다', async () => {
  gate.loadGate.mockResolvedValue({ view: 'unavailable', marker: null })
  expect(await render()).toContain('href="/settings"')
  expect(db.previewResets).not.toHaveBeenCalled()
  gate.loadGate.mockResolvedValue({ view: 'approved', ledger: {}, marker: 'm' })
  db.previewResets.mockRejectedValue(new Error('x'))
  const html = await render()
  expect(html).toContain('다시 시도')
  expect(html).not.toContain('0건')
})
