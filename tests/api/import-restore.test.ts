// 취소한 거래의 사용자 수정 복구(Q1)와 저장 결과 버전·이력 오류 격리(Q3)를 사용자 토큰과 서버 모듈로 검증한다.
// docs/review/claude-supabase-preflight.md 2·3장. 가상 행만 쓰고 거래 원문은 출력하지 않는다.
// 사용자 유형 지정은 아직 쓰기 기능이 없어 관리자 연결로 준비한다. 메모는 실제 사용자 쓰기 함수로 지정한다.
import { randomUUID } from 'node:crypto'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import { getSpendingTotals, listEffectiveEntries, updateEntryNote } from '../../src/server/db/entries'
import { cancelBatch, listImportHistory, previewCancel, previewImport, saveImport } from '../../src/server/db/imports'
import { registerInstrument } from '../../src/server/db/instruments'
import { type LedgerDb, openLedger } from '../../src/server/db/ledger'
import { adminQuery, createTestUser, issueLedger, withUserTransaction } from '../support/local-stack'

vi.mock('server-only', () => ({}))

type Row = Record<string, unknown>
type Batch = { batchId: string; instrumentId: string; rangeStart: string; rangeEnd: string; fullRange: true; parserVersion: string; rows: Row[] }

async function ledgerUser() {
  const user = await createTestUser()
  await issueLedger(user.userId)
  const db = await openLedger(user.accessToken)
  const card = await registerInstrument(db, db.generation, { requestId: randomUUID(), institution: 'hyundai_card', alias: '카드' })
  const bank = await registerInstrument(db, db.generation, { requestId: randomUUID(), institution: 'hana_bank', alias: '계좌' })
  return { user, db, card, bank }
}

/** 12월 8일 09:30:00 출금 4,500원(하나은행 형식) */
const withdrawal = (): Row => ({
  rowNo: 1, day: '2026-12-08', timeKey: '09:30:00', merchant: 'market', kind: 'unresolved', status: 'confirmed',
  amountKrw: '4500', originalAmount: null, originalCurrency: null, bankOutflow: true, approvalNo: null,
})
/** 12월 10일 09:30 카드 결제 4,500원(현대카드 형식) */
const purchase = (): Row => ({
  rowNo: 1, day: '2026-12-10', timeKey: '09:30', merchant: 'cafe', kind: 'purchase', status: 'confirmed',
  amountKrw: '4500', originalAmount: null, originalCurrency: null, bankOutflow: false, approvalNo: null,
})
/** 12월 p_from일부터 p_until일 전까지 조회한 파일. 행 번호는 순서대로 1부터다. */
const batch = (instrumentId: string, from: number, until: number, rows: Row[]): Batch => ({
  batchId: randomUUID(), instrumentId,
  rangeStart: `2026-12-${String(from).padStart(2, '0')}`, rangeEnd: `2026-12-${String(until).padStart(2, '0')}`,
  fullRange: true, parserVersion: 'fixture-1', rows: rows.map((row, i) => ({ ...row, rowNo: i + 1 })),
})
const job = (...batches: Batch[]) => ({ jobId: randomUUID(), batches })

async function save(db: LedgerDb, input: ReturnType<typeof job>, confirmUnrestored = false) {
  const preview = await previewImport(db, input)
  return saveImport(db, db.generation, input, preview.comparison, { confirmUnrestored })
}

async function cancel(db: LedgerDb, batchId: string) {
  const preview = await previewCancel(db, { batchId })
  const result = await cancelBatch(db, db.generation, batchId, preview.comparison)
  expect(result.status).toBe('cancelled')
}

async function entryOf(userId: string, batchId: string, rowNo = 1): Promise<string> {
  const { rows } = await adminQuery<{ entry_id: string }>(
    'select entry_id from public.evidence where owner_id = $1 and batch_id = $2 and row_no = $3',
    [userId, batchId, rowNo],
  )
  return rows[0].entry_id
}

/** 한 사용자의 원장 표 전체 내용의 지문 */
async function snapshot(userId: string): Promise<string> {
  const { rows } = await adminQuery<{ md5: string }>(
    `select md5(coalesce(string_agg(x, '|' order by x), '')) from (
       select t::text as x from public.import_jobs t where owner_id = $1
       union all select t::text from public.batches t where owner_id = $1
       union all select t::text from public.entries t where owner_id = $1
       union all select t::text from public.evidence t where owner_id = $1) s`,
    [userId],
  )
  return rows[0].md5
}

