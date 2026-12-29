// 저장 결과를 화면용으로 줄이는 규칙. 저장 당시 값을 바꾸지 않고 모르는 금액을 0원으로 만들지 않는지 본다.
import { describe, expect, it } from 'vitest'
import type { ImportHistoryJob, ImportSaveResult } from '../../server/db/imports'
import { reflectedAmounts, savedFromHistory, savedFromResult } from '../import-result'

const JOB = '00000000-0000-4000-8000-00000000a001'
const PERIODS = [{ month: '2026-03', spendingBeforeKrw: null, spendingAfterKrw: '9000' }]

describe('저장 결과', () => {
  const result = {
    status: 'saved',
    jobId: JOB,
    generation: 1,
    batches: [],
    total: { spendingDeltaKrw: '9000', outflowDeltaKrw: '0', newEntries: 2, reusedEntries: 1, changedEntries: 0, existingRows: 3 },
    periods: PERIODS,
    summary: { secret: true },
  } as unknown as Extract<ImportSaveResult, { total: unknown }>

  it('이번 저장과 이미 저장한 작업을 구분하고 화면에 필요한 값만 남긴다', () => {
    const saved = { newEntries: 2, reusedEntries: 1, existingRows: 3, spendingDeltaKrw: '9000', outflowDeltaKrw: '0', periods: PERIODS, jobStatus: null }
    expect(savedFromResult(result)).toEqual({ ...saved, status: 'saved' })
    expect(savedFromResult({ ...result, status: 'already_saved' })).toEqual({ ...saved, status: 'already_saved' })
  })

  it('이력에서 찾은 작업은 이미 저장한 작업이고 현재 취소 상태를 함께 알린다', () => {
    const job = {
      job_id: JOB,
      owner_id: JOB,
      status: 'partially_cancelled',
      new_entries: 2,
      reused_entries: 1,
      existing_rows: 3,
      spending_delta_krw: '9000',
      outflow_delta_krw: '0',
      periods: PERIODS,
    } as unknown as ImportHistoryJob
    expect(savedFromHistory(job)).toEqual({
      status: 'already_saved',
      newEntries: 2,
      reusedEntries: 1,
      existingRows: 3,
      spendingDeltaKrw: '9000',
      outflowDeltaKrw: '0',
      periods: PERIODS,
      jobStatus: 'partially_cancelled',
    })
  })
})

describe('reflectedAmounts', () => {
  const card = { institution: 'hyundai_card' as const, rowCount: 2, newCount: 2 }
  const bank = { institution: 'hana_bank' as const, rowCount: 2, newCount: 2 }
  type Files = { institution: 'hyundai_card' | 'hana_bank'; rowCount: number; newCount: number }[]
  /** 용도 미확인 건수가 없는 과거 저장 결과 */
  const of = (files: Files, spendingDeltaKrw: string, outflowDeltaKrw: string, added = 2) =>
    reflectedAmounts({ files, added, changed: 0, unresolved: null, spendingDeltaKrw, outflowDeltaKrw })

  it('카드만 저장하면 출금은 해당 없음이고 두 파일이면 둘 다 값이 있다', () => {
    expect(of([card], '9000', '0')).toEqual({ spendingKrw: '9000', outflowKrw: null })
    expect(of([card, bank], '9000', '30000')).toEqual({ spendingKrw: '9000', outflowKrw: '30000' })
  })

  it('용도를 모르는 새 출금만 있으면 소비는 0원이 아니라 모름이다', () => {
    expect(of([bank], '0', '30000')).toEqual({ spendingKrw: null, outflowKrw: '30000' })
    // 거래가 없는 카드 파일은 소비를 확인한 근거가 아니다.
    expect(of([{ ...card, rowCount: 0, newCount: 0 }, bank], '0', '30000').spendingKrw).toBeNull()
  })

  it('카드 거래가 모두 이미 있던 것이면 새 출금의 소비 여부를 알려 주지 않는다', () => {
    expect(of([{ ...card, newCount: 0 }, bank], '0', '30000').spendingKrw).toBeNull()
  })

  it('새로 반영한 거래가 없으면 0원이 맞고, 되찾은 출금이 소비면 그 값을 쓴다', () => {
    expect(of([bank], '0', '0', 0)).toEqual({ spendingKrw: '0', outflowKrw: '0' })
    expect(of([bank], '4500', '4500')).toEqual({ spendingKrw: '4500', outflowKrw: '4500' })
  })

  describe('저장 당시 용도 미확인 건수가 있는 결과', () => {
    const spending = (unresolved: number, { added = 2, changed = 0, delta = '0' } = {}) =>
      reflectedAmounts({ files: [bank], added, changed, unresolved, spendingDeltaKrw: delta, outflowDeltaKrw: '30000' }).spendingKrw

    it('반영한 거래가 모두 용도 미확인일 때만 모름이다', () => {
      expect(spending(2)).toBeNull()
      expect(spending(0)).toBe('0')
      expect(spending(1)).toBe('0')
    })

    it('반영한 거래가 없으면 0원이고 소비 증감이 있으면 그 값이다', () => {
      expect(spending(0, { added: 0 })).toBe('0')
      expect(spending(1, { delta: '4500' })).toBe('4500')
    })

    it('바뀐 기존 거래도 저장 화면처럼 반영한 거래로 센다', () => {
      expect(spending(2, { changed: 1 })).toBe('0')
      expect(spending(1, { added: 0, changed: 1 })).toBeNull()
    })
  })
})
