import { randomUUID } from 'node:crypto'
import { beforeAll, expect, it } from 'vitest'
import { adminQuery, createAnonClient, createTestUser, issueLedger } from '../support/local-stack'

type TestUser = Awaited<ReturnType<typeof createTestUser>>

let a: TestUser
let b: TestUser

async function register(user: TestUser, institution = 'hyundai_card'): Promise<string> {
  const { data, error } = await user.client.rpc('register_instrument', {
    p_generation: 1,
    p_request_id: randomUUID(),
    p_institution: institution,
    p_alias: institution === 'hyundai_card' ? '카드' : '계좌',
  })
  if (error) throw error
  return data as string
}

// 같은 금융수단의 파일은 한 작업에 하나다. 기간이 없는 두 번째 파일은 다른 금융수단(계좌)에 둔다.
function job(instrumentId: string, otherInstrumentId: string) {
  return {
    jobId: randomUUID(),
    batches: [
      {
        batchId: randomUUID(),
        instrumentId,
        rangeStart: '2026-12-01',
        rangeEnd: '2026-12-15',
        fullRange: true,
        parserVersion: 'fixture-1',
        rows: [
          {
            rowNo: 1,
            day: '2026-12-09',
            timeKey: '09:30',
            merchant: 'cafe',
            kind: 'purchase',
            status: 'confirmed',
            amountKrw: '9007199254740993',
            originalAmount: null,
            originalCurrency: null,
            bankOutflow: false,
            approvalNo: '00412873',
          },
        ],
      },
      {
        batchId: randomUUID(),
        instrumentId: otherInstrumentId,
        rangeStart: null,
        rangeEnd: null,
        fullRange: true,
        parserVersion: 'fixture-1',
        rows: [],
      },
    ],
  }
}

beforeAll(async () => {
  ;[a, b] = await Promise.all([createTestUser(), createTestUser()])
  await Promise.all([issueLedger(a.userId), issueLedger(b.userId)])
})

it('로그인 사용자가 API로 미리보기하면 같은 입력에 같은 결과가 나오고 원장에 쓰지 않는다', async () => {
  const input = job(await register(a), await register(a, 'hana_bank'))
  const first = await a.client.rpc('preview_import', { p_job: input })
  const second = await a.client.rpc('preview_import', { p_job: input })
  expect(first.error).toBeNull()
  expect(second.data).toEqual(first.data)
  const [ok, missing] = input.batches.map((batch) => batch.batchId)
  expect(first.data).toMatchObject({
    generation: 1,
    batches: [
      { batchId: ok, status: 'ok', rows: [{ rowNo: 1, outcome: 'new', entryRef: `${ok}/1`, reason: null }] },
      { batchId: missing, status: 'error', reason: 'missing_range', rows: [] },
    ],
    summary: { new: { count: 1, amountKrw: '9007199254740993' } },
    entries: [{ entryRef: `${ok}/1`, before: null, after: { amountKrw: '9007199254740993' }, changed: false }],
    totals: { after: { spendingKrw: '9007199254740993', pendingKrw: null } },
  })
  expect(first.data.comparison).toMatch(/^[0-9a-f]{64}$/)
  // 철회한 승인·매입 후보, 시각 차이 알림, 보류 목록은 호환용 빈 배열로도 돌려주지 않는다.
  // restore(모호한 복구 대상)는 2026-12-21 오너 결정 Q1로 더했다. 처음 가져오는 자료라 확인할 것이 없다.
  expect(Object.keys(first.data).sort()).toEqual(['batches', 'comparison', 'entries', 'generation', 'restore', 'summary', 'totals'])
  expect(first.data.restore).toEqual({ required: false, rowCount: 0, groups: [] })
  const { rows } = await adminQuery(
    'select (select count(*) from public.batches where owner_id = $1)::int as batches, (select count(*) from public.entries where owner_id = $1)::int as entries',
    [a.userId],
  )
  expect(rows).toEqual([{ batches: 0, entries: 0 }])
})

it('남의 금융수단은 MF004이고 로그인하지 않으면 실행할 수 없다', async () => {
  const theirs = await register(b)
  const mine = await register(a, 'hana_bank')
  const other = await a.client.rpc('preview_import', { p_job: job(theirs, mine) })
  expect(other.error?.code).toBe('MF004')
  const anon = await createAnonClient().rpc('preview_import', { p_job: job(theirs, mine) })
  expect(anon.error?.code).toBe('42501')
})