beforeAll(() => {
  process.env.NEXT_PUBLIC_SUPABASE_URL = process.env.MONEYFIT_TEST_API_URL
  process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY = process.env.MONEYFIT_TEST_PUBLISHABLE_KEY
})

it('저장 도중 실패하면 작업·배치·거래·근거가 모두 그대로이고, 같은 작업을 다시 보내면 한 번만 반영된다', async () => {
  const { user, db, card, bank } = await ledgerUser()
  const a = batch(bank, 1, 11, [withdrawal()])
  expect((await save(db, job(a))).status).toBe('saved')
  const entryId = await entryOf(user.userId, a.batchId)
  await updateEntryNote(db, entryId, '가상 메모')

  const input = job(batch(bank, 1, 16, [withdrawal()]), batch(card, 1, 16, [purchase()]))
  const { comparison } = await previewImport(db, input)
  const before = await snapshot(user.userId)
  // 기간이 겹쳐 근거를 더할 거래의 행을 다른 접속이 잡고 있어, 저장은 작업·배치·새 거래를 쓴 뒤 근거를 쓰다가 잠금 대기 제한으로 실패한다.
  const failure = await withUserTransaction(user.userId, async (lock) => {
    expect((await lock('select id from public.entries where id = $1 for update', [entryId])).rowCount).toBe(1)
    return withUserTransaction(user.userId, async (query) => {
      await query("set local lock_timeout = '200ms'")
      await query('select public.save_import($1, $2::jsonb, $3)', [db.generation, JSON.stringify(input), comparison])
    }).then(() => null, (error: { code: string; where: string }) => error)
  })
  expect(failure?.code).toBe('55P03')
  expect(failure?.where).toContain('insert into public.evidence')
  expect(await snapshot(user.userId)).toBe(before)

  expect(await saveImport(db, db.generation, input, comparison)).toMatchObject({ status: 'saved', total: { newEntries: 1, existingRows: 1 } })
  expect(await getSpendingTotals(db)).toMatchObject({ spend_krw: '4500', outflow_krw: '4500', entry_count: 2 })
  expect((await listEffectiveEntries(db)).find((entry) => entry.entry_id === entryId)).toMatchObject({ note: '가상 메모' })
})

