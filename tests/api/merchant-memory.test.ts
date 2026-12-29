// 자동 분류와 거래처 기억(9번)을 사용자 토큰과 서버 모듈로 검증한다. 가상 행만 쓴다.
// 권한·위조·무변경의 세부 조건은 supabase/tests/merchant_memory_test.sql이 본다.
import { randomUUID } from 'node:crypto'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import { classifier, merchantKey } from '../../src/domain/classification'
import { summarizeComparison } from '../../src/domain/import-comparison'
import { toHistoryView } from '../../src/domain/import-history'
import { listDefaultCategories } from '../../src/server/db/categories'
import { listEffectiveEntries, updateEntriesCategory, updateEntriesKind, updateEntryNote } from '../../src/server/db/entries'
import { cancelBatch, listImportHistory, previewCancel, previewImport, saveImport } from '../../src/server/db/imports'
import { registerInstrument } from '../../src/server/db/instruments'
import { type LedgerDb, openLedger } from '../../src/server/db/ledger'
import { forgetMerchantRule, readMerchantMemory } from '../../src/server/db/merchant-rules'
import { loadEntryList } from '../../src/server/entry-list'
import { applyMerchantMatches, prepareMerchantMatches } from '../../src/server/db/merchant-matches'
import { loadMonthlyAnalysis } from '../../src/server/monthly-analysis'
import { adminQuery, createTestUser, issueLedger } from '../support/local-stack'

vi.mock('server-only', () => ({}))

beforeAll(() => {
  process.env.NEXT_PUBLIC_SUPABASE_URL = process.env.MONEYFIT_TEST_API_URL
  process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY = process.env.MONEYFIT_TEST_PUBLISHABLE_KEY
})

async function ledgerUser() {
  const user = await createTestUser()
  await issueLedger(user.userId)
  const db = await openLedger(user.accessToken)
  const card = await registerInstrument(db, db.generation, { requestId: randomUUID(), institution: 'hyundai_card', alias: '현대카드' })
  const bank = await registerInstrument(db, db.generation, { requestId: randomUUID(), institution: 'hana_bank', alias: '하나은행 계좌' })
  const categories = await listDefaultCategories(db)
  const code = (value: string) => {
    const found = categories.find((category) => category.code === value)
    if (!found) throw new Error(`카테고리가 없습니다: ${value}`)
    return found.id
  }
  return { user, db, card, bank, code }
}

const withdrawal = (day: string, merchant: string, amountKrw: string) => ({
  day, timeKey: '09:30:00', merchant, kind: 'unresolved', status: 'confirmed', amountKrw,
  originalAmount: null, originalCurrency: null, bankOutflow: true, approvalNo: null,
})
const purchase = (day: string, merchant: string, amountKrw: string) => ({ ...withdrawal(day, merchant, amountKrw), timeKey: '09:30', kind: 'purchase', bankOutflow: false })
type Row = ReturnType<typeof withdrawal>

/** month의 파일 하나만 든 작업 */
const jobOf = (instrumentId: string, rows: Row[], month: '11' | '12' = '12') => ({
  jobId: randomUUID(),
  batches: [{
    batchId: randomUUID(), instrumentId, rangeStart: `2026-${month}-01`, rangeEnd: month === '11' ? '2026-12-01' : '2027-01-01',
    fullRange: true, parserVersion: 'fixture-1', rows: rows.map((row, i) => ({ ...row, rowNo: i + 1 })),
  }],
})
type Job = ReturnType<typeof jobOf>

async function save(db: LedgerDb, input: Job) {
  const preview = await previewImport(db, input)
  const saved = await saveImport(db, db.generation, input, preview.comparison)
  if (saved.status !== 'saved') throw new Error(`저장되지 않았습니다: ${saved.status}`)
  return { preview, saved, batchId: input.batches[0].batchId }
}

async function cancel(db: LedgerDb, batchId: string) {
  const preview = await previewCancel(db, { batchId })
  expect((await cancelBatch(db, db.generation, batchId, preview.comparison)).status).toBe('cancelled')
  return preview
}

const find = async (db: LedgerDb, merchant: string, month = '12') =>
  (await listEffectiveEntries(db)).filter((entry) => entry.merchant === merchant && entry.day.startsWith(`2026-${month}`))
