import { afterEach, expect, it, vi } from 'vitest'
import {
  cancelBatch,
  cancelImportJob,
  hasImportHistory,
  listImportHistory,
  previewCancel,
  previewImport,
  saveImport,
} from '../imports'
import { MAX_JOB_ROWS } from '../../../domain/import-job'
import { openLedger, type UserDb } from '../ledger'

// Next.js는 서버 쪽에서 빈 모듈로 바꾼다. Vitest에는 그 조건이 없어 같은 일을 한다.
vi.mock('server-only', () => ({}))

const USER_ID = '00000000-0000-4000-8000-0000000000a1'
const JOB_ID = '00000000-0000-4000-8000-0000000000e1'
const BATCH_ID = '00000000-0000-4000-8000-0000000000b1'
const BANK_BATCH_ID = '00000000-0000-4000-8000-0000000000b2'
const CARD_ID = '00000000-0000-4000-8000-0000000000c1'
const BANK_ID = '00000000-0000-4000-8000-0000000000c2'
const ENTRY_ID = '00000000-0000-4000-8000-0000000000d1'
const OTHER_ENTRY_ID = '00000000-0000-4000-8000-0000000000d2'
const COMPARISON = 'a'.repeat(64)

function cardRow(overrides: Record<string, unknown> = {}) {
  return {
    rowNo: 1,
    day: '2026-12-09',
    timeKey: '09:30',
    merchant: 'cafe',
    kind: 'purchase',
    status: 'confirmed',
    amountKrw: '4500',
    originalAmount: null,
    originalCurrency: null,
    bankOutflow: false,
    approvalNo: '00412873',
    ...overrides,
  }
}

function bankRow(overrides: Record<string, unknown> = {}) {
  return {
    ...cardRow({ timeKey: '09:30:42', merchant: '', kind: 'unresolved', bankOutflow: true, approvalNo: null }),
    ...overrides,
  }
}

function batch(overrides: Record<string, unknown> = {}) {
  return {
    batchId: BATCH_ID,
    instrumentId: CARD_ID,
    rangeStart: '2026-12-01',
    rangeEnd: '2026-12-15',
    fullRange: true,
    parserVersion: 'fixture-1',
    rows: [cardRow()],
    ...overrides,
  }
}

const bankBatch = (overrides: Record<string, unknown> = {}) =>
  batch({ batchId: BANK_BATCH_ID, instrumentId: BANK_ID, rows: [bankRow()], ...overrides })

const JOB = { jobId: JOB_ID, batches: [batch(), bankBatch()] }

const SUMMARY = {
  new: { count: 1, amountKrw: '4500' },
  existing: { count: 0, amountKrw: '0' },
  error: { count: 0 },
}

const PREVIEW = {
  generation: 1,
  batches: [
    {
      batchId: BATCH_ID,
      status: 'ok',
      reason: null,
      rows: [{ rowNo: 1, outcome: 'new', entryRef: `${BATCH_ID}/1`, reason: null }],
      summary: SUMMARY,
    },
  ],
  summary: SUMMARY,
  entries: [
    {
      entryRef: `${BATCH_ID}/1`,
      before: null,
      after: {
        day: '2026-12-09',
        amountKrw: '4500',
        status: 'confirmed',
        kind: 'purchase',
        originalAmount: null,
        originalCurrency: null,
        outflowKrw: null,
        outflowDay: null,
        outflowInstrumentId: null,
      },
      changed: false,
    },
  ],
  totals: {
    before: { spendingKrw: '0', outflowKrw: '0', pendingKrw: null, pendingForeign: {} },
    after: { spendingKrw: '4500', outflowKrw: '0', pendingKrw: null, pendingForeign: {} },
  },
  // 취소한 거래를 되찾을지 모호한 행(Q1). 없으면 확인이 필요 없다.
  restore: { required: false, rowCount: 0, groups: [] },
  comparison: COMPARISON,
}

/** 모호한 복구 대상이 있는 미리보기. 행은 새 거래로 판정되고 확인 없이는 저장하지 않는다. */
const PREVIEW_AMBIGUOUS = {
  ...PREVIEW,
  batches: [{ ...PREVIEW.batches[0], rows: [{ ...PREVIEW.batches[0].rows[0], reason: 'ambiguous' }] }],
  restore: {
    required: true,
    rowCount: 1,
    groups: [{ batchId: BATCH_ID, rowNos: [1], candidateEntryIds: [ENTRY_ID, OTHER_ENTRY_ID], cause: 'multiple_candidates' }],
  },
}

/** 정상 파일과, 행 번호가 잘못된 오류 파일을 함께 미리본 응답. 오류 행의 잘못된 번호는 null로 온다. */
const PREVIEW_WITH_ERROR = {
  ...PREVIEW,
  batches: [
    PREVIEW.batches[0],
    {
      batchId: BANK_BATCH_ID,
      status: 'error',
      reason: 'invalid_row',
      rows: [
        { rowNo: null, outcome: 'error', entryRef: null, reason: null },
        { rowNo: 2, outcome: 'error', entryRef: null, reason: null },
      ],
      summary: { ...SUMMARY, new: { count: 0, amountKrw: '0' }, error: { count: 2 } },
    },
  ],
}

