// 가져오기 작업의 행 수 상한(MAX_JOB_ROWS). 상한에 맞춘 가상 자료를 겹치는 기간으로 되풀이해 저장해도 요청 크기와
// 처리 시간이 한도 안인지 본다. MEASURE_ROWS=1000,4000 처럼 주면 그 크기로 재고, MEASURE_OUT 파일에 값을 남긴다.
import { randomUUID } from 'node:crypto'
import { appendFileSync } from 'node:fs'
import { beforeAll, expect, it, vi } from 'vitest'
import { MAX_JOB_ROWS } from '../../src/domain/import-job'
import { previewImport } from '../../src/server/db/imports'
import { registerInstrument } from '../../src/server/db/instruments'
import { openLedger } from '../../src/server/db/ledger'
import { createTestUser, issueLedger } from '../support/local-stack'

vi.mock('server-only', () => ({}))

/** 로그인 사용자 역할의 문장 제한(로컬 기본값) */
const STATEMENT_MS = 8_000
/** Next.js 서버 동작의 기본 본문 한도 */
const BODY_BYTES = 1024 * 1024

const sizes = process.env.MEASURE_ROWS?.split(',').map(Number) ?? [MAX_JOB_ROWS]
const dayOf = (offset: number) => new Date(Date.UTC(2026, 0, 1) + offset * 86_400_000).toISOString().slice(0, 10)
const pad = (n: number) => String(n).padStart(2, '0')

const rowsOf = (count: number, bank: boolean) =>
  Array.from({ length: count }, (_, i) => ({
    rowNo: i + 1,
    day: dayOf(i % 365),
    timeKey: `${pad(i % 24)}:${pad(i % 60)}${bank ? ':07' : ''}`,
    merchant: `가상상점 서울강남중앙점 ${i % 300}호`,
    kind: bank ? 'unresolved' : 'purchase',
    status: 'confirmed',
    amountKrw: String(1000 + i),
    originalAmount: null,
    originalCurrency: null,
    bankOutflow: bank,
    approvalNo: bank ? null : String(i).padStart(8, '0'),
  }))

beforeAll(() => {
  process.env.NEXT_PUBLIC_SUPABASE_URL = process.env.MONEYFIT_TEST_API_URL
  process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY = process.env.MONEYFIT_TEST_PUBLISHABLE_KEY
})

it.each(sizes)('작업 전체 %i행을 요청 1MB와 DB 문장 제한 안에서 판정하고 저장한다', async (size) => {
  const user = await createTestUser()
  await issueLedger(user.userId)
  const db = await openLedger(user.accessToken)
  const card = await registerInstrument(db, 1, { requestId: randomUUID(), institution: 'hyundai_card', alias: '카드' })
  const bank = await registerInstrument(db, 1, { requestId: randomUUID(), institution: 'hana_bank', alias: '계좌' })
  const jobOf = (until: number, extra = 0) => ({
    jobId: randomUUID(),
    batches: [
      { instrumentId: card, rows: rowsOf(size / 2 + extra, false) },
      { instrumentId: bank, rows: rowsOf(size / 2, true) },
    ].map((batch) => ({ ...batch, batchId: randomUUID(), rangeStart: dayOf(0), rangeEnd: dayOf(until), fullRange: true, parserVersion: 'scale-1' })),
  })

  // 빈 원장, 같은 파일, 조회 기간만 다른 파일(행마다 대응)의 순서로 근거를 쌓는다.
  for (const [name, until, outcome] of [
    ['빈 원장', 365, 'new'],
    ['같은 파일', 365, 'existing'],
    ['기간 겹침', 366, 'existing'],
  ] as const) {
    const input = jobOf(until)
    const bytes = Buffer.byteLength(JSON.stringify(input))
    const started = performance.now()
    const preview = await db.client.rpc('preview_import', { p_job: input })
    const previewMs = Math.round(performance.now() - started)
    const saveStarted = performance.now()
    const saved = preview.error
      ? null
      : await db.client.rpc('save_import', { p_generation: 1, p_job: input, p_comparison: preview.data.comparison })
    const saveMs = Math.round(performance.now() - saveStarted)
    if (process.env.MEASURE_OUT) {
      const codes = `${preview.error?.code ?? 'ok'}/${saved ? (saved.error?.code ?? 'ok') : '-'}`
      appendFileSync(process.env.MEASURE_OUT, `${size}행 ${name}: 요청 ${bytes}B, 미리보기 ${previewMs}ms, 저장 ${saveMs}ms (${codes})\n`)
    }
    expect(preview.error).toBeNull()
    const rows = (preview.data.batches as { rows: { outcome: string }[] }[]).flatMap((batch) => batch.rows)
    expect(rows.filter((row) => row.outcome === outcome)).toHaveLength(size)
    expect(saved?.error).toBeNull()
    expect(bytes).toBeLessThan(BODY_BYTES)
    expect(previewMs).toBeLessThan(STATEMENT_MS)
    expect(saveMs).toBeLessThan(STATEMENT_MS)
  }

  if (size === MAX_JOB_ROWS) await expect(previewImport(db, jobOf(366, 1))).rejects.toMatchObject({ code: 'TOO_LARGE' })
}, 120_000)