const values = (entries: Awaited<ReturnType<typeof find>>) => entries.map((entry) => [entry.kind, entry.kind_source, entry.category_id, entry.category_source])
const december = (db: LedgerDb) => loadMonthlyAnalysis(db, '2026-12', '2027-02-15')

it('같은 상호의 은행·카드 소비를 분류하고 카드대금과 가승인을 소비에서 제외한다', async () => {
  const { db, bank, card, code } = await ledgerUser()
  await save(db, jobOf(card, [purchase('2026-12-01', '이마트', '8000')]))
  const job = jobOf(bank, [
    withdrawal('2026-12-02', '파리바게트', '3000'), withdrawal('2026-12-03', '이마트', '7000'),
    withdrawal('2026-12-04', '현대카드 이용대금', '8000'), withdrawal('2026-12-05', '카카오T택시_가승인', '1000'),
  ])
  const { preview, saved, batchId } = await save(db, job)
  expect(saved.total).toMatchObject({ spendingDeltaKrw: '10000', outflowDeltaKrw: '19000', unresolvedEntries: 1 })
  expect(values(await find(db, '파리바게트'))).toEqual([['purchase', 'rule', code('food.bakery'), 'rule']])
  expect(values(await find(db, '이마트'))).toEqual([
    ['purchase', 'rule', code('food.grocery'), 'rule'], ['purchase', null, code('food.grocery'), 'rule'],
  ])
  expect(values(await find(db, '현대카드 이용대금'))).toEqual([['card_payment', 'rule', null, null]])
  expect((await december(db)).spending.total.amountKrw).toBe('18000')
  expect((await saveImport(db, db.generation, job, preview.comparison)).status).toBe('already_saved')
  await updateEntriesKind(db, db.generation, [(await find(db, '이마트'))[0].entry_id], null)
  await cancel(db, batchId)
  await save(db, jobOf(bank, job.batches[0].rows))
  expect(values(await find(db, '이마트'))[0][0]).toBe('unresolved')
  expect(values(await find(db, '파리바게트'))[0][1]).toBe('rule')
  expect((await prepareMerchantMatches(db)).rows).toHaveLength(0)
})

it('기존 원장은 확인 후 한 번만 적용하고 직접 수정·해제와 과거 이력을 보존한다', async () => {
  const { db, bank, user } = await ledgerUser()
  const names = ['이마트', '파리바게트', '가상마트', '가상식당', '스타벅스', '현대카드 대금', '현대카드']
  await save(db, jobOf(bank, names.map((name, i) => withdrawal('2026-12-01', name, String(1000 + i)))))
  // 이전 버전처럼 카테고리만 있는 가상 은행 출금으로 되돌린다.
  await adminQuery('update public.entries set auto_kind = null where owner_id = $1', [user.userId])
  const id = async (name: string) => (await find(db, name))[0].entry_id
  await updateEntriesKind(db, db.generation, [await id('가상마트')], null)
  await updateEntriesCategory(db, db.generation, [await id('가상식당')], null)
  const history = await listImportHistory(db)
  const first = await prepareMerchantMatches(db)
  expect(first.rows).toHaveLength(5)
  expect(first.spendingKrw).toBe('3005')
  expect((await find(db, '이마트'))[0].kind).toBe('unresolved')
  await updateEntriesKind(db, db.generation, [await id('스타벅스')], 'own_transfer')
  const args = { p_generation: db.generation, p_digest: first.rulesDigest, p_rows: first.rows }
  expect((await db.client.rpc('apply_merchant_matches', args)).error?.code).toBe('MF003')
  const other = await ledgerUser()
  expect((await other.db.client.rpc('apply_merchant_matches', args)).error?.code).toBe('MF003')
  expect((await find(db, '이마트'))[0].kind).toBe('unresolved')
  await expect(applyMerchantMatches(db, first.comparison)).rejects.toMatchObject({ code: 'STALE_LEDGER' })
  const preview = await prepareMerchantMatches(db)
  expect(preview.spendingKrw).toBe('2001')
  expect(await applyMerchantMatches(db, preview.comparison)).toBe(4)
  await expect(applyMerchantMatches(db, preview.comparison)).rejects.toMatchObject({ code: 'STALE_LEDGER' })
  expect((await prepareMerchantMatches(db)).rows).toHaveLength(0)
  expect((await december(db)).spending.total.amountKrw).toBe('2001')
  expect((await december(db)).outflow.total.amountKrw).toBe('7021')
  expect((await find(db, '스타벅스'))[0].kind).toBe('own_transfer')
  expect(await listImportHistory(db)).toEqual(history)
})

