// 저장·이력·취소 화면의 상태 규칙과 실제 서버 동작을 로컬 스택에 연결해 확인한다. 쿠키 저장소만 가상이다. 가상 CSV만 쓴다.
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { beforeAll, beforeEach, expect, it, vi } from 'vitest'
import type { ImportAction, ImportState } from '../../src/app/import/import-state'
import type { LoadedFile } from '../../src/app/import/load-files'
import type { SaveRequest } from '../../src/app/import-actions'
import type { CancelRequest } from '../../src/app/history-actions'
import { readFinancialFile } from '../../src/domain/financial-files/read'
import { adminQuery, createTestUser, issueLedger } from '../support/local-stack'

vi.mock('server-only', () => ({}))
const session = vi.hoisted(() => ({ token: undefined as string | undefined }))
vi.mock('next/headers', () => ({
  cookies: async () => ({ get: (name: string) => (name === 'mf-access' && session.token ? { value: session.token } : undefined) }),
}))

const { compareWithLedger, findSavedImport, registerInstitution, saveToLedger } = await import('../../src/app/import-actions')
const { cancelImport, previewCancelImport } = await import('../../src/app/history-actions')
const { importReducer, initialImportState, runCompare } = await import('../../src/app/import/import-state')
const { runSave, runSaveCheck, saveBlocker } = await import('../../src/app/import/save-state')
const { loadImportHistory, loadImportSetup } = await import('../../src/server/import-setup')
const { openLedger } = await import('../../src/server/db/ledger')

let user: Awaited<ReturnType<typeof createTestUser>>
const CARD_A = { start: '2026-02-21', end: '2026-03-16' }
const CARD_B = { start: '2026-03-10', end: '2026-04-03' }

function file(name: string, period = { start: '', end: '' }, edit = (text: string) => text): LoadedFile {
  const bytes = readFileSync(new URL(`../fixtures/financial-files/${name}`, import.meta.url))
  const source = name.startsWith('hana') ? new TextEncoder().encode(edit(bytes.toString('utf8'))) : new Uint8Array(bytes)
  return { id: randomUUID(), name, period, result: readFinancialFile(source) }
}
const cardA = () => file('hyundai-card-a.csv', CARD_A)
const cardB = () => file('hyundai-card-b.csv', CARD_B)
const bankA = () => file('hana-bank-a.csv')
const bankB = () => file('hana-bank-b.csv')

/** 화면 하나. 상태 규칙과 서버 동작을 화면과 같은 방법으로 잇고, 보낸 저장 요청을 남긴다. */
async function screen(files: LoadedFile[]) {
  const setup = await loadImportSetup(await openLedger(user.accessToken))
  const box: { state: ImportState } = { state: { ...initialImportState(setup), files, fullRange: true } }
  const dispatch = (action: ImportAction) => void (box.state = importReducer(box.state, action))
  const lock = { current: false }
  const sent: SaveRequest[] = []
  const send = (request: SaveRequest) => {
    sent.push(request)
    return saveToLedger(request)
  }
  const page = {
    box,
    sent,
    dispatch,
    compare: () => runCompare(box.state, { compare: compareWithLedger, dispatch, newId: randomUUID }),
    save: (via: typeof send = send) => runSave(box.state, { save: via, dispatch, lock, onSaved: () => {} }),
    send,
    check: () => runSaveCheck(box.state, { find: findSavedImport, dispatch, lock, onSaved: () => {} }),
  }
  await page.compare()
  expect(box.state.comparison?.status).toBe('done')
  return page
}
async function saved(files: LoadedFile[]) {
  const page = await screen(files)
  await page.save()
  expect(page.box.state.save).toMatchObject({ status: 'saved', saved: { status: 'saved' } })
  return page
}

const history = async () => loadImportHistory(await openLedger(user.accessToken))

/** 원장 자료 전체의 지문. 건수가 같아도 내용이 바뀌면 달라진다. */
async function digest() {
  const parts = await Promise.all(
    ['import_jobs', 'batches', 'entries', 'evidence'].map(async (table) => {
      const { rows } = await adminQuery<{ n: number; digest: string }>(
        `select count(*)::int as n, md5(coalesce(string_agg(t::text, '|' order by t::text), '')) as digest from public.${table} t where owner_id = $1`,
        [user.userId],
      )
      return [table, rows[0].n, rows[0].digest]
    }),
  )
  return parts
}
async function previewOf(target: CancelRequest['target']) {
  const result = await previewCancelImport(target)
  if (!result.ok) throw new Error(result.error)
  return result.effect
}
async function cancelNow(target: CancelRequest['target']) {
  const { generation, comparison } = await previewOf(target)
  await expect(cancelImport({ target, generation, comparison })).resolves.toMatchObject({ ok: true, status: 'cancelled' })
}

