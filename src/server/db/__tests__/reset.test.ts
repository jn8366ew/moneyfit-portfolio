import { expect, it, vi } from 'vitest'
import type { LedgerDb } from '../ledger'

vi.mock('server-only', () => ({}))
const { previewResets, readCompletedReset, resetLedger } = await import('../reset')

const PREVIEW = {
  scope: 'entries',
  generation: 1,
  comparison: 'a'.repeat(64),
  deleted: { entries: 1, evidence: 1, files: 1, jobs: 1, classified: 0, notes: 0 },
  kept: { instruments: 1, periods: 0, categories: 0, categoryRules: 0, kindRules: 0, defaultCategories: 51 },
}
const ALL = {
  ...PREVIEW,
  scope: 'all',
  deleted: { ...PREVIEW.deleted, instruments: 1, periods: 0, categories: 0, categoryRules: 0, kindRules: 0 },
  kept: { defaultCategories: 51 },
}
const REQUEST = { scope: 'entries', generation: 1, confirmation: '초기화', comparison: 'a'.repeat(64), requestId: 'a0000000-0000-4000-8000-000000000001' } as const
const dbOf = (reply: { data?: unknown; error?: { code?: string; message?: string } | null }) => {
  const rpc = vi.fn(async () => ({ data: null, error: null, ...reply }))
  return { rpc, db: { userId: 'u', generation: 9, client: { rpc } } as unknown as LedgerDb }
}

it('사용자가 본 세대, 범위, 문구와 비교값을 요청 ID를 그대로 한 번 보내고 소유자는 보내지 않는다', async () => {
  const { rpc, db } = dbOf({ data: { ...PREVIEW, generation: 2, status: 'reset' } })
  await expect(resetLedger(db, REQUEST)).resolves.toMatchObject({ status: 'reset', generation: 2 })
  expect(rpc).toHaveBeenCalledExactlyOnceWith('reset_ledger', { p_generation: 1, p_scope: 'entries', p_confirmation: '초기화', p_comparison: 'a'.repeat(64), p_request_id: REQUEST.requestId })
})

it('두 범위를 한 번에 읽고, 범위와 항목의 구성이 다르거나 세대가 어긋난 응답을 받아들이지 않는다', async () => {
  const both = { entries: PREVIEW, all: ALL }
  const { rpc, db } = dbOf({ data: both })
  await expect(previewResets(db)).resolves.toEqual(both)
  expect(rpc).toHaveBeenCalledExactlyOnceWith('preview_reset')
  for (const data of [{ entries: PREVIEW }, { entries: PREVIEW, all: PREVIEW }, { entries: ALL, all: ALL }, { ...both, all: { ...ALL, generation: 2 } }]) {
    await expect(previewResets(dbOf({ data }).db)).rejects.toMatchObject({ code: 'UNAVAILABLE' })
  }
  await expect(resetLedger(dbOf({ data: { ...ALL, status: 'reset' } }).db, REQUEST)).rejects.toMatchObject({ code: 'UNAVAILABLE' })
  await expect(resetLedger(dbOf({ data: { status: 'needs_review', previews: both } }).db, REQUEST)).resolves.toEqual({ status: 'needs_review', previews: both })
  await expect(resetLedger(dbOf({ data: { status: 'needs_review', previews: { entries: PREVIEW } } }).db, REQUEST)).rejects.toMatchObject({ code: 'UNAVAILABLE' })
})

it('끝난 초기화는 본인 원장에서 요청 ID로만 찾는다', async () => {
  const query = { select: vi.fn(() => query), eq: vi.fn(() => query), maybeSingle: vi.fn(async (): Promise<unknown> => ({ data: { reset_scope: 'all' }, error: null })) }
  const from = vi.fn(() => query)
  const db = { userId: 'u', client: { from } } as unknown as LedgerDb
  await expect(readCompletedReset(db, REQUEST.requestId)).resolves.toBe('all')
  expect(from).toHaveBeenCalledWith('ledgers')
  expect(query.eq.mock.calls).toEqual([['owner_id', 'u'], ['reset_request_id', REQUEST.requestId]])
  query.maybeSingle.mockResolvedValue({ data: null, error: null })
  await expect(readCompletedReset(db, REQUEST.requestId)).resolves.toBeNull()
  query.maybeSingle.mockResolvedValue({ data: null, error: { code: 'XX000' } })
  await expect(readCompletedReset(db, REQUEST.requestId)).rejects.toMatchObject({ code: 'UNAVAILABLE' })
})

it('오류는 코드만 남기고 원문을 버린다', async () => {
  for (const [code, expected] of [['MF001', 'INVALID_INPUT'], ['MF003', 'STALE_LEDGER'], ['MF006', 'NO_LEDGER'], ['XX000', 'UNAVAILABLE']]) {
    const failed = resetLedger(dbOf({ error: { code, message: '가상상점 9,000원' } }).db, REQUEST)
    await expect(failed).rejects.toMatchObject({ code: expected, message: expected })
  }
})
