import { afterEach, expect, it, vi } from 'vitest'

vi.mock('server-only', () => ({}))
vi.mock('next/headers', () => ({ cookies: async () => ({ get: () => ({ value: 'a.b.c' }) }) }))
const access = vi.hoisted(() => ({ checkAccess: vi.fn() }))
vi.mock('../../../server/auth/access', () => access)

const { GET } = await import('../route')

afterEach(() => {
  vi.resetAllMocks()
})

it('승인된 본인 원장의 현재 세대만 저장하지 않게 돌려준다', async () => {
  access.checkAccess.mockResolvedValue({ status: 'approved', ledger: { userId: 'u', generation: 4 } })
  const response = await GET()
  expect(access.checkAccess).toHaveBeenCalledExactlyOnceWith('a.b.c')
  expect(response.headers.get('cache-control')).toBe('no-store')
  await expect(response.json()).resolves.toEqual({ generation: 4 })
})

it('확인할 수 없으면 세대를 추측하지 않는다', async () => {
  for (const [status, code] of [['unauthenticated', 401], ['signed-out', 401], ['pending', 403], ['unavailable', 503]] as const) {
    access.checkAccess.mockResolvedValue({ status, userId: 'u' })
    const response = await GET()
    expect(response.status).toBe(code)
    expect(await response.text()).toBe('')
  }
  access.checkAccess.mockRejectedValue(new Error('x'))
  expect((await GET()).status).toBe(503)
})
