import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, expect, it, vi } from 'vitest'

vi.mock('server-only', () => ({}))
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: () => {} }) }))
const gate = vi.hoisted(() => ({ loadGate: vi.fn() }))
vi.mock('../../gate', () => gate)
const list = vi.hoisted(() => ({ loadEntryPage: vi.fn() }))
vi.mock('../../../server/entry-list', () => list)
vi.mock('../../actions', () => ({ signOut: async () => {} }))
vi.mock('../../entry-actions', () => ({ saveEntryChange: async () => {}, reloadEntries: async () => {}, loadEvidence: async () => {}, forgetRule: async () => {}, matchMerchants: async () => {} }))

const { default: EntriesPage } = await import('../page')
const render = async (filter?: string | string[]) => renderToStaticMarkup(await EntriesPage({ searchParams: Promise.resolve({ filter }) }))

afterEach(() => {
  vi.resetAllMocks()
})

it('승인된 사용자의 원장으로만 열고 주소의 필터를 적용한다', async () => {
  const ledger = { userId: 'u' }
  gate.loadGate.mockResolvedValue({ view: 'approved', ledger, marker: 'm' })
  list.loadEntryPage.mockResolvedValue({ generation: 1, entries: [], rules: [], categories: [] })
  expect(await render('review')).toMatch(/aria-pressed="true"[^>]*>확인 필요/)
  expect(gate.loadGate).toHaveBeenLastCalledWith('entries_review')
  expect(await render('constructor')).toMatch(/aria-pressed="true"[^>]*>전체/)
  expect(gate.loadGate).toHaveBeenLastCalledWith('entries')
  expect(list.loadEntryPage).toHaveBeenCalledWith(ledger)
})

it('승인되지 않았거나 조회가 실패하면 거래가 없다고 단정하지 않고 다시 시도하게 한다', async () => {
  gate.loadGate.mockResolvedValue({ view: 'unavailable', marker: null })
  expect(await render()).toContain('href="/entries"')
  expect(list.loadEntryPage).not.toHaveBeenCalled()
  gate.loadGate.mockResolvedValue({ view: 'approved', ledger: {}, marker: 'm' })
  list.loadEntryPage.mockRejectedValue(new Error('x'))
  const html = await render()
  expect(html).toContain('다시 시도')
  expect(html).not.toContain('아직 거래가 없어요')
})
