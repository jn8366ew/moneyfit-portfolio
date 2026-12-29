import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, expect, it, vi } from 'vitest'

vi.mock('server-only', () => ({}))
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: () => {} }) }))
const gate = vi.hoisted(() => ({ loadGate: vi.fn() }))
vi.mock('../../gate', () => gate)
const setup = vi.hoisted(() => ({ loadImportHistory: vi.fn() }))
vi.mock('../../../server/import-setup', () => setup)
vi.mock('../../actions', () => ({ signOut: async () => {} }))
vi.mock('../../history-actions', () => ({ previewCancelImport: async () => {}, cancelImport: async () => {} }))

const { default: HistoryPage } = await import('../page')
const render = async () => renderToStaticMarkup(await HistoryPage())

afterEach(() => {
  vi.resetAllMocks()
})

it('승인된 사용자의 원장으로만 이력을 연다', async () => {
  const ledger = { userId: 'u' }
  gate.loadGate.mockResolvedValue({ view: 'approved', ledger, marker: 'm' })
  setup.loadImportHistory.mockResolvedValue({ jobs: [], coverage: [] })
  expect(await render()).toContain('가져오기 이력')
  expect(gate.loadGate).toHaveBeenCalledWith('history')
  expect(setup.loadImportHistory).toHaveBeenCalledWith(ledger)
})

it('승인되지 않았거나 조회가 실패하면 이력이 없다고 단정하지 않고 다시 시도하게 한다', async () => {
  gate.loadGate.mockResolvedValue({ view: 'unavailable', marker: null })
  expect(await render()).toContain('href="/history"')
  expect(setup.loadImportHistory).not.toHaveBeenCalled()
  gate.loadGate.mockResolvedValue({ view: 'approved', ledger: {}, marker: 'm' })
  setup.loadImportHistory.mockRejectedValue(new Error('x'))
  const html = await render()
  expect(html).toContain('다시 시도')
  expect(html).not.toContain('아직 가져온 파일이 없어요')
})
