// 가져오기 시간 초과 회귀(3-2). 기간이 겹치는 은행 파일을 되풀이해 저장한 뒤 새 출금 한 건을 더한다. DB 통계가 실제 자료보다
// 훨씬 적은 상태와 갱신한 상태에서, 본인 토큰으로 보낸 미리보기와 저장이 각각 문장 제한(8초) 안에 끝나는지와 결과를 함께 본다.
// 조건마다 사용자를 새로 만들어 같은 초기 상태에서 시작한다. 자료는 모두 가상 값이다. MEASURE_OUT 파일에 측정값을 남긴다.
import { randomUUID } from 'node:crypto'
import { appendFileSync } from 'node:fs'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { MAX_JOB_ROWS } from '../../src/domain/import-job'
import { getSpendingTotals } from '../../src/server/db/entries'
import { cancelImportJob, previewCancel } from '../../src/server/db/imports'
import { registerInstrument } from '../../src/server/db/instruments'
import { type LedgerDb, openLedger } from '../../src/server/db/ledger'
import { adminQuery, createTestUser, issueLedger } from '../support/local-stack'

vi.mock('server-only', () => ({}))

const LIMIT_MS = 8_000
const TABLES = ['public.entries', 'public.evidence', 'public.batches', 'public.import_jobs']
const dayOf = (offset: number) => new Date(Date.UTC(2025, 0, 1) + offset * 86_400_000).toISOString().slice(0, 10)
const pad = (n: number) => String(n).padStart(2, '0')

const withdrawal = (rowNo: number, offset: number, amountKrw: number) => ({
  rowNo,
  day: dayOf(offset),
  timeKey: `${pad(rowNo % 24)}:${pad(rowNo % 60)}:07`,
  merchant: `market ${rowNo % 300}`,
  kind: 'unresolved',
  status: 'confirmed',
  amountKrw: String(amountKrw),
  originalAmount: null,
  originalCurrency: null,
  bankOutflow: true,
  approvalNo: null,
})
type Row = ReturnType<typeof withdrawal>
const rowsOf = (count: number) => Array.from({ length: count }, (_, i) => withdrawal(i + 1, i % 365, 1000 + i))
/** 조회 기간은 첫날부터 until일 전까지다(종료일 제외). */
const jobOf = (instrumentId: string, until: number, rows: Row[]) => ({
  jobId: randomUUID(),
  batches: [{ batchId: randomUUID(), instrumentId, rangeStart: dayOf(0), rangeEnd: dayOf(until), fullRange: true, parserVersion: 'scale-1', rows }],
})
type Job = ReturnType<typeof jobOf>
type Judged = { status?: string; comparison: string; batches: { rows: { outcome: string; entryRef: string; reason: string | null }[] }[] }

const record = (line: string) => {
  if (process.env.MEASURE_OUT) appendFileSync(process.env.MEASURE_OUT, `${line}\n`)
}

/** 공개 RPC 한 번. 시간 초과는 57014다. */
async function timed(label: string, db: LedgerDb, name: string, args: Record<string, unknown>) {
  const started = performance.now()
  const { data, error } = await db.client.rpc(name, args)
  const ms = Math.round(performance.now() - started)
  record(`${label} ${name} ${ms}ms ${error?.code ?? 'ok'}`)
  expect({ label, name, code: error?.code ?? null }).toEqual({ label, name, code: null })
  expect(ms).toBeLessThan(LIMIT_MS)
  return data as Judged
}

const preview = (label: string, db: LedgerDb, job: Job) => timed(label, db, 'preview_import', { p_job: job })
const save = (label: string, db: LedgerDb, job: Job, comparison: string) =>
  timed(label, db, 'save_import', { p_generation: db.generation, p_job: job, p_comparison: comparison })

async function owner() {
  const user = await createTestUser()
  await issueLedger(user.userId)
  const db = await openLedger(user.accessToken)
  const bank = await registerInstrument(db, db.generation, { requestId: randomUUID(), institution: 'hana_bank', alias: '계좌' })
  return { userId: user.userId, db, bank }
}