const NEW_ROWS = [
  ['DB손 자동이체', '1000', 'purchase', 'finance.insurance'], ['중고거래_네이버', '2000', 'purchase', 'shopping'],
  ['하나머니 결제', '4000', 'purchase', null], ['하나머니 결제', '4000', 'purchase', null], ['현대카드', '8000', 'card_payment', null],
  ['중고거래', '16000', 'unresolved', 'shopping'], ['하나머니 충전', '32000', 'unresolved', null], ['삼성생명 대출', '64000', 'unresolved', null],
] as const

it.each(['신규 가져오기', '기존 원장'])('보험·중고거래·간편결제·카드대금을 %s에 같게 적용한다', async (path) => {
  const { db, bank, card, code } = await ledgerUser()
  const old = path === '기존 원장'
  await save(db, jobOf(card, [purchase('2026-12-01', '가상식당', '500')]))
  const input = jobOf(bank, NEW_ROWS.map(([name, amount]) => withdrawal('2026-12-02', name, amount)))
  if (old) {
    // 자동 제안이 없던 때 저장한 원장. 표를 직접 고치면 사용자의 해제로 기록되므로 제안 없이 저장한다.
    const preview = await db.client.rpc('preview_import', { p_job: input })
    expect(preview.error).toBeNull()
    const saved = await db.client.rpc('save_import', { p_generation: db.generation, p_job: input, p_comparison: preview.data.comparison })
    expect(saved.data?.status).toBe('saved')
    expect((await december(db)).spending.total.amountKrw).toBe('500')
  } else {
    // 미리보기와 저장 결과가 같고, 카드대금은 소비에 더하지 않는다.
    const { preview, saved } = await save(db, input)
    expect(preview.totals).toMatchObject({ before: { spendingKrw: '0' }, after: { spendingKrw: '11000' } })
    expect(saved.total).toMatchObject({ spendingDeltaKrw: '11000', outflowDeltaKrw: '131000', newEntries: 8, unresolvedEntries: 3 })
  }
  const history = await listImportHistory(db)
  if (old) {
    const matches = await prepareMerchantMatches(db)
    expect(matches.spendingKrw).toBe('11000')
    expect(matches.rows).toHaveLength(5)
    expect(await applyMerchantMatches(db, matches.comparison)).toBe(5)
  }
  // 유형을 정하지 못한 기존 출금은 건드리지 않는다. 중고거래 단독의 쇼핑 제안은 새로 가져올 때만 붙는다.
  for (const [name, , kind, category] of NEW_ROWS) {
    for (const entry of await find(db, name)) {
      expect([name, entry.kind, entry.kind_source, entry.category_id]).toEqual([name, kind, kind === 'unresolved' ? null : 'rule', category && !(old && kind === 'unresolved') ? code(category) : null])
    }
  }
  const month = await december(db)
  expect([month.spending.total.amountKrw, month.outflow.total.amountKrw]).toEqual(['11500', '131000'])
  expect((await prepareMerchantMatches(db)).rows).toHaveLength(0)
  expect(await listImportHistory(db)).toEqual(history)
  // 같은 내역을 다시 가져와도 반복 거래 두 건과 합계가 그대로다.
  const again = await save(db, { jobId: randomUUID(), batches: [{ ...input.batches[0], batchId: randomUUID() }] })
  expect(again.saved.total).toMatchObject({ newEntries: 0, spendingDeltaKrw: '0', outflowDeltaKrw: '0' })
  expect(await find(db, '하나머니 결제')).toHaveLength(2)
})

it('새 규칙보다 개인 기억과 직접 해제를 먼저 적용한다', async () => {
  const { db, bank, code } = await ledgerUser()
  const names = ['현대카드', '하나머니 결제', 'DB손', '중고거래 결제']
  await save(db, jobOf(bank, names.map((name, i) => withdrawal('2026-11-01', name, String(1000 + i))), '11'))
  const id = async (name: string) => (await find(db, name, '11'))[0].entry_id
  await updateEntriesKind(db, db.generation, [await id('현대카드')], 'own_transfer', true)
  await updateEntriesCategory(db, db.generation, [await id('하나머니 결제')], code('food'), true)
  await updateEntriesKind(db, db.generation, [await id('DB손')], null)
  await updateEntriesCategory(db, db.generation, [await id('중고거래 결제')], null)
  expect((await prepareMerchantMatches(db)).rows).toHaveLength(0)
  await save(db, jobOf(bank, names.map((name, i) => withdrawal('2026-12-01', name, String(1000 + i)))))
  expect(values(await find(db, '현대카드'))).toEqual([['own_transfer', 'memory', null, null]])
  expect(values(await find(db, '하나머니 결제'))).toEqual([['purchase', 'rule', code('food'), 'memory']])
  expect((await find(db, 'DB손', '11'))[0].kind).toBe('unresolved')
  expect((await find(db, '중고거래 결제', '11'))[0].category_id).toBeNull()
})