const SAVED = {
  status: 'saved',
  resultVersion: 1,
  jobId: JOB_ID,
  generation: 1,
  batches: [
    { batchId: BATCH_ID, instrumentId: CARD_ID, rowCount: 1, amountKrw: '4500', summary: SUMMARY },
    { batchId: BANK_BATCH_ID, instrumentId: BANK_ID, rowCount: 1, amountKrw: '4500', summary: SUMMARY },
  ],
  summary: SUMMARY,
  total: {
    spendingDeltaKrw: '4500',
    outflowDeltaKrw: '4500',
    newEntries: 2,
    reusedEntries: 0,
    changedEntries: 0,
    existingRows: 0,
    unresolvedEntries: 1,
  },
  periods: [{ month: '2026-12', spendingBeforeKrw: null, spendingAfterKrw: '4500' }],
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

const DIGEST = 'd'.repeat(64)
const FOOD_ID = '00000000-0000-4000-8000-0000000000f1'
const TRANSIT_ID = '00000000-0000-4000-8000-0000000000f3'
const CATEGORIES = [
  { id: FOOD_ID, parent_id: null, code: 'food', name: '식비' },
  { id: TRANSIT_ID, parent_id: '00000000-0000-4000-8000-0000000000f2', code: 'transport.transit', name: '대중교통' },
]
const NO_SUGGESTIONS = { rulesDigest: DIGEST, rows: [] }
/** 가져오기 함수를 부른 요청의 본문 */
const sent = (fetch: ReturnType<typeof stubApi>, name: string) =>
  fetch.mock.calls.flatMap(([url, init]) => (String(url).includes(`/rest/v1/rpc/${name}`) ? [JSON.parse(String(init?.body))] : []))

/** Auth와 원장 조회는 성공하고 RPC는 rpcResponse를 돌려주는 가짜 API */
function stubApi(rpcResponse: () => Response, memory: () => unknown = () => ({ digest: DIGEST, rules: [] })) {
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'http://127.0.0.1:59999')
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY', 'sb_publishable_unit_test')
  const fetch = vi.fn<(input: string | URL | Request, init?: RequestInit) => Promise<Response>>(async (input) => {
    const url = String(input instanceof Request ? input.url : input)
    if (url.includes('/auth/v1/user')) return json({ id: USER_ID, aud: 'authenticated', role: 'authenticated' })
    if (url.includes('/rest/v1/ledgers')) return json([{ generation: 1 }])
    // 제안을 계산할 기억과 분류
    if (url.includes('/rpc/merchant_memory')) return json(memory())
    if (url.includes('/rest/v1/categories')) return json(CATEGORIES)
    return rpcResponse()
  })
  vi.stubGlobal('fetch', fetch)
  return fetch
}

afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

it('작업 구조가 틀리거나 저장할 수 없는 입력은 요청하지 않고 INVALID_INPUT이다', async () => {
  const fetch = stubApi(() => json(null))
  const db = await openLedger('unit.test.token')
  fetch.mockClear()
  const calls = [
    () => previewImport(db, { jobId: 'not-a-uuid', batches: [batch()] }),
    () => previewImport(db, { jobId: JOB_ID, batches: [] }),
    () => previewImport(db, { jobId: JOB_ID, batches: [batch(), batch()] }),
    // 같은 금융수단의 파일 두 개는 한 작업에 넣지 않는다. 대소문자만 바꿔도 같은 수단이다.
    () => previewImport(db, { jobId: JOB_ID, batches: [batch(), bankBatch({ instrumentId: CARD_ID.toUpperCase() })] }),
    // 오류 배치가 있는 작업은 저장하지 않는다.
    () => saveImport(db, 1, { jobId: JOB_ID, batches: [batch(), bankBatch({ rangeStart: null })] }, COMPARISON),
    () => saveImport(db, 1, { jobId: JOB_ID, batches: [batch({ fullRange: false })] }, COMPARISON),
    () => saveImport(db, 1, { jobId: JOB_ID, batches: [batch({ extra: 1 })] }, COMPARISON),
    () => saveImport(db, 1, { jobId: JOB_ID, batches: [batch({ rows: [cardRow({ timeKey: '09:30:42' })] })] }, COMPARISON),
    () => saveImport(db, 1, { jobId: JOB_ID, batches: [bankBatch({ rows: [bankRow({ timeKey: '09:30' })] })] }, COMPARISON),
    () => saveImport(db, 1, { jobId: JOB_ID, batches: [bankBatch({ rows: [bankRow({ rowNo: 1.5 })] })] }, COMPARISON),
    // m1: DB가 거절하는 값은 서버도 거절한다(U+FEFF만 있는 가맹점명·파서 버전, 0000년 날짜).
    () => saveImport(db, 1, { jobId: JOB_ID, batches: [batch({ rows: [cardRow({ merchant: '\ufeff' })] })] }, COMPARISON),
    () => saveImport(db, 1, { jobId: JOB_ID, batches: [batch({ parserVersion: '\ufeff\u3000' })] }, COMPARISON),
    () => saveImport(db, 1, { jobId: JOB_ID, batches: [batch({ rangeStart: '0000-01-01' })] }, COMPARISON),
    () =>
      saveImport(
        db,
        1,
        { jobId: JOB_ID, batches: [batch({ rangeStart: '0000-01-01', rows: [cardRow({ day: '0000-01-02' })] })] },
        COMPARISON,
      ),
    () => saveImport(db, 1, JOB, 'not-a-digest'),
    () => saveImport(db, 0, JOB, COMPARISON),
  ]
  for (const call of calls) await expect(call()).rejects.toMatchObject({ name: 'LedgerError', code: 'INVALID_INPUT' })
  expect(fetch).not.toHaveBeenCalled()
})

