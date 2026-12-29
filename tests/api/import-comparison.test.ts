// 가져오기 화면의 상태 규칙과 실제 서버 동작을 로컬 스택에 연결해 확인한다. 쿠키 저장소만 가상이다. 가상 CSV만 쓴다.
// 기존 거래는 DB의 저장 함수로 준비한다. 화면의 저장·이력·취소는 import-flow.test.ts가 확인한다.
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { beforeAll, beforeEach, expect, it, vi } from 'vitest'
import type { ImportJob, ImportState } from '../../src/app/import/import-state'
import type { LoadedFile } from '../../src/app/import/load-files'
import { readFinancialFile } from '../../src/domain/financial-files/read'
import type { LedgerComparison } from '../../src/domain/import-comparison'
import { adminQuery, createTestUser, issueLedger } from '../support/local-stack'

vi.mock('server-only', () => ({}))
const session = vi.hoisted(() => ({ token: undefined as string | undefined }))
vi.mock('next/headers', () => ({
  cookies: async () => ({ get: (name: string) => (name === 'mf-access' && session.token ? { value: session.token } : undefined) }),
}))

const { compareWithLedger, registerInstitution } = await import('../../src/app/import-actions')
const { importReducer, initialImportState, runCompare } = await import('../../src/app/import/import-state')
const { loadImportSetup } = await import('../../src/server/import-setup')
const { openLedger } = await import('../../src/server/db/ledger')
const { saveImport } = await import('../../src/server/db/imports')

type TestUser = Awaited<ReturnType<typeof createTestUser>>
let user: TestUser

const CARD_A = { start: '2026-02-21', end: '2026-03-16' }
const CARD_B = { start: '2026-03-10', end: '2026-04-03' }

function file(name: string, period = { start: '', end: '' }, edit = (text: string) => text): LoadedFile {
  const bytes = readFileSync(new URL(`../fixtures/financial-files/${name}`, import.meta.url))
  const source = name.startsWith('hana') ? new TextEncoder().encode(edit(bytes.toString('utf8'))) : new Uint8Array(bytes)
  return { id: randomUUID(), name, period, result: readFinancialFile(source) }
}

/** 화면이 여는 상태에서 파일을 넣고 대조까지 진행한다. 서버로 보낸 작업도 돌려준다. */
async function compare(files: LoadedFile[], overrides: Partial<ImportState> = {}) {
  const box = { state: { ...initialImportState(await loadImportSetup(await openLedger(user.accessToken))), files, fullRange: true, ...overrides } }
  const sent: ImportJob[] = []
  await runCompare(box.state, {
    compare: (job) => {
      sent.push(job)
      return compareWithLedger(job)
    },
    dispatch: (action) => void (box.state = importReducer(box.state, action)),
    newId: randomUUID,
  })
  return { comparison: box.state.comparison, job: sent[0] }
}

function resultOf({ comparison }: Awaited<ReturnType<typeof compare>>): LedgerComparison {
  if (comparison?.status !== 'done') throw new Error(`대조하지 못했다: ${JSON.stringify(comparison?.status)}`)
  return comparison.result
}

/** 준비용 저장. 미리보기와 같은 작업을 DB 저장 함수로 넣는다. */
async function seed(files: LoadedFile[]) {
  const compared = await compare(files)
  const { generation, comparison } = resultOf(compared)
  await expect(saveImport(await openLedger(user.accessToken), generation, compared.job, comparison)).resolves.toMatchObject({ status: 'saved' })
}

async function register() {
  await expect(registerInstitution({ institution: 'hyundai_card', generation: 1 })).resolves.toMatchObject({ ok: true })
  await expect(registerInstitution({ institution: 'hana_bank', generation: 1 })).resolves.toMatchObject({ ok: true })
}

/** 원장 자료 전체의 지문. 건수가 같아도 내용이 바뀌면 달라진다. */
async function ledgerDigest(userId: string) {
  const parts = await Promise.all(
    ['ledgers', 'instruments', 'import_jobs', 'batches', 'entries', 'evidence'].map(async (table) => {
      const { rows } = await adminQuery<{ n: number; digest: string }>(
        `select count(*)::int as n, md5(coalesce(string_agg(t::text, '|' order by t::text), '')) as digest from public.${table} t where owner_id = $1`,
        [userId],
      )
      return [table, rows[0].n, rows[0].digest]
    }),
  )
  return parts
}

