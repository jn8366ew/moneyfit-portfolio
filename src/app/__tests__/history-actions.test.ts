// 가져오기 취소의 서버 동작. 사용자가 확인한 값을 그대로 보내고 영향이 달라지면 다시 보내지 않는지 본다.
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { LedgerError } from '../../server/db/errors'

vi.mock('server-only', () => ({}))
vi.mock('next/headers', () => ({ cookies: async () => ({ get: () => ({ value: 'a.b.c' }) }) }))
const access = vi.hoisted(() => ({ checkAccess: vi.fn() }))
vi.mock('../../server/auth/access', () => access)
const imports = vi.hoisted(() => ({ previewCancel: vi.fn(), cancelBatch: vi.fn(), cancelImportJob: vi.fn() }))
vi.mock('../../server/db/imports', () => imports)

const { cancelImport, previewCancelImport } = await import('../history-actions')

const ledger = { userId: 'u' }
const PREVIEW = {
  generation: 2,
  comparison: 'a'.repeat(64),
  jobId: 'j',
  batchIds: ['f'],
  removed: [],
  changed: [],
  totals: { before: { entryCount: 1, spendingKrw: '1', outflowKrw: null }, after: { entryCount: 0, spendingKrw: null, outflowKrw: null } },
  jobStatus: { before: 'active', after: 'cancelled' },
}
const confirmed = { generation: 2, comparison: 'a'.repeat(64) }

beforeEach(() => {
  access.checkAccess.mockResolvedValue({ status: 'approved', ledger })
})
afterEach(() => {
  vi.resetAllMocks()
})

it('취소 영향은 미리보기만 하고 취소하지 않는다', async () => {
  imports.previewCancel.mockResolvedValue(PREVIEW)
  await expect(previewCancelImport({ batchId: 'f' })).resolves.toMatchObject({ ok: true, effect: { fileCount: 1, comparison: 'a'.repeat(64) } })
  expect(imports.previewCancel).toHaveBeenCalledWith(ledger, { batchId: 'f' })
  expect(imports.cancelBatch).not.toHaveBeenCalled()
  expect(imports.cancelImportJob).not.toHaveBeenCalled()
})

it('파일과 작업을 구분해 확인한 generation과 비교값을 그대로 한 번 보낸다', async () => {
  imports.cancelBatch.mockResolvedValue({ ...PREVIEW, status: 'cancelled' })
  imports.cancelImportJob.mockResolvedValue({ ...PREVIEW, batchIds: [], status: 'already_cancelled' })
  await expect(cancelImport({ target: { batchId: 'f' }, ...confirmed })).resolves.toMatchObject({ ok: true, status: 'cancelled' })
  expect(imports.cancelBatch).toHaveBeenCalledWith(ledger, 2, 'f', 'a'.repeat(64))
  expect(imports.cancelImportJob).not.toHaveBeenCalled()
  await expect(cancelImport({ target: { jobId: 'j' }, ...confirmed })).resolves.toMatchObject({ ok: true, status: 'already_cancelled' })
  expect(imports.cancelImportJob).toHaveBeenCalledWith(ledger, 2, 'j', 'a'.repeat(64))
  expect(imports.previewCancel).not.toHaveBeenCalled()
})

it('영향이 달라지면 최신 영향만 돌려주고 자동으로 다시 취소하지 않는다', async () => {
  imports.cancelBatch.mockResolvedValue({ ...PREVIEW, comparison: 'b'.repeat(64), status: 'needs_review' })
  await expect(cancelImport({ target: { batchId: 'f' }, ...confirmed })).resolves.toMatchObject({ ok: true, status: 'needs_review', effect: { comparison: 'b'.repeat(64) } })
  expect(imports.cancelBatch).toHaveBeenCalledTimes(1)
})

it('형식이 다른 요청, 로그인 만료, 없는 대상을 코드로 알린다', async () => {
  for (const input of [null, { target: {}, ...confirmed }, { target: { batchId: 'f', jobId: 'j' }, ...confirmed }, { target: { batchId: 'f' } }]) {
    await expect(cancelImport(input)).resolves.toEqual({ ok: false, error: 'invalid' })
  }
  await expect(previewCancelImport({})).resolves.toEqual({ ok: false, error: 'invalid' })
  imports.previewCancel.mockRejectedValue(new LedgerError('NOT_FOUND'))
  await expect(previewCancelImport({ batchId: 'f' })).resolves.toEqual({ ok: false, error: 'changed' })

  access.checkAccess.mockResolvedValue({ status: 'unauthenticated' })
  await expect(previewCancelImport({ batchId: 'f' })).resolves.toEqual({ ok: false, error: 'signed_out' })
  await expect(cancelImport({ target: { batchId: 'f' }, ...confirmed })).resolves.toEqual({ ok: false, error: 'signed_out' })
  expect(imports.cancelBatch).not.toHaveBeenCalled()
})
