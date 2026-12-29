// 데이터 초기화와 관리자 계정 삭제(10-A)를 실제 로그인 토큰과 서버 모듈로 검증한다. 가상 행만 쓴다.
// 건수·비교값·중간 실패의 세부 조건은 supabase/tests/ledger_reset_test.sql이 본다.
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import type { ResetScope } from '../../src/domain/ledger-reset'
import { checkAccess } from '../../src/server/auth/access'
import { listDefaultCategories } from '../../src/server/db/categories'
import { listEffectiveEntries, updateEntriesCategory, updateEntriesKind, updateEntryNote } from '../../src/server/db/entries'
import { cancelBatch, previewCancel, previewImport, saveImport } from '../../src/server/db/imports'
import { registerInstrument, renameInstrument } from '../../src/server/db/instruments'
import { type LedgerDb, openLedger } from '../../src/server/db/ledger'
import { forgetMerchantRule, readMerchantMemory } from '../../src/server/db/merchant-rules'
import { previewResets, readCompletedReset, resetLedger } from '../../src/server/db/reset'
import { loadImportHistory } from '../../src/server/import-setup'
import { adminQuery, createAnonClient, createTestUser, issueLedger, withUserTransaction } from '../support/local-stack'

vi.mock('server-only', () => ({}))

beforeAll(() => {
  process.env.NEXT_PUBLIC_SUPABASE_URL = process.env.MONEYFIT_TEST_API_URL
  process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY = process.env.MONEYFIT_TEST_PUBLISHABLE_KEY
})

const purchase = (merchant: string, amountKrw: string, day = '2026-12-06') => ({
  day, timeKey: '09:30', merchant, kind: 'purchase', status: 'confirmed', amountKrw,
  originalAmount: null, originalCurrency: null, bankOutflow: false, approvalNo: null,
})
const withdrawal = (merchant: string, amountKrw: string, day = '2026-12-07') => ({ ...purchase(merchant, amountKrw, day), timeKey: '09:30:00', kind: 'unresolved', bankOutflow: true })
type Row = ReturnType<typeof purchase>

const jobOf = (instrumentId: string, rows: Row[]) => ({
  jobId: randomUUID(),
  batches: [{ batchId: randomUUID(), instrumentId, rangeStart: '2026-12-01', rangeEnd: '2027-01-01', fullRange: true, parserVersion: 'fixture-1', rows: rows.map((row, i) => ({ ...row, rowNo: i + 1 })) }],
})

async function save(db: LedgerDb, job: ReturnType<typeof jobOf>) {
  const preview = await previewImport(db, job)
  expect((await saveImport(db, db.generation, job, preview.comparison)).status).toBe('saved')
  return { job, comparison: preview.comparison, batchId: job.batches[0].batchId }
}

const register = (db: LedgerDb, institution: 'hyundai_card' | 'hana_bank', generation = db.generation) =>
  registerInstrument(db, generation, { requestId: randomUUID(), institution, alias: '가상 수단' })

/** 기본 분류 규칙에 걸리지 않는 가상 거래처. 기억이나 직접 지정으로만 분류된다. */
const SHOP = '가온누리 가상상점'
const TRANSFER = '다솜 가상이체'

/** 카드 1건, 은행 1건을 저장하고 카테고리·이체 유형을 직접 정해 기억을 만든다. 메모도 남긴다. */
async function filled() {
  const user = await createTestUser()
  await issueLedger(user.userId)
  const db = await openLedger(user.accessToken)
  const [card, bank, categories] = [await register(db, 'hyundai_card'), await register(db, 'hana_bank'), await listDefaultCategories(db)]
  const cardFile = await save(db, jobOf(card, [purchase(SHOP, '9000')]))
  const bankFile = await save(db, jobOf(bank, [withdrawal(TRANSFER, '30000')]))
  const entries = await listEffectiveEntries(db)
  const id = (merchant: string) => entries.find((entry) => entry.merchant === merchant)!.entry_id
  const category = categories.find(({ code }) => code === 'food')!.id
  await updateEntriesCategory(db, db.generation, [id(SHOP)], category, true)
  await updateEntriesKind(db, db.generation, [id(TRANSFER)], 'own_transfer', true)
  await updateEntryNote(db, id(SHOP), '가상 메모')
  return { user, db, card, bank, cardFile, bankFile, category, shopId: id(SHOP), transferId: id(TRANSFER) }
}

