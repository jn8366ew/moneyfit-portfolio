import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, expect, it, vi } from 'vitest'

vi.mock('server-only', () => ({}))
const gate = vi.hoisted(() => ({ loadGate: vi.fn() }))
vi.mock('../../gate', () => gate)
const setup = vi.hoisted(() => ({ loadImportSetup: vi.fn() }))
vi.mock('../../../server/import-setup', () => setup)
vi.mock('../../actions', () => ({ signOut: async () => {} }))
vi.mock('../../import-actions', () => ({ compareWithLedger: async () => {}, registerInstitution: async () => {}, saveToLedger: async () => {}, findSavedImport: async () => {} }))

const { default: ImportPage } = await import('../page')
const render = async () => renderToStaticMarkup(await ImportPage())

afterEach(() => {
  vi.resetAllMocks()
})

it('승인된 사용자의 원장으로 수단을 조회한 뒤 미리보기를 연다', async () => {
  const ledger = { userId: 'u' }
  gate.loadGate.mockResolvedValue({ view: 'approved', ledger, marker: 'm' })
  setup.loadImportSetup.mockResolvedValue({ generation: 1, instruments: [], firstImport: true })
  expect(await render()).toContain('파일 미리보기')
  expect(setup.loadImportSetup).toHaveBeenCalledWith(ledger)
})

it('승인되지 않았으면 수단을 조회하지 않는다', async () => {
  gate.loadGate.mockResolvedValue({ view: 'unavailable', marker: null })
  expect(await render()).toContain('다시 시도')
  expect(setup.loadImportSetup).not.toHaveBeenCalled()
})

it('수단 조회가 실패하면 등록된 수단이 없다고 단정하지 않고 다시 시도하게 한다', async () => {
  gate.loadGate.mockResolvedValue({ view: 'approved', ledger: {}, marker: 'm' })
  setup.loadImportSetup.mockRejectedValue(new Error('x'))
  const html = await render()
  expect(html).toContain('다시 시도')
  expect(html).not.toContain('type="file"')
})