beforeAll(() => {
  process.env.NEXT_PUBLIC_SUPABASE_URL = process.env.MONEYFIT_TEST_API_URL
  process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY = process.env.MONEYFIT_TEST_PUBLISHABLE_KEY
})

beforeEach(async () => {
  user = await createTestUser()
  await issueLedger(user.userId)
  session.token = user.accessToken
  for (const institution of ['hyundai_card', 'hana_bank']) await expect(registerInstitution({ institution, generation: 1 })).resolves.toMatchObject({ ok: true })
})

it('카드와 계좌를 한 작업으로 저장하고, 한 파일만도 저장한다', async () => {
  const both = await saved([cardA(), bankA()])
  expect(both.box.state.save).toMatchObject({ saved: { newEntries: 23, existingRows: 0, spendingDeltaKrw: '1789100', outflowDeltaKrw: '2081500' } })
  const { jobs } = await history()
  expect(jobs).toHaveLength(1)
  expect(jobs[0]).toMatchObject({ status: 'active', result: { newEntries: 23, spendingKrw: '1789100', outflowKrw: '2081500' } })
  expect(jobs[0].files.map((item) => [item.institution, item.saved?.rowCount]).sort()).toEqual([
    ['hana_bank', 13],
    ['hyundai_card', 10],
  ])

  const one = await saved([cardB()])
  expect(one.box.state.save).toMatchObject({ saved: { outflowDeltaKrw: '0' } })
  expect((await history()).jobs).toHaveLength(2)
})

it('오류 파일은 빼고 저장하며, 저장할 때 한 파일이라도 실패하면 아무것도 저장하지 않는다', async () => {
  const broken = file('hana-bank-a.csv', undefined, (text) => text.replace('2081500', '1'))
  await saved([broken, cardA()])
  expect((await history()).jobs[0].files.map((item) => item.institution)).toEqual(['hyundai_card'])

  const page = await screen([cardB(), bankA()])
  const before = await digest()
  await page.save((request) => {
    const tampered = structuredClone(request) as { job: { batches: { rows: { day: string }[] }[] } } & SaveRequest
    tampered.job.batches[1].rows[0].day = '2027-01-01'
    return saveToLedger(tampered)
  })
  expect(page.box.state.save).toEqual({ status: 'failed', error: 'invalid' })
  expect(await digest()).toEqual(before)
})

it('같은 파일은 더하지 않고, 겹치는 기간은 새 거래만 더하며 반복 거래를 합치지 않는다', async () => {
  await saved([cardA(), bankA()])
  const again = await saved([cardA(), bankA()])
  expect(again.box.state.save).toMatchObject({ saved: { newEntries: 0, existingRows: 23, spendingDeltaKrw: '0', outflowDeltaKrw: '0' } })
  const overlap = await saved([cardB(), bankB()])
  expect(overlap.box.state.save).toMatchObject({ saved: { newEntries: 7, existingRows: 11, spendingDeltaKrw: '471800', outflowDeltaKrw: '600300' } })
  const { rows } = await adminQuery<{ n: number }>('select count(*)::int as n from public.entries where owner_id = $1', [user.userId])
  expect(rows[0].n).toBe(30)
  // 겹치는 기간은 하나로 이어 보여 준다.
  const card = (await history()).coverage.find((item) => item.institution === 'hyundai_card')
  expect(card?.periods).toEqual([{ start: '2026-02-21', end: '2026-04-03' }])
})

it('비교한 뒤 원장이 달라지면 저장하지 않고 달라진 거래를 알리며, 다시 누르면 같은 작업을 최신 비교로 저장한다', async () => {
  const page = await screen([cardA()])
  await saved([cardB()])
  const before = await digest()
  await page.save()
  expect(await digest()).toEqual(before)
  expect(page.sent).toHaveLength(1)
  const { review, save } = page.box.state
  expect(save).toBeNull()
  // 두 카드 파일은 5건이 겹친다. 그 거래만 신규에서 기존으로 바뀐다.
  if (review?.reason !== 'changed') throw new Error('재확인이 아니다')
  expect(review.changes).toHaveLength(5)
  expect(review.changes.every((change) => change.before?.outcome === 'new' && change.after?.outcome === 'existing' && change.after.spendingKrw === '0')).toBe(true)

  await page.save()
  expect(page.box.state.save).toMatchObject({ status: 'saved', saved: { newEntries: 5, existingRows: 5 } })
  expect((page.sent[1].job as { jobId: string }).jobId).toBe((page.sent[0].job as { jobId: string }).jobId)
})

