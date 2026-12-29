import 'server-only'
import { z } from 'zod'
import type { MerchantMemory } from '../../domain/classification'
import type { SavedRule } from '../../domain/merchant-memory'
import { LedgerError, toLedgerError } from './errors'
import { parseResult, type LedgerDb } from './ledger'

const id = z.guid()
const ruleBase = z.object({ id, merchant: z.string().min(1) })
const memorySchema = z.object({
  digest: z.string().regex(/^[0-9a-f]{64}$/),
  rules: z.array(
    z.union([
      ruleBase
        .extend({ instrumentId: z.null(), categoryId: id, kind: z.null() })
        .transform(({ id, merchant, categoryId }): SavedRule => ({ id, field: 'category', merchant, categoryId })),
      ruleBase
        .extend({ instrumentId: id, categoryId: z.null(), kind: z.enum(['purchase', 'own_transfer', 'card_payment']) })
        .transform(({ id, merchant, instrumentId, kind }): SavedRule => ({ id, field: 'kind', merchant, instrumentId, kind })),
    ]),
  ),
})

/** 본인의 거래처 기억 전체와 지문. 한 번에 읽어 규칙과 지문이 어긋나지 않는다. */
export async function readMerchantMemory(db: LedgerDb): Promise<MerchantMemory<SavedRule>> {
  const { data, error } = await db.client.rpc('merchant_memory')
  if (error) throw toLedgerError(error)
  return parseResult(memorySchema, data)
}

/** 기억 하나를 지운다. 이미 저장한 거래의 값은 그대로다. 남의 규칙과 없는 규칙은 같은 NOT_FOUND다. */
export async function forgetMerchantRule(db: LedgerDb, ledgerGeneration: number, ruleId: string): Promise<void> {
  const input = z.object({ generation: z.number().int().positive(), ruleId: id }).safeParse({ generation: ledgerGeneration, ruleId })
  if (!input.success) throw new LedgerError('INVALID_INPUT')
  const { error } = await db.client.rpc('forget_rule', { p_generation: input.data.generation, p_rule_id: input.data.ruleId })
  if (error) throw toLedgerError(error)
}