describe('Q1 취소한 거래의 사용자 수정 복구', () => {
  it('R1: A 취소 뒤 기간이 다른 B를 저장하면 원래 거래와 소비 유형·메모를 되찾아 소비와 출금이 각 4,500원이다', async () => {
    const { user, db, bank } = await ledgerUser()
    const a = batch(bank, 1, 11, [withdrawal()])
    expect((await save(db, job(a))).status).toBe('saved')
    const entryId = await entryOf(user.userId, a.batchId)
    await adminQuery("update public.entries set kind_override = 'purchase' where owner_id = $1 and id = $2", [user.userId, entryId])
    await updateEntryNote(db, entryId, '가상 메모')
    await cancel(db, a.batchId)

    const b = batch(bank, 1, 16, [withdrawal()])
    const input = job(b)
    const preview = await previewImport(db, input)
    expect(preview.batches[0].rows[0]).toMatchObject({ outcome: 'new', entryRef: entryId, reason: 'reused' })
    expect(preview.restore).toEqual({ required: false, rowCount: 0, groups: [] })
    const saved = await saveImport(db, db.generation, input, preview.comparison)
    expect(saved).toMatchObject({ status: 'saved', resultVersion: 1, total: { newEntries: 0, reusedEntries: 1 } })

    expect(await getSpendingTotals(db)).toMatchObject({ spend_krw: '4500', outflow_krw: '4500', entry_count: 1 })
    expect(await listEffectiveEntries(db)).toMatchObject([{ entry_id: entryId, kind: 'purchase', note: '가상 메모' }])
  })

  it('모호하면 확인 없이는 needs_confirmation으로 아무것도 쓰지 않고, 확인하면 새 거래로 저장한다(3인자 RPC도 미확인)', async () => {
    const { user, db, card } = await ledgerUser()
    const a = batch(card, 1, 31, [purchase(), purchase()])
    expect((await save(db, job(a))).status).toBe('saved')
    const [e1, e2] = [await entryOf(user.userId, a.batchId, 1), await entryOf(user.userId, a.batchId, 2)]
    await updateEntryNote(db, e1, '하나')
    await updateEntryNote(db, e2, '둘')
    await cancel(db, a.batchId)

    const input = job(batch(card, 2, 31, [purchase()]))
    const preview = await previewImport(db, input)
    expect(preview.batches[0].rows[0]).toMatchObject({ outcome: 'new', reason: 'ambiguous' })
    expect(preview.restore).toEqual({
      required: true,
      rowCount: 1,
      groups: [{ batchId: input.batches[0].batchId, rowNos: [1], candidateEntryIds: [e1, e2].sort(), cause: 'multiple_candidates' }],
    })

    const before = await snapshot(user.userId)
    const unconfirmed = await saveImport(db, db.generation, input, preview.comparison)
    expect(unconfirmed).toMatchObject({ status: 'needs_confirmation', comparison: preview.comparison })
    // 확인 인자를 모르는 이전 호출 방식(이름 인수 3개)도 같은 함수를 부르고 확인하지 않은 것으로 본다.
    const direct = await db.client.rpc('save_import', { p_generation: db.generation, p_job: input, p_comparison: preview.comparison })
    expect(direct.error).toBeNull()
    expect(direct.data).toMatchObject({ status: 'needs_confirmation' })
    expect(await snapshot(user.userId)).toBe(before)

    const confirmed = await saveImport(db, db.generation, input, preview.comparison, { confirmUnrestored: true })
    expect(confirmed).toMatchObject({ status: 'saved', total: { newEntries: 1, reusedEntries: 0 } })
    const entries = await listEffectiveEntries(db)
    expect(entries).toHaveLength(1)
    expect([e1, e2]).not.toContain(entries[0].entry_id)
    expect(entries[0].note).toBeNull()
    const { rows } = await adminQuery<{ note: string }>('select note from public.entries where owner_id = $1 and id = any($2) order by note', [
      user.userId,
      [e1, e2],
    ])
    expect(rows.map((row) => row.note)).toEqual(['둘', '하나'])
  })

  it('Codex M1: 확인은 확인한 입력에만 유효하다. 승인번호나 조회 기간이 바뀐 저장은 needs_review이고 아무것도 쓰지 않는다', async () => {
    const { user, db, card } = await ledgerUser()
    const a = batch(card, 1, 31, [{ ...purchase(), approvalNo: '0001' }])
    expect((await save(db, job(a))).status).toBe('saved')
    await cancel(db, a.batchId)

    const reviewed = job(batch(card, 2, 31, [{ ...purchase(), approvalNo: '0002' }]))
    const preview = await previewImport(db, reviewed)
    expect(preview.restore).toMatchObject({ required: true, groups: [{ cause: 'approval_conflict' }] })

    const before = await snapshot(user.userId)
    const otherApproval = { ...reviewed, batches: [{ ...reviewed.batches[0], rows: [{ ...reviewed.batches[0].rows[0], approvalNo: '0003' }] }] }
    const otherRange = { ...reviewed, batches: [{ ...reviewed.batches[0], rangeStart: '2026-12-03' }] }
    for (const changed of [otherApproval, otherRange]) {
      const result = await saveImport(db, db.generation, changed, preview.comparison, { confirmUnrestored: true })
      expect(result).toMatchObject({ status: 'needs_review', restore: { required: true } })
      expect(result).not.toHaveProperty('comparison', preview.comparison)
    }
    expect(await snapshot(user.userId)).toBe(before)

    const saved = await saveImport(db, db.generation, reviewed, preview.comparison, { confirmUnrestored: true })
    expect(saved).toMatchObject({ status: 'saved', total: { newEntries: 1, reusedEntries: 0 } })
  })
})