/** 지금 보이는 내용을 확인한 초기화 요청. */
const requestOf = async (db: LedgerDb, scope: ResetScope) => {
  const { generation, comparison } = (await previewResets(db))[scope]
  return { scope, generation, comparison, confirmation: '초기화', requestId: randomUUID() }
}
const reset = async (db: LedgerDb, scope: ResetScope) => resetLedger(db, await requestOf(db, scope))

const TABLES = ['evidence', 'entries', 'batches', 'import_jobs', 'merchant_rules', 'instrument_periods', 'instruments', 'categories', 'ledgers'] as const
async function rowsOf(userId: string): Promise<Record<string, number>> {
  const { rows } = await adminQuery(`select ${TABLES.map((t) => `(select count(*)::int from public.${t} where owner_id = $1) as ${t}`).join(', ')}`, [userId])
  return rows[0]
}

describe('초기화 뒤 다시 시작하기', () => {
  it('거래 내역 초기화: 새로 로그인해 같은 파일을 가져오면 기억만 적용되고 개별 메모는 돌아오지 않는다', async () => {
    const { user, db, card, bank, category } = await filled()
    const other = await filled()
    const othersBefore = await rowsOf(other.user.userId)
    expect(await reset(db, 'entries')).toMatchObject({ status: 'reset', generation: 2, deleted: { entries: 2, files: 2, jobs: 2, classified: 2, notes: 1 }, kept: { instruments: 2 } })
    expect(await rowsOf(user.userId)).toMatchObject({ evidence: 0, entries: 0, batches: 0, import_jobs: 0, merchant_rules: 2, instruments: 2, categories: 51, ledgers: 1 })
    // 쓰던 세션도 그대로 살아 있다.
    expect((await checkAccess(user.accessToken)).status).toBe('approved')

    const again = await openLedger(await user.signInAgain())
    expect(again.generation).toBe(2)
    expect((await loadImportHistory(again)).jobs).toEqual([])
    await save(again, jobOf(card, [purchase(SHOP, '9000')]))
    await save(again, jobOf(bank, [withdrawal(TRANSFER, '30000')]))
    const entries = await listEffectiveEntries(again)
    expect(entries.find((entry) => entry.merchant === SHOP)).toMatchObject({ category_id: category, category_source: 'memory', note: null })
    expect(entries.find((entry) => entry.merchant === TRANSFER)).toMatchObject({ kind: 'own_transfer' })
    expect(await rowsOf(other.user.userId)).toEqual(othersBefore)
  })

  it('전체 초기화: 새로 로그인해 수단부터 등록하고 가져올 수 있고 이전 기억은 적용되지 않는다', async () => {
    const { user, db } = await filled()
    expect(await reset(db, 'all')).toMatchObject({ status: 'reset', generation: 2 })
    expect(await rowsOf(user.userId)).toEqual({ evidence: 0, entries: 0, batches: 0, import_jobs: 0, merchant_rules: 0, instrument_periods: 0, instruments: 0, categories: 51, ledgers: 1 })

    const again = await openLedger(await user.signInAgain())
    await save(again, jobOf(await register(again, 'hyundai_card'), [purchase(SHOP, '9000')]))
    await save(again, jobOf(await register(again, 'hana_bank'), [withdrawal(TRANSFER, '30000')]))
    const entries = await listEffectiveEntries(again)
    expect(entries.find((entry) => entry.merchant === SHOP)).toMatchObject({ category_id: null, note: null })
    expect(entries.find((entry) => entry.merchant === TRANSFER)).toMatchObject({ kind: 'unresolved' })
  })
})