/** 본인 자료의 건수와 내용 지문. 미리보기와 재전송이 아무것도 바꾸지 않는지 본다. */
async function ledgerState(userId: string) {
  const { rows } = await adminQuery<{ entries: number; evidence: number; batches: number; jobs: number; digest: string }>(
    `select (select count(*)::int from public.entries where owner_id = $1) as entries,
       (select count(*)::int from public.evidence where owner_id = $1) as evidence,
       (select count(*)::int from public.batches where owner_id = $1) as batches,
       (select count(*)::int from public.import_jobs where owner_id = $1) as jobs,
       md5(concat((select string_agg(e::text, '|' order by e.id) from public.entries e where owner_id = $1),
         (select string_agg(e::text, '|' order by e.batch_id, e.row_no) from public.evidence e where owner_id = $1),
         (select string_agg(b::text, '|' order by b.id) from public.batches b where owner_id = $1),
         (select string_agg(j::text, '|' order by j.id) from public.import_jobs j where owner_id = $1))) as digest`,
    [userId],
  )
  return rows[0]
}

const analyze = () => adminQuery(`analyze ${TABLES.join(', ')}`)
const setAutovacuum = (sql: string) => adminQuery(TABLES.map((table) => `alter table ${table} ${sql}`).join('; '))

async function recordStatistics(label: string) {
  if (!process.env.MEASURE_OUT) return
  const { rows } = await adminQuery(
    `select current_setting('autovacuum') as autovacuum, c.reloptions, c.reltuples::int as estimated, s.analyze_count::int,
       s.autoanalyze_count::int, (select count(*)::int from public.evidence) as actual
     from pg_class c join pg_stat_user_tables s on s.relid = c.oid where c.oid = 'public.evidence'::regclass`,
  )
  record(`${label} evidence 통계 ${JSON.stringify(rows[0])}`)
}

beforeAll(() => {
  process.env.NEXT_PUBLIC_SUPABASE_URL = process.env.MONEYFIT_TEST_API_URL
  process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY = process.env.MONEYFIT_TEST_PUBLISHABLE_KEY
})
afterAll(() => setAutovacuum('reset (autovacuum_enabled)'))

type Statistics = '갱신 전' | '갱신 후' | '자동 갱신'

/** 통계에 거래 한 건만 있는 상태를 만든다. ‘자동 갱신’은 표 설정을 그대로 두고 나머지는 시험 도중 갱신되지 않게 고정한다. */
async function pinStatistics(statistics: Statistics) {
  await setAutovacuum(statistics === '자동 갱신' ? 'reset (autovacuum_enabled)' : 'set (autovacuum_enabled = false)')
  await analyze()
}

