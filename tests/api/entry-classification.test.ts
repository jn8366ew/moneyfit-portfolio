// 거래 수정과 일괄 분류(7-A)를 사용자 토큰과 서버 모듈로 검증한다. 가상 행만 쓴다.
// 하나은행 출금은 모두 용도 미확인으로 들어오고 사용자가 유형을 지정한다(PRD 3·4·5장).
import { randomUUID } from 'node:crypto'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import { summarizeComparison } from '../../src/domain/import-comparison'
import { toHistoryView } from '../../src/domain/import-history'
import { listDefaultCategories } from '../../src/server/db/categories'
import {
  getSpendingTotals,
  listEffectiveEntries,
  updateEntriesCategory,
  updateEntriesKind,
  updateEntryNote,
} from '../../src/server/db/entries'
import { cancelBatch, listImportHistory, previewCancel, previewImport, saveImport } from '../../src/server/db/imports'
import { registerInstrument } from '../../src/server/db/instruments'
import { type LedgerDb, openLedger } from '../../src/server/db/ledger'
import { adminQuery, createTestUser, issueLedger } from '../support/local-stack'

vi.mock('server-only', () => ({}))

type Row = Record<string, unknown>

async function ledgerUser() {
  const user = await createTestUser()
  await issueLedger(user.userId)
  const db = await openLedger(user.accessToken)
  const card = await registerInstrument(db, db.generation, { requestId: randomUUID(), institution: 'hyundai_card', alias: '카드' })
  const bank = await registerInstrument(db, db.generation, { requestId: randomUUID(), institution: 'hana_bank', alias: '계좌' })
  return { user, db, card, bank }
}

const withdrawal = (day: number, merchant: string, amountKrw: string): Row => ({
  day: `2026-12-${String(day).padStart(2, '0')}`, timeKey: '09:30:00', merchant, kind: 'unresolved', status: 'confirmed',
  amountKrw, originalAmount: null, originalCurrency: null, bankOutflow: true, approvalNo: null,
})
const purchase = (day: number, merchant: string, amountKrw: string): Row => ({
  ...withdrawal(day, merchant, amountKrw), timeKey: '09:30', kind: 'purchase', bankOutflow: false,
})
/** 12월 1일부터 until일 전까지 조회한 파일 */
const batch = (instrumentId: string, rows: Row[], until = 31) => ({
  batchId: randomUUID(), instrumentId, rangeStart: '2026-12-01', rangeEnd: `2026-12-${until}`,
  fullRange: true, parserVersion: 'fixture-1', rows: rows.map((row, i) => ({ ...row, rowNo: i + 1 })),
})
const job = (...batches: ReturnType<typeof batch>[]) => ({ jobId: randomUUID(), batches })

async function save(db: LedgerDb, input: ReturnType<typeof job>) {
  const preview = await previewImport(db, input)
  const saved = await saveImport(db, db.generation, input, preview.comparison)
  expect(saved.status).toBe('saved')
  return { preview, saved }
}

async function cancel(db: LedgerDb, batchId: string) {
  const preview = await previewCancel(db, { batchId })
  expect((await cancelBatch(db, db.generation, batchId, preview.comparison)).status).toBe('cancelled')
}