describe('초기화 전 요청과 경쟁 요청', () => {
  it('초기화 전 화면의 저장, 재전송, 취소, 수정, 메모, 기억 변경, 수단 등록은 새 원장에 반영되지 않는다', async () => {
    const { user, db, card, cardFile, category, shopId, transferId } = await filled()
    const waiting = jobOf(card, [purchase('늦은 가상상점', '1000', '2026-12-20')])
    const waitingPreview = await previewImport(db, waiting)
    const cancelling = await previewCancel(db, { batchId: cardFile.batchId })
    const rule = (await readMerchantMemory(db)).rules[0]
    await reset(db, 'entries')
    const before = await rowsOf(user.userId)
    const late = [
      () => saveImport(db, 1, waiting, waitingPreview.comparison),
      () => saveImport(db, 1, cardFile.job, cardFile.comparison),
      () => cancelBatch(db, 1, cardFile.batchId, cancelling.comparison),
      () => updateEntriesCategory(db, 1, [shopId], category),
      () => updateEntriesKind(db, 1, [transferId], 'purchase'),
      () => forgetMerchantRule(db, 1, rule.id),
      () => register(db, 'hana_bank', 1),
    ]
    for (const send of late) await expect(send()).rejects.toMatchObject({ code: 'STALE_LEDGER' })
    await expect(updateEntryNote(db, shopId, '늦은 메모')).rejects.toMatchObject({ code: 'NOT_FOUND' })
    expect(await rowsOf(user.userId)).toEqual(before)
  })

  it('같은 초기화를 동시에 보내도 한 번만 지우고 세대는 한 번만 오른다', async () => {
    const { user, db } = await filled()
    const request = await requestOf(db, 'all')
    const results = await Promise.allSettled([resetLedger(db, request), resetLedger(db, request), resetLedger(db, request)])
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1)
    for (const result of results) if (result.status === 'rejected') expect(result.reason).toMatchObject({ code: 'STALE_LEDGER' })
    expect((await openLedger(user.accessToken)).generation).toBe(2)
  })

  it('저장과 초기화가 겹치면 저장이 거절되거나 초기화가 다시 확인을 받는다. 지운 자료와 새 자료가 섞이지 않는다', async () => {
    const { user, db, card } = await filled()
    const job = jobOf(card, [purchase('겹친 가상상점', '1000', '2026-12-20')])
    const { comparison } = await previewImport(db, job)
    const target = await requestOf(db, 'entries')
    const [saved, done] = await Promise.allSettled([
      saveImport(db, 1, job, comparison),
      resetLedger(db, target),
    ])
    const rows = await rowsOf(user.userId)
    if (saved.status === 'fulfilled') {
      expect(done).toMatchObject({ status: 'fulfilled', value: { status: 'needs_review', previews: { entries: { generation: 1 }, all: { generation: 1 } } } })
      expect(rows.entries).toBe(3)
    } else {
      expect(saved.reason).toMatchObject({ code: 'STALE_LEDGER' })
      expect(done).toMatchObject({ status: 'fulfilled', value: { status: 'reset' } })
      expect(rows.entries).toBe(0)
    }
  })
})

