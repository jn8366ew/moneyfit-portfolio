// 가져오기 화면의 상태 규칙. 가상 CSV를 실제 파서로 읽어 파일별 대조 가능 여부, 이전 판정 무효화, 보내는 내용을 본다.
import { readFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'
import { readFinancialFile, unreadableFile } from '../../../domain/financial-files/read'
import type { LedgerComparison } from '../../../domain/import-comparison'
import { MAX_JOB_ROWS, parseImportJob } from '../../../domain/import-job'
import {
  type ImportAction,
  type ImportState,
  compareBlocker,
  importReducer,
  initialImportState,
  planFiles,
  runCompare,
} from '../import-state'
import type { LoadedFile } from '../load-files'

const CARD = { instrument_id: '00000000-0000-4000-8000-00000000c001', institution: 'hyundai_card' as const, alias: '현대카드' }
const BANK = { instrument_id: '00000000-0000-4000-8000-00000000c002', institution: 'hana_bank' as const, alias: '하나은행 계좌' }
const PERIOD = { start: '2026-02-21', end: '2026-03-16' }

const source = (name: string) => readFileSync(new URL(`../../../../tests/fixtures/financial-files/${name}`, import.meta.url))
const file = (id: string, name: string, period = { start: '', end: '' }): LoadedFile => ({
  id,
  name,
  period,
  result: readFinancialFile(new Uint8Array(source(name))),
})
const card = (id = 'card') => file(id, 'hyundai-card-a.csv', PERIOD)
const noPeriod = (id = 'no-period') => file(id, 'hyundai-card-a.csv')
/** 시작일이 종료일보다 늦은 현대카드 파일 */
const wrongPeriod = (id = 'wrong-period') => file(id, 'hyundai-card-a.csv', { start: PERIOD.end, end: PERIOD.start })
const bank = (id = 'bank') => file(id, 'hana-bank-a.csv')
/** 하단 합계가 다른 하나은행 파일 */
const brokenBank = (id = 'broken'): LoadedFile => ({
  ...bank(id),
  result: readFinancialFile(new TextEncoder().encode(source('hana-bank-a.csv').toString('utf8').replace('2081500', '1'))),
})

const state = (files: LoadedFile[], overrides: Partial<ImportState> = {}): ImportState => ({
  ...initialImportState({ instruments: [CARD, BANK], firstImport: false }),
  files,
  ...overrides,
})
const states = (s: ImportState) => planFiles(s).map((plan) => (plan.state === 'ready' ? 'ready' : plan.reason))

const COMPARISON: LedgerComparison = {
  generation: 1,
  comparison: 'a'.repeat(64),
  files: [],
  links: [],
  counts: { new: 0, existing: 0, error: 0 },
  changed: 0,
  spendingDeltaKrw: '0',
  outflowDeltaKrw: null,
  unresolved: { count: 0, amountKrw: '0' },
  restore: { required: false, rowCount: 0, groups: [] },
}

let seq = 0
const newId = () => `00000000-0000-4000-8000-${String((seq += 1)).padStart(12, '0')}`

/** React의 useReducer처럼 상태를 들고 있는 저장소 */
function store(initial: ImportState) {
  const box = { state: initial }
  const dispatch = (action: ImportAction) => void (box.state = importReducer(box.state, action))
  return { box, dispatch }
}

describe('planFiles', () => {
  it('현대카드 단독, 하나은행 단독, 두 파일 동시를 모두 본인 수단에 자동 연결한다', () => {
    expect(states(state([card()]))).toEqual(['ready'])
    expect(states(state([bank()]))).toEqual(['ready'])
    const plans = planFiles(state([card(), bank()]))
    expect(plans.map((plan) => plan.state === 'ready' && plan.batch.instrumentId)).toEqual([CARD.instrument_id, BANK.instrument_id])
  })

  it('현대카드는 입력 기간, 하나은행은 파일 기간을 쓴다', () => {
    const [c, b] = planFiles(state([card(), bank()]))
    expect(c).toMatchObject({ batch: { rangeStart: '2026-02-21', rangeEnd: '2026-03-17' } })
    expect(b).toMatchObject({ batch: { rangeStart: '2026-02-01', rangeEnd: '2026-03-21' } })
    expect(states(state([file('c', 'hyundai-card-a.csv')]))).toEqual(['missing_range'])
  })

  it('수단이 없거나 여러 개면 그 기관의 파일만 연결하지 않는다', () => {
    expect(states(state([card(), bank()], { instruments: [BANK] }))).toEqual(['no_instrument', 'ready'])
    const second = { ...CARD, instrument_id: '00000000-0000-4000-8000-00000000c009' }
    expect(states(state([card(), bank()], { instruments: [CARD, second, BANK] }))).toEqual(['multiple_instruments', 'ready'])
  })

  it('오류 파일은 그 파일만 빼고 정상 파일은 막지 않는다', () => {
    const unreadable: LoadedFile = { ...card('x'), result: unreadableFile() }
    expect(states(state([card(), brokenBank(), unreadable]))).toEqual(['ready', 'invalid', 'unreadable'])
    // 같은 기관이라도 읽기·검산에 실패한 파일은 정상 파일과 겹친 것으로 보지 않는다.
    expect(states(state([bank(), brokenBank()]))).toEqual(['ready', 'invalid'])
  })

  it('같은 기관의 정상 파일이 둘이면 임의로 고르지 않고 다른 기관의 파일은 계속 진행한다', () => {
    expect(states(state([card('a'), card('b'), bank()]))).toEqual(['duplicate_institution', 'duplicate_institution', 'ready'])
  })

  it('같은 기관이라도 조회 기간이 없거나 잘못된 파일은 그 파일만 빼고 정상 파일을 막지 않는다', () => {
    expect(states(state([card('a'), noPeriod(), bank()]))).toEqual(['ready', 'missing_range', 'ready'])
    expect(states(state([wrongPeriod(), card('a'), bank()]))).toEqual(['invalid', 'ready', 'ready'])
  })

  it('빠졌던 파일의 기간을 고쳐 정상 파일이 둘이 되면 두 파일을 모두 막는다', () => {
    const fixed = importReducer(state([card('a'), noPeriod('b')]), { type: 'periodChanged', id: 'b', period: PERIOD })
    expect(states(fixed)).toEqual(['duplicate_institution', 'duplicate_institution'])
  })
})

describe('compareBlocker', () => {
  const blocker = (s: ImportState) => compareBlocker(s, planFiles(s))

  it('첫 가져오기는 전체 내역 확인 전에 대조하지 않고 이후에는 확인을 요구하지 않는다', () => {
    expect(blocker(state([card()], { firstImport: true }))).toBe('confirm_full_range')
    expect(blocker(state([card()], { firstImport: true, fullRange: true }))).toBeNull()
    expect(blocker(state([card()]))).toBeNull()
  })

  it('대조할 파일이 없으면 막는다', () => {
    expect(blocker(state([]))).toBe('no_file')
    expect(blocker(state([brokenBank()]))).toBe('no_file')
  })

  it('파일마다가 아니라 작업 전체의 행 수로 상한을 본다', () => {
    const grown = (loaded: LoadedFile, count: number): LoadedFile => {
      if (!loaded.result.ok || loaded.result.statement.institution !== 'hana_bank') throw new Error('하나은행 파일이 아니다')
      const { statement } = loaded.result
      const rows = Array.from({ length: count }, (_, i) => ({ ...statement.rows[0], rowNo: i + 1 }))
      return { ...loaded, result: { ...loaded.result, statement: { ...statement, rows } } }
    }
    // 카드 10행과 합쳐 상한에 딱 맞거나 한 행을 넘는다.
    expect(blocker(state([card(), grown(bank(), MAX_JOB_ROWS - 10)]))).toBeNull()
    expect(blocker(state([card(), grown(bank(), MAX_JOB_ROWS - 9)]))).toBe('too_large')
  })
})

describe('이전 판정 무효화', () => {
  const judged = () => state([card(), bank()], { comparison: { status: 'done', job: { jobId: 'j', batches: [] }, batchFiles: {}, result: COMPARISON } })
  const changes: [string, ImportAction][] = [
    ['파일 추가', { type: 'filesAdded', files: [card('new')] }],
    ['파일 제거', { type: 'fileRemoved', id: 'bank' }],
    ['조회 기간 변경', { type: 'periodChanged', id: 'card', period: { start: '2026-02-20', end: '2026-03-16' } }],
    ['금융수단 변경', { type: 'instrumentsLoaded', instruments: [CARD] }],
    ['전체 내역 확인 변경', { type: 'fullRangeChanged', confirmed: false }],
  ]
  it.each(changes)('%s 뒤에는 이전 판정을 버린다', (_, action) => {
    expect(importReducer(judged(), action).comparison).toBeNull()
  })
})

describe('전체 내역 확인', () => {
  const confirmed = (files: LoadedFile[]) => state(files, { firstImport: true, fullRange: true })

  it('마지막 파일을 제거하면 해제하고, 새 파일을 다시 확인하기 전에는 요청하지 않는다', async () => {
    const { box, dispatch } = store(confirmed([card(), bank()]))
    const compare = vi.fn(async () => ({ ok: true as const, comparison: COMPARISON }))
    dispatch({ type: 'fileRemoved', id: 'card' })
    dispatch({ type: 'fileRemoved', id: 'bank' })
    expect(box.state.fullRange).toBe(false)

    dispatch({ type: 'filesAdded', files: [card('new')] })
    await runCompare(box.state, { compare, dispatch, newId })
    expect(compare).not.toHaveBeenCalled()

    dispatch({ type: 'fullRangeChanged', confirmed: true })
    await runCompare(box.state, { compare, dispatch, newId })
    expect(compare).toHaveBeenCalledTimes(1)
  })

  it('파일이 남아 있으면 기존 확인을 유지한다', () => {
    const next = importReducer(confirmed([card(), bank()]), { type: 'fileRemoved', id: 'card' })
    expect(next.fullRange).toBe(true)
    expect(compareBlocker(next, planFiles(next))).toBeNull()
  })

  it('이미 가져온 이력이 있으면 파일을 모두 바꿔도 확인 없이 요청한다', async () => {
    const { box, dispatch } = store(state([card()]))
    const compare = vi.fn(async () => ({ ok: true as const, comparison: COMPARISON }))
    dispatch({ type: 'fileRemoved', id: 'card' })
    dispatch({ type: 'filesAdded', files: [card('new')] })
    await runCompare(box.state, { compare, dispatch, newId })
    expect(compare).toHaveBeenCalledTimes(1)
  })
})

describe('runCompare', () => {
  it('허용된 필드만 보내고 파일 이름·잔액·입금·계좌번호·구분은 보내지 않는다', async () => {
    const { box, dispatch } = store(state([card(), bank()]))
    const compare = vi.fn(async () => ({ ok: true as const, comparison: COMPARISON }))
    await runCompare(box.state, { compare, dispatch, newId })

    expect(compare).toHaveBeenCalledTimes(1)
    const [sent] = compare.mock.calls[0] as unknown as [unknown]
    expect(parseImportJob(sent)?.batches.map((batch) => batch.error)).toEqual([null, null])
    const body = JSON.stringify(sent)
    for (const secret of ['.csv', '000-000000-00000', '6530500', '2800000', '가상회사 급여', '체크카드', '가상지점', '전표접수', '일시불', '가상카드']) {
      expect(source('hana-bank-a.csv').toString('utf8') + '.csv전표접수일시불가상카드').toContain(secret)
      expect(body).not.toContain(secret)
    }
    expect(box.state.comparison).toMatchObject({ status: 'done', result: COMPARISON })
  })

  it('오류 파일을 빼고 정상 파일만 보낸다', async () => {
    const { box, dispatch } = store(state([brokenBank(), card()]))
    const compare = vi.fn(async () => ({ ok: true as const, comparison: COMPARISON }))
    await runCompare(box.state, { compare, dispatch, newId })
    const [sent] = compare.mock.calls[0] as unknown as [{ batches: { batchId: string; instrumentId: string }[] }]
    expect(sent.batches.map((batch) => batch.instrumentId)).toEqual([CARD.instrument_id])
    expect(box.state.comparison?.batchFiles).toEqual({ [sent.batches[0].batchId]: 'card' })
  })

  it.each([
    ['없는', noPeriod],
    ['잘못된', wrongPeriod],
  ])('조회 기간이 %s 같은 기관의 파일을 빼고 비교 가능한 파일만 보낸다', async (_, excluded) => {
    const { box, dispatch } = store(state([excluded('x'), card('a'), bank()]))
    const compare = vi.fn(async () => ({ ok: true as const, comparison: COMPARISON }))
    await runCompare(box.state, { compare, dispatch, newId })
    expect(compare).toHaveBeenCalledTimes(1)
    const [sent] = compare.mock.calls[0] as unknown as [{ batches: { batchId: string; instrumentId: string }[] }]
    expect(sent.batches.map((batch) => batch.instrumentId)).toEqual([CARD.instrument_id, BANK.instrument_id])
    expect(sent.batches.map((batch) => box.state.comparison?.batchFiles[batch.batchId])).toEqual(['a', 'bank'])
  })

  it('늦게 온 이전 응답은 새 판정도 비어 있는 상태도 덮어쓰지 않는다', async () => {
    const { box, dispatch } = store(state([card(), bank()]))
    const replies: ((spending: string) => void)[] = []
    const compare = () =>
      new Promise<{ ok: true; comparison: LedgerComparison }>((resolve) => {
        replies.push((spendingDeltaKrw) => resolve({ ok: true, comparison: { ...COMPARISON, spendingDeltaKrw } }))
      })
    const first = runCompare(box.state, { compare, dispatch, newId })
    dispatch({ type: 'fileRemoved', id: 'bank' })
    const second = runCompare(box.state, { compare, dispatch, newId })
    replies[1]('222')
    await second
    replies[0]('111')
    await first
    expect(box.state.comparison).toMatchObject({ status: 'done', result: { spendingDeltaKrw: '222' } })

    const third = runCompare(box.state, { compare, dispatch, newId })
    dispatch({ type: 'periodChanged', id: 'card', period: { start: '2026-02-01', end: '2026-03-31' } })
    replies[2]('333')
    await third
    expect(box.state.comparison).toBeNull()
  })

  it('실패하면 이유를 남기고 다시 시도할 때 같은 작업 ID와 내용을 보낸다', async () => {
    const { box, dispatch } = store(state([card()]))
    const compare = vi
      .fn<(job: unknown) => Promise<{ ok: true; comparison: LedgerComparison } | { ok: false; error: 'unavailable' }>>()
      .mockRejectedValueOnce(new Error('연결 끊김'))
      .mockResolvedValueOnce({ ok: true, comparison: COMPARISON })
    await runCompare(box.state, { compare, dispatch, newId })
    expect(box.state.comparison).toMatchObject({ status: 'failed', error: 'unavailable' })
    await runCompare(box.state, { compare, dispatch, newId })
    expect(compare.mock.calls[1][0]).toEqual(compare.mock.calls[0][0])
    expect(box.state.comparison?.status).toBe('done')
  })

  it('확인 중이거나 막힌 상태에서는 요청하지 않는다', async () => {
    const compare = vi.fn(async () => ({ ok: true as const, comparison: COMPARISON }))
    const blocked = store(state([card()], { firstImport: true }))
    await runCompare(blocked.box.state, { compare, dispatch: blocked.dispatch, newId })
    const checking = store(state([card()], { comparison: { status: 'checking', job: { jobId: 'j', batches: [] }, batchFiles: {} } }))
    await runCompare(checking.box.state, { compare, dispatch: checking.dispatch, newId })
    expect(compare).not.toHaveBeenCalled()
  })
})