it('미리보기는 내용 오류 배치도 그대로 보내고 오류 행 번호가 null인 응답을 받는다', async () => {
  const fetch = stubApi(() => json(PREVIEW_WITH_ERROR))
  const db = await openLedger('unit.test.token')
  fetch.mockClear()
  const input = { jobId: JOB_ID, batches: [batch(), bankBatch({ rows: [bankRow({ rowNo: 1.5 }), bankRow({ rowNo: 2 })] })] }
  await expect(previewImport(db, input)).resolves.toEqual(PREVIEW_WITH_ERROR)
  expect(sent(fetch, 'preview_import')).toEqual([{ p_job: input, p_suggestions: NO_SUGGESTIONS }])
})

it('저장은 호출자가 준 generation과 미리보기 비교값, 복구 확인 여부(기본은 미확인)를 함께 보낸다', async () => {
  const fetch = stubApi(() => json(SAVED))
  const db = await openLedger('unit.test.token')
  fetch.mockClear()
  await expect(saveImport(db, 1, JOB, COMPARISON)).resolves.toEqual(SAVED)
  await expect(saveImport(db, 1, JOB, COMPARISON, { confirmUnrestored: true })).resolves.toEqual(SAVED)
  const request = { p_generation: 1, p_job: JOB, p_comparison: COMPARISON, p_suggestions: NO_SUGGESTIONS }
  expect(sent(fetch, 'save_import')).toEqual([{ ...request, p_confirmed: false }, { ...request, p_confirmed: true }])
  // 확인 여부는 참·거짓만 받는다.
  await expect(saveImport(db, 1, JOB, COMPARISON, { confirmUnrestored: 'yes' as unknown as boolean })).rejects.toMatchObject({
    code: 'INVALID_INPUT',
  })
  expect(sent(fetch, 'save_import')).toHaveLength(2)
})

it('미리보기는 모호한 복구 대상(행·후보·원인)을 돌려받고, 확인 없이 저장하면 needs_confirmation과 같은 판정이다', async () => {
  stubApi(() => json(PREVIEW_AMBIGUOUS))
  await expect(previewImport(await openLedger('unit.test.token'), JOB)).resolves.toEqual(PREVIEW_AMBIGUOUS)
  stubApi(() => json({ ...PREVIEW_AMBIGUOUS, status: 'needs_confirmation' }))
  await expect(saveImport(await openLedger('unit.test.token'), 1, JOB, COMPARISON)).resolves.toMatchObject({
    status: 'needs_confirmation',
    restore: { required: true, rowCount: 1 },
  })

  const broken = [
    { ...PREVIEW, restore: undefined },
    { ...PREVIEW_AMBIGUOUS, restore: { ...PREVIEW_AMBIGUOUS.restore, rowCount: '1' } },
    { ...PREVIEW_AMBIGUOUS, restore: { ...PREVIEW_AMBIGUOUS.restore, groups: [{ ...PREVIEW_AMBIGUOUS.restore.groups[0], cause: 'guess' }] } },
    { ...PREVIEW_AMBIGUOUS, restore: { ...PREVIEW_AMBIGUOUS.restore, groups: [{ ...PREVIEW_AMBIGUOUS.restore.groups[0], rowNos: [0] }] } },
  ]
  for (const body of broken) {
    stubApi(() => json(body))
    await expect(previewImport(await openLedger('unit.test.token'), JOB)).rejects.toMatchObject({ code: 'UNAVAILABLE' })
  }
})

it('결과를 읽을 수 없는 작업의 재전송은 작업 ID와 오류 코드만 돌려받는다. 버전 없는 기존 결과는 v1으로 받는다', async () => {
  const unreadable = { jobId: JOB_ID, status: 'already_saved', resultError: 'unsupported_version' }
  stubApi(() => json(unreadable))
  await expect(saveImport(await openLedger('unit.test.token'), 1, JOB, COMPARISON)).resolves.toEqual(unreadable)
  // 과거 결과에는 저장 당시 용도 미확인 건수도 없다.
  const legacyTotal: Record<string, unknown> = { ...SAVED.total }
  delete legacyTotal.unresolvedEntries
  const legacy: Record<string, unknown> = { ...SAVED, status: 'already_saved', total: legacyTotal }
  delete legacy.resultVersion
  stubApi(() => json(legacy))
  await expect(saveImport(await openLedger('unit.test.token'), 1, JOB, COMPARISON)).resolves.toEqual(legacy)
  for (const body of [{ ...unreadable, resultError: 'guess' }, { ...SAVED, resultVersion: 2 }, { ...SAVED, total: { ...SAVED.total, unresolvedEntries: '1' } }, { ...unreadable, status: 'saved' }]) {
    stubApi(() => json(body))
    await expect(saveImport(await openLedger('unit.test.token'), 1, JOB, COMPARISON)).rejects.toMatchObject({ code: 'UNAVAILABLE' })
  }
})