describe('끝난 초기화의 기록 (M1)', () => {
  it('요청 ID가 같은 본인의 마지막 초기화만 그 범위와 함께 끝난 것으로 확인된다', async () => {
    const [a, b] = [await filled(), await filled()]
    const lost = await requestOf(a.db, 'entries')
    expect(await readCompletedReset(a.db, lost.requestId)).toBeNull()
    // 다른 탭의 전체 초기화가 먼저 끝나면 세대가 오르고 자료가 비어도 내 요청이 끝난 것은 아니다.
    const other = await requestOf(a.db, 'all')
    await resetLedger(a.db, other)
    await expect(resetLedger(a.db, lost)).rejects.toMatchObject({ code: 'STALE_LEDGER' })
    expect(await readCompletedReset(a.db, lost.requestId)).toBeNull()
    expect(await readCompletedReset(a.db, other.requestId)).toBe('all')
    // 다른 계정에서는 같은 요청 ID를 알아도 확인되지 않는다.
    expect(await readCompletedReset(b.db, other.requestId)).toBeNull()
    await resetLedger(b.db, { ...(await requestOf(b.db, 'entries')), requestId: other.requestId })
    expect(await readCompletedReset(b.db, other.requestId)).toBe('entries')
    expect(await readCompletedReset(a.db, other.requestId)).toBe('all')
  })

  it('초기화가 먼저 끝나면 기다리던 메모 수정은 반영되지 않는다', async () => {
    const { user, db, shopId } = await filled()
    const request = await requestOf(db, 'entries')
    const [done, note] = await Promise.allSettled([resetLedger(db, request), updateEntryNote(db, shopId, '겹친 메모')])
    const rows = await rowsOf(user.userId)
    if (note.status === 'rejected') {
      expect(note.reason).toMatchObject({ code: 'NOT_FOUND' })
      expect(done).toMatchObject({ status: 'fulfilled', value: { status: 'reset' } })
      expect(rows.entries).toBe(0)
    } else {
      expect(done).toMatchObject({ status: 'fulfilled', value: { status: 'needs_review' } })
      expect(rows.entries).toBe(2)
    }
  })
})

describe('확인한 뒤 내용이 바뀐 자료 (B1)', () => {
  type Filled = Awaited<ReturnType<typeof filled>>
  const otherCategory = async ({ db, category }: Filled) => (await listDefaultCategories(db)).find(({ id }) => id !== category)!.id
  // 어느 변경도 행 수, 행 ID, 메모·분류 여부를 바꾸지 않는다.
  const changes: [string, ResetScope, (f: Filled) => Promise<unknown>][] = [
    ['메모 내용', 'entries', ({ db, shopId }) => updateEntryNote(db, shopId, '고쳐 쓴 메모')],
    ['직접 지정한 카테고리', 'entries', async (f) => updateEntriesCategory(f.db, 1, [f.shopId], await otherCategory(f))],
    ['직접 지정한 유형', 'entries', ({ db, transferId }) => updateEntriesKind(db, 1, [transferId], 'card_payment')],
    ['파일 취소', 'entries', async ({ db, cardFile }) => cancelBatch(db, 1, cardFile.batchId, (await previewCancel(db, { batchId: cardFile.batchId })).comparison)],
    [
      '같은 ID의 이체 유형 기억',
      'all',
      async ({ db, transferId }) => {
        await updateEntriesKind(db, 1, [transferId], 'card_payment', true)
        // 거래는 원래 유형으로 되돌려 기억만 달라지게 한다.
        await updateEntriesKind(db, 1, [transferId], 'own_transfer')
      },
    ],
    [
      '같은 ID의 거래처 분류 기억',
      'all',
      async (f) => {
        await updateEntriesCategory(f.db, 1, [f.shopId], await otherCategory(f), true)
        await updateEntriesCategory(f.db, 1, [f.shopId], f.category)
      },
    ],
    ['카드·계좌 이름', 'all', ({ db, card }) => renameInstrument(db, 1, card, '바꾼 가상 수단')],
    ['메모와 기억을 함께', 'all', async ({ db, shopId, transferId }) => {
      await updateEntryNote(db, shopId, '고쳐 쓴 메모')
      await updateEntriesKind(db, 1, [transferId], 'card_payment', true)
    }],
  ]

  it.each(changes)('%s이(가) 달라지면 지우지 않고 다시 확인받는다', async (_name, scope, change) => {
    const f = await filled()
    const request = await requestOf(f.db, scope)
    const ruleIds = async () => (await readMerchantMemory(f.db)).rules.map(({ id }) => id).sort()
    const [rows, rules] = [await rowsOf(f.user.userId), await ruleIds()]
    await change(f)
    // 두 범위의 최신 미리보기가 함께 온다.
    expect(await resetLedger(f.db, request)).toEqual({ status: 'needs_review', previews: await previewResets(f.db) })
    expect(await readCompletedReset(f.db, request.requestId)).toBeNull()
    expect(await rowsOf(f.user.userId)).toEqual(rows)
    expect(await ruleIds()).toEqual(rules)
    expect((await openLedger(f.user.accessToken)).generation).toBe(1)
    // 새로 확인한 내용으로는 지울 수 있다.
    expect((await reset(f.db, scope)).status).toBe('reset')
  })

  it('테이블 API의 메모 수정이 먼저 시작됐으면 끝나기를 기다렸다가 다시 확인받는다', async () => {
    const { user, db, transferId } = await filled()
    const request = await requestOf(db, 'entries')
    const result = await withUserTransaction(user.userId, async (query, waitForBlocked) => {
      expect((await query('update public.entries set note = $1 where id = $2', ['동시에 쓴 메모', transferId])).rowCount).toBe(1)
      const pending = resetLedger(db, request)
      expect(await waitForBlocked()).toBe(true)
      return { pending }
    })
    expect(await result.pending).toMatchObject({ status: 'needs_review' })
    expect((await listEffectiveEntries(db)).find((entry) => entry.entry_id === transferId)?.note).toBe('동시에 쓴 메모')
  })

  it('수정하는 동안 그 거래의 파일이 취소돼도 최신 메모를 확인 없이 지우지 않는다', async () => {
    const { user, db, shopId, cardFile } = await filled()
    const cancelling = await previewCancel(db, { batchId: cardFile.batchId })
    const { pending } = await withUserTransaction(user.userId, async (query, waitForBlocked) => {
      await query('update public.entries set note = $1 where id = $2', ['취소 직전 메모', shopId])
      const cancelled = cancelBatch(db, 1, cardFile.batchId, cancelling.comparison)
      // 취소가 메모 저장을 기다리지 않는 구현이면 취소가 끝난 뒤의 원장을 미리본다.
      await waitForBlocked()
      const resetting = resetLedger(db, await requestOf(db, 'entries'))
      await waitForBlocked(2)
      return { pending: Promise.all([cancelled, resetting]) }
    })
    const [, done] = await pending
    expect(done.status).toBe('needs_review')
    expect((await rowsOf(user.userId)).entries).toBe(2)
  })
})