it('되찾을지 모호한 거래는 확인해야 저장하고, 서버도 확인 없는 요청을 저장하지 않는다', async () => {
  await saved([cardA()])
  await cancelNow({ jobId: (await history()).jobs[0].jobId })
  const changed = cardA()
  if (!changed.result.ok || changed.result.statement.institution !== 'hyundai_card') throw new Error('카드 파일이 아니다')
  changed.result.statement.rows[0].approvalNo = '99999999'
  const page = await screen([changed])
  expect(saveBlocker(page.box.state)).toBe('confirm_restore')
  await page.save()
  expect(page.sent).toHaveLength(0)

  const { comparison } = page.box.state
  if (comparison?.status !== 'done') throw new Error('비교하지 못했다')
  const before = await digest()
  await expect(
    saveToLedger({ job: comparison.job, generation: comparison.result.generation, comparison: comparison.result.comparison, confirmUnrestored: false }),
  ).resolves.toMatchObject({ ok: true, status: 'needs_confirmation' })
  expect(await digest()).toEqual(before)

  page.dispatch({ type: 'restoreConfirmed', confirmed: true })
  await page.save()
  expect(page.box.state.save).toMatchObject({ status: 'saved', saved: { newEntries: 3, reusedEntries: 7 } })
})

it('두 번 누르거나 응답을 잃어도 한 번만 저장하고, 확인하면 처음 결과를 돌려준다', async () => {
  const twice = await screen([cardA()])
  await Promise.all([twice.save(), twice.save()])
  expect(twice.sent).toHaveLength(1)

  // 처리됐지만 응답을 잃었다.
  const lost = await screen([bankA()])
  await lost.save(async (request) => {
    await lost.send(request)
    throw new Error('연결 끊김')
  })
  expect(lost.box.state.save).toEqual({ status: 'uncertain', error: null })
  const before = await digest()
  await lost.check()
  expect(lost.box.state.save).toMatchObject({ status: 'saved', saved: { status: 'already_saved', newEntries: 13, jobStatus: 'active' } })
  expect(await digest()).toEqual(before)

  // 서버에 닿지 못했다.
  const never = await screen([cardB()])
  await never.save(() => Promise.reject(new Error('연결 끊김')))
  await never.check()
  expect(never.box.state.save).toEqual({ status: 'not_saved' })
  await never.save()
  expect(never.box.state.save).toMatchObject({ status: 'saved', saved: { status: 'saved', newEntries: 4 } })
  expect((await history()).jobs).toHaveLength(3)
})

it('파일 하나만 취소하면 다른 파일의 거래와 사용자 수정은 남고, 반복 취소와 처음 저장 요청은 원장을 바꾸지 않는다', async () => {
  const first = await saved([cardA(), bankA()])
  await saved([cardB()])
  await adminQuery("update public.entries set note = '가상 메모' where owner_id = $1", [user.userId])
  const job = (await history()).jobs.find((item) => item.files.length === 2)
  const card = job?.files.find((item) => item.institution === 'hyundai_card')
  if (!job || !card) throw new Error('카드 파일이 없다')

  const before = await digest()
  const effect = await previewOf({ batchId: card.batchId })
  // 카드 A의 10건 중 카드 B에도 있는 5건은 남는다. 계좌 13건과 카드 B의 9건이 남는다.
  expect(effect).toMatchObject({ fileCount: 1, removed: { count: 5, outflowKrw: null }, changed: { count: 0 }, remaining: { entryCount: 22 } })
  expect(await digest()).toEqual(before)

  await cancelNow({ batchId: card.batchId })
  const after = await history()
  const now = after.jobs.find((item) => item.jobId === job.jobId)
  expect(now).toMatchObject({ status: 'partially_cancelled', result: job.result })
  expect(now?.files.find((item) => item.batchId === card.batchId)).toMatchObject({ cancelled: true, saved: card.saved })
  expect(after.coverage.find((item) => item.institution === 'hyundai_card')?.periods).toEqual([CARD_B])
  const { rows } = await adminQuery<{ n: number }>("select count(*)::int as n from public.entries where owner_id = $1 and note = '가상 메모'", [user.userId])
  expect(rows[0].n).toBe(27)

  const cancelled = await digest()
  await expect(
    cancelImport({ target: { batchId: card.batchId }, generation: effect.generation, comparison: effect.comparison }),
  ).resolves.toMatchObject({ ok: true, status: 'already_cancelled' })
  await expect(saveToLedger(first.sent[0])).resolves.toMatchObject({ ok: true, status: 'saved', saved: { status: 'already_saved', newEntries: 23 } })
  await expect(findSavedImport(job.jobId)).resolves.toMatchObject({ ok: true, saved: { jobStatus: 'partially_cancelled' } })
  expect(await digest()).toEqual(cancelled)

  // 다시 반영하려면 새 작업으로 가져온다.
  const again = await saved([cardA()])
  expect(again.box.state.save).toMatchObject({ saved: { reusedEntries: 5, existingRows: 5 } })
})