it('재시도는 already_saved와 저장 당시 결과, 재확인이 필요하면 needs_review와 최신 판정이다', async () => {
  stubApi(() => json({ ...SAVED, status: 'already_saved' }))
  const db = await openLedger('unit.test.token')
  await expect(saveImport(db, 1, JOB, COMPARISON)).resolves.toMatchObject({ status: 'already_saved' })
  stubApi(() => json({ ...PREVIEW, entries: [{ entryRef: ENTRY_ID, before: {}, after: {}, changed: false }], status: 'needs_review' }))
  await expect(saveImport(await openLedger('unit.test.token'), 1, JOB, COMPARISON)).resolves.toMatchObject({
    status: 'needs_review',
    comparison: COMPARISON,
  })
})

it('DB 오류 코드를 LedgerError 코드로 바꾸고 응답 형식이 다르면 UNAVAILABLE이다', async () => {
  stubApi(() => json({ code: 'MF002', message: '충돌', details: null, hint: null }, 400))
  const db = await openLedger('unit.test.token')
  await expect(saveImport(db, 1, JOB, COMPARISON)).rejects.toMatchObject({ code: 'CONFLICT' })

  const broken = [
    // 원화 증감을 숫자로 보내면 큰 값이 달라지므로 거절한다.
    () => json({ ...SAVED, total: { ...SAVED.total, spendingDeltaKrw: 4500 } }),
    () => json({ ...SAVED, status: 'needs_review' }),
    () => json({ ...PREVIEW, comparison: 'x' }),
    () => json({ ...PREVIEW, batches: [{ ...PREVIEW.batches[0], rows: [{ ...PREVIEW.batches[0].rows[0], rowNo: 1.5 }] }] }),
    // 철회한 보류 판정은 받지 않는다.
    () => json({ ...PREVIEW, batches: [{ ...PREVIEW.batches[0], rows: [{ ...PREVIEW.batches[0].rows[0], outcome: 'review' }] }] }),
  ]
  for (const response of broken) {
    stubApi(response)
    const ledger = await openLedger('unit.test.token')
    await expect(saveImport(ledger, 1, JOB, COMPARISON)).rejects.toMatchObject({ code: 'UNAVAILABLE' })
  }
  stubApi(() => json({ ...PREVIEW, comparison: 'x' }))
  await expect(previewImport(await openLedger('unit.test.token'), JOB)).rejects.toMatchObject({ code: 'UNAVAILABLE' })
})

it('가져오기 함수는 승인 확인을 거친 LedgerDb만 받는다', () => {
  const userDb = {} as UserDb
  const forged = { ...userDb, generation: 1 }
  // 각 @ts-expect-error는 npm run build의 타입 검사가 확인한다.
  const calls = [
    // @ts-expect-error 원장 확인 없이 얻은 UserDb로는 미리볼 수 없다.
    () => previewImport(userDb, JOB),
    // @ts-expect-error 직접 만든 객체로는 저장할 수 없다.
    () => saveImport(forged, 1, JOB, COMPARISON),
  ]
  expect(calls.map((call) => typeof call)).toEqual(Array(2).fill('function'))
})

// ── 7단계 ledger-undo: 취소, 취소 미리보기, 이력 ──

const OTHER_BATCH_ID = '00000000-0000-4000-8000-0000000000b3'

const CANCEL_VALUES = {
  day: '2026-12-09',
  timeKey: '09:30',
  merchant: 'cafe',
  amountKrw: '4500',
  kind: 'purchase',
  status: 'confirmed',
  instrumentId: CARD_ID,
  outflowKrw: null,
  outflowDay: null,
}

const CANCEL_PREVIEW = {
  generation: 1,
  jobId: JOB_ID,
  batchIds: [BATCH_ID],
  removed: [{ entryId: ENTRY_ID, ...CANCEL_VALUES }],
  changed: [],
  totals: {
    before: { entryCount: 2, spendingKrw: '9000', outflowKrw: null },
    after: { entryCount: 1, spendingKrw: '4500', outflowKrw: null },
  },
  jobStatus: { before: 'active', after: 'partially_cancelled' },
  comparison: COMPARISON,
}
const NEW_COMPARISON = 'b'.repeat(64)
const OTHER_JOB_ID = '00000000-0000-4000-8000-0000000000e2'
const ZERO_JOB_ID = '00000000-0000-4000-8000-0000000000e3'
const WRONG_JOB_ID = '00000000-0000-4000-8000-0000000000e4'
const WRONG_COUNT_JOB_ID = '00000000-0000-4000-8000-0000000000e5'
const LEGACY_JOB_ID = '00000000-0000-4000-8000-0000000000e6'

