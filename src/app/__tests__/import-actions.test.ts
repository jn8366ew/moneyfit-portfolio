// 가져오기 화면의 서버 동작. 요청마다 쿠키의 세션과 원장 승인을 다시 확인하고 코드만 돌려주는지 본다.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { LedgerError } from '../../server/db/errors'

vi.mock('server-only', () => ({}))
const cookie = vi.hoisted(() => ({ value: 'a.b.c' as string | undefined }))
vi.mock('next/headers', () => ({ cookies: async () => ({ get: () => (cookie.value ? { value: cookie.value } : undefined) }) }))
const access = vi.hoisted(() => ({ checkAccess: vi.fn() }))
vi.mock('../../server/auth/access', () => access)
const imports = vi.hoisted(() => ({ previewImport: vi.fn(), saveImport: vi.fn(), listImportHistory: vi.fn() }))
vi.mock('../../server/db/imports', () => imports)
const setup = vi.hoisted(() => ({ ensureInstrument: vi.fn() }))
vi.mock('../../server/import-setup', () => setup)

const { compareWithLedger, findSavedImport, registerInstitution, saveToLedger } = await import('../import-actions')

const ledger = { userId: 'u', client: {}, generation: 1 }
const JOB = { jobId: 'j', batches: [] }
const PREVIEW = {
  generation: 1,
  batches: [],
  entries: [],
  totals: { before: { spendingKrw: '0', outflowKrw: '0' }, after: { spendingKrw: '0', outflowKrw: '0' } },
  restore: { required: false, rowCount: 0, groups: [] },
  comparison: 'a'.repeat(64),
}

beforeEach(() => {
  cookie.value = 'a.b.c'
  access.checkAccess.mockResolvedValue({ status: 'approved', ledger })
  imports.previewImport.mockResolvedValue(PREVIEW)
})
afterEach(() => {
  vi.resetAllMocks()
})

it('승인되지 않은 요청은 원장 함수를 부르지 않고 거절한다', async () => {
  const cases = [
    [{ status: 'signed-out' }, 'signed_out'],
    [{ status: 'unauthenticated' }, 'signed_out'],
    [{ status: 'pending', userId: 'u' }, 'not_approved'],
    [{ status: 'unavailable' }, 'unavailable'],
  ] as const
  for (const [status, error] of cases) {
    access.checkAccess.mockResolvedValue(status)
    await expect(compareWithLedger(JOB)).resolves.toEqual({ ok: false, error })
    await expect(registerInstitution({ institution: 'hyundai_card', generation: 1 })).resolves.toEqual({ ok: false, error })
  }
  expect(access.checkAccess).toHaveBeenCalledWith('a.b.c')
  expect(imports.previewImport).not.toHaveBeenCalled()
  expect(setup.ensureInstrument).not.toHaveBeenCalled()
})

it('승인된 사용자의 원장으로만 대조하고 저장 함수는 부르지 않는다', async () => {
  const result = await compareWithLedger(JOB)
  expect(result).toMatchObject({ ok: true, comparison: { generation: 1, comparison: 'a'.repeat(64) } })
  expect(imports.previewImport).toHaveBeenCalledWith(ledger, JOB)
  expect(imports.saveImport).not.toHaveBeenCalled()
})

it('원장 오류는 화면이 안내할 코드로만 바꾸고 원문은 돌려주지 않는다', async () => {
  const cases = [
    ['UNAUTHENTICATED', 'signed_out'],
    ['NO_LEDGER', 'not_approved'],
    ['TOO_LARGE', 'too_large'],
    ['INVALID_INPUT', 'invalid'],
    ['NOT_FOUND', 'changed'],
    ['STALE_LEDGER', 'changed'],
    ['UNAVAILABLE', 'unavailable'],
  ] as const
  for (const [code, error] of cases) {
    imports.previewImport.mockRejectedValueOnce(new LedgerError(code))
    await expect(compareWithLedger(JOB)).resolves.toEqual({ ok: false, error })
  }
  imports.previewImport.mockRejectedValueOnce(new Error('가상상점 9,000원'))
  await expect(compareWithLedger(JOB)).resolves.toEqual({ ok: false, error: 'unavailable' })
})

it('등록은 두 기관과 화면을 연 세대만 받고 브라우저가 보낸 다른 값은 거절한다', async () => {
  setup.ensureInstrument.mockResolvedValue([{ instrument_id: 'c1', institution: 'hyundai_card', alias: '현대카드' }])
  await expect(registerInstitution({ institution: 'hyundai_card', generation: 1 })).resolves.toMatchObject({ ok: true, instruments: [{ instrument_id: 'c1' }] })
  expect(setup.ensureInstrument).toHaveBeenCalledWith(ledger, 1, 'hyundai_card')
  for (const input of ['hyundai_card', null, { institution: 'hyundai_card' }, { institution: 'other_bank', generation: 1 }, { institution: 'hyundai_card', generation: 1, cardNumber: '1' }]) {
    await expect(registerInstitution(input)).resolves.toEqual({ ok: false, error: 'invalid' })
  }
  expect(setup.ensureInstrument).toHaveBeenCalledTimes(1)
  setup.ensureInstrument.mockRejectedValueOnce(new LedgerError('STALE_LEDGER'))
  await expect(registerInstitution({ institution: 'hyundai_card', generation: 1 })).resolves.toEqual({ ok: false, error: 'changed' })
})

