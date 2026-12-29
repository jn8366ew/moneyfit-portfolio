// 거래처 기억의 조회와 해제. 요청 모양과 응답 검증만 본다. 규칙은 supabase/tests/merchant_memory_test.sql이 본다.
import { afterEach, expect, it, vi } from 'vitest'
import type { LedgerDb } from '../ledger'
import { forgetMerchantRule, readMerchantMemory } from '../merchant-rules'

vi.mock('server-only', () => ({}))
const RULE = '00000000-0000-4000-8000-0000000000f1'
const CATEGORY = '00000000-0000-4000-8000-0000000000a1'
const BANK = '00000000-0000-4000-8000-0000000000b1'
const DIGEST = 'b'.repeat(64)
const rpc = vi.fn()
const db = { userId: 'u', generation: 2, client: { rpc } } as unknown as LedgerDb

afterEach(() => {
  rpc.mockReset()
})

it('기억과 지문을 한 번에 읽고 항목별 모양으로 나눈다', async () => {
  rpc.mockResolvedValue({ data: { digest: DIGEST, rules: [
    { id: RULE, merchant: 'cafe', instrumentId: null, categoryId: CATEGORY, kind: null },
    { id: RULE, merchant: '적금', instrumentId: BANK, categoryId: null, kind: 'own_transfer' },
  ] }, error: null })
  await expect(readMerchantMemory(db)).resolves.toEqual({ digest: DIGEST, rules: [
    { id: RULE, field: 'category', merchant: 'cafe', categoryId: CATEGORY },
    { id: RULE, field: 'kind', merchant: '적금', instrumentId: BANK, kind: 'own_transfer' },
  ] })
  expect(rpc).toHaveBeenCalledExactlyOnceWith('merchant_memory')
})

it('조회 오류나 다른 모양을 빈 기억으로 바꾸지 않는다', async () => {
  rpc.mockResolvedValueOnce({ data: null, error: { code: 'x' } })
  await expect(readMerchantMemory(db)).rejects.toMatchObject({ code: 'UNAVAILABLE' })
  for (const data of [null, { digest: 'x', rules: [] }, { digest: DIGEST, rules: [{ id: RULE, merchant: 'a', instrumentId: null, categoryId: null, kind: null }] }]) {
    rpc.mockResolvedValueOnce({ data, error: null })
    await expect(readMerchantMemory(db)).rejects.toMatchObject({ code: 'UNAVAILABLE' })
  }
})

it('해제는 받은 generation과 규칙 ID만 보낸다', async () => {
  rpc.mockResolvedValue({ data: null, error: null })
  await forgetMerchantRule(db, 7, RULE)
  expect(rpc).toHaveBeenCalledExactlyOnceWith('forget_rule', { p_generation: 7, p_rule_id: RULE })
  rpc.mockClear()
  await expect(forgetMerchantRule(db, 7, 'x')).rejects.toMatchObject({ code: 'INVALID_INPUT' })
  await expect(forgetMerchantRule(db, 0, RULE)).rejects.toMatchObject({ code: 'INVALID_INPUT' })
  expect(rpc).not.toHaveBeenCalled()
  rpc.mockResolvedValue({ data: null, error: { code: 'MF004' } })
  await expect(forgetMerchantRule(db, 7, RULE)).rejects.toMatchObject({ code: 'NOT_FOUND' })
})
