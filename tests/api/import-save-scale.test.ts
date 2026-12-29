// M1 회귀: 기간이 겹치는 965건짜리 은행 파일을 반복해서 저장한다. 미리보기와 저장을 각각 별도 요청으로 보내고
// 로그인 사용자 역할의 문장 제한(로컬 기본 8초) 안에서 끝나는지와 결과를 함께 본다. 자료는 모두 가상 값이며
// 저장소 pgTAP 도우미(pg_temp.w)와 같은 규칙으로 만든다. 날짜 인수는 2026-11-30 기준 일수이고 범위 끝은 제외다.
import { randomUUID } from 'node:crypto'
import { beforeAll, expect, it, vi } from 'vitest'
import { getSpendingTotals } from '../../src/server/db/entries'
import { registerInstrument } from '../../src/server/db/instruments'
import { type LedgerDb, openLedger } from '../../src/server/db/ledger'
import { adminQuery, createTestUser, issueLedger } from '../support/local-stack'

// Next.js는 서버 쪽에서 빈 모듈로 바꾼다. Vitest에는 그 조건이 없어 같은 일을 한다.
vi.mock('server-only', () => ({}))

const LIMIT_MS = 8_000
const BASE = Date.UTC(2026, 10, 30)
const dayOf = (offset: number) => new Date(BASE + offset * 86_400_000).toISOString().slice(0, 10)

/** 하나은행 출금 행. pg_temp.w(offset, amount)와 같은 값이다. */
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

// j = 1..965에 대해 pg_temp.w(1 - mod(j, 380), (1000 + j)::text). 약 13개월에 걸친 서로 다른 출금이다.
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

type Judged = {
  status?: string
  comparison: string
  batches: { status: string; reason: string | null; rows: { outcome: string; reason: string | null }[] }[]
  total?: { spendingDeltaKrw: string; outflowDeltaKrw: string; newEntries: number; existingRows: number }
}

/** 공개 RPC 한 번. 걸린 시간과 SQLSTATE를 함께 돌려준다(시간 초과는 57014). */
async function timed(db: LedgerDb, name: string, args: Record<string, unknown>) {
  const started = performance.now()
  const { data, error } = await db.client.rpc(name, args)
  return { data: data as Judged | null, code: error?.code ?? null, ms: Math.round(performance.now() - started) }
}

async function ledgerState(userId: string, batchId: string) {
  const { rows } = await adminQuery<{ entries: number; active: number; linked: string[] }>(
    `select (select count(*) from public.entries where owner_id = $1)::int as entries,
       (select count(*) from public.evidence e join public.batches b on b.owner_id = e.owner_id and b.id = e.batch_id
         where e.owner_id = $1 and b.active)::int as active,
       (select coalesce(array_agg(entry_id::text order by entry_id), '{}') from public.evidence
         where owner_id = $1 and batch_id = $2) as linked`,
    [userId, batchId],
  )
  return rows[0]
}

beforeAll(() => {
  process.env.NEXT_PUBLIC_SUPABASE_URL = process.env.MONEYFIT_TEST_API_URL
  process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY = process.env.MONEYFIT_TEST_PUBLISHABLE_KEY
})

