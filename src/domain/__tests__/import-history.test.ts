// 가져오기 이력을 화면용으로 바꾸는 규칙. 저장 당시 결과와 현재 취소 상태, 수단별 자료 범위를 본다.
import { describe, expect, it } from 'vitest'
import type { ImportHistoryItem } from '../../server/db/imports'
import { toHistoryView } from '../import-history'

const CARD = { instrument_id: 'c1', institution: 'hyundai_card' as const, alias: '현대카드' }
const BANK = { instrument_id: 'b1', institution: 'hana_bank' as const, alias: '하나은행 계좌' }

type File = { batchId: string; instrument: typeof CARD | typeof BANK; start: string; end: string; cancelled?: boolean }
const batch = ({ batchId, instrument, start, end, cancelled = false }: File) => ({
  batchId,
  instrumentId: instrument.instrument_id,
  institution: instrument.institution,
  alias: instrument.alias,
  rangeStart: start,
  rangeEnd: end,
  cancelled,
})
const job = (id: string, savedAt: string, files: File[], extra = {}) =>
  ({
    owner_id: 'owner',
    job_id: id,
    saved_at: savedAt,
    status: 'active',
    row_count: 4,
    new_entries: 2,
    reused_entries: 1,
    existing_rows: 1,
    spending_delta_krw: '9000',
    outflow_delta_krw: '0',
    periods: [],
    batches: files.map((file) => ({ ...batch(file), rowCount: 4, amountKrw: '13500', newCount: 3, existingCount: 1 })),
    result_version: 1,
    result_error: null,
    changed_entries: 0,
    unresolved_entries: null,
    ...extra,
  }) as unknown as ImportHistoryItem

const card = (batchId: string, start: string, end: string, cancelled = false): File => ({ batchId, instrument: CARD, start, end, cancelled })

describe('toHistoryView', () => {
  it('저장 당시 건수·금액과 현재 취소 상태를 나누고 소유자 ID를 보내지 않는다', () => {
    const { jobs } = toHistoryView([job('j1', '2026-03-20T01:00:00+00:00', [card('f1', '2026-03-01', '2026-04-01', true)], { status: 'cancelled' })], [CARD])
    expect(jobs).toEqual([
      {
        jobId: 'j1',
        savedAt: '2026-03-20T01:00:00+00:00',
        status: 'cancelled',
        error: null,
        result: { newEntries: 2, reusedEntries: 1, existingRows: 1, spendingKrw: '9000', outflowKrw: null },
        files: [
          {
            batchId: 'f1',
            institution: 'hyundai_card',
            alias: '현대카드',
            // 저장 계약의 끝(제외)을 화면의 종료일(포함)로 바꾼다.
            period: { start: '2026-03-01', end: '2026-03-31' },
            cancelled: true,
            saved: { rowCount: 4, amountKrw: '13500', newCount: 3, existingCount: 1 },
          },
        ],
      },
    ])
  })

  it('읽을 수 없는 작업은 그 작업만 오류이고 건수·금액을 만들지 않는다', () => {
    const broken = {
      owner_id: 'owner',
      job_id: 'j2',
      saved_at: '2026-03-21T01:00:00+00:00',
      status: 'active',
      batches: [batch(card('f2', '2026-03-01', '2026-04-01'))],
      result_error: 'unsupported_version',
    } as unknown as ImportHistoryItem
    const { jobs } = toHistoryView([broken, job('j1', '2026-03-20T01:00:00+00:00', [card('f1', '2026-03-01', '2026-04-01')])], [CARD])
    expect(jobs[0]).toMatchObject({ error: 'unsupported_version', result: null, files: [{ batchId: 'f2', saved: null }] })
    expect(jobs[1]).toMatchObject({ error: null, result: { newEntries: 2 } })
  })

  it('저장 당시 용도 미확인 건수로 0원과 확인 전을 나누고, 건수가 없는 과거 결과는 기존 표시를 유지한다', () => {
    const bank: File = { batchId: 'f1', instrument: BANK, start: '2026-03-01', end: '2026-04-01' }
    const shown = (extra: object) =>
      toHistoryView([job('j1', '2026-03-20T01:00:00+00:00', [bank], { spending_delta_krw: '0', outflow_delta_krw: '30000', ...extra })], [BANK]).jobs[0].result
    expect(shown({ unresolved_entries: 0 })).toMatchObject({ spendingKrw: '0', outflowKrw: '30000' })
    expect(shown({ unresolved_entries: 3 })).toMatchObject({ spendingKrw: null, outflowKrw: '30000' })
    expect(shown({ unresolved_entries: 3, changed_entries: 1 })).toMatchObject({ spendingKrw: '0' })
    expect(shown({ unresolved_entries: null })).toMatchObject({ spendingKrw: null, outflowKrw: '30000' })
  })

  it('수단별 범위는 활성 파일만 합치고 떨어진 기간은 나눠 보여 준다', () => {
    const { coverage } = toHistoryView(
      [
        job('j3', '2026-05-02T01:00:00+00:00', [card('f4', '2026-06-01', '2026-07-01', true)]),
        job('j2', '2026-05-01T01:00:00+00:00', [card('f3', '2026-04-20', '2026-05-01')]),
        job('j1', '2026-03-20T01:00:00+00:00', [card('f1', '2026-02-01', '2026-03-01'), card('f2', '2026-03-01', '2026-03-16')]),
      ],
      [CARD, BANK],
    )
    expect(coverage).toEqual([
      {
        instrumentId: 'c1',
        institution: 'hyundai_card',
        alias: '현대카드',
        periods: [
          { start: '2026-02-01', end: '2026-03-15' },
          { start: '2026-04-20', end: '2026-04-30' },
        ],
        // 취소한 파일의 시각은 지금 반영된 자료의 시각이 아니다.
        lastImportedAt: '2026-05-01T01:00:00+00:00',
      },
      { instrumentId: 'b1', institution: 'hana_bank', alias: '하나은행 계좌', periods: [], lastImportedAt: null },
    ])
  })

  it('겹치거나 안에 들어가는 기간은 하나로 합친다', () => {
    const { coverage } = toHistoryView([job('j1', '2026-03-20T01:00:00+00:00', [card('a', '2026-01-01', '2026-04-01'), card('b', '2026-02-01', '2026-03-01')])], [CARD])
    expect(coverage[0].periods).toEqual([{ start: '2026-01-01', end: '2026-03-31' }])
  })
})
