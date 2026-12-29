// 취소 영향을 화면용으로 줄이는 규칙. 확인값을 그대로 보존하고 모르는 금액을 0원으로 만들지 않는지 본다.
import { describe, expect, it } from 'vitest'
import type { CancelPreview } from '../../server/db/imports'
import { MAX_CANCEL_ITEMS, summarizeCancel } from '../import-cancel'

const entry = (entryId: string, amountKrw: string, kind = 'purchase', outflowKrw: string | null = null) => ({
  entryId,
  day: '2026-03-02',
  timeKey: '09:30',
  merchant: '가상상점',
  amountKrw,
  kind,
  status: 'confirmed',
  instrumentId: 'c1',
  outflowKrw,
  outflowDay: outflowKrw === null ? null : '2026-03-02',
})
const preview = (overrides: Record<string, unknown> = {}) =>
  ({
    generation: 3,
    comparison: 'b'.repeat(64),
    jobId: 'j1',
    batchIds: ['f1'],
    removed: [],
    changed: [],
    totals: { before: { entryCount: 5, spendingKrw: '9000', outflowKrw: '30000' }, after: { entryCount: 3, spendingKrw: '4500', outflowKrw: null } },
    jobStatus: { before: 'active', after: 'partially_cancelled' },
    ...overrides,
  }) as unknown as CancelPreview

describe('summarizeCancel', () => {
  it('확인값과 남는 거래, 사라지는 소비와 출금을 따로 돌려준다', () => {
    expect(summarizeCancel(preview({ removed: [entry('e1', '4500'), entry('e2', '30000', 'unresolved', '30000')] }))).toEqual({
      generation: 3,
      comparison: 'b'.repeat(64),
      fileCount: 1,
      removed: {
        count: 2,
        spendingKrw: '4500',
        outflowKrw: '30000',
        unresolvedCount: 1,
        items: [
          { day: '2026-03-02', merchant: '가상상점', amountKrw: '4500' },
          { day: '2026-03-02', merchant: '가상상점', amountKrw: '30000' },
        ],
      },
      changed: { count: 0, items: [] },
      remaining: { entryCount: 3, spendingKrw: '4500', outflowKrw: null },
    })
  })

  it('용도를 모르는 출금만 사라지면 소비는 모름, 카드 거래만이면 출금은 해당 없음이다', () => {
    expect(summarizeCancel(preview({ removed: [entry('e1', '30000', 'unresolved', '30000')] })).removed).toMatchObject({ spendingKrw: null, outflowKrw: '30000' })
    expect(summarizeCancel(preview({ removed: [entry('e1', '4500')] })).removed).toMatchObject({ spendingKrw: '4500', outflowKrw: null })
  })

  it('본인 이체와 카드대금은 소비에 넣지 않고 환불은 뺀다', () => {
    const removed = [entry('e1', '9000'), entry('e2', '1000', 'refund'), entry('e3', '50000', 'own_transfer', '50000')]
    expect(summarizeCancel(preview({ removed })).removed).toMatchObject({ spendingKrw: '8000', outflowKrw: '50000' })
  })

  it('달라지는 거래는 전후 값을 보여 주고 목록은 상한까지만, 건수와 합계는 전체로 센다', () => {
    const { entryId, ...before } = entry('e1', '9000')
    const removed = Array.from({ length: MAX_CANCEL_ITEMS + 5 }, (_, i) => entry(`r${i}`, '100'))
    const effect = summarizeCancel(preview({ removed, changed: [{ entryId, before, after: { ...before, amountKrw: '7000' } }] }))
    expect(effect.changed).toEqual({
      count: 1,
      items: [{ before: { day: '2026-03-02', merchant: '가상상점', amountKrw: '9000' }, after: { day: '2026-03-02', merchant: '가상상점', amountKrw: '7000' } }],
    })
    expect(effect.removed.items).toHaveLength(MAX_CANCEL_ITEMS)
    expect(effect.removed).toMatchObject({ count: MAX_CANCEL_ITEMS + 5, spendingKrw: String((MAX_CANCEL_ITEMS + 5) * 100) })
  })
})