it('TypeScript가 정한 유형을 DB가 모두 허용하고 근거 없는 유형은 거절한다', async () => {
  const pays = ['네이버페이', 'naverpay', '카카오페이', 'kakaopay', '토스페이', 'tosspay', '페이코', 'payco', '삼성페이', 'samsungpay', '애플페이', 'applepay',
    '구글페이', 'googlepay', '제로페이', 'zeropay', '쿠팡페이', 'coupangpay', 'ssg페이', 'ssgpay', '엘페이', 'l페이', 'lpay', '스마일페이', 'smilepay', '하나머니']
  const allowed = [
    ...[...pays, '토스', 'TOSS'].flatMap(pay => [`${pay} 결제`, `(주)${pay}_간편결제`]), ...pays.map(pay => `중고거래_${pay}`),
    '중고거래 (네이버)', '중고 거래 구매', '중고거래-카카오페이 결제', '[중고거래] 간편결제', '중고거래_토스 결제', '중고거래 TOSS 구매',
    'ＤＢ손보', 'DB손해보험료', '디비손해보험(주) 자동이체', 'DB손 1234', '삼성생명 납부', '삼성생명보험(주) 정기_펌뱅킹이체', '삼성생명보험 자동이체출금_펌뱅킹',
    '01국민건강', '우정사업본부 보험료 자동이체', 'KT 통신요금 자동이체', '하나머니 결제 - 이마트', '체크카드 가상식당', '이마트',
    '현대카드', '㈜현대카드', '현대카드 이용대금', '카드대금 자동이체',
  ]
  const refused = ['', '하나머니', '하나머니 충전', '하나머니 송금', '하나머니 결제취소', '하나머니 결제대금', '하나머니 결제대행', '하나머니 결제 - 가상마을',
    '네이버페이 결제대행 - 가상식당', '결제대행 가상식당',
    '중고거래', '중고거래_토스', '중고거래_네이버 취소', '중고거래_네이버페이 수수료', '중고거래 정산', '중고거래_가상', 'DB손 대출', '삼성생명 이체', '삼성생명보험 보험료인출_펌뱅킹',
    '현대카드론', '현대카드 결제', '현대카드 해지', '현대카드 - 가상식당', '삼성카드', '신한카드']
  const { db } = await ledgerUser()
  const judge = classifier([], await listDefaultCategories(db))
  const judged = [...allowed, ...refused].map(merchant => ({ merchant, ...judge({ merchant, kind: 'unresolved', bankOutflow: true, instrumentId: 'bank' }) }))
  expect(judged.filter(row => row.kind === null).map(row => row.merchant)).toEqual(refused)
  const { rows } = await adminQuery<{ ok: boolean }>(
    `select private.rule_kind_allowed(private.merchant_key(x.merchant), x.kind::public.entry_kind, x.category) as ok
     from rows from (jsonb_to_recordset($1::jsonb) as (merchant text, kind text, category uuid)) with ordinality x(merchant, kind, category, n) order by n`,
    [JSON.stringify(judged.filter(row => row.kind).map(row => ({ merchant: row.merchant, kind: row.kind, category: row.category?.id ?? null })))])
  expect(rows.map((row, i) => [allowed[i], row.ok])).toEqual(allowed.map(name => [name, true]))
})

