// 거래 정리의 서버 동작. 고른 항목 하나만, 맞는 서버 함수로 한 번 보내는지 본다.
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { LedgerError } from '../../server/db/errors'

vi.mock('server-only', () => ({}))
vi.mock('next/headers', () => ({ cookies: async () => ({ get: () => ({ value: 'a.b.c' }) }) }))
const access = vi.hoisted(() => ({ checkAccess: vi.fn() }))
vi.mock('../../server/auth/access', () => access)
const db = vi.hoisted(() => ({ updateEntryNote: vi.fn(), updateEntriesCategory: vi.fn(), updateEntriesKind: vi.fn() }))
vi.mock('../../server/db/entries', () => db)
const list = vi.hoisted(() => ({ loadEntryList: vi.fn(), loadEntryEvidence: vi.fn() }))
vi.mock('../../server/entry-list', () => list)
const rules = vi.hoisted(() => ({ forgetMerchantRule: vi.fn() }))
vi.mock('../../server/db/merchant-rules', () => rules)

const matches = vi.hoisted(() => ({ prepareMerchantMatches: vi.fn(), applyMerchantMatches: vi.fn() }))
vi.mock('../../server/db/merchant-matches', () => matches)
const { forgetRule, loadEvidence, reloadEntries, saveEntryChange, matchMerchants } = await import('../entry-actions')

it('상호 분류 미리보기는 쓰지 않고 적용은 비교값만 받는다', async () => {
  const comparison = 'a'.repeat(64)
  matches.prepareMerchantMatches.mockResolvedValue({ rows: [], spendingKrw: '0', comparison, rulesDigest: 'private' })
  expect(await matchMerchants(null)).toEqual({ ok: true, preview: { rows: [], spendingKrw: '0', comparison } })
  expect(await matchMerchants({ comparison, rows: [{}] })).toEqual({ ok: false, error: 'invalid' })
  expect(matches.applyMerchantMatches).not.toHaveBeenCalled()
  matches.applyMerchantMatches.mockRejectedValueOnce(new LedgerError('STALE_LEDGER'))
  expect(await matchMerchants(comparison)).toEqual({ ok: false, error: 'changed' })
  expect(matches.applyMerchantMatches).toHaveBeenCalledWith(ledger, comparison)
})

const ledger = { userId: 'u', generation: 2 }

beforeEach(() => {
  access.checkAccess.mockResolvedValue({ status: 'approved', ledger })
})
afterEach(() => {
  vi.resetAllMocks()
})

const calls = () => Object.values(db).reduce((total, fn) => total + fn.mock.calls.length, 0)

it('메모는 개별 수정으로 저장한다. 빈 메모는 지운다', async () => {
  await saveEntryChange({ generation: 2, entryIds: ['e'], change: { field: 'note', value: ' 점심 ' } })
  expect(db.updateEntryNote).toHaveBeenLastCalledWith(ledger, 'e', '점심')
  await saveEntryChange({ generation: 2, entryIds: ['e'], change: { field: 'note', value: '  ' } })
  expect(db.updateEntryNote).toHaveBeenLastCalledWith(ledger, 'e', null)
  expect(calls()).toBe(2)
})

it.each([
  ['한 건 지정', ['e'], 'c'], ['한 건 해제', ['e'], null], ['여러 건 지정', ['e', 'f'], 'c'], ['여러 건 해제', ['e', 'f'], null],
])('카테고리 %s은 유형을 따로 저장하지 않고 같은 DB 함수로 한 번만 보낸다', async (_, entryIds, value) => {
  await expect(saveEntryChange({ generation: 2, entryIds, change: { field: 'category', value } })).resolves.toEqual({ ok: true })
  expect(db.updateEntriesCategory).toHaveBeenCalledWith(ledger, 2, entryIds, value, false)
  expect(calls()).toBe(1)
})

it('소비 유형 변경은 한 건도 화면을 연 때의 generation과 함께 일괄로 보낸다', async () => {
  await saveEntryChange({ generation: 2, entryIds: ['e'], change: { field: 'kind', value: 'own_transfer' } })
  expect(db.updateEntriesKind).toHaveBeenLastCalledWith(ledger, 2, ['e'], 'own_transfer', false)
  await saveEntryChange({ generation: 2, entryIds: ['e', 'f'], change: { field: 'kind', value: null } })
  expect(db.updateEntriesKind).toHaveBeenLastCalledWith(ledger, 2, ['e', 'f'], null, false)
  expect(calls()).toBe(2)
})