const HISTORY_ROW = {
  owner_id: USER_ID,
  job_id: JOB_ID,
  saved_at: '2026-12-20T01:02:03.456789+00:00',
  status: 'partially_cancelled',
  row_count: 2,
  new_entries: 2,
  reused_entries: 0,
  existing_rows: 0,
  spending_delta_krw: '4500',
  outflow_delta_krw: '4500',
  periods: [{ month: '2026-12', spendingBeforeKrw: null, spendingAfterKrw: '4500' }],
  result_version: 1,
  result_error: null,
  changed_entries: 0,
  unresolved_entries: 1,
  batches: [
    {
      batchId: BATCH_ID,
      instrumentId: CARD_ID,
      institution: 'hyundai_card',
      alias: '카드',
      rangeStart: '2026-12-01',
      rangeEnd: '2026-12-15',
      rowCount: 1,
      amountKrw: '4500',
      newCount: 1,
      existingCount: 0,
      cancelled: true,
    },
    {
      batchId: BANK_BATCH_ID,
      instrumentId: BANK_ID,
      institution: 'hana_bank',
      alias: '계좌',
      rangeStart: '2026-12-01',
      rangeEnd: '2026-12-15',
      rowCount: 1,
      amountKrw: '4500',
      newCount: 1,
      existingCount: 0,
      cancelled: false,
    },
  ],
}

it('취소 대상이 없거나 둘 다이거나 ID·generation이 틀리면 요청하지 않고 INVALID_INPUT이다', async () => {
  const fetch = stubApi(() => json(null))
  const db = await openLedger('unit.test.token')
  fetch.mockClear()
  const calls = [
    () => previewCancel(db, {} as never),
    () => previewCancel(db, { batchId: BATCH_ID, jobId: JOB_ID } as never),
    () => previewCancel(db, { batchId: 'not-a-uuid' }),
    () => previewCancel(db, { jobId: null } as never),
    () => cancelBatch(db, 1, 'not-a-uuid', COMPARISON),
    () => cancelBatch(db, 0, BATCH_ID, COMPARISON),
    () => cancelBatch(db, 1.5, BATCH_ID, COMPARISON),
    () => cancelImportJob(db, 1, '', COMPARISON),
    () => cancelImportJob(db, -1, JOB_ID, COMPARISON),
    // 비교값이 없거나 형식이 틀리면 원장에 요청하지 않는다(B안).
    () => cancelBatch(db, 1, BATCH_ID, undefined as never),
    () => cancelBatch(db, 1, BATCH_ID, ''),
    () => cancelBatch(db, 1, BATCH_ID, 'A'.repeat(64)),
    () => cancelImportJob(db, 1, JOB_ID, null as never),
    () => cancelImportJob(db, 1, JOB_ID, 'a'.repeat(63)),
  ]
  for (const call of calls) await expect(call()).rejects.toMatchObject({ name: 'LedgerError', code: 'INVALID_INPUT' })
  expect(fetch).not.toHaveBeenCalled()
})

it('취소 미리보기는 파일이나 작업 중 하나만 대상으로 보내고 원화를 문자열 그대로 돌려준다', async () => {
  const fetch = stubApi(() => json(CANCEL_PREVIEW))
  const db = await openLedger('unit.test.token')
  fetch.mockClear()
  await expect(previewCancel(db, { batchId: BATCH_ID })).resolves.toEqual(CANCEL_PREVIEW)
  await expect(previewCancel(db, { jobId: JOB_ID })).resolves.toEqual(CANCEL_PREVIEW)
  const bodies = fetch.mock.calls.map(([url, init]) => [String(url), JSON.parse(String(init?.body))])
  expect(bodies).toEqual([
    [expect.stringContaining('/rest/v1/rpc/preview_cancel'), { p_batch_id: BATCH_ID, p_job_id: null }],
    [expect.stringContaining('/rest/v1/rpc/preview_cancel'), { p_batch_id: null, p_job_id: JOB_ID }],
  ])
})

it('파일 취소와 작업 취소는 호출자가 준 generation·대상 ID·미리보기 비교값을 보내고 취소 결과를 돌려준다', async () => {
  const fetch = stubApi(() => json({ ...CANCEL_PREVIEW, status: 'cancelled' }))
  const db = await openLedger('unit.test.token')
  fetch.mockClear()
  await expect(cancelBatch(db, 3, BATCH_ID, COMPARISON)).resolves.toEqual({ ...CANCEL_PREVIEW, status: 'cancelled' })
  await expect(cancelImportJob(db, 3, JOB_ID, COMPARISON)).resolves.toMatchObject({ status: 'cancelled', batchIds: [BATCH_ID] })
  const bodies = fetch.mock.calls.map(([url, init]) => [String(url), JSON.parse(String(init?.body))])
  expect(bodies).toEqual([
    [expect.stringContaining('/rest/v1/rpc/cancel_batch'), { p_generation: 3, p_batch_id: BATCH_ID, p_comparison: COMPARISON }],
    [expect.stringContaining('/rest/v1/rpc/cancel_import_job'), { p_generation: 3, p_job_id: JOB_ID, p_comparison: COMPARISON }],
  ])

  stubApi(() => json({ ...CANCEL_PREVIEW, batchIds: [], removed: [], status: 'already_cancelled' }))
  await expect(cancelBatch(await openLedger('unit.test.token'), 1, BATCH_ID, COMPARISON)).resolves.toMatchObject({
    status: 'already_cancelled',
    batchIds: [],
  })
})