it('거래처 키가 화면·서버의 TypeScript와 DB에서 같다', async () => {
  const spaces = [0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x20, 0x85, 0xa0, 0x1680, 0x2000, 0x200a, 0x2028, 0x2029, 0x202f, 0x205f, 0x3000, 0xfeff].map((point) => String.fromCodePoint(point))
  const names = [
    ...spaces.map((space) => `${space}가상${space}${space} Cafe${space}`), '카페'.normalize('NFD'), 'CAFÉ', 'Cafe\u0301', 'İstanbul ΑΒΓ', 'ＡＢＣ 상점',
    '', '  ', '\u3000', '네이버페이', 'NAVER PAY', '(주)카카오페이', '㈜ 토스', '주식회사 쿠팡페이', 'SSG 페이', '토스증권', '카카오페이 가상상점', '(주)', '가상약국 2호점', "O'Brien\\%_", '\u200b상점',
  ]
  const { rows } = await adminQuery<{ key: string | null }>('select private.merchant_key(n) as key from unnest($1::text[]) with ordinality as t(n, i) order by i', [names])
  expect(rows.map(({ key }) => key)).toEqual(names.map(merchantKey))
})

describe('PRD 4장 가상 사례', () => {
  const BANK_ROWS = [
    withdrawal('2026-12-01', '월세', '500000'), withdrawal('2026-12-02', '체크카드 카페', '5000'), withdrawal('2026-12-03', '카드대금', '420000'),
    withdrawal('2026-12-04', '적금', '200000'), withdrawal('2026-12-05', '가상 이체', '30000'),
  ]
  const CARD_ROWS = [purchase('2026-12-06', '가전', '300000')]

  /** 11월 거래로 식비를 기억시킨 뒤 12월 파일을 가져온다. */
  async function scene(rememberKind: boolean) {
    const ledger = await ledgerUser()
    const { db, bank, card, code } = ledger
    await save(db, jobOf(bank, [withdrawal('2026-11-05', '가상 이체', '1000')], '11'))
    const [past] = await find(db, '가상 이체', '11')
    if (rememberKind) await updateEntriesKind(db, db.generation, [past.entry_id], 'purchase', true)
    await updateEntriesCategory(db, db.generation, [past.entry_id], code('food'), true)
    await save(db, jobOf(card, CARD_ROWS))
    const input = jobOf(bank, BANK_ROWS)
    const result = await save(db, input)
    const kinds = { 월세: 'purchase', '체크카드 카페': 'purchase', 카드대금: 'card_payment', 적금: 'own_transfer' } as const
    for (const [merchant, kind] of Object.entries(kinds)) await updateEntriesKind(db, db.generation, [(await find(db, merchant))[0].entry_id], kind)
    return { ...ledger, input, ...result }
  }
  const figures = async (db: LedgerDb) => {
    const { spending, outflow, review } = await december(db)
    const food = spending.categories.find((item) => item.code === 'food')
    const unresolved = review.count
    return { spending: spending.total.amountKrw, outflow: outflow.total.amountKrw, food: food ? [food.amountKrw, food.lines.map((line) => line.entry.merchant)] : null, unresolved }
  }

  it('자동 식비만으로는 소비 805,000원과 용도 미확인을 유지하고, 같은 식비를 직접 지정하면 835,000원이다', async () => {
    const { db, code, preview, saved } = await scene(false)
    expect(saved).toMatchObject({ total: { spendingDeltaKrw: '5000', outflowDeltaKrw: '1155000', unresolvedEntries: 3 } })
    expect(summarizeComparison(preview).outflowDeltaKrw).toBe('1155000')
    expect(values(await find(db, '가상 이체'))).toEqual([['unresolved', null, code('food'), 'memory']])
    // 카페는 자동 분류된다. 월세와 가전은 미분류이고 이체는 용도 미확인이다.
    expect(await figures(db)).toEqual({ spending: '805000', outflow: '1155000', food: ['5000', ['체크카드 카페']], unresolved: 3 })

    await updateEntriesCategory(db, db.generation, [(await find(db, '가상 이체'))[0].entry_id], code('food'))
    expect(values(await find(db, '가상 이체'))).toEqual([['purchase', 'user', code('food'), 'user']])
    expect(await figures(db)).toEqual({ spending: '835000', outflow: '1155000', food: ['35000', ['체크카드 카페', '가상 이체']], unresolved: 2 })
    // 카테고리 직접 지정이 유형 기억을 만들지 않는다.
    expect((await readMerchantMemory(db)).rules.map((rule) => rule.field)).toEqual(['category'])
  })

  it('소비 유형까지 기억했으면 가져올 때부터 835,000원이고, 이력과 취소 영향도 같은 금액이다', async () => {
    const { db, code, preview, saved, batchId } = await scene(true)
    expect(summarizeComparison(preview).spendingDeltaKrw).toBe('35000')
    expect(saved).toMatchObject({ total: { spendingDeltaKrw: '35000', outflowDeltaKrw: '1155000', unresolvedEntries: 2 } })
    expect(values(await find(db, '가상 이체'))).toEqual([['purchase', 'memory', code('food'), 'memory']])
    expect(await figures(db)).toEqual({ spending: '835000', outflow: '1155000', food: ['35000', ['체크카드 카페', '가상 이체']], unresolved: 2 })
    const history = toHistoryView(await listImportHistory(db), []).jobs
    expect(JSON.stringify(history)).toContain('"35000"')
    const cancelled = await cancel(db, batchId)
    expect(cancelled.removed.find((entry) => entry.merchant === '가상 이체')).toMatchObject({ kind: 'purchase', outflowKrw: '30000' })
    // 11월의 1,000원이 두 합계에 모두 있다.
    expect([cancelled.totals.before.spendingKrw, cancelled.totals.after.spendingKrw]).toEqual(['836000', '301000'])
    expect((await december(db)).spending.total.amountKrw).toBe('300000')
  })
})