it('형식이 다르거나 메모를 여러 건에 쓰는 요청은 원장에 보내지 않는다', async () => {
  const change = { field: 'category', value: 'c' }
  for (const input of [
    null,
    { generation: 2, entryIds: [], change },
    { generation: 2, entryIds: ['e'], change: { field: 'amount', value: '1' } },
    { generation: 2, entryIds: ['e'], change: { field: 'kind', value: 'refund' } },
    { generation: 2, entryIds: ['e'], change: { ...change, note: '함께' } },
    { generation: 2, entryIds: ['e'], change: { ...change, remember: 'yes' } },
    { generation: 2, entryIds: ['e'], change: { field: 'note', value: '메모', remember: true } },
    { generation: 2, entryIds: ['e', 'f'], change: { field: 'note', value: '메모' } },
    { generation: 2, entryIds: ['e'], change: { field: 'note', value: '가'.repeat(501) } },
  ]) {
    await expect(saveEntryChange(input)).resolves.toEqual({ ok: false, error: 'invalid' })
  }
  expect(calls()).toBe(0)
})

it('실패를 코드로 알린다. DB가 거절한 변경은 결과를 모르는 오류와 구분한다', async () => {
  const request = { generation: 2, entryIds: ['e'], change: { field: 'kind', value: 'purchase' } }
  for (const [code, error] of [['NOT_ALLOWED', 'invalid'], ['NOT_FOUND', 'changed'], ['STALE_LEDGER', 'changed'], ['UNAVAILABLE', 'unavailable']] as const) {
    db.updateEntriesKind.mockRejectedValueOnce(new LedgerError(code))
    await expect(saveEntryChange(request)).resolves.toEqual({ ok: false, error })
  }
  access.checkAccess.mockResolvedValue({ status: 'unauthenticated' })
  await expect(saveEntryChange(request)).resolves.toEqual({ ok: false, error: 'signed_out' })
  expect(db.updateEntriesKind).toHaveBeenCalledTimes(4)
})

it('다시 조회와 원본 근거는 읽기만 한다', async () => {
  list.loadEntryList.mockResolvedValue({ generation: 2, entries: [], rules: [] })
  await expect(reloadEntries()).resolves.toEqual({ ok: true, generation: 2, entries: [], rules: [] })
  list.loadEntryEvidence.mockResolvedValue([])
  await expect(loadEvidence('e')).resolves.toEqual({ ok: true, evidence: [] })
  await expect(loadEvidence({ id: 'e' })).resolves.toEqual({ ok: false, error: 'invalid' })
  expect(list.loadEntryEvidence).toHaveBeenCalledTimes(1)
  expect(calls()).toBe(0)
})

it('기억은 선택했을 때만 분류와 같은 요청으로 보낸다', async () => {
  await saveEntryChange({ generation: 2, entryIds: ['e', 'f'], change: { field: 'category', value: 'c', remember: true } })
  expect(db.updateEntriesCategory).toHaveBeenCalledExactlyOnceWith(ledger, 2, ['e', 'f'], 'c', true)
  await saveEntryChange({ generation: 2, entryIds: ['e'], change: { field: 'kind', value: 'purchase', remember: true } })
  expect(db.updateEntriesKind).toHaveBeenCalledExactlyOnceWith(ledger, 2, ['e'], 'purchase', true)
  expect(calls()).toBe(2)
})

it('기억 해제는 고른 규칙 하나만 보내고 실패를 코드로 알린다', async () => {
  await expect(forgetRule({ generation: 2, ruleId: 'r' })).resolves.toEqual({ ok: true })
  expect(rules.forgetMerchantRule).toHaveBeenCalledExactlyOnceWith(ledger, 2, 'r')
  rules.forgetMerchantRule.mockRejectedValueOnce(new LedgerError('NOT_FOUND'))
  await expect(forgetRule({ generation: 2, ruleId: 'r' })).resolves.toEqual({ ok: false, error: 'changed' })
  for (const input of [null, { generation: 2 }, { generation: 2, ruleId: 'r', all: true }]) await expect(forgetRule(input)).resolves.toEqual({ ok: false, error: 'invalid' })
  expect(rules.forgetMerchantRule).toHaveBeenCalledTimes(2)
  expect(calls()).toBe(0)
})