it('M1: 965건 은행 파일 A·B(같은 내용)·C(범위만 변경)·D(범위 확장과 한 건 추가)를 각 요청 8초 안에 미리보고 저장한다', async () => {
  // 적용한 제한: 로그인 사용자 역할과 API 접속 역할의 statement_timeout이다. 다르면 시험 조건이 다르므로 먼저 확인한다.
  const { rows: roles } = await adminQuery<{ rolname: string; timeout: string | null }>(
    `select rolname, (select substring(c from 'statement_timeout=(.*)') from unnest(rolconfig) c
       where c like 'statement_timeout=%') as timeout
     from pg_roles where rolname in ('authenticated', 'authenticator') order by rolname`,
  )
  expect(roles).toEqual([
    { rolname: 'authenticated', timeout: '8s' },
    { rolname: 'authenticator', timeout: '8s' },
  ])

  const user = await createTestUser()
  await issueLedger(user.userId)
  const db = await openLedger(user.accessToken)
  const bank = await registerInstrument(db, db.generation, { requestId: randomUUID(), institution: 'hana_bank', alias: '계좌' })

  const a = batch(bank, -380, 32, ROWS)
  const steps = [
    { name: 'A', batch: a, expect: { new: 965, existing: 0, existingRows: 0, reason: null, entries: 965, active: 965, outflow: '1431095' } },
    {
      name: 'B',
      batch: { ...a, batchId: randomUUID() },
      expect: { new: 0, existing: 965, existingRows: 965, reason: 'same_file', entries: 965, active: 1930, outflow: '0' },
    },
    {
      name: 'C',
      batch: batch(bank, -380, 31, ROWS),
      expect: { new: 0, existing: 965, existingRows: 965, reason: 'occurrence', entries: 965, active: 2895, outflow: '0' },
    },
    {
      name: 'D',
      batch: batch(bank, -380, 33, [...ROWS, withdrawal(966, 32, '1000')]),
      expect: { new: 1, existing: 965, existingRows: 965, reason: 'occurrence', entries: 966, active: 3861, outflow: '1000' },
    },
  ]

  const timings: { step: string; previewMs: number; saveMs: number }[] = []
  let firstIds: string[] = []
  for (const step of steps) {
    const input = { jobId: randomUUID(), batches: [step.batch] }
    const preview = await timed(db, 'preview_import', { p_job: input })
    const save = preview.data
      ? await timed(db, 'save_import', { p_generation: db.generation, p_job: input, p_comparison: preview.data.comparison })
      : null
    timings.push({ step: step.name, previewMs: preview.ms, saveMs: save?.ms ?? -1 })
    console.log(`M1 ${step.name}: 미리보기 ${preview.ms}ms(${preview.code ?? 'ok'}), 저장 ${save?.ms ?? '-'}ms(${save?.code ?? 'ok'})`)

    expect({ step: step.name, code: preview.code }).toEqual({ step: step.name, code: null })
    expect(preview.ms).toBeLessThan(LIMIT_MS)
    const rows = preview.data!.batches[0].rows
    expect(preview.data!.batches[0].status).toBe('ok')
    expect({
      new: rows.filter((row) => row.outcome === 'new').length,
      existing: rows.filter((row) => row.outcome === 'existing').length,
      reasons: [...new Set(rows.filter((row) => row.outcome === 'existing').map((row) => row.reason))],
    }).toEqual({
      new: step.expect.new,
      existing: step.expect.existing,
      reasons: step.expect.reason ? [step.expect.reason] : [],
    })

    expect({ step: step.name, code: save!.code }).toEqual({ step: step.name, code: null })
    expect(save!.ms).toBeLessThan(LIMIT_MS)
    expect(save!.data).toMatchObject({
      status: 'saved',
      total: {
        spendingDeltaKrw: '0',
        outflowDeltaKrw: step.expect.outflow,
        newEntries: step.expect.new,
        existingRows: step.expect.existingRows,
      },
    })

    const state = await ledgerState(user.userId, step.batch.batchId)
    expect({ entries: state.entries, active: state.active }).toEqual({ entries: step.expect.entries, active: step.expect.active })
    // 기존 965건의 거래 ID가 유지된다. D는 새 거래 한 건이 더 붙는다.
    if (step.name === 'A') firstIds = state.linked
    else expect(state.linked.filter((id) => firstIds.includes(id))).toEqual(firstIds)
  }
  console.log(`M1 시간(ms): ${JSON.stringify(timings)}`)

  expect(await getSpendingTotals(db)).toMatchObject({ spend_krw: '0', outflow_krw: '1432095', entry_count: 966 })
}, 240_000)
