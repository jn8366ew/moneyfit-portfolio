// 큰 원장에서 취소 미리보기와 취소, 취소 뒤 재가져오기(되찾기)가 로그인 사용자 역할의 문장 제한(로컬 기본 8초) 안에
// 끝나는지와 결과를 본다. 자료는 import-save-scale.test.ts와 같은 규칙의 가상 은행 출금 965건이다.
// 요청마다 걸린 시간을 출력한다. 거래 원문은 출력하지 않는다.
import { randomUUID } from 'node:crypto'
import { beforeAll, expect, it, vi } from 'vitest'
import { getSpendingTotals } from '../../src/server/db/entries'
import { type CancelTarget, cancelBatch, cancelImportJob, previewCancel } from '../../src/server/db/imports'
import { registerInstrument } from '../../src/server/db/instruments'
import { type LedgerDb, openLedger } from '../../src/server/db/ledger'
import { adminQuery, createTestUser, issueLedger } from '../support/local-stack'

// Next.js는 서버 쪽에서 빈 모듈로 바꾼다. Vitest에는 그 조건이 없어 같은 일을 한다.
vi.mock('server-only', () => ({}))

const LIMIT_MS = 8_000
const BASE = Date.UTC(2026, 10, 30)
const dayOf = (offset: number) => new Date(BASE + offset * 86_400_000).toISOString().slice(0, 10)

const withdrawal = (rowNo: number, offset: number, amountKrw: string) => ({
  rowNo,
  day: dayOf(offset),
  timeKey: '09:30:00',
  merchant: 'market',
  kind: 'unresolved',
  status: 'confirmed',
  amountKrw,
  originalAmount: null,
  originalCurrency: null,
  bankOutflow: true,
  approvalNo: null,
})

// import-save-scale.test.ts와 같은 965건. 약 13개월에 걸친 서로 다른 출금이다.
const ROWS = Array.from({ length: 965 }, (_, i) => withdrawal(i + 1, 1 - ((i + 1) % 380), String(1001 + i)))

const batch = (instrumentId: string, from: number, until: number, rows: ReturnType<typeof withdrawal>[]) => ({
  batchId: randomUUID(),
  instrumentId,
  rangeStart: dayOf(from),
  rangeEnd: dayOf(until),
  fullRange: true,
  parserVersion: 'fixture-1',
  rows,
})

/** 공개 RPC 한 번. 걸린 시간과 SQLSTATE를 함께 돌려준다(시간 초과는 57014). */
async function timedRpc(db: LedgerDb, name: string, args: Record<string, unknown>) {
  const started = performance.now()
  const { data, error } = await db.client.rpc(name, args)
  return { data: data as { comparison: string; status?: string; total?: Record<string, unknown> } | null, code: error?.code ?? null, ms: Math.round(performance.now() - started) }
}

async function timed<T>(call: () => Promise<T>): Promise<{ value: T; ms: number }> {
  const started = performance.now()
  const value = await call()
  return { value, ms: Math.round(performance.now() - started) }
}

beforeAll(() => {
  process.env.NEXT_PUBLIC_SUPABASE_URL = process.env.MONEYFIT_TEST_API_URL
  process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY = process.env.MONEYFIT_TEST_PUBLISHABLE_KEY
})