it('API로 직접 불러도 비로그인, 미승인 사용자, 남의 자료, 표 삭제를 거절한다', async () => {
  const a = await filled()
  const before = await rowsOf(a.user.userId)
  const outsider = await createTestUser()
  const { comparison } = await requestOf(a.db, 'all')
  const args = { p_generation: 1, p_scope: 'all', p_confirmation: '초기화', p_comparison: comparison, p_request_id: randomUUID() }
  expect((await createAnonClient().rpc('reset_ledger', args)).error?.code).toBe('42501')
  expect((await createAnonClient().rpc('preview_reset')).error?.code).toBe('42501')
  expect((await outsider.client.rpc('reset_ledger', args)).error?.code).toBe('MF006')
  // 소유자를 받는 함수 모양은 없다.
  expect((await outsider.client.rpc('reset_ledger', { ...args, p_owner: a.user.userId })).error?.code).toBe('PGRST202')
  const b = await filled()
  // B가 A의 비교값을 보내면 B의 자료도 지워지지 않는다.
  expect((await b.user.client.rpc('reset_ledger', args)).data).toMatchObject({ status: 'needs_review' })
  for (const table of TABLES) {
    for (const client of [a.user.client, b.user.client, createAnonClient()]) {
      expect((await client.from(table).delete().eq('owner_id', a.user.userId)).error?.code, table).toBe('42501')
    }
  }
  expect(await rowsOf(a.user.userId)).toEqual(before)
  expect((await rowsOf(b.user.userId)).entries).toBe(2)
})