beforeAll(() => {
  process.env.NEXT_PUBLIC_SUPABASE_URL = process.env.MONEYFIT_TEST_API_URL
  process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY = process.env.MONEYFIT_TEST_PUBLISHABLE_KEY
})

beforeEach(async () => {
  user = await createTestUser()
  await issueLedger(user.userId)
  session.token = user.accessToken
})

it('미로그인·미승인·다른 사용자의 수단은 대조하거나 등록할 수 없다', async () => {
  await register()
  const { job } = await compare([file('hyundai-card-a.csv', CARD_A)])

  session.token = undefined
  await expect(compareWithLedger(job)).resolves.toEqual({ ok: false, error: 'signed_out' })
  await expect(registerInstitution({ institution: 'hyundai_card', generation: 1 })).resolves.toEqual({ ok: false, error: 'signed_out' })

  const pending = await createTestUser()
  session.token = pending.accessToken
  await expect(compareWithLedger(job)).resolves.toEqual({ ok: false, error: 'not_approved' })
  await expect(registerInstitution({ institution: 'hyundai_card', generation: 1 })).resolves.toEqual({ ok: false, error: 'not_approved' })

  // 승인된 다른 사용자가 남의 수단 ID를 보내도 내용을 돌려주지 않는다.
  const other = await createTestUser()
  await issueLedger(other.userId)
  session.token = other.accessToken
  await expect(compareWithLedger(job)).resolves.toEqual({ ok: false, error: 'changed' })
  expect((await loadImportSetup(await openLedger(other.accessToken))).instruments).toEqual([])
})

it('등록은 재전송해도, 두 탭에서 동시에 눌러도 기관마다 한 건이고 다음부터 자동으로 연결된다', async () => {
  expect((await loadImportSetup(await openLedger(user.accessToken))).instruments).toEqual([])
  const results = await Promise.all(Array.from({ length: 5 }, () => registerInstitution({ institution: 'hyundai_card', generation: 1 })))
  results.push(await registerInstitution({ institution: 'hyundai_card', generation: 1 }))
  const ids = results.map((result) => (result.ok ? result.instruments.map((instrument) => instrument.instrument_id) : []))
  expect(new Set(ids.map((list) => list.join())).size).toBe(1)
  expect(ids[0]).toHaveLength(1)

  const { job } = await compare([file('hyundai-card-a.csv', CARD_A)])
  expect(job.batches[0].instrumentId).toBe(ids[0][0])
})

it('첫 가져오기는 카드 단독, 계좌 단독, 두 파일 동시를 모두 신규로 판정하고 소비와 출금을 나눈다', async () => {
  await register()
  const card = resultOf(await compare([file('hyundai-card-a.csv', CARD_A)]))
  expect(card).toMatchObject({ counts: { new: 10, existing: 0, error: 0 }, spendingDeltaKrw: '1773100', outflowDeltaKrw: null })

  const bank = resultOf(await compare([file('hana-bank-a.csv')]))
  expect(bank).toMatchObject({
    counts: { new: 13, existing: 0, error: 0 },
    spendingDeltaKrw: '16000',
    outflowDeltaKrw: '2081500',
    unresolved: { count: 9, amountKrw: '1265500' },
  })

  const both = resultOf(await compare([file('hyundai-card-a.csv', CARD_A), file('hana-bank-a.csv')]))
  expect(both).toMatchObject({ counts: { new: 23, existing: 0, error: 0 }, spendingDeltaKrw: '1789100', outflowDeltaKrw: '2081500' })
})