describe('저장', () => {
  const REQUEST = { job: JOB, generation: 4, comparison: 'c'.repeat(64), confirmUnrestored: false }
  const SAVED = {
    status: 'saved',
    jobId: 'j',
    generation: 4,
    batches: [],
    total: { spendingDeltaKrw: '9000', outflowDeltaKrw: '0', newEntries: 1, reusedEntries: 0, changedEntries: 0, existingRows: 0 },
    periods: [],
  }

  it('사용자가 확인한 작업·generation·비교값·확인 여부를 바꾸지 않고 한 번만 보낸다', async () => {
    imports.saveImport.mockResolvedValue(SAVED)
    for (const confirmUnrestored of [false, true]) {
      await expect(saveToLedger({ ...REQUEST, confirmUnrestored })).resolves.toMatchObject({ ok: true, status: 'saved', saved: { status: 'saved', newEntries: 1 } })
      expect(imports.saveImport).toHaveBeenLastCalledWith(ledger, 4, JOB, 'c'.repeat(64), { confirmUnrestored })
    }
    expect(imports.saveImport).toHaveBeenCalledTimes(2)
    // 저장 직전에 새로 미리보고 비교값을 바꿔 보내지 않는다.
    expect(imports.previewImport).not.toHaveBeenCalled()
  })

  it.each(['needs_review', 'needs_confirmation'] as const)('%s는 최신 판정만 돌려주고 자동으로 다시 보내지 않는다', async (status) => {
    imports.saveImport.mockResolvedValue({ ...PREVIEW, comparison: 'd'.repeat(64), status })
    await expect(saveToLedger(REQUEST)).resolves.toMatchObject({ ok: true, status, comparison: { comparison: 'd'.repeat(64) } })
    expect(imports.saveImport).toHaveBeenCalledTimes(1)
  })

  it('이미 저장한 작업과 결과를 읽을 수 없는 작업을 구분한다', async () => {
    imports.saveImport.mockResolvedValueOnce({ ...SAVED, status: 'already_saved' })
    await expect(saveToLedger(REQUEST)).resolves.toMatchObject({ ok: true, status: 'saved', saved: { status: 'already_saved' } })
    imports.saveImport.mockResolvedValueOnce({ status: 'already_saved', jobId: 'j', resultError: 'invalid_result' })
    await expect(saveToLedger(REQUEST)).resolves.toEqual({ ok: true, status: 'unreadable' })
  })

  it('비교·저장·결과 조회 중 쿼리 취소는 연결 오류와 구분하고 저장을 다시 보내지 않는다', async () => {
    const canceled = new LedgerError('QUERY_CANCELED')
    imports.previewImport.mockRejectedValueOnce(canceled)
    imports.saveImport.mockRejectedValueOnce(canceled)
    imports.listImportHistory.mockRejectedValueOnce(canceled)
    const failure = { ok: false, error: 'query_canceled' }
    await expect(compareWithLedger(JOB)).resolves.toEqual(failure)
    await expect(saveToLedger(REQUEST)).resolves.toEqual(failure)
    await expect(findSavedImport('j')).resolves.toEqual(failure)
    expect(imports.saveImport).toHaveBeenCalledTimes(1)
  })

  it('형식이 다른 요청은 거절하고 오류는 코드로만 알린다', async () => {
    for (const input of [null, {}, { ...REQUEST, confirmUnrestored: 'yes' }, { ...REQUEST, extra: 1 }]) {
      await expect(saveToLedger(input)).resolves.toEqual({ ok: false, error: 'invalid' })
    }
    expect(imports.saveImport).not.toHaveBeenCalled()
    for (const [code, error] of [['CONFLICT', 'conflict'], ['STALE_LEDGER', 'changed'], ['UNAVAILABLE', 'unavailable'], ['UNAUTHENTICATED', 'signed_out']] as const) {
      imports.saveImport.mockRejectedValueOnce(new LedgerError(code))
      await expect(saveToLedger(REQUEST)).resolves.toEqual({ ok: false, error })
    }
  })

  it('로그인이 끝났거나 승인되지 않았으면 저장도 조회도 하지 않는다', async () => {
    for (const [status, error] of [['signed-out', 'signed_out'], ['pending', 'not_approved']] as const) {
      access.checkAccess.mockResolvedValue({ status, userId: 'u' })
      await expect(saveToLedger(REQUEST)).resolves.toEqual({ ok: false, error })
      await expect(findSavedImport('j')).resolves.toEqual({ ok: false, error })
    }
    expect(imports.saveImport).not.toHaveBeenCalled()
    expect(imports.listImportHistory).not.toHaveBeenCalled()
  })

  it('처리 여부는 이력에서만 확인하고 저장을 다시 보내지 않는다', async () => {
    const found = { job_id: 'j', status: 'active', new_entries: 1, reused_entries: 0, existing_rows: 0, spending_delta_krw: '9000', outflow_delta_krw: '0', periods: [], result_error: null }
    imports.listImportHistory.mockResolvedValueOnce([{ ...found, job_id: 'other' }, found])
    await expect(findSavedImport('j')).resolves.toMatchObject({ ok: true, status: 'saved', saved: { status: 'already_saved', newEntries: 1, jobStatus: 'active' } })
    imports.listImportHistory.mockResolvedValueOnce([{ job_id: 'j', status: 'active', result_error: 'invalid_result' }])
    await expect(findSavedImport('j')).resolves.toEqual({ ok: true, status: 'unreadable' })
    imports.listImportHistory.mockResolvedValueOnce([{ ...found, job_id: 'other' }])
    await expect(findSavedImport('j')).resolves.toEqual({ ok: true, status: 'not_saved' })
    imports.listImportHistory.mockRejectedValueOnce(new LedgerError('UNAVAILABLE'))
    await expect(findSavedImport('j')).resolves.toEqual({ ok: false, error: 'unavailable' })
    expect(imports.saveImport).not.toHaveBeenCalled()
  })
})
