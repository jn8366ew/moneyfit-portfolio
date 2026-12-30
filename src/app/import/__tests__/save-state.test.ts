// 저장의 상태 규칙. 확인한 요청을 그대로 한 번 보내는지, 재확인·응답 유실·중복 클릭을 안전하게 다루는지 본다.
import { readFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'
import { readFinancialFile } from '../../../domain/financial-files/read'
import type { LedgerComparison } from '../../../domain/import-comparison'
import type { SavedImport } from '../../../domain/import-result'
import type { FindSavedResult, SaveRequest, SaveResult } from '../../import-actions'
import { type ImportAction, type ImportState, importReducer, initialImportState, planFiles, runCompare } from '../import-state'
import type { LoadedFile } from '../load-files'
import { runSave, runSaveCheck, saveBlocker } from '../save-state'

const CARD = { instrument_id: '00000000-0000-4000-8000-00000000c001', institution: 'hyundai_card' as const, alias: '현대카드' }
const BANK = { instrument_id: '00000000-0000-4000-8000-00000000c002', institution: 'hana_bank' as const, alias: '하나은행 계좌' }

const file = (id: string, name: string, period = { start: '', end: '' }): LoadedFile => ({
  id,
  name,
  period,
  result: readFinancialFile(new Uint8Array(readFileSync(new URL(`../../../../tests/fixtures/financial-files/${name}`, import.meta.url)))),
})
const card = (id = 'card') => file(id, 'hyundai-card-a.csv', { start: '2026-02-21', end: '2026-03-16' })
const bank = (id = 'bank') => file(id, 'hana-bank-a.csv')

const COMPARISON: LedgerComparison = {
  generation: 7,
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
const RESTORE: LedgerComparison = {
  ...COMPARISON,
  comparison: 'e'.repeat(64),
  restore: { required: true, rowCount: 1, groups: [{ batchId: 'b', rowNos: [1], cause: 'approval_conflict' }] },
}
const SAVED: SavedImport = { status: 'saved', newEntries: 1, reusedEntries: 0, existingRows: 0, spendingDeltaKrw: '1', outflowDeltaKrw: '0', periods: [], jobStatus: null }
const ok: SaveResult = { ok: true, status: 'saved', saved: SAVED }

let seq = 0
const newId = () => `00000000-0000-4000-8000-${String((seq += 1)).padStart(12, '0')}`

function store(overrides: Partial<ImportState> = {}, files = [card(), bank()]) {
  const box = { state: { ...initialImportState({ instruments: [CARD, BANK], firstImport: false }), files, ...overrides } as ImportState }
  const dispatch = (action: ImportAction) => void (box.state = importReducer(box.state, action))
  const lock = { current: false }
  const onSaved = vi.fn<(jobId: string) => void>()
  return {
    box,
    dispatch,
    onSaved,
    compare: (comparison = COMPARISON) => runCompare(box.state, { compare: async () => ({ ok: true, comparison }), dispatch, newId }),
    save: (send: (request: SaveRequest) => Promise<SaveResult>) => runSave(box.state, { save: send, dispatch, lock, onSaved }),
    check: (find: (jobId: string) => Promise<FindSavedResult>) => runSaveCheck(box.state, { find, dispatch, lock, onSaved }),
  }
}
const sender = (...results: (SaveResult | Error)[]) => {
  const send = vi.fn<(request: SaveRequest) => Promise<SaveResult>>()
  for (const result of results) {
    if (result instanceof Error) send.mockRejectedValueOnce(result)
    else send.mockResolvedValueOnce(result)
  }
  return send
}
const jobOf = (state: ImportState) => {
  if (!state.comparison) throw new Error('비교하지 않았다')
  return state.comparison.job
}

describe('저장할 파일 선택', () => {
  it('선택에서 뺀 정상 파일은 비교와 저장에 보내지 않고, 선택이 바뀌면 다시 비교하게 한다', async () => {
    const { box, dispatch, compare } = store()
    await compare()
    dispatch({ type: 'selectionChanged', id: 'bank', selected: false })
    expect(box.state.comparison).toBeNull()
    expect(planFiles(box.state).map((plan) => (plan.state === 'ready' ? 'ready' : plan.reason))).toEqual(['ready', 'not_selected'])
    await compare()
    expect(jobOf(box.state).batches.map((batch) => batch.instrumentId)).toEqual([CARD.instrument_id])

    dispatch({ type: 'selectionChanged', id: 'bank', selected: true })
    expect(planFiles(box.state).every((plan) => plan.state === 'ready')).toBe(true)
  })

  it('같은 기관의 정상 파일이 둘이면 하나만 선택해 진행할 수 있다', () => {
    const { box, dispatch } = store({}, [card('a'), card('b')])
    dispatch({ type: 'selectionChanged', id: 'b', selected: false })
    expect(planFiles(box.state).map((plan) => plan.state)).toEqual(['ready', 'blocked'])
  })
})

describe('saveBlocker', () => {
  it('비교하지 않았거나 판정하지 못한 파일이 있으면 막는다', async () => {
    const s = store()
    expect(saveBlocker(s.box.state)).toBe('not_compared')
    await s.compare({ ...COMPARISON, files: [{ batchId: 'b', error: 'occurrence_conflict', errorRows: 1, rows: [] }] })
    expect(saveBlocker(s.box.state)).toBe('file_error')
    const send = sender(ok)
    await s.save(send)
    expect(send).not.toHaveBeenCalled()
  })

  it('복구가 불확실하면 확인한 비교에만 저장을 허용하고 다시 비교하면 확인을 지운다', async () => {
    const s = store()
    await s.compare(RESTORE)
    expect(saveBlocker(s.box.state)).toBe('confirm_restore')
    s.dispatch({ type: 'restoreConfirmed', confirmed: true })
    expect(saveBlocker(s.box.state)).toBeNull()
    await s.compare(RESTORE)
    expect(saveBlocker(s.box.state)).toBe('confirm_restore')
  })
})

describe('runSave', () => {
  it('비교한 작업 ID·배치 ID·입력·generation·비교값을 그대로 보낸다', async () => {
    const s = store()
    await s.compare()
    const job = jobOf(s.box.state)
    const send = sender(ok)
    await s.save(send)
    expect(send).toHaveBeenCalledExactlyOnceWith({ job, generation: 7, comparison: 'a'.repeat(64), confirmUnrestored: false })
    expect(s.box.state.save).toEqual({ status: 'saved', saved: SAVED })
  })

  it('확인은 복구 대상이 있는 비교에만 보낸다', async () => {
    const s = store()
    await s.compare(RESTORE)
    s.dispatch({ type: 'restoreConfirmed', confirmed: true })
    const send = sender(ok)
    await s.save(send)
    expect(send.mock.calls[0][0]).toMatchObject({ comparison: 'e'.repeat(64), confirmUnrestored: true })
  })

  it('화면이 갱신되기 전에 두 번 눌러도 한 번만 보낸다', async () => {
    const s = store()
    await s.compare()
    const before = s.box.state
    const lock = { current: false }
    const send = sender(ok, ok)
    await Promise.all([runSave(before, { save: send, dispatch: s.dispatch, lock, onSaved: s.onSaved }), runSave(before, { save: send, dispatch: s.dispatch, lock, onSaved: s.onSaved })])
    expect(send).toHaveBeenCalledTimes(1)
    await s.save(send)
    expect(send).toHaveBeenCalledTimes(1)
  })

  it('판정이 달라지면 자동으로 다시 보내지 않고, 사용자가 다시 누르면 같은 작업을 최신 비교값으로 보낸다', async () => {
    const s = store()
    const link = { batchId: 'b', rowNo: 1, target: null, candidates: [], before: null, after: { day: '2026-03-02', amountKrw: '9000', kind: 'purchase', outflowKrw: null } }
    const judged = (outcome: 'new' | 'existing') => ({ batchId: 'b', error: null, errorRows: 0, rows: [{ rowNo: 1, outcome, reason: null }] })
    await s.compare({ ...COMPARISON, files: [judged('new')], links: [link] })
    const job = jobOf(s.box.state)
    const latest: LedgerComparison = { ...COMPARISON, comparison: 'd'.repeat(64), files: [judged('existing')], links: [{ ...link, target: 'old', before: link.after }] }
    const send = sender({ ok: true, status: 'needs_review', comparison: latest }, ok)
    await s.save(send)
    expect(send).toHaveBeenCalledTimes(1)
    expect(s.box.state).toMatchObject({ save: null, comparison: { status: 'done', result: { comparison: 'd'.repeat(64) } }, review: { reason: 'changed', changes: [{ batchId: 'b', rowNo: 1 }] } })

    await s.save(send)
    expect(send.mock.calls[1][0]).toMatchObject({ job, comparison: 'd'.repeat(64) })
    expect(s.box.state.save).toMatchObject({ status: 'saved' })
  })

  it('재확인에서 복구 대상이 바뀌면 이전 확인을 쓰지 않는다', async () => {
    const s = store()
    await s.compare(RESTORE)
    s.dispatch({ type: 'restoreConfirmed', confirmed: true })
    await s.save(sender({ ok: true, status: 'needs_review', comparison: { ...RESTORE, comparison: 'f'.repeat(64) } }))
    expect(saveBlocker(s.box.state)).toBe('confirm_restore')
  })

  it('확인이 필요하다는 응답은 확인 전 상태로 돌린다', async () => {
    const s = store()
    await s.compare()
    await s.save(sender({ ok: true, status: 'needs_confirmation', comparison: RESTORE }))
    expect(s.box.state).toMatchObject({ save: null, review: { reason: 'confirm' } })
    expect(saveBlocker(s.box.state)).toBe('confirm_restore')
  })

  it('이미 저장한 작업과 읽을 수 없는 결과를 구분한다', async () => {
    const already = store()
    await already.compare()
    await already.save(sender({ ok: true, status: 'saved', saved: { ...SAVED, status: 'already_saved' } }))
    expect(already.box.state.save).toMatchObject({ status: 'saved', saved: { status: 'already_saved' } })
    const unreadable = store()
    await unreadable.compare()
    await unreadable.save(sender({ ok: true, status: 'unreadable' }))
    expect(unreadable.box.state.save).toEqual({ status: 'unreadable' })
  })

  it('거절된 저장은 입력을 유지하고 이유를 남기며, 입력을 바꾸면 지운다', async () => {
    const s = store()
    await s.compare()
    await s.save(sender({ ok: false, error: 'changed' }))
    expect(s.box.state.save).toEqual({ status: 'failed', error: 'changed' })
    expect(s.box.state.files).toHaveLength(2)
    s.dispatch({ type: 'fileRemoved', id: 'bank' })
    expect(s.box.state).toMatchObject({ save: null, comparison: null })
  })
})

describe('응답 유실', () => {
  it('첫 요청이 취소되면 입력과 같은 작업 ID를 유지하고 자동으로 재전송하지 않는다', async () => {
    const s = store()
    await s.compare()
    const job = jobOf(s.box.state)
    const send = sender({ ok: false, error: 'query_canceled' }, ok)
    await s.save(send)
    expect(s.box.state.save).toEqual({ status: 'failed', error: 'query_canceled' })
    expect(jobOf(s.box.state)).toBe(job)
    expect(send).toHaveBeenCalledTimes(1)
    await s.save(send)
    expect(send.mock.calls[1]).toEqual(send.mock.calls[0])
  })

  it('응답 유실 뒤 재시도나 결과 조회가 취소돼도 이전 요청의 결과를 확인하기 전에는 저장을 막는다', async () => {
    const s = store()
    await s.compare()
    const job = jobOf(s.box.state)
    const canceled = { ok: false, error: 'query_canceled' } as const
    const send = sender(new Error(), canceled, ok)
    await s.save(send)
    await s.check(async () => ({ ok: true, status: 'not_saved' }))
    await s.save(send)
    expect(s.box.state.save).toEqual({ status: 'uncertain', error: 'query_canceled' })
    await s.check(async () => canceled)
    await s.save(send)
    expect(send).toHaveBeenCalledTimes(2)
    const find = vi.fn(async () => ({ ok: true, status: 'saved', saved: SAVED } as const))
    await s.check(find)
    expect(find).toHaveBeenCalledExactlyOnceWith(job.jobId)
    expect(s.box.state.save?.status).toBe('saved')
  })

  async function lost() {
    const s = store()
    await s.compare()
    const send = sender(new Error('연결 끊김'))
    await s.save(send)
    return { ...s, send }
  }

  it('결과를 모르면 입력을 잠그고, 확인 전에는 다시 저장하지 않는다', async () => {
    const s = await lost()
    expect(s.box.state.save).toEqual({ status: 'uncertain', error: null })
    const before = s.box.state
    for (const action of [
      { type: 'fileRemoved', id: 'bank' },
      { type: 'filesAdded', files: [card('x')] },
      { type: 'selectionChanged', id: 'bank', selected: false },
      { type: 'periodChanged', id: 'card', period: { start: '', end: '' } },
      { type: 'fullRangeChanged', confirmed: true },
      { type: 'instrumentsLoaded', instruments: [] },
    ] satisfies ImportAction[]) {
      s.dispatch(action)
      expect(s.box.state, action.type).toBe(before)
    }
    await s.save(s.send)
    await s.compare()
    expect(s.send).toHaveBeenCalledTimes(1)
    expect(jobOf(s.box.state)).toBe(jobOf(before))
  })

  it('이미 저장됐으면 저장을 다시 보내지 않고 그 결과를 보여 준다', async () => {
    const s = await lost()
    const find = vi.fn(async () => ({ ok: true as const, status: 'saved' as const, saved: { ...SAVED, status: 'already_saved' as const } }))
    await s.check(find)
    expect(find).toHaveBeenCalledExactlyOnceWith(jobOf(s.box.state).jobId)
    expect(s.box.state.save).toMatchObject({ status: 'saved', saved: { status: 'already_saved' } })
    expect(s.send).toHaveBeenCalledTimes(1)
  })

  it('저장되지 않았으면 알리기만 하고, 사용자가 누르면 처음과 같은 요청을 보낸다', async () => {
    const s = await lost()
    await s.check(async () => ({ ok: true, status: 'not_saved' }))
    expect(s.box.state.save).toEqual({ status: 'not_saved' })
    expect(s.send).toHaveBeenCalledTimes(1)
    s.send.mockResolvedValueOnce(ok)
    await s.save(s.send)
    expect(s.send.mock.calls[1]).toEqual(s.send.mock.calls[0])
    expect(s.box.state.save).toMatchObject({ status: 'saved' })
  })

  it('확인도 실패하거나 다시 보낼 때 로그인이 끝나면 저장되지 않았다고 단정하지 않는다', async () => {
    const s = await lost()
    await s.check(async () => ({ ok: false, error: 'signed_out' }))
    expect(s.box.state.save).toEqual({ status: 'uncertain', error: 'signed_out' })
    await s.check(() => Promise.reject(new Error('끊김')))
    expect(s.box.state.save).toEqual({ status: 'uncertain', error: 'unavailable' })
    await s.check(async () => ({ ok: true, status: 'not_saved' }))
    s.send.mockResolvedValueOnce({ ok: false, error: 'signed_out' })
    await s.save(s.send)
    expect(s.box.state.save).toEqual({ status: 'uncertain', error: 'signed_out' })
  })
})

describe('재확인 뒤 다시 저장', () => {
  const REVIEW: SaveResult = { ok: true, status: 'needs_review', comparison: { ...COMPARISON, comparison: 'd'.repeat(64) } }
  const CONFIRM: SaveResult = { ok: true, status: 'needs_confirmation', comparison: RESTORE }

  it.each([
    ['needs_review', REVIEW, 'changed'],
    ['needs_confirmation', CONFIRM, 'confirm'],
  ] as const)('%s 뒤 다시 저장하면 이전 안내를 지우고, 응답을 잃거나 결과를 읽지 못해도 되살리지 않는다', async (_, first, reason) => {
    const s = store()
    await s.compare()
    const job = jobOf(s.box.state)
    const send = sender(first)
    await s.save(send)
    expect(s.box.state.review).toMatchObject({ reason })
    s.dispatch({ type: 'restoreConfirmed', confirmed: true })

    // 요청 안에서 던진 단언은 연결 실패로 처리되므로 지나간 상태를 모아 밖에서 본다.
    const seen: ImportState[] = []
    send.mockImplementationOnce(async () => {
      seen.push(s.box.state)
      throw new Error('연결 끊김')
    })
    await s.save(send)
    seen.push(s.box.state)
    await s.check(async () => {
      seen.push(s.box.state)
      return { ok: true, status: 'unreadable' }
    })
    seen.push(s.box.state)
    expect(seen.map(({ save, review }) => [save?.status, review])).toEqual([
      ['saving', null],
      ['uncertain', null],
      ['checking', null],
      ['unreadable', null],
    ])

    // 두 요청은 같은 작업이고 두 번째는 최신 비교값을 쓴다. 스스로 다시 보내지 않는다.
    expect(send).toHaveBeenCalledTimes(2)
    expect(send.mock.calls.map(([request]) => request.job)).toEqual([job, job])
    expect(send.mock.calls[1][0].comparison).toBe(first.comparison.comparison)
    expect(jobOf(s.box.state)).toBe(job)
  })

  it('다시 저장한 결과가 또 재확인이면 최신 안내만 남긴다', async () => {
    const s = store()
    await s.compare()
    await s.save(sender(REVIEW))
    await s.save(sender(CONFIRM))
    expect(s.box.state).toMatchObject({ save: null, restoreConfirmed: false })
    expect(s.box.state.review).toEqual({ reason: 'confirm' })
    s.dispatch({ type: 'restoreConfirmed', confirmed: true })
    await s.save(sender(REVIEW))
    expect(s.box.state.review).toEqual({ reason: 'changed', changes: [] })
  })
})

it('저장 뒤 다른 파일을 가져오면 첫 가져오기 확인 없이 빈 목록에서 새 작업으로 시작한다', async () => {
  const s = store({ firstImport: true, fullRange: true })
  await s.compare()
  const first = jobOf(s.box.state).jobId
  await s.save(sender(ok))
  s.dispatch({ type: 'restarted' })
  expect(s.box.state).toMatchObject({ files: [], firstImport: false, fullRange: false, comparison: null, save: null, review: null, instruments: [CARD, BANK] })
  s.dispatch({ type: 'filesAdded', files: [card()] })
  await s.compare()
  expect(jobOf(s.box.state).jobId).not.toBe(first)
})

describe('저장이 확정된 작업(onSaved)', () => {
  const found = (status: 'saved' | 'unreadable'): FindSavedResult => (status === 'saved' ? { ok: true, status, saved: SAVED } : { ok: true, status })

  it('저장 전, 저장 중, 실패, 재확인과 결과를 모르는 동안에는 알리지 않는다', async () => {
    const outcomes: (SaveResult | Error)[] = [
      { ok: false, error: 'changed' },
      { ok: false, error: 'query_canceled' },
      { ok: true, status: 'needs_review', comparison: COMPARISON },
      { ok: true, status: 'needs_confirmation', comparison: RESTORE },
      new Error('연결 끊김'),
    ]
    for (const outcome of outcomes) {
      const s = store()
      await s.compare()
      const settle = s.save(sender(outcome))
      expect(s.box.state.save?.status).toBe('saving')
      expect(s.onSaved).not.toHaveBeenCalled()
      await settle
      expect(s.onSaved).not.toHaveBeenCalled()
    }
  })

  it.each(['saved', 'unreadable'] as const)('저장 응답이나 응답 유실 뒤 확인이 %s이면 그 작업을 한 번 알린다', async (status) => {
    const direct = store()
    await direct.compare()
    await direct.save(sender(status === 'saved' ? ok : { ok: true, status }))
    expect(direct.onSaved).toHaveBeenCalledExactlyOnceWith(jobOf(direct.box.state).jobId)

    const lost = store()
    await lost.compare()
    const { jobId } = jobOf(lost.box.state)
    await lost.save(sender(new Error('연결 끊김')))
    await lost.check(async () => ({ ok: true, status: 'not_saved' }))
    await lost.save(sender(new Error('연결 끊김')))
    await lost.check(async () => ({ ok: false, error: 'unavailable' }))
    expect(lost.onSaved).not.toHaveBeenCalled()
    await lost.check(async () => found(status))
    // 확인이 끝난 작업은 다시 확인하거나 저장하지 않는다. 늦게 온 중복 응답은 상태도 바꾸지 않는다.
    await lost.check(async () => found(status))
    await lost.save(sender(ok))
    lost.dispatch({ type: 'saveCheckSettled', jobId, outcome: found(status) })
    lost.dispatch({ type: 'saveSettled', jobId, outcome: ok })
    lost.dispatch({ type: 'restarted' })
    expect(lost.onSaved).toHaveBeenCalledExactlyOnceWith(jobId)
  })

  it('응답이 오기 전에 화면을 떠나 상태가 더 바뀌지 않아도 확인된 저장을 알린다', async () => {
    const s = store()
    await s.compare()
    const { jobId } = jobOf(s.box.state)
    const onSaved = vi.fn()
    // 언마운트된 화면의 dispatch는 아무 일도 하지 않는다.
    await runSave(s.box.state, { save: sender(ok), dispatch: () => {}, lock: { current: false }, onSaved })
    expect(onSaved).toHaveBeenCalledExactlyOnceWith(jobId)

    const lost = store()
    await lost.compare()
    await lost.save(sender(new Error('연결 끊김')))
    await runSaveCheck(lost.box.state, { find: async () => found('saved'), dispatch: () => {}, lock: { current: false }, onSaved })
    expect(onSaved).toHaveBeenLastCalledWith(jobOf(lost.box.state).jobId)
    expect(onSaved).toHaveBeenCalledTimes(2)
  })
})
