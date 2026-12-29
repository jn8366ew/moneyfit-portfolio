// 가상 카드 한 달과 은행 1년. MEASURE_OUT을 지정할 때는 이 파일만 실행한다.
// pg_stat_statements의 공개 RPC 증분만 기록한다. 다른 시험의 호출이나 내부 함수 비용을 더하지 않는다.
import { randomUUID } from 'node:crypto'
import { appendFileSync } from 'node:fs'
import { beforeAll, expect, it, vi } from 'vitest'
import { MAX_JOB_ROWS } from '../../src/domain/import-job'
import { getSpendingTotals } from '../../src/server/db/entries'
import { listImportHistory, previewImport, saveImport } from '../../src/server/db/imports'
import { registerInstrument } from '../../src/server/db/instruments'
import { openLedger } from '../../src/server/db/ledger'
import { applyMerchantMatches, prepareMerchantMatches } from '../../src/server/db/merchant-matches'
import { adminQuery, createTestUser, issueLedger } from '../support/local-stack'

vi.mock('server-only', () => ({}))

beforeAll(() => {
  process.env.NEXT_PUBLIC_SUPABASE_URL = process.env.MONEYFIT_TEST_API_URL
  process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY = process.env.MONEYFIT_TEST_PUBLISHABLE_KEY
})

// 구매처, 보험사, 중고거래와 구매처를 모르는 결제. 뒤의 하나만 카테고리가 없다.
const BANK_NAMES = ['스타벅스', 'DB손 자동이체', '중고거래_네이버', '하나머니 결제']

function batch(instrumentId: string, bank: boolean, count: number) {
  const rows = Array.from({ length: count }, (_, index) => {
    // 앞의 두 행은 같은 시각·금액·거래처다. 둘 다 정상 거래다.
    const i = index === 1 ? 0 : index
    return {
      rowNo: index + 1,
      day: new Date(Date.UTC(2025, 0, 1 + i % (bank ? 365 : 31))).toISOString().slice(0, 10),
      timeKey: bank ? '10:12:34' : '10:12',
      merchant: !bank ? '스타벅스' : i === 2 ? '현대카드' : i === 3 ? '가상인' : BANK_NAMES[i % BANK_NAMES.length],
      kind: bank ? 'unresolved' : 'purchase', status: 'confirmed', bankOutflow: bank,
      amountKrw: String(1000 + i), originalAmount: null, originalCurrency: null, approvalNo: null,
    }
  })
  return {
    batchId: randomUUID(), instrumentId, rows, fullRange: true, parserVersion: 'scale-1',
    rangeStart: '2025-01-01', rangeEnd: bank ? '2026-01-01' : '2025-02-01',
  }
}

async function stats(name: string) {
  const { rows } = await adminQuery(
    `select coalesce(sum(calls), 0)::int as calls, coalesce(sum(total_exec_time), 0) as ms,
       coalesce(sum(temp_blks_read), 0)::int as reads, coalesce(sum(temp_blks_written), 0)::int as writes,
       current_setting('block_size')::int as bytes
     from extensions.pg_stat_statements
     where toplevel and userid = 'authenticated'::regrole and query like $1`,
    ['%' + name + '%'],
  )
  return rows[0]
}

async function measure<T>(label: string, name: string, run: () => Promise<T>) {
  const out = process.env.MEASURE_OUT
  if (!out) return run()
  const before = await stats(name)
  const start = performance.now()
  const result = await run()
  const elapsed = Math.round(performance.now() - start)
  const after = await stats(name)
  expect(after.calls - before.calls).toBe(1)
  const ms = Math.round(after.ms - before.ms)
  const read = (after.reads - before.reads) * after.bytes
  const written = (after.writes - before.writes) * after.bytes
  appendFileSync(out, `${label} ${name} db_ms=${ms} client_ms=${elapsed} read=${read} written=${written}\n`)
  // 작은 정렬의 일시적인 디스크 사용과 파일 전체가 행마다 복제되는 회귀를 구분한다.
  expect.soft(Math.max(read, written)).toBeLessThan(16 * 1024 * 1024)
  return result
}