it('작업 전체를 취소하면 이력에 남고 다시 가져오기 전까지 자료 범위에서 빠진다', async () => {
  await saved([cardA(), bankA()])
  const { jobs } = await history()
  expect(await previewOf({ jobId: jobs[0].jobId })).toMatchObject({
    fileCount: 2,
    removed: { count: 23, spendingKrw: '1789100', outflowKrw: '2081500', unresolvedCount: 9 },
    remaining: { entryCount: 0 },
  })
  await cancelNow({ jobId: jobs[0].jobId })
  const after = await history()
  expect(after.jobs).toHaveLength(1)
  expect(after.jobs[0]).toMatchObject({ status: 'cancelled', result: jobs[0].result })
  expect(after.coverage.every((item) => item.periods.length === 0 && item.lastImportedAt === null)).toBe(true)
  expect((await previewOf({ jobId: jobs[0].jobId })).fileCount).toBe(0)
})

it('확인하는 사이 취소 영향이 달라지면 취소하지 않고 최신 영향을 돌려준다', async () => {
  await saved([cardA()])
  const target = { jobId: (await history()).jobs[0].jobId }
  const seen = await previewOf(target)
  expect(seen.removed.count).toBe(10)
  await saved([cardB()])
  const before = await digest()
  const result = await cancelImport({ target, generation: seen.generation, comparison: seen.comparison })
  expect(result).toMatchObject({ ok: true, status: 'needs_review', effect: { removed: { count: 5 } } })
  expect(await digest()).toEqual(before)
  if (!result.ok) return
  await expect(cancelImport({ target, generation: result.effect.generation, comparison: result.effect.comparison })).resolves.toMatchObject({
    ok: true,
    status: 'cancelled',
  })
})

it('저장 당시 결과를 읽을 수 없는 작업만 오류로 표시하고 저장 확인도 그렇게 알린다', async () => {
  await saved([cardA()])
  const broken = (await history()).jobs[0].jobId
  await saved([bankA()])
  await adminQuery(`update public.import_jobs set result = result || '{"resultVersion": 99}'::jsonb where owner_id = $1 and id = $2`, [user.userId, broken])
  const { jobs, coverage } = await history()
  expect(jobs.find((job) => job.jobId === broken)).toMatchObject({ error: 'unsupported_version', result: null, files: [{ saved: null }] })
  expect(jobs.find((job) => job.jobId !== broken)).toMatchObject({ error: null, result: { newEntries: 13 } })
  expect(coverage.every((item) => item.periods.length === 1)).toBe(true)
  await expect(findSavedImport(broken)).resolves.toEqual({ ok: true, status: 'unreadable' })
})

it('로그인 만료, 미승인, 다른 사용자는 저장·확인·취소할 수 없고 내용을 받지 못한다', async () => {
  await saved([cardA()])
  const page = await screen([bankA()])
  const target = { jobId: (await history()).jobs[0].jobId }
  const effect = await previewOf(target)
  const before = await digest()
  const cancel = { target, generation: effect.generation, comparison: effect.comparison }

  session.token = undefined
  await page.save()
  expect(page.box.state.save).toEqual({ status: 'failed', error: 'signed_out' })
  for (const reply of [findSavedImport(target.jobId), previewCancelImport(target), cancelImport(cancel)]) {
    await expect(reply).resolves.toEqual({ ok: false, error: 'signed_out' })
  }

  const pending = await createTestUser()
  session.token = pending.accessToken
  for (const reply of [saveToLedger(page.sent[0]), findSavedImport(target.jobId), previewCancelImport(target), cancelImport(cancel)]) {
    await expect(reply).resolves.toEqual({ ok: false, error: 'not_approved' })
  }

  const other = await createTestUser()
  await issueLedger(other.userId)
  session.token = other.accessToken
  await expect(saveToLedger(page.sent[0])).resolves.toMatchObject({ ok: false })
  await expect(findSavedImport(target.jobId)).resolves.toEqual({ ok: true, status: 'not_saved' })
  await expect(previewCancelImport(target)).resolves.toEqual({ ok: false, error: 'changed' })
  await expect(cancelImport(cancel)).resolves.toMatchObject({ ok: false })
  expect((await loadImportHistory(await openLedger(other.accessToken))).jobs).toEqual([])
  expect(await digest()).toEqual(before)
})