it('영향이 달라졌으면 needs_review와 최신 미리보기 전체·새 비교값을 돌려받고 다시 요청하지 않는다', async () => {
  const latest = { ...CANCEL_PREVIEW, removed: [], comparison: NEW_COMPARISON, status: 'needs_review' }
  const fetch = stubApi(() => json(latest))
  const db = await openLedger('unit.test.token')
  fetch.mockClear()
  await expect(cancelBatch(db, 1, BATCH_ID, COMPARISON)).resolves.toEqual(latest)
  await expect(cancelImportJob(db, 1, JOB_ID, COMPARISON)).resolves.toEqual(latest)
  // 자동 재시도가 없다. 요청은 호출마다 한 번이다.
  expect(fetch).toHaveBeenCalledTimes(2)
})

it('취소의 DB 오류 코드를 LedgerError 코드로 바꾸고 응답 형식이 다르면 UNAVAILABLE이다', async () => {
  const codes: [string, string][] = [
    ['MF004', 'NOT_FOUND'],
    ['MF005', 'NOT_ALLOWED'],
    ['MF003', 'STALE_LEDGER'],
    ['MF001', 'INVALID_INPUT'],
    ['MF006', 'NO_LEDGER'],
  ]
  for (const [sqlstate, code] of codes) {
    stubApi(() => json({ code: sqlstate, message: '오류', details: null, hint: null }, 400))
    await expect(cancelBatch(await openLedger('unit.test.token'), 1, OTHER_BATCH_ID, COMPARISON)).rejects.toMatchObject({ code })
  }

  const broken = [
    // 원화를 숫자로 보내면 큰 값이 달라지므로 거절한다.
    { ...CANCEL_PREVIEW, totals: { ...CANCEL_PREVIEW.totals, after: { entryCount: 1, spendingKrw: 4500, outflowKrw: null } } },
    { ...CANCEL_PREVIEW, removed: [{ ...CANCEL_PREVIEW.removed[0], amountKrw: 4500 }] },
    { ...CANCEL_PREVIEW, jobStatus: { before: 'active', after: 'deleted' } },
    { ...CANCEL_PREVIEW, batchIds: ['not-a-uuid'] },
    { ...CANCEL_PREVIEW, status: 'restored' },
    // 비교값이 없거나 형식이 틀린 응답은 받지 않는다.
    { ...CANCEL_PREVIEW, comparison: undefined, status: 'cancelled' },
    { ...CANCEL_PREVIEW, comparison: 'x', status: 'needs_review' },
  ]
  for (const body of broken) {
    stubApi(() => json(body))
    await expect(cancelBatch(await openLedger('unit.test.token'), 1, BATCH_ID, COMPARISON)).rejects.toMatchObject({
      code: 'UNAVAILABLE',
    })
  }
  // 미리보기 응답에는 상태가 없다. 상태가 빠진 취소 응답은 받지 않는다.
  stubApi(() => json(CANCEL_PREVIEW))
  await expect(cancelImportJob(await openLedger('unit.test.token'), 1, JOB_ID, COMPARISON)).rejects.toMatchObject({
    code: 'UNAVAILABLE',
  })
  // 미리보기에 비교값이 없으면 취소 요청에 보낼 값이 없으므로 받지 않는다.
  stubApi(() => json({ ...CANCEL_PREVIEW, comparison: undefined }))
  await expect(previewCancel(await openLedger('unit.test.token'), { batchId: BATCH_ID })).rejects.toMatchObject({
    code: 'UNAVAILABLE',
  })
})

it('이력은 본인 소유자 조건과 최근 저장순으로 빈 페이지가 올 때까지 받는다', async () => {
  const pages = [[HISTORY_ROW], []]
  const fetch = stubApi(() => json(pages.shift() ?? []))
  const db = await openLedger('unit.test.token')
  fetch.mockClear()
  await expect(listImportHistory(db)).resolves.toEqual([HISTORY_ROW])
  expect(fetch).toHaveBeenCalledTimes(2)
  const url = new URL(String(fetch.mock.calls[0][0]))
  expect(url.pathname).toBe('/rest/v1/import_history')
  expect(url.searchParams.get('owner_id')).toBe(`eq.${USER_ID}`)
  expect(url.searchParams.get('order')).toBe('saved_at.desc,job_id.asc')
  expect(url.searchParams.get('select')?.split(',').map((column) => column.trim())).toEqual(
    expect.arrayContaining(['result_version', 'result_error', 'changed_entries', 'unresolved_entries']),
  )
})

/** DB가 결과를 읽지 못한 작업. 식별 정보와 파일(수단·범위·취소 여부)만 있고 결과에서 오는 값은 null이다. */
const UNREADABLE_ROW = {
  ...HISTORY_ROW,
  job_id: OTHER_JOB_ID,
  row_count: null,
  new_entries: null,
  reused_entries: null,
  existing_rows: null,
  spending_delta_krw: null,
  outflow_delta_krw: null,
  periods: null,
  batches: HISTORY_ROW.batches.map((b) => ({ ...b, rowCount: null, amountKrw: null, newCount: null, existingCount: null })),
  result_version: null,
  result_error: 'unsupported_version',
  changed_entries: null,
  unresolved_entries: null,
}