it('기억은 다음 거래에만 적용하고 사용자와 금융수단을 넘지 않는다. 분류하지 못해도 저장된다', async () => {
  const [mine, other] = await Promise.all([ledgerUser(), ledgerUser()])
  const { db, bank, card, code } = mine
  const second = await registerInstrument(db, db.generation, { requestId: randomUUID(), institution: 'hana_bank', alias: '둘째 계좌' })
  await save(db, jobOf(bank, [withdrawal('2026-11-05', ' 가상  APT ', '1000'), withdrawal('2026-11-06', '가상 apt', '2000')], '11'))
  const [past] = await find(db, ' 가상  APT ', '11')
  await updateEntriesKind(db, db.generation, [past.entry_id], 'own_transfer', true)
  await updateEntriesCategory(db, db.generation, [past.entry_id], code('housing'), true)
  // 같은 거래처의 과거 거래에는 소급하지 않는다.
  expect(values(await find(db, '가상 apt', '11'))).toEqual([['unresolved', null, null, null]])

  const rows = [withdrawal('2026-12-05', '가상 Apt', '1000'), withdrawal('2026-12-06', '가상 apt 2동', '1000'), withdrawal('2026-12-07', '', '1000'), withdrawal('2026-12-08', '토스', '1000')]
  await save(db, jobOf(bank, rows))
  await save(db, jobOf(second, rows))
  await save(db, jobOf(card, [purchase('2026-12-05', '가상 APT', '1000'), purchase('2026-12-05', '가상 약국', '1000')]))
  const entries = await listEffectiveEntries(db)
  const at = (instrument: string, merchant: string) => values(entries.filter((entry) => entry.instrument_id === instrument && entry.merchant === merchant && entry.day > '2026-12'))
  expect(at(bank, '가상 Apt')).toEqual([['own_transfer', 'memory', code('housing'), 'memory']])
  expect(at(second, '가상 Apt')).toEqual([['unresolved', null, code('housing'), 'memory']])
  expect(at(card, '가상 APT')).toEqual([['purchase', null, code('housing'), 'memory']])
  expect(at(card, '가상 약국')).toEqual([['purchase', null, code('health.pharmacy'), 'rule']])
  for (const merchant of ['가상 apt 2동', '', '토스']) expect(at(bank, merchant)).toEqual([['unresolved', null, null, null]])

  await save(other.db, jobOf(other.bank, rows))
  expect(values(await find(other.db, '가상 Apt'))).toEqual([['unresolved', null, null, null]])
  const list = await loadEntryList(db)
  expect(list.rules.map(({ field, merchant, source }) => [field, merchant, source]).sort()).toEqual([['category', '가상 apt', null], ['kind', '가상 apt', '하나은행 계좌']])
  await expect(forgetMerchantRule(other.db, other.db.generation, list.rules[0].id)).rejects.toMatchObject({ code: 'NOT_FOUND' })
})