describe('Q3 저장 결과 버전과 이력 오류 격리', () => {
  it('결과를 읽을 수 없는 작업만 오류로 돌려주고 정상 이력과 버전 없는 기존 결과는 그대로 읽는다', async () => {
    const { user, db, card } = await ledgerUser()
    const jobs = [1, 2, 3, 4].map((day) => job(batch(card, 1, 31, [{ ...purchase(), day: `2026-12-1${day}` }])))
    const saved = []
    for (const input of jobs) saved.push(await save(db, input))
    const [ok, legacy, unsupported, broken] = jobs.map((input) => input.jobId)
    await adminQuery(`update public.import_jobs set result = result - 'resultVersion' where owner_id = $1 and id = $2`, [user.userId, legacy])
    await adminQuery(`update public.import_jobs set result = result || '{"resultVersion": 2}' where owner_id = $1 and id = $2`, [
      user.userId,
      unsupported,
    ])
    await adminQuery(`update public.import_jobs set result = jsonb_set(result, '{total,newEntries}', '"1"') where owner_id = $1 and id = $2`, [
      user.userId,
      broken,
    ])

    const history = await listImportHistory(db)
    const byId = new Map(history.map((row) => [row.job_id, row]))
    expect(history).toHaveLength(4)
    for (const jobId of [ok, legacy]) {
      expect(byId.get(jobId)).toMatchObject({ result_version: 1, result_error: null, new_entries: 1, spending_delta_krw: '4500' })
    }
    expect(byId.get(unsupported)).toEqual({
      owner_id: user.userId,
      job_id: unsupported,
      saved_at: expect.any(String),
      status: 'active',
      batches: [expect.objectContaining({ batchId: jobs[2].batches[0].batchId, alias: '카드', cancelled: false })],
      result_error: 'unsupported_version',
    })
    expect(byId.get(broken)).toMatchObject({ result_error: 'invalid_result', status: 'active' })
    expect(byId.get(broken)).not.toHaveProperty('new_entries')

    // 재전송: 정상은 저장 당시 수치, 읽을 수 없는 결과는 오류 코드만. 아무것도 다시 쓰지 않는다.
    const before = await snapshot(user.userId)
    expect(await saveImport(db, db.generation, jobs[0], 'f'.repeat(64))).toEqual({ ...saved[0], status: 'already_saved' })
    expect(await saveImport(db, db.generation, jobs[2], 'f'.repeat(64))).toEqual({
      jobId: unsupported,
      status: 'already_saved',
      resultError: 'unsupported_version',
    })
    expect(await snapshot(user.userId)).toBe(before)
  })

  it('Codex M2·M3: 행 수 합 초과, 다른 작업 ID, 금융수단 불일치 결과는 이력에서 그 작업만 오류이고 재전송도 같은 오류다', async () => {
    const { user, db, card, bank } = await ledgerUser()
    const card2 = await registerInstrument(db, db.generation, { requestId: randomUUID(), institution: 'hyundai_card', alias: '카드2' })
    const day = (d: number) => `2026-12-${d}`
    const ok = job(batch(card, 1, 31, [{ ...purchase(), day: day(20) }]))
    const overflow = job(
      batch(card, 1, 31, [{ ...purchase(), day: day(21) }]),
      batch(card2, 1, 31, [{ ...purchase(), day: day(21) }]),
      batch(bank, 1, 31, [{ ...withdrawal(), day: day(21) }]),
    )
    const otherJob = job(batch(card, 1, 31, [{ ...purchase(), day: day(22) }]))
    const otherInstrument = job(batch(card, 1, 31, [{ ...purchase(), day: day(23) }]))
    const saved = []
    for (const input of [ok, overflow, otherJob, otherInstrument]) saved.push(await save(db, input))
    const patch = (jobId: string, path: string, value: string) =>
      adminQuery(`update public.import_jobs set result = jsonb_set(result, $3::text[], $4::jsonb) where owner_id = $1 and id = $2`, [
        user.userId,
        jobId,
        path,
        value,
      ])
    for (const i of [0, 1, 2]) await patch(overflow.jobId, `{batches,${i},rowCount}`, '800000000')
    await patch(otherJob.jobId, '{jobId}', JSON.stringify(ok.jobId))
    await patch(otherInstrument.jobId, '{batches,0,instrumentId}', JSON.stringify(bank))

    const history = await listImportHistory(db)
    const byId = new Map(history.map((row) => [row.job_id, row]))
    expect(history).toHaveLength(4)
    expect(byId.get(ok.jobId)).toMatchObject({ result_error: null, row_count: 1, new_entries: 1 })
    for (const broken of [overflow, otherJob, otherInstrument]) {
      expect(byId.get(broken.jobId)).toMatchObject({ result_error: 'invalid_result', status: 'active' })
      expect(byId.get(broken.jobId)).not.toHaveProperty('row_count')
    }

    const before = await snapshot(user.userId)
    expect(await saveImport(db, db.generation, ok, 'f'.repeat(64))).toEqual({ ...saved[0], status: 'already_saved' })
    for (const broken of [overflow, otherJob, otherInstrument]) {
      expect(await saveImport(db, db.generation, broken, 'f'.repeat(64))).toEqual({
        jobId: broken.jobId,
        status: 'already_saved',
        resultError: 'invalid_result',
      })
    }
    expect(await snapshot(user.userId)).toBe(before)
  })
})
