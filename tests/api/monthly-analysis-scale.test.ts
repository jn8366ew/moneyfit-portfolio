// 월별 분석(8-A)의 대량 자료. 한 달 1,000건 초과와 누적 500·5,000·15,000건에서 결과와 시간을 본다.
// 로그인 사용자 역할의 문장 제한(로컬 기본 8초) 안에 끝나는지 확인하고 시간과 실행 계획을 출력한다. 자료는 모두 가상 값이다.
import { randomUUID } from 'node:crypto'
import type { QueryResult } from 'pg'
import { beforeAll, expect, it, vi } from 'vitest'
import { countReviewEntries, getSpendingTotals, listEntriesInPeriod } from '../../src/server/db/entries'
import { listImportHistory, previewImport, saveImport } from '../../src/server/db/imports'
import { registerInstrument } from '../../src/server/db/instruments'
import { openLedger } from '../../src/server/db/ledger'
import { loadMonthlyAnalysis } from '../../src/server/monthly-analysis'
import { adminQuery, createTestUser, issueLedger } from '../support/local-stack'

vi.mock('server-only', () => ({}))

const LIMIT_MS = 8_000

beforeAll(() => {
  process.env.NEXT_PUBLIC_SUPABASE_URL = process.env.MONEYFIT_TEST_API_URL
  process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY = process.env.MONEYFIT_TEST_PUBLISHABLE_KEY
})

async function ledgerUser() {
  const user = await createTestUser()
  await issueLedger(user.userId)
  const db = await openLedger(user.accessToken)
  const card = await registerInstrument(db, db.generation, { requestId: randomUUID(), institution: 'hyundai_card', alias: '카드' })
  const bank = await registerInstrument(db, db.generation, { requestId: randomUUID(), institution: 'hana_bank', alias: '계좌' })
  return { db, card, bank }
}

async function timed<T>(call: () => Promise<T>): Promise<{ value: T; ms: number }> {
  const started = performance.now()
  const value = await call()
  return { value, ms: Math.round(performance.now() - started) }
}

it('한 달에 1,000건이 넘어도 모두 한 번씩 집계한다', async () => {
  const { db, card } = await ledgerUser()
  const rows = Array.from({ length: 1205 }, (_, i) => ({
    rowNo: i + 1, day: `2026-12-${String((i % 31) + 1).padStart(2, '0')}`, timeKey: '09:30', merchant: `가상 ${i}`, kind: 'purchase', status: 'confirmed',
    amountKrw: String(1000 + i), originalAmount: null, originalCurrency: null, bankOutflow: false, approvalNo: null,
  }))
  const batch = { batchId: randomUUID(), instrumentId: card, rangeStart: '2026-12-01', rangeEnd: '2027-01-01', fullRange: true, parserVersion: 'fixture-1', rows }
  const input = { jobId: randomUUID(), batches: [batch] }
  const { comparison } = await previewImport(db, input)
  expect((await saveImport(db, db.generation, input, comparison)).status).toBe('saved')

  const { spending, review, entries } = await loadMonthlyAnalysis(db, '2026-12', '2027-01-15')
  // 1000 × 1205 + (0 + … + 1204)
  expect([spending.total.amountKrw, spending.total.count]).toEqual(['1930410', 1205])
  expect(new Set(entries.map((entry) => entry.id)).size).toBe(1205)
  expect([review.count, review.totalCount]).toEqual([1205, 1205])
}, 60_000)

/**
 * 거래 번호 (from, until]을 24개월(2025-01~2026-12)에 고르게 넣는다. 세 건 중 두 건은 카드 구매, 한 건은 은행 출금이다.
 * 짝수 번호는 같은 달을 다시 가져온 두 번째 파일에도 근거가 있어 활성 근거는 거래의 1.5배다.
 */
async function seed(owner: string, card: string, bank: string, from: number, until: number) {
  const id = (key: string) => `md5($1::text || ${key})::uuid`
  if (from === 0) {
    const files = `generate_series(0, 23) m cross join (values ('c', $2::uuid), ('b', $3::uuid)) i(code, instrument) cross join generate_series(1, 2) copy`
    const key = `m || i.code || copy`
    await adminQuery(`insert into public.import_jobs (owner_id, id, request_digest, result) select $1::uuid, ${id(`'job' || ${key}`)}, '\\x00', '{}'
      from ${files}`, [owner, card, bank])
    await adminQuery(`insert into public.batches (owner_id, id, source, job_id, instrument_id, range_start, range_end, full_range, parser_version, content_digest)
      select $1::uuid, ${id(`'batch' || ${key}`)}, 'file', ${id(`'job' || ${key}`)}, i.instrument,
        (date '2025-01-01' + make_interval(months => m))::date, (date '2025-01-01' + make_interval(months => m + 1))::date, true, 'fixture-1', '\\x00'
      from ${files}`, [owner, card, bank])
  }
  await adminQuery(`insert into public.entries (owner_id, id) select $1::uuid, ${id(`'entry' || n`)} from generate_series($2::int + 1, $3::int) n`, [owner, from, until])
  await adminQuery(`insert into public.evidence (owner_id, batch_id, row_no, entry_id, day, time_key, merchant, kind, status, amount_krw, bank_outflow, occurrence)
    select $1::uuid, ${id(`'batch' || n % 24 || case when is_bank then 'b' else 'c' end || copy`)}, n, ${id(`'entry' || n`)},
      (date '2025-01-01' + make_interval(months => n % 24, days => (n / 24) % 28))::date, case when is_bank then '09:30:00' else '09:30' end, 'market ' || n,
      (case when is_bank then 'unresolved' else 'purchase' end)::public.entry_kind, 'confirmed', 1000 + n, is_bank, 1
    from generate_series($2::int + 1, $3::int) n cross join lateral (select (n / 24) % 3 = 2 as is_bank) k cross join generate_series(1, 2) copy
    where copy = 1 or n % 2 = 0`, [owner, from, until])
}