it('지명에 걸친 낱말로 분류하지 않아 월별 합계의 교통에 섞이지 않고 확인 필요에 남는다', async () => {
  const { db, card, bank, code } = await ledgerUser()
  const places = ['평택시청', '평택시 상하수도', '평택시립도서관']
  await save(db, jobOf(card, [...places, '개인택시'].map((merchant, i) => purchase(`2026-12-0${i + 1}`, merchant, '10000'))))
  await save(db, jobOf(bank, [withdrawal('2026-12-05', '평택시청', '20000')]))
  for (const merchant of places.slice(1)) expect(values(await find(db, merchant))).toEqual([['purchase', null, null, null]])
  expect(values(await find(db, '평택시청')).sort()).toEqual([['purchase', null, null, null], ['unresolved', null, null, null]])
  expect(values(await find(db, '개인택시'))).toEqual([['purchase', null, code('transport.taxi'), 'rule']])
  const { spending, outflow, review } = await december(db)
  expect([spending.total.amountKrw, outflow.total.amountKrw]).toEqual(['40000', '20000'])
  expect(spending.categories.filter((item) => item.code === 'transport').map((item) => item.amountKrw)).toEqual(['10000'])
  expect(review).toMatchObject({ count: 4, amountKrw: '50000', totalCount: 4 })
})

it('유형 기억이 판정을 바꾸면 보류하고 차이를 보여 준다. 카테고리만 바뀌면 다시 확인하지 않는다', async () => {
  const { db, bank, code } = await ledgerUser()
  await save(db, jobOf(bank, [withdrawal('2026-11-05', '적금', '1000')], '11'))
  const [past] = await find(db, '적금', '11')
  const input = jobOf(bank, [withdrawal('2026-12-05', '적금', '200000')])
  const preview = await previewImport(db, input)

  await updateEntriesCategory(db, db.generation, [past.entry_id], code('finance'), true)
  await updateEntriesKind(db, db.generation, [past.entry_id], 'purchase', true)
  const review = await saveImport(db, db.generation, input, preview.comparison)
  if (review.status !== 'needs_review') throw new Error(review.status)
  expect(await find(db, '적금')).toEqual([])
  expect([preview.entries[0], review.entries[0]]).toMatchObject([{ after: { kind: 'unresolved' } }, { after: { kind: 'purchase' } }])

  const [rule] = (await readMerchantMemory(db)).rules.filter(({ field }) => field === 'category')
  await forgetMerchantRule(db, db.generation, rule.id)
  expect((await saveImport(db, db.generation, input, review.comparison)).status).toBe('saved')
  expect(values(await find(db, '적금'))).toEqual([['purchase', 'memory', null, null]])
})

it('계산과 저장 사이에 기억이 바뀌면 최신 기억으로 한 번 더 계산해 저장한다', async () => {
  const { user, db, card, code } = await ledgerUser()
  await save(db, jobOf(card, [purchase('2026-11-05', '가상 상점', '1000')], '11'))
  const [past] = await find(db, '가상 상점', '11')
  const input = jobOf(card, [purchase('2026-12-05', '가상 상점', '2000')])
  const { comparison } = await previewImport(db, input)
  const other = await openLedger(user.accessToken)
  const rpc = db.client.rpc.bind(db.client)
  let saves = 0
  vi.spyOn(db.client, 'rpc').mockImplementation(((name: string, args?: object) => {
    if (name !== 'save_import') return rpc(name, args)
    saves += 1
    if (saves > 1) return rpc(name, args)
    return updateEntriesCategory(other, other.generation, [past.entry_id], code('shopping'), true).then(() => rpc(name, args))
  }) as unknown as typeof db.client.rpc)
  expect((await saveImport(db, db.generation, input, comparison)).status).toBe('saved')
  expect(saves).toBe(2)
  expect(values(await find(db, '가상 상점'))).toEqual([['purchase', null, code('shopping'), 'memory']])
})