/** 읽을 수 없는 작업이 서버 모듈에서 보이는 모양. 결과에서 오는 값은 아예 없다. */
type HistoryIdentity = {
  owner_id: string
  job_id: string
  saved_at: string
  status: string
  batches: {
    batchId: string
    instrumentId: string
    institution: string
    alias: string
    rangeStart: string
    rangeEnd: string
    cancelled: boolean
  }[]
}
function unreadable(row: HistoryIdentity, error: string) {
  return {
    owner_id: row.owner_id,
    job_id: row.job_id,
    saved_at: row.saved_at,
    status: row.status,
    batches: row.batches.map(({ batchId, instrumentId, institution, alias, rangeStart, rangeEnd, cancelled }) => ({
      batchId,
      instrumentId,
      institution,
      alias,
      rangeStart,
      rangeEnd,
      cancelled,
    })),
    result_error: error,
  }
}

it('결과를 읽을 수 없는 이력은 그 작업만 오류로 돌려주고 같은 페이지의 정상 이력은 그대로다', async () => {
  // 0건·"0"원·자료 없음(null)은 정상 값이다. 오류로 보지 않는다.
  const zero = {
    ...HISTORY_ROW,
    job_id: ZERO_JOB_ID,
    new_entries: 0,
    unresolved_entries: 0,
    spending_delta_krw: '0',
    periods: [{ month: '2026-12', spendingBeforeKrw: null, spendingAfterKrw: '0' }],
  }
  // DB는 읽었다고 했지만 서버 계약과 다른 값(원화가 숫자, 음수 건수)도 그 작업만 오류다.
  const wrongKrw = { ...HISTORY_ROW, job_id: WRONG_JOB_ID, spending_delta_krw: 4500 }
  const wrongCount = {
    ...HISTORY_ROW,
    job_id: WRONG_COUNT_JOB_ID,
    batches: [{ ...HISTORY_ROW.batches[0], newCount: -1 }, HISTORY_ROW.batches[1]],
  }
  // 용도 미확인 건수가 없는 과거 결과는 null이고 읽을 수 있다.
  const legacy = { ...HISTORY_ROW, job_id: LEGACY_JOB_ID, unresolved_entries: null }
  const pages = [[HISTORY_ROW, UNREADABLE_ROW, zero, wrongKrw, wrongCount, legacy], []]
  stubApi(() => json(pages.shift() ?? []))
  await expect(listImportHistory(await openLedger('unit.test.token'))).resolves.toEqual([
    HISTORY_ROW,
    unreadable(UNREADABLE_ROW, 'unsupported_version'),
    zero,
    unreadable(wrongKrw, 'invalid_result'),
    unreadable(wrongCount, 'invalid_result'),
    legacy,
  ])
})

it('이력의 식별 정보가 틀리거나 API 오류면 개별 오류로 숨기지 않는다', async () => {
  const broken = [
    { ...HISTORY_ROW, status: 'restored' },
    { ...HISTORY_ROW, job_id: 'not-a-uuid' },
    { ...HISTORY_ROW, batches: [{ ...HISTORY_ROW.batches[0], cancelled: 'yes' }] },
    { ...UNREADABLE_ROW, result_error: 7 },
  ]
  for (const row of broken) {
    stubApi(() => json([row]))
    await expect(listImportHistory(await openLedger('unit.test.token'))).rejects.toMatchObject({ code: 'UNAVAILABLE' })
  }
  for (const [status, code, expected] of [
    [401, 'PGRST301', 'UNAUTHENTICATED'],
    [403, '42501', 'NOT_ALLOWED'],
    [400, 'XX000', 'UNAVAILABLE'],
  ] as const) {
    stubApi(() => json({ code, message: '오류', details: null, hint: null }, status))
    await expect(listImportHistory(await openLedger('unit.test.token'))).rejects.toMatchObject({ code: expected })
  }
})

it('취소·이력 함수는 승인 확인을 거친 LedgerDb만 받는다', () => {
  const userDb = {} as UserDb
  const forged = { ...userDb, generation: 1 }
  // 각 @ts-expect-error는 npm run build의 타입 검사가 확인한다.
  const calls = [
    // @ts-expect-error 원장 확인 없이 얻은 UserDb로는 취소를 미리볼 수 없다.
    () => previewCancel(userDb, { batchId: BATCH_ID }),
    // @ts-expect-error 직접 만든 객체로는 파일을 취소할 수 없다.
    () => cancelBatch(forged, 1, BATCH_ID, COMPARISON),
    // @ts-expect-error 직접 만든 객체로는 작업을 취소할 수 없다.
    () => cancelImportJob(forged, 1, JOB_ID, COMPARISON),
    // @ts-expect-error 원장 확인 없이 이력을 읽을 수 없다.
    () => listImportHistory(userDb),
  ]
  expect(calls.map((call) => typeof call)).toEqual(Array(4).fill('function'))
})