/** 파일의 행 번호 순서대로 거래 ID */
async function entryIds(userId: string, batchId: string): Promise<string[]> {
  const { rows } = await adminQuery<{ entry_id: string }>(
    'select entry_id from public.evidence where owner_id = $1 and batch_id = $2 order by row_no',
    [userId, batchId],
  )
  return rows.map((row) => row.entry_id)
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

async function categoryId(db: LedgerDb, code: string): Promise<string> {
  const found = (await listDefaultCategories(db)).find((category) => category.code === code)
  if (!found) throw new Error(`카테고리가 없습니다: ${code}`)
  return found.id
}

async function totals(db: LedgerDb) {
  const { spend_krw, outflow_krw } = await getSpendingTotals(db)
  return [spend_krw, outflow_krw]
}

const read = async (db: LedgerDb, id: string) => (await listEffectiveEntries(db)).find((entry) => entry.entry_id === id)

beforeAll(() => {
  process.env.NEXT_PUBLIC_SUPABASE_URL = process.env.MONEYFIT_TEST_API_URL
  process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY = process.env.MONEYFIT_TEST_PUBLISHABLE_KEY
})

it('본인 원장의 대분류 12개와 기본 세부 카테고리 39개를 조회한다', async () => {
  const [a, b] = await Promise.all([ledgerUser(), ledgerUser()])
  const mine = await listDefaultCategories(a.db)
  const tops = mine.filter((category) => category.parent_id === null)
  const subs = mine.filter((category) => category.parent_id !== null)
  expect([tops.length, subs.length]).toEqual([12, 39])
  expect(subs.every((sub) => tops.some((top) => top.id === sub.parent_id))).toBe(true)
  const theirs = new Set((await listDefaultCategories(b.db)).map((category) => category.id))
  expect(mine.some((category) => theirs.has(category.id))).toBe(false)
})

describe('PRD 4장 가상 사례', () => {
  it('미확인 출금의 유형이 소비를 바꾸고 총출금 1,155,000원은 그대로다. 메모와 카테고리 해제는 두 합계를 바꾸지 않는다', async () => {
    const { user, db, card, bank } = await ledgerUser()
    const bankFile = batch(bank, [
      withdrawal(1, '월세', '500000'), withdrawal(2, '카페', '5000'), withdrawal(3, '카드대금', '420000'),
      withdrawal(4, '적금', '200000'), withdrawal(5, '이체', '30000'),
    ])
    await save(db, job(bankFile, batch(card, [purchase(6, '가전', '300000')])))
    const [rent, cafe, bill, savings, unknown] = await entryIds(user.userId, bankFile.batchId)
    expect(await totals(db)).toEqual(['305000', '1155000'])

    expect(await updateEntriesKind(db, db.generation, [rent, cafe], 'purchase')).toBe(2)
    await updateEntriesKind(db, db.generation, [bill], 'card_payment')
    await updateEntriesKind(db, db.generation, [savings], 'own_transfer')
    expect(await totals(db)).toEqual(['805000', '1155000'])

    for (const [kind, spending] of [
      ['purchase', '835000'], [null, '805000'], ['purchase', '835000'], ['own_transfer', '805000'], ['purchase', '835000'], ['card_payment', '805000'],
    ] as const) {
      expect(await updateEntriesKind(db, db.generation, [unknown], kind)).toBe(1)
      expect(await totals(db)).toEqual([spending, '1155000'])
    }

    // 해제한 뒤 메모를 지정해도 용도는 미확인으로 남고, 카테고리를 지정하면 소비가 된다.
    await updateEntriesKind(db, db.generation, [unknown], null)
    const before = await read(db, unknown)
    await updateEntryNote(db, unknown, '가상 메모')
    expect(await totals(db)).toEqual(['805000', '1155000'])
    const gifts = await categoryId(db, 'events.gifts')
    // 같은 요청이 겹쳐도 한 번만 더해진다.
    expect(await Promise.all([1, 2].map(() => updateEntriesCategory(db, db.generation, [unknown], gifts)))).toEqual([1, 1])
    expect(await totals(db)).toEqual(['835000', '1155000'])
    const classified = { ...before, kind: 'purchase', kind_cleared: false, category_id: gifts, category_source: 'user', kind_source: 'user', note: '가상 메모' }
    expect(await read(db, unknown)).toEqual(classified)
    await updateEntriesCategory(db, db.generation, [unknown], null)
    expect(await totals(db)).toEqual(['835000', '1155000'])
    expect(await read(db, unknown)).toEqual({ ...classified, category_id: null, category_source: null, category_cleared: true })
  })
})

describe('일괄 분류', () => {
  it('타인·취소한 거래·카드 결제·남의 카테고리가 섞이면 정상 거래도 바꾸지 않는다', async () => {
    const [a, b] = await Promise.all([ledgerUser(), ledgerUser()])
    const active = batch(a.bank, [withdrawal(1, 'a', '1000')])
    const cancelled = batch(a.bank, [withdrawal(2, 'b', '2000')])
    const cards = batch(a.card, [purchase(3, 'c', '3000')])
    const other = batch(b.bank, [withdrawal(1, 'a', '1000')])
    for (const file of [active, cancelled, cards]) await save(a.db, job(file))
    await save(b.db, job(other))
    await cancel(a.db, cancelled.batchId)
    const [[ok], [gone], [cardEntry], [theirs]] = await Promise.all([
      entryIds(a.user.userId, active.batchId), entryIds(a.user.userId, cancelled.batchId),
      entryIds(a.user.userId, cards.batchId), entryIds(b.user.userId, other.batchId),
    ])
    const [food, theirFood] = [await categoryId(a.db, 'food'), await categoryId(b.db, 'food')]
    const before = [await snapshot(a.user.userId), await snapshot(b.user.userId)]
    const { db } = a
    const generation = db.generation
    for (const bad of [theirs, gone, randomUUID()]) {
      await expect(updateEntriesCategory(db, generation, [ok, bad], food)).rejects.toMatchObject({ code: 'NOT_FOUND' })
      await expect(updateEntriesCategory(db, generation, [bad], food)).rejects.toMatchObject({ code: 'NOT_FOUND' })
      await expect(updateEntriesKind(db, generation, [ok, bad], 'purchase')).rejects.toMatchObject({ code: 'NOT_FOUND' })
    }
    await expect(updateEntriesKind(db, generation, [ok, cardEntry], 'own_transfer')).rejects.toMatchObject({ code: 'NOT_ALLOWED' })
    await expect(updateEntriesCategory(db, generation, [ok, cardEntry], theirFood)).rejects.toMatchObject({ code: 'INVALID_INPUT' })
    await expect(updateEntriesCategory(db, generation, [ok], randomUUID())).rejects.toMatchObject({ code: 'INVALID_INPUT' })
    await expect(updateEntriesCategory(db, generation + 1, [ok], food)).rejects.toMatchObject({ code: 'STALE_LEDGER' })
    await expect(updateEntriesKind(db, generation + 1, [ok], 'purchase')).rejects.toMatchObject({ code: 'STALE_LEDGER' })
    expect([await snapshot(a.user.userId), await snapshot(b.user.userId)]).toEqual(before)
  })
})

describe('가져오기와 사용자 수정', () => {
  it.each([['유형과 카테고리를 각각 지정한', true], ['카테고리만 지정해 소비가 된', false]])('같은 행 두 건 중 %s 두 번째의 수정이 재업로드·재정렬·기간 겹침·일부 취소·전체 취소 뒤 되찾기에서 같은 거래에 남는다', async (_, withKind) => {
    const { user, db, bank } = await ledgerUser()
    const [twin, other] = [withdrawal(8, 'market', '4500'), withdrawal(9, 'other', '1000')]
    const first = batch(bank, [twin, twin, other])
    await save(db, job(first))
    const ids = await entryIds(user.userId, first.batchId)
    const second = ids[1]
    const snack = await categoryId(db, 'food.snack')
    if (withKind) await updateEntriesKind(db, db.generation, [second], 'purchase')
    await updateEntriesCategory(db, db.generation, [second], snack)
    await updateEntryNote(db, second, '두 번째')

    const check = async () => {
      const entries = await listEffectiveEntries(db)
      expect(entries.map((entry) => entry.entry_id).sort()).toEqual([...ids].sort())
      expect(entries.find((entry) => entry.entry_id === second)).toMatchObject({
        kind: 'purchase', category_id: snack, category_source: 'user', note: '두 번째', amount_krw: '4500', day: '2026-12-08',
      })
      expect(entries.filter((entry) => entry.kind === 'purchase')).toHaveLength(1)
      expect(await totals(db)).toEqual(['4500', '10000'])
    }
    await check()

    const same = batch(bank, [twin, twin, other])
    const reordered = batch(bank, [other, twin, twin])
    const overlapping = batch(bank, [twin, twin, other], 20)
    for (const file of [same, reordered, overlapping]) {
      await save(db, job(file))
      await check()
    }
    expect(await entryIds(user.userId, reordered.batchId)).toEqual([ids[2], ids[0], ids[1]])

    await cancel(db, first.batchId)
    await check()
    for (const file of [same, reordered, overlapping]) await cancel(db, file.batchId)
    expect(await listEffectiveEntries(db)).toEqual([])
    const { saved } = await save(db, job(batch(bank, [twin, twin, other])))
    expect(saved).toMatchObject({ total: { newEntries: 0, reusedEntries: 3 } })
    await check()
  })

  it.each<[string, (db: LedgerDb, id: string) => Promise<number>]>([
    ['유형을 소비로 바꿔', (db, id) => updateEntriesKind(db, db.generation, [id], 'purchase')],
    ['용도 미확인 출금에 카테고리를 지정해', async (db, id) => updateEntriesCategory(db, db.generation, [id], await categoryId(db, 'food'))],
  ])('미리보기 뒤 메모와 소비의 카테고리를 바꿔도 그대로 저장하고, %s 반영 금액이 달라지면 재확인을 요구한다', async (_, confirm) => {
    const { user, db, bank } = await ledgerUser()
    const rows = [withdrawal(8, 'market', '4500')]
    const first = batch(bank, rows)
    await save(db, job(first))
    const [entry] = await entryIds(user.userId, first.batchId)
    await updateEntriesKind(db, db.generation, [entry], 'purchase')

    const unrelated = job(batch(bank, rows, 20))
    const preview = await previewImport(db, unrelated)
    await updateEntryNote(db, entry, '무관한 메모')
    await updateEntriesCategory(db, db.generation, [entry], await categoryId(db, 'food'))
    expect((await saveImport(db, db.generation, unrelated, preview.comparison)).status).toBe('saved')

    await updateEntriesKind(db, db.generation, [entry], null)
    const affected = job(batch(bank, [...rows, withdrawal(9, 'new', '1000')], 21))
    const stale = await previewImport(db, affected)
    await confirm(db, entry)
    const before = await snapshot(user.userId)
    const review = await saveImport(db, db.generation, affected, stale.comparison)
    expect(review.status).toBe('needs_review')
    expect(await snapshot(user.userId)).toBe(before)
    if (review.status !== 'needs_review') return
    expect((await saveImport(db, db.generation, affected, review.comparison)).status).toBe('saved')
    expect(await totals(db)).toEqual(['4500', '5500'])
  })

  describe('취소한 출금을 되찾은 저장의 소비 표시', () => {
    type Kind = 'own_transfer' | 'card_payment' | 'purchase' | null

    /** 출금을 저장해 유형을 정하고 취소한 뒤, 새 거래 added건과 함께 다시 저장한다. */
    async function restore(kinds: Kind[], added = 0) {
      const { user, db, bank } = await ledgerUser()
      const rows = kinds.map((_, i) => withdrawal(i + 1, `가상 출금 ${i + 1}`, '200000'))
      const first = batch(bank, rows)
      await save(db, job(first))
      const ids = await entryIds(user.userId, first.batchId)
      for (const [i, kind] of kinds.entries()) await updateEntriesKind(db, db.generation, [ids[i]], kind)
      await cancel(db, first.batchId)
      const extra = Array.from({ length: added }, (_, i) => withdrawal(20 + i, `새 출금 ${i + 1}`, '1000'))
      const input = job(batch(bank, [...rows, ...extra]))
      const { preview, saved } = await save(db, input)
      return { user, db, bank, rows, ids, input, preview, saved }
    }
    const shownInHistory = async (db: LedgerDb, jobId: string) =>
      toHistoryView(await listImportHistory(db), []).jobs.find((item) => item.jobId === jobId)
    const unresolvedCount = (saved: object) => (saved as { total: { unresolvedEntries?: number } }).total.unresolvedEntries

    it.each<[string, Kind[], number, number, string | null]>([
      ['본인 이체', ['own_transfer'], 0, 0, '0'],
      ['카드대금', ['card_payment'], 0, 0, '0'],
      ['용도 미확인', [null], 0, 1, null],
      ['본인 이체와 용도 미확인', ['own_transfer', null], 0, 1, '0'],
      ['소비와 용도 미확인', ['purchase', null], 0, 1, '200000'],
      ['본인 이체와 새 출금', ['own_transfer'], 1, 1, '0'],
      ['용도 미확인과 새 출금', [null], 1, 2, null],
    ])('%s: 저장 화면과 이력의 소비 증감이 같다', async (_, kinds, added, unresolved, spending) => {
      const { db, input, preview, saved } = await restore(kinds, added)
      expect(summarizeComparison(preview).spendingDeltaKrw).toBe(spending)
      expect((await shownInHistory(db, input.jobId))?.result?.spendingKrw).toBe(spending)
      expect(unresolvedCount(saved)).toBe(unresolved)
    })

    it('새로 반영한 거래가 없으면 기존 용도 미확인 거래를 세지 않고 0원이다', async () => {
      const { db, bank, rows } = await restore([null])
      const again = job(batch(bank, rows))
      const { preview, saved } = await save(db, again)
      expect(saved).toMatchObject({ total: { newEntries: 0, reusedEntries: 0, existingRows: 1, unresolvedEntries: 0 } })
      expect(summarizeComparison(preview).spendingDeltaKrw).toBe('0')
      expect((await shownInHistory(db, again.jobId))?.result?.spendingKrw).toBe('0')
    })

    it.each<[string, (db: LedgerDb, ids: string[]) => Promise<number>, string]>([
      ['유형을 바꾸거나', (db, ids) => updateEntriesKind(db, db.generation, ids, 'own_transfer'), 'own_transfer'],
      ['카테고리를 지정해 소비가 되거나', async (db, ids) => updateEntriesCategory(db, db.generation, ids, await categoryId(db, 'food')), 'purchase'],
    ])('저장한 뒤 %s 같은 작업을 다시 보내도 저장 당시 결과와 표시가 그대로다', async (_, edit, kind) => {
      const { user, db, ids, input, preview, saved } = await restore([null])
      expect(unresolvedCount(saved)).toBe(1)
      await edit(db, ids)
      expect((await read(db, ids[0]))?.kind).toBe(kind)
      const before = await snapshot(user.userId)
      expect(await saveImport(db, db.generation, input, preview.comparison)).toEqual({ ...saved, status: 'already_saved' })
      expect(await snapshot(user.userId)).toBe(before)
      expect((await shownInHistory(db, input.jobId))?.result?.spendingKrw).toBeNull()
    })

    it('건수가 없는 과거 결과는 기존 표시를 유지하고, 건수가 손상되면 그 작업만 오류다', async () => {
      const { user, db, bank, input, preview } = await restore(['own_transfer'])
      const other = job(batch(bank, [withdrawal(25, '다른 출금', '1000')]))
      await save(db, other)
      const setResult = (expression: string) =>
        adminQuery(`update public.import_jobs set result = ${expression} where owner_id = $1 and id = $2`, [user.userId, input.jobId])

      await setResult(`result #- '{total,unresolvedEntries}'`)
      const legacy = await saveImport(db, db.generation, input, preview.comparison)
      expect(legacy.status).toBe('already_saved')
      expect(unresolvedCount(legacy)).toBeUndefined()
      expect(await shownInHistory(db, input.jobId)).toMatchObject({ error: null, result: { reusedEntries: 1, spendingKrw: null, outflowKrw: '200000' } })

      // 반영한 거래(1건)보다 많은 건수는 있을 수 없다.
      for (const bad of ['"1"', '2']) {
        await setResult(`jsonb_set(result, '{total,unresolvedEntries}', '${bad}')`)
        expect(await shownInHistory(db, input.jobId)).toMatchObject({ error: 'invalid_result', result: null })
        expect(await saveImport(db, db.generation, input, preview.comparison)).toEqual({
          jobId: input.jobId, status: 'already_saved', resultError: 'invalid_result',
        })
      }
      expect(await shownInHistory(db, other.jobId)).toMatchObject({ error: null, result: { newEntries: 1, spendingKrw: null } })
    })
  })
})