it('같은 파일은 모두 기존이고, 기간이 겹치는 파일은 겹친 거래만 기존이며 같은 내용의 반복 거래를 합치지 않는다', async () => {
  await register()
  expect((await loadImportSetup(await openLedger(user.accessToken))).firstImport).toBe(true)
  await seed([file('hyundai-card-a.csv', CARD_A), file('hana-bank-a.csv')])
  expect((await loadImportSetup(await openLedger(user.accessToken))).firstImport).toBe(false)

  const again = resultOf(await compare([file('hyundai-card-a.csv', CARD_A), file('hana-bank-a.csv')]))
  expect(again).toMatchObject({
    counts: { new: 0, existing: 23, error: 0 },
    spendingDeltaKrw: '0',
    outflowDeltaKrw: '0',
    unresolved: { count: 0, amountKrw: '0' },
  })

  // 겹치는 구간: 카드 5건(같은 분의 같은 결제 2건 포함), 계좌 6건(같은 초의 같은 출금 2건 포함)
  const overlap = await compare([file('hyundai-card-b.csv', CARD_B), file('hana-bank-b.csv')])
  const result = resultOf(overlap)
  expect(result).toMatchObject({
    counts: { new: 7, existing: 11, error: 0 },
    spendingDeltaKrw: '471800',
    outflowDeltaKrw: '600300',
    changed: 0,
    restore: { required: false },
  })
  const repeated = overlap.job.batches.flatMap((batch) =>
    batch.rows
      .filter((row) => (row.day === '2026-03-10' && row.timeKey === '08:07') || (row.day === '2026-03-18' && row.timeKey === '14:22:09'))
      .map((row) => result.files.find((judged) => judged.batchId === batch.batchId)?.rows.find((judged) => judged.rowNo === row.rowNo)?.outcome),
  )
  expect(repeated).toEqual(['existing', 'existing', 'existing', 'existing'])
})

it('오류 파일은 빼고 정상 파일만 대조하며, 서버가 거절한 파일도 다른 파일을 막지 않는다', async () => {
  await register()
  const broken = file('hana-bank-a.csv', undefined, (text) => text.replace('2081500', '1'))
  const partial = await compare([broken, file('hyundai-card-a.csv', CARD_A)])
  expect(partial.job.batches).toHaveLength(1)
  expect(resultOf(partial)).toMatchObject({ counts: { new: 10, existing: 0, error: 0 } })

  // 화면을 거치지 않고 조작한 요청: 계좌 파일의 한 행이 조회 기간 밖이다.
  const { job } = await compare([file('hyundai-card-a.csv', CARD_A), file('hana-bank-a.csv')])
  const tampered = structuredClone(job)
  tampered.batches[1].rows[0].day = '2027-01-01'
  await expect(compareWithLedger(tampered)).resolves.toMatchObject({
    ok: true,
    comparison: { counts: { new: 10, existing: 0, error: 13 }, spendingDeltaKrw: '1773100', outflowDeltaKrw: null },
  })
  // 허용하지 않은 열이 섞인 파일은 그 파일만 거절한다.
  const extra = structuredClone(job) as unknown as { batches: { rows: Record<string, unknown>[] }[] }
  extra.batches[1].rows[0].balance = '6530500'
  await expect(compareWithLedger(extra)).resolves.toMatchObject({ ok: true, comparison: { counts: { new: 10, error: 13 } } })
})

it('취소한 거래와 승인번호가 다르면 복구 확인 대상으로 알린다', async () => {
  await register()
  await seed([file('hyundai-card-a.csv', CARD_A)])
  await adminQuery('update public.batches set active = false where owner_id = $1', [user.userId])
  const changed = file('hyundai-card-a.csv', CARD_A)
  if (!changed.result.ok || changed.result.statement.institution !== 'hyundai_card') throw new Error('카드 파일이 아니다')
  const target = changed.result.statement.rows[0]
  target.approvalNo = '99999999'
  const result = resultOf(await compare([changed]))
  // 승인번호를 바꾼 한 건, 그리고 같은 분의 같은 결제 두 건은 어느 취소 거래인지 정할 수 없다.
  expect(result.restore).toMatchObject({ required: true, rowCount: 3 })
  expect(result.restore.groups).toContainEqual({ batchId: result.files[0].batchId, rowNos: [target.rowNo], cause: 'approval_conflict' })
  expect(result.files[0].rows.filter((row) => row.reason === 'reused')).toHaveLength(7)
})

it('대조는 여러 번 해도 원장 자료의 내용을 바꾸지 않는다', async () => {
  await register()
  await seed([file('hyundai-card-a.csv', CARD_A)])
  const before = await ledgerDigest(user.userId)
  expect(before.find(([table]) => table === 'entries')?.[1]).toBe(10)
  await compare([file('hyundai-card-b.csv', CARD_B), file('hana-bank-a.csv')])
  await compare([file('hyundai-card-a.csv', CARD_A)])
  expect(await ledgerDigest(user.userId)).toEqual(before)
})