const sizes = [100, 500, 1000, 1500, MAX_JOB_ROWS]
it.each([...sizes.map(size => ({ size, together: false })), { size: MAX_JOB_ROWS, together: true }])(
  '작업 $size 행 · 카드 동시 저장 $together · 자동 분류를 포함해 건수·금액·이력을 보존한다',
  async ({ size, together }) => {
    const user = await createTestUser()
    await issueLedger(user.userId)
    const db = await openLedger(user.accessToken)
    const cardId = await registerInstrument(db, db.generation, { requestId: randomUUID(), institution: 'hyundai_card', alias: '카드' })
    const bankId = await registerInstrument(db, db.generation, { requestId: randomUUID(), institution: 'hana_bank', alias: '계좌' })
    const card = batch(cardId, false, 100)
    const bank = batch(bankId, true, together ? size - card.rows.length : size)
    const sum = (file: typeof card) => String(file.rows.reduce((n, row) => n + Number(row.amountKrw), 0))
    if (!together) {
      const first = { jobId: randomUUID(), batches: [card] }
      if (size === MAX_JOB_ROWS) {
        // 카테고리 제안이 없던 시점의 카드 원장. 직접 해제한 거래와 구분한다.
        const preview = await db.client.rpc('preview_import', { p_job: first })
        expect(preview.error).toBeNull()
        const saved = await db.client.rpc('save_import', {
          p_generation: db.generation, p_job: first, p_comparison: preview.data.comparison,
        })
        expect(saved.data?.status).toBe('saved')
      } else {
        const preview = await previewImport(db, first)
        expect((await saveImport(db, db.generation, first, preview.comparison)).status).toBe('saved')
      }
    }

    const job = { jobId: randomUUID(), batches: together ? [card, bank] : [bank] }
    const label = `${size} ${together ? 'both' : 'bank'}`
    const preview = await measure(label, 'preview_import', () => previewImport(db, job))
    expect(preview.entries).toHaveLength(size)
    const saved = await measure(label, 'save_import', () => saveImport(db, db.generation, job, preview.comparison))
    const bankSpending = BigInt(sum(bank)) - BigInt(bank.rows[2].amountKrw) - BigInt(bank.rows[3].amountKrw)
    const spending = String(bankSpending + (together ? BigInt(sum(card)) : 0n))
    expect(saved).toMatchObject({
      status: 'saved', jobId: job.jobId,
      total: { newEntries: size, existingRows: 0, unresolvedEntries: 1, spendingDeltaKrw: spending, outflowDeltaKrw: sum(bank) },
    })
    const history = await listImportHistory(db)
    expect(history).toHaveLength(together ? 1 : 2)
    expect(history[0]).toMatchObject({
      job_id: job.jobId, status: 'active', row_count: size, new_entries: size,
      spending_delta_krw: spending, outflow_delta_krw: sum(bank), result_error: null,
    })
    expect(history[0].batches).toHaveLength(job.batches.length)
    expect(await getSpendingTotals(db)).toMatchObject({
      entry_count: card.rows.length + bank.rows.length, spend_krw: String(BigInt(sum(card)) + bankSpending), outflow_krw: sum(bank),
    })
    const { rows } = await adminQuery(
      `select count(*)::int as n, count(distinct e.entry_id)::int as entries,
         count(*) filter (where t.category_source = 'rule')::int as classified,
         max(e.occurrence) as repeated
       from public.evidence e join public.entries t on t.owner_id = e.owner_id and t.id = e.entry_id
       where e.owner_id = $1 and e.batch_id = $2`, [user.userId, bank.batchId],
    )
    expect(rows[0]).toEqual({ n: bank.rows.length, entries: bank.rows.length, classified: bank.rows.filter(row => !['현대카드', '가상인', '하나머니 결제'].includes(row.merchant)).length, repeated: 2 })

    if (size === MAX_JOB_ROWS && !together) {
      // 이전 버전의 은행 출금과 카테고리가 없는 카드 거래를 함께 검토한다.
      await adminQuery('update public.entries set auto_kind = null, rule_kind = false where owner_id = $1', [user.userId])
      const matches = await prepareMerchantMatches(db)
      expect(matches.spendingKrw).toBe(String(bankSpending))
      expect(matches.rows).toHaveLength(bank.rows.length - 1 + card.rows.length)
      const applied = await measure(label, 'apply_merchant_matches', () => applyMerchantMatches(db, matches.comparison))
      expect(applied).toBe(matches.rows.length)
      expect((await prepareMerchantMatches(db)).rows).toHaveLength(0)
      expect(await getSpendingTotals(db)).toMatchObject({
        entry_count: card.rows.length + bank.rows.length, spend_krw: String(BigInt(sum(card)) + bankSpending), outflow_krw: sum(bank),
      })
      expect(await listImportHistory(db)).toEqual(history)
    }

    if (together) {
      const over = { jobId: randomUUID(), batches: [card, batch(bankId, true, bank.rows.length + 1)] }
      await expect(previewImport(db, over)).rejects.toMatchObject({ code: 'TOO_LARGE' })
      await expect(saveImport(db, db.generation, over, preview.comparison)).rejects.toMatchObject({ code: 'TOO_LARGE' })
      expect(await listImportHistory(db)).toEqual(history)
    }
  }, 60_000,
)
