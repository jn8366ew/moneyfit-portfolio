import 'server-only'
import { createHash } from 'node:crypto'
import { classifier } from '../../domain/classification'
import { listDefaultCategories } from './categories'
import { type EffectiveEntry, listEffectiveEntries } from './entries'
import { LedgerError, toLedgerError } from './errors'
import type { LedgerDb } from './ledger'
import { readMerchantMemory } from './merchant-rules'

// 기억을 나중에 만든 사실만으로 과거 거래를 변경하지 않는다. 상호 규칙에 맞는 빈 항목만 채운다.
export function merchantMatches(entries: EffectiveEntry[], ...rules: Parameters<typeof classifier>) {
  const judge = classifier(...rules)
  return entries.flatMap(entry => {
    if (entry.source !== 'file' || entry.status !== 'confirmed' || entry.hold_state !== null ||
        !entry.instrument_id || entry.amount_krw === null || entry.category_source === 'user' ||
        entry.kind_cleared !== false || entry.category_cleared !== false) return []
    const bankOutflow = entry.outflow_krw !== null
    if (bankOutflow ? entry.kind !== 'unresolved' : entry.kind !== 'purchase' || entry.category_id !== null) return []
    const row = { merchant: entry.merchant, instrumentId: entry.instrument_id, kind: entry.kind, bankOutflow }
    const { category, kind, kindSource } = judge(row)
    if (bankOutflow ? kindSource !== 'rule' : category?.source !== 'rule') return []
    const categoryId = category?.id ?? null
    if (entry.category_id && entry.category_id !== categoryId) return []
    return [{
      id: entry.entry_id, day: entry.day, merchant: entry.merchant, amountKrw: entry.amount_krw,
      instrumentId: entry.instrument_id, kind, categoryId, previousId: entry.category_id, previousSource: entry.category_source,
    }]
  })
}

export async function prepareMerchantMatches(db: LedgerDb) {
  const [entries, memory, categories] = await Promise.all([listEffectiveEntries(db), readMerchantMemory(db), listDefaultCategories(db)])
  const rows = merchantMatches(entries, memory.rules, categories)
  const spendingKrw = String(rows.reduce((sum, row) => row.kind === 'purchase' ? sum + BigInt(row.amountKrw) : sum, 0n))
  const comparison = createHash('sha256').update(JSON.stringify([db.userId, db.generation, memory.digest, rows])).digest('hex')
  return { rows, spendingKrw, comparison, rulesDigest: memory.digest }
}

export async function applyMerchantMatches(db: LedgerDb, comparison: string) {
  const current = await prepareMerchantMatches(db)
  if (comparison !== current.comparison || !current.rows.length) throw new LedgerError('STALE_LEDGER')
  const { data, error } = await db.client.rpc('apply_merchant_matches', {
    p_generation: db.generation, p_digest: current.rulesDigest, p_rows: current.rows,
  })
  if (error) throw toLedgerError(error)
  if (data !== current.rows.length) throw new LedgerError('UNAVAILABLE')
  return current.rows.length
}