it('965건 파일 네 개(같은 내용·범위 변경·한 건 추가)의 취소 미리보기·취소·재가져오기를 각 요청 8초 안에 처리한다', async () => {
  const user = await createTestUser()
  await issueLedger(user.userId)
  const db = await openLedger(user.accessToken)
  const bank = await registerInstrument(db, db.generation, { requestId: randomUUID(), institution: 'hana_bank', alias: '계좌' })

  const a = batch(bank, -380, 32, ROWS)
  const files = {
    A: a,
    B: { ...a, batchId: randomUUID() },
    C: batch(bank, -380, 31, ROWS),
    D: batch(bank, -380, 33, [...ROWS, withdrawal(966, 32, '1000')]),
  }
  const jobs: Record<string, string> = {}
  for (const [name, file] of Object.entries(files)) {
    const input = { jobId: randomUUID(), batches: [file] }
    jobs[name] = input.jobId
    const preview = await timedRpc(db, 'preview_import', { p_job: input })
    const save = await timedRpc(db, 'save_import', { p_generation: db.generation, p_job: input, p_comparison: preview.data!.comparison })
    expect({ name, status: save.data?.status ?? save.code }).toEqual({ name, status: 'saved' })
  }
  expect(await getSpendingTotals(db)).toMatchObject({ entry_count: 966, outflow_krw: '1432095' })

  // 취소 순서와 기대 결과: 다른 파일이 남으면 사라지는 거래가 없고, D를 빼면 966번째 거래가, 마지막 C를 빼면 전부 사라진다.
  const steps = [
    { name: 'A', by: 'batch', removed: 0, after: { entryCount: 966, outflowKrw: '1432095' } },
    { name: 'B', by: 'job', removed: 0, after: { entryCount: 966, outflowKrw: '1432095' } },
    { name: 'D', by: 'batch', removed: 1, after: { entryCount: 965, outflowKrw: '1431095' } },
    { name: 'C', by: 'job', removed: 965, after: { entryCount: 0, outflowKrw: null } },
  ] as const
  const timings: { step: string; previewMs: number; cancelMs: number }[] = []
  for (const step of steps) {
    const target: CancelTarget = step.by === 'batch' ? { batchId: files[step.name].batchId } : { jobId: jobs[step.name] }
    const preview = await timed(() => previewCancel(db, target))
    const cancel = await timed(() =>
      'batchId' in target
        ? cancelBatch(db, db.generation, target.batchId, preview.value.comparison)
        : cancelImportJob(db, db.generation, target.jobId, preview.value.comparison),
    )
    timings.push({ step: `${step.name}(${step.by})`, previewMs: preview.ms, cancelMs: cancel.ms })
    console.log(`취소 ${step.name}(${step.by}): 미리보기 ${preview.ms}ms, 취소 ${cancel.ms}ms`)
    expect(preview.ms).toBeLessThan(LIMIT_MS)
    expect(cancel.ms).toBeLessThan(LIMIT_MS)
    expect(cancel.value).toEqual({ ...preview.value, status: 'cancelled' })
    expect({ step: step.name, removed: preview.value.removed.length, after: preview.value.totals.after }).toMatchObject({
      step: step.name,
      removed: step.removed,
      after: step.after,
    })
    const totals = await getSpendingTotals(db)
    expect({ entryCount: totals.entry_count, outflowKrw: totals.outflow_krw }).toEqual(step.after)
  }

  // 모두 취소한 뒤 A와 같은 파일을 새 작업으로 가져오면 965건을 되찾는다.
  const reimport = { jobId: randomUUID(), batches: [{ ...a, batchId: randomUUID() }] }
  const preview = await timedRpc(db, 'preview_import', { p_job: reimport })
  const save = await timedRpc(db, 'save_import', { p_generation: db.generation, p_job: reimport, p_comparison: preview.data!.comparison })
  console.log(`재가져오기: 미리보기 ${preview.ms}ms, 저장 ${save.ms}ms`)
  console.log(`취소 시간(ms): ${JSON.stringify(timings)}`)
  expect(preview.ms).toBeLessThan(LIMIT_MS)
  expect(save.ms).toBeLessThan(LIMIT_MS)
  expect(save.data).toMatchObject({ status: 'saved', total: { newEntries: 0, reusedEntries: 965 } })
  const { rows } = await adminQuery<{ entries: number }>('select count(*)::int as entries from public.entries where owner_id = $1', [
    user.userId,
  ])
  expect(rows[0].entries).toBe(966)
  expect(await getSpendingTotals(db)).toMatchObject({ entry_count: 965, outflow_krw: '1431095' })
}, 240_000)