describe('기간이 겹치는 파일을 되풀이한 뒤 새 출금 한 건을 더한다', () => {
  it.each<{ total: number; statistics: Statistics }>([
    { total: 966, statistics: '갱신 전' },
    { total: 966, statistics: '갱신 후' },
    { total: MAX_JOB_ROWS, statistics: '갱신 전' },
    { total: MAX_JOB_ROWS, statistics: '갱신 후' },
    { total: MAX_JOB_ROWS, statistics: '자동 갱신' },
  ])('통계 $statistics · $total 행', async ({ total, statistics }) => {
    const label = `${total}행 ${statistics}`
    const { userId, db, bank } = await owner()
    const base = rowsOf(total - 1)

    // 첫 출금 한 건만 저장한 때의 통계에서 시작한다.
    const first = jobOf(bank, 365, base.slice(0, 1))
    await save(`${label} 첫 행`, db, first, (await preview(`${label} 첫 행`, db, first)).comparison)
    await pinStatistics(statistics)
    for (const [step, until] of [['첫 저장', 365], ['같은 파일', 365], ['기간 겹침', 366]] as const) {
      const job = jobOf(bank, until, base)
      await save(`${label} ${step}`, db, job, (await preview(`${label} ${step}`, db, job)).comparison)
    }
    if (statistics === '갱신 후') await analyze()
    await recordStatistics(label)

    const { rows: entries } = await adminQuery<{ id: string }>('select id from public.entries where owner_id = $1', [userId])
    const before = await ledgerState(userId)
    expect(before).toMatchObject({ entries: total - 1, evidence: (total - 1) * 3 + 1, batches: 4, jobs: 4 })

    const job = jobOf(bank, 367, [...base, withdrawal(total, 366, 1000)])
    const judged = await preview(`${label} 새 행`, db, job)
    expect(await ledgerState(userId)).toEqual(before)
    const rows = judged.batches[0].rows
    expect(rows.slice(0, -1).every((row) => row.outcome === 'existing' && row.reason === 'occurrence')).toBe(true)
    expect(rows.at(-1)).toMatchObject({ outcome: 'new', reason: null })
    // 기존 거래 하나에 행 하나씩 연결된다.
    expect(rows.slice(0, -1).map((row) => row.entryRef).sort()).toEqual(entries.map((entry) => entry.id).sort())

    await recordStatistics(label)
    expect(await save(`${label} 새 행`, db, job, judged.comparison)).toMatchObject({
      status: 'saved',
      total: { newEntries: 1, existingRows: total - 1, outflowDeltaKrw: '1000', spendingDeltaKrw: '0' },
    })
    const after = await ledgerState(userId)
    expect(after).toMatchObject({ entries: total, evidence: (total - 1) * 3 + 1 + total, batches: 5, jobs: 5 })
    const outflow = base.reduce((sum, row) => sum + Number(row.amountKrw), 1000)
    expect(await getSpendingTotals(db)).toMatchObject({ spend_krw: '0', outflow_krw: String(outflow), entry_count: total })

    expect(await save(`${label} 재전송`, db, job, judged.comparison)).toMatchObject({ status: 'already_saved' })
    expect(await ledgerState(userId)).toEqual(after)
  }, 120_000)
})

it(`취소한 ${MAX_JOB_ROWS}행을 기간이 다른 파일로 다시 가져와도 통계 갱신 전 제한 안에서 원래 거래를 모두 되찾는다`, async () => {
  const label = '되찾기'
  const { userId, db, bank } = await owner()
  const other = await registerInstrument(db, db.generation, { requestId: randomUUID(), institution: 'hana_bank', alias: '다른 계좌' })
  const stranger = await owner()
  const base = rowsOf(MAX_JOB_ROWS)
  await pinStatistics('갱신 전')

  // 같은 내용을 본인의 두 계좌와 다른 사용자에게 저장하고 모두 취소한다. 되찾을 후보는 같은 계좌의 거래뿐이다.
  const jobs = [[db, jobOf(bank, 365, base)], [db, jobOf(other, 365, base)], [stranger.db, jobOf(stranger.bank, 365, base)]] as const
  for (const [who, job] of jobs) await save(label, who, job, (await preview(label, who, job)).comparison)
  const { rows: mine } = await adminQuery<{ entry_id: string }>(
    'select entry_id from public.evidence where owner_id = $1 and batch_id = $2',
    [userId, jobs[0][1].batches[0].batchId],
  )
  for (const [who, job] of jobs) {
    await cancelImportJob(who, who.generation, job.jobId, (await previewCancel(who, { jobId: job.jobId })).comparison)
  }
  await recordStatistics(label)

  const again = jobOf(bank, 366, base)
  const judged = await preview(`${label} 다시 가져오기`, db, again)
  expect(judged.batches[0].rows.every((row) => row.outcome === 'new' && row.reason === 'reused')).toBe(true)
  expect(judged.batches[0].rows.map((row) => row.entryRef).sort()).toEqual(mine.map((row) => row.entry_id).sort())
  expect(await save(`${label} 다시 가져오기`, db, again, judged.comparison)).toMatchObject({
    status: 'saved',
    total: { newEntries: 0, reusedEntries: MAX_JOB_ROWS },
  })
}, 120_000)