/** 시험 자료의 규칙만으로 계산한 12월(24번째 달)의 값 */
function expected(count: number) {
  const numbers = Array.from({ length: count }, (_, i) => i + 1)
  const december = numbers.filter((n) => n % 24 === 23)
  const isBank = (n: number) => Math.floor(n / 24) % 3 === 2
  const sum = (list: number[]) => String(list.reduce((total, n) => total + 1000 + n, 0))
  return {
    entries: december.length,
    spending: sum(december.filter((n) => !isBank(n))),
    outflow: sum(december.filter(isBank)),
    // 카드 구매는 모두 미분류, 은행 출금은 모두 용도 미확인이다.
    review: december.length,
    totalReview: count,
  }
}

it('통계에 아직 없는 원장도 한 달 조회와 전체 합계가 8초 안에 끝난다', async () => {
  // 다른 원장만 있을 때 갱신한 통계로 15,000건을 읽는다. 거래와 근거를 전부 서로 견주는 계획이 뽑히면 시간 제한에 걸린다.
  const other = await ledgerUser()
  await seed(other.db.userId, other.card, other.bank, 0, 15_000)
  const { db, card, bank } = await ledgerUser()
  await adminQuery('analyze public.entries, public.evidence, public.batches')
  await seed(db.userId, card, bank, 0, 15_000)
  const month = await timed(() => listEntriesInPeriod(db, '2026-12-01', '2027-01-01'))
  expect(month.value).toHaveLength(expected(15_000).entries)
  expect(month.ms).toBeLessThan(LIMIT_MS)
  expect(await getSpendingTotals(db)).toMatchObject({ entry_count: 15_000 })
}, 60_000)

/** 로그인 사용자 역할과 행 보안으로 실행한 조회 계획. API가 만드는 문장과 같은 조건이다. */
async function explain(owner: string, query: string): Promise<string[]> {
  const claims = JSON.stringify({ sub: owner, role: 'authenticated' })
  const results = (await adminQuery(`begin; set local role authenticated; select set_config('request.jwt.claims', '${claims}', true);
    explain (analyze, buffers, costs off) ${query}; rollback`)) as unknown as QueryResult<{ 'QUERY PLAN': string }>[]
  return results[3].rows.map((row) => row['QUERY PLAN'])
}

it('누적 500·5,000·15,000건에서 한 달 분석이 맞고 요청마다 8초 안에 끝난다', async () => {
  const { db, card, bank } = await ledgerUser()
  const owned = `from public.effective_entries where owner_id = '${db.userId}'`
  const monthQuery = `select * ${owned} and ((day >= '2026-12-01' and day < '2027-01-01') or (outflow_day >= '2026-12-01' and outflow_day < '2027-01-01'))
    order by day desc, entry_id limit 1000`
  const reviewQuery = `select count(*) ${owned} and status = 'confirmed' and hold_state is null
    and ((kind = 'purchase' and category_id is null) or (kind = 'unresolved' and outflow_krw is not null))`

  let seeded = 0
  for (const count of [500, 5_000, 15_000]) {
    await seed(db.userId, card, bank, seeded, count)
    seeded = count
    // 많이 넣은 직후에는 통계가 낡아 계획이 달라질 수 있어 갱신 전후를 모두 잰다.
    for (const statistics of ['갱신 전', '갱신 후']) {
      if (statistics === '갱신 후') await adminQuery('analyze public.entries, public.evidence, public.batches')
      const runs = []
      for (let i = 0; i < 3; i++) runs.push(await timed(() => loadMonthlyAnalysis(db, '2026-12', '2027-01-15')))
      const parts = {
        month: (await timed(() => listEntriesInPeriod(db, '2026-12-01', '2027-01-01'))).ms,
        review: (await timed(() => countReviewEntries(db))).ms,
        history: (await timed(() => listImportHistory(db))).ms,
      }
      console.log(`누적 ${count}건 · 통계 ${statistics}: 전체 ${runs.map((run) => run.ms).join('/')}ms, 단독 월 거래 ${parts.month}ms(요청 2회), 확인 필요 ${parts.review}ms, 이력 ${parts.history}ms`)
      for (const { value, ms } of runs) {
        const { spending, outflow, review, entries } = value
        expect({
          entries: entries.length, spending: spending.total.amountKrw, outflow: outflow.total.amountKrw, review: review.count, totalReview: review.totalCount,
        }).toEqual(expected(count))
        expect(ms).toBeLessThan(LIMIT_MS)
      }
    }
    for (const [name, query] of [['월 거래', monthQuery], ['확인 필요', reviewQuery]]) {
      console.log(`누적 ${count}건 · ${name} 실행 계획\n${(await explain(db.userId, query)).join('\n')}`)
    }
  }
}, 240_000)