it('겹친 파일과 반복 행, 부분 취소에는 다시 적용하지 않고, 되찾은 거래는 직접 정한 값만 남긴다. 재전송은 최초 결과다', async () => {
  const { db, bank, code } = await ledgerUser()
  await save(db, jobOf(bank, [withdrawal('2026-11-05', '적금', '1000')], '11'))
  const [past] = await find(db, '적금', '11')
  await updateEntriesKind(db, db.generation, [past.entry_id], 'own_transfer', true)
  await updateEntriesCategory(db, db.generation, [past.entry_id], code('finance'), true)

  // 적금 세 건은 확실히 되찾을 수 있다. 조건이 같은 택시 두 건은 어느 거래였는지 알 수 없다.
  const taxi = withdrawal('2026-12-08', '가상택시', '9000')
  const rows = [withdrawal('2026-12-05', '적금', '3000'), withdrawal('2026-12-06', '적금', '4000'), withdrawal('2026-12-07', '적금', '5000'), taxi, taxi]
  const byRule = ['purchase', 'rule', code('transport.taxi'), 'rule']
  const first = jobOf(bank, rows)
  const result = await save(db, first)
  const auto = ['own_transfer', 'memory', code('finance'), 'memory']
  expect(values(await find(db, '적금'))).toEqual([auto, auto, auto])
  expect(values(await find(db, '가상택시'))).toEqual([byRule, byRule])
  const ids = (await find(db, '적금')).map((entry) => entry.entry_id).sort()

  for (const { id } of (await readMerchantMemory(db)).rules) await forgetMerchantRule(db, db.generation, id)
  const again = await save(db, jobOf(bank, rows))
  expect(values(await find(db, '적금'))).toEqual([auto, auto, auto])
  await cancel(db, first.batches[0].batchId)
  expect(values(await find(db, '적금'))).toEqual([auto, auto, auto])
  expect(await saveImport(db, db.generation, first, result.preview.comparison)).toEqual({ ...result.saved, status: 'already_saved' })

  // 하나는 카테고리만 직접 정하고, 하나는 유형을 직접 해제하고 메모를 쓴다.
  const [direct, cleared, plain] = ids
  await updateEntriesCategory(db, db.generation, [direct], code('food'))
  await updateEntriesKind(db, db.generation, [cleared], null)
  await updateEntryNote(db, cleared, '가상 메모')
  await updateEntriesKind(db, db.generation, [past.entry_id], 'card_payment', true)
  await cancel(db, again.batchId)
  expect(await find(db, '적금')).toEqual([])
  // 내용이 다른 파일이라 행의 조건만으로 되찾는다.
  const last = jobOf(bank, [...rows, withdrawal('2026-12-09', '가상 새 거래', '100')])
  const preview = await previewImport(db, last)
  expect(preview.restore).toMatchObject({ required: true, rowCount: 2 })
  expect((await saveImport(db, db.generation, last, preview.comparison)).status).toBe('needs_confirmation')
  expect((await saveImport(db, db.generation, last, preview.comparison, { confirmUnrestored: true })).status).toBe('saved')
  expect(values(await find(db, '가상택시'))).toEqual([byRule, byRule])
  const after = new Map((await find(db, '적금')).map((entry) => [entry.entry_id, entry]))
  expect([...after.keys()].sort()).toEqual(ids)
  const at = (id: string) => values([after.get(id)!])[0]
  expect(at(direct)).toEqual(['card_payment', 'memory', code('food'), 'user'])
  expect(at(cleared)).toEqual(['unresolved', null, null, null])
  expect(after.get(cleared)?.note).toBe('가상 메모')
  expect(at(plain)).toEqual(['card_payment', 'memory', null, null])
})

it('거래처 2,000곳을 한 번에 기억하고 2,000행 파일에 모두 적용한다', { timeout: 60_000 }, async () => {
  const { db, bank, code } = await ledgerUser()
  const rows = (month: '11' | '12') => Array.from({ length: 2000 }, (_, i) => withdrawal(`2026-${month}-${String((i % 28) + 1).padStart(2, '0')}`, `가상 거래처 ${i}`, String(1000 + i)))
  await save(db, jobOf(bank, rows('11'), '11'))
  const ids = (await listEffectiveEntries(db)).map((entry) => entry.entry_id)
  expect(await updateEntriesKind(db, db.generation, ids, 'purchase', true)).toBe(2000)
  expect(await updateEntriesCategory(db, db.generation, ids, code('shopping'), true)).toBe(2000)
  expect((await readMerchantMemory(db)).rules).toHaveLength(4000)

  const input = jobOf(bank, rows('12'))
  const times = [performance.now()]
  const { comparison } = await previewImport(db, input)
  times.push(performance.now())
  expect((await saveImport(db, db.generation, input, comparison)).status).toBe('saved')
  times.push(performance.now())
  console.info(`2,000행·기억 4,000개: 미리보기 ${Math.round(times[1] - times[0])}ms, 저장 ${Math.round(times[2] - times[1])}ms`)
  const saved = (await listEffectiveEntries(db)).filter((entry) => entry.day > '2026-12')
  expect(saved.length).toBe(2000)
  expect(saved.every((entry) => entry.kind_source === 'memory' && entry.kind === 'purchase' && entry.category_source === 'memory')).toBe(true)
})