describe('관리자 계정 삭제(D1)', () => {
  const sql = (name: string) => readFileSync(new URL(`../../supabase/admin/${name}`, import.meta.url), 'utf8')
  const run = async (name: string, userId: string, email: string) =>
    (await adminQuery(sql(name).replaceAll('<USER_ID>', userId).replaceAll('<USER_EMAIL>', email))) as { rows: Record<string, unknown>[] }

  it('자리 표시를 바꾸지 않았거나 이메일이 다르거나 없는 계정이면 아무것도 지우지 않는다', async () => {
    const { user } = await filled()
    const before = await rowsOf(user.userId)
    await expect(adminQuery(sql('delete-account.sql'))).rejects.toMatchObject({ code: '22P02' })
    await expect(run('delete-account.sql', user.userId, 'other@example.com')).rejects.toMatchObject({ code: 'P0001' })
    await expect(run('delete-account.sql', randomUUID(), user.email)).rejects.toMatchObject({ code: 'P0001' })
    expect(await rowsOf(user.userId)).toEqual(before)
  })

  it('파일 취소 → 이력 조회 → 거래 내역 초기화 → 계정 삭제를 단계별로 구분하고 다른 사용자는 그대로다', async () => {
    const { user, db, card, cardFile } = await filled()
    const other = await filled()
    const othersBefore = await rowsOf(other.user.userId)

    // 1. 취소는 거래를 숨길 뿐 근거와 이력은 남는다.
    const preview = await previewCancel(db, { batchId: cardFile.batchId })
    await cancelBatch(db, 1, cardFile.batchId, preview.comparison)
    expect((await listEffectiveEntries(db)).map((entry) => entry.merchant)).toEqual([TRANSFER])
    expect(await rowsOf(user.userId)).toMatchObject({ evidence: 2, entries: 2, batches: 2 })
    // 2. 이력에서는 취소한 파일도 보인다.
    expect((await loadImportHistory(db)).jobs.map((job) => job.status).sort()).toEqual(['active', 'cancelled'])
    // 3. 초기화는 취소한 자료까지 실제로 지우고 계정은 남긴다.
    await reset(db, 'entries')
    expect(await rowsOf(user.userId)).toMatchObject({ evidence: 0, entries: 0, batches: 0, import_jobs: 0, merchant_rules: 2, ledgers: 1 })

    // 4. 자료가 다시 쌓인 계정도 한 번에 지운다.
    const again = await openLedger(await user.signInAgain())
    await save(again, jobOf(card, [purchase(SHOP, '9000')]))
    const check = await run('check-account.sql', user.userId, user.email)
    expect(check.rows[0]).toMatchObject({ target_exists: true, email: user.email, ledgers: 1, entries: 1, evidence: 1, files: 1, jobs: 1, rules: 2, instruments: 2, categories: 51 })
    await run('delete-account.sql', user.userId, user.email)
    const after = (await run('check-account.sql', user.userId, user.email)).rows[0]
    expect(after).toMatchObject({ target_exists: false, email: null, ledgers: 0, entries: 0, evidence: 0, files: 0, jobs: 0, rules: 0, periods: 0, instruments: 0, categories: 0, sessions: 0, refresh_tokens: 0, identities: 0 })
    // other_users와 other_entries는 DB 전체 건수라 함께 도는 시험 때문에 달라진다. 여기서는 다른 계정 하나를 그대로 비교한다.
    expect((await run('check-account.sql', other.user.userId, other.user.email)).rows[0]).toMatchObject({ target_exists: true, ledgers: 1, entries: othersBefore.entries })
    expect(await rowsOf(other.user.userId)).toEqual(othersBefore)

    // 삭제 전에 받은 토큰은 만료 전이라도 앱에 들어올 수 없고, API로 직접 불러도 자료나 원장을 만들지 못한다.
    expect(await checkAccess(user.accessToken)).toEqual({ status: 'unauthenticated' })
    expect((await user.client.from('entries').select('id')).data).toEqual([])
    await expect(register(again, 'hana_bank')).rejects.toMatchObject({ code: 'NO_LEDGER' })
    await expect(user.signInAgain()).rejects.toThrow()
    expect(await rowsOf(user.userId)).toEqual(Object.fromEntries(TABLES.map((table) => [table, 0])))
  })
})