it('작업 전체의 행 수가 상한을 넘으면 미리보기도 저장도 DB에 요청하지 않는다', async () => {
  const fetch = stubApi(() => json(PREVIEW))
  const db = await openLedger('unit.test.token')
  fetch.mockClear()
  const rows = (count: number, make: typeof cardRow) => Array.from({ length: count }, (_, i) => make({ rowNo: i + 1 }))
  const job = (cards: number, banks: number) => ({
    jobId: JOB_ID,
    batches: [batch({ rows: rows(cards, cardRow) }), bankBatch({ rows: rows(banks, bankRow) })],
  })
  const half = MAX_JOB_ROWS / 2
  await expect(previewImport(db, job(half, half + 1))).rejects.toMatchObject({ code: 'TOO_LARGE' })
  await expect(saveImport(db, 1, job(half, half + 1), COMPARISON)).rejects.toMatchObject({ code: 'TOO_LARGE' })
  expect(fetch).not.toHaveBeenCalled()
  await expect(previewImport(db, job(half, half))).resolves.toMatchObject({ generation: 1 })
})

it('가져온 적이 있는지는 본인 소유자 조건으로 한 건만 조회한다', async () => {
  const pages = [[], [{ job_id: JOB_ID }]]
  const fetch = stubApi(() => json(pages.shift()))
  const db = await openLedger('unit.test.token')
  fetch.mockClear()
  await expect(hasImportHistory(db)).resolves.toBe(false)
  await expect(hasImportHistory(db)).resolves.toBe(true)
  const url = new URL(String(fetch.mock.calls[0][0]))
  expect(url.pathname).toBe('/rest/v1/import_history')
  expect(url.searchParams.get('owner_id')).toBe(`eq.${USER_ID}`)
  expect(url.searchParams.get('limit')).toBe('1')
})

const STALE = { status: 'stale_rules' }
const remembered = (digest: string) => ({ digest, rules: [{ id: ENTRY_ID, merchant: 'cafe', instrumentId: null, categoryId: FOOD_ID, kind: null }] })

it('시내버스는 기본 규칙을 쓰고 개인 기억이 있으면 두 요청 모두 그 값과 출처를 전달한다', async () => {
  const merchant = '가상시내버스'
  const job = { ...JOB, batches: [batch({ rows: [cardRow({ merchant })] }), bankBatch()] }
  for (const useMemory of [false, true]) {
    let calls = 0
    const fetch = stubApi(() => json(calls++ === 0 ? PREVIEW : SAVED), () => ({
      digest: DIGEST, rules: useMemory ? [{ ...remembered(DIGEST).rules[0], merchant }] : [],
    }))
    const db = await openLedger('unit.test.token')
    await previewImport(db, job)
    await saveImport(db, 1, job, COMPARISON)
    for (const rpc of ['preview_import', 'save_import']) {
      expect(sent(fetch, rpc)[0].p_suggestions.rows).toEqual([{
        batchId: BATCH_ID, rowNo: 1, categoryId: useMemory ? FOOD_ID : TRANSIT_ID, categorySource: useMemory ? 'memory' : 'rule',
      }])
    }
  }
})

it('서버가 읽은 최신 기억으로 제안을 계산한다', async () => {
  const fetch = stubApi(() => json(PREVIEW), () => remembered(DIGEST))
  await previewImport(await openLedger('unit.test.token'), JOB)
  expect(sent(fetch, 'preview_import')[0].p_suggestions).toEqual({
    rulesDigest: DIGEST, rows: [{ batchId: BATCH_ID, rowNo: 1, categoryId: FOOD_ID, categorySource: 'memory' }],
  })
})

it('계산하는 사이 기억이 바뀌어 아무것도 쓰지 않았으면 새 기억으로 한 번만 다시 보낸다', async () => {
  const digests = ['1', '2'].map((digit) => digit.repeat(64))
  let [reads, saves] = [0, 0]
  const fetch = stubApi(() => json(saves++ === 0 ? STALE : SAVED), () => remembered(digests[reads++]))
  await expect(saveImport(await openLedger('unit.test.token'), 1, JOB, COMPARISON)).resolves.toEqual(SAVED)
  const requests = sent(fetch, 'save_import')
  expect(requests.map((body) => body.p_suggestions.rulesDigest)).toEqual(digests)
  expect(requests.map((body) => body.p_comparison)).toEqual([COMPARISON, COMPARISON])
})

it('다시 계산해도 기억이 또 바뀌었으면 더 보내지 않고 CONFLICT다. 다른 결과는 다시 보내지 않는다', async () => {
  const fetch = stubApi(() => json(STALE))
  const db = await openLedger('unit.test.token')
  await expect(saveImport(db, 1, JOB, COMPARISON)).rejects.toMatchObject({ code: 'CONFLICT' })
  await expect(previewImport(db, JOB)).rejects.toMatchObject({ code: 'CONFLICT' })
  expect([sent(fetch, 'save_import').length, sent(fetch, 'preview_import').length]).toEqual([2, 2])
  const review = stubApi(() => json({ ...PREVIEW, status: 'needs_review' }))
  await saveImport(await openLedger('unit.test.token'), 1, JOB, COMPARISON)
  expect(sent(review, 'save_import')).toHaveLength(1)
})
