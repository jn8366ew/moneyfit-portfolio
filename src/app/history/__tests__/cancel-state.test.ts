// 취소 확인의 상태 규칙. 영향을 본 뒤에만 취소하고, 달라지면 다시 확인받고, 결과를 모르면 먼저 확인하는지 본다.
import { describe, expect, it, vi } from 'vitest'
import type { CancelEffect } from '../../../domain/import-cancel'
import type { CancelActionResult, CancelPreviewResult, CancelRequest } from '../../history-actions'
import { type CancelAction, type CancelState, cancelReducer, idleCancel, openCancel, runCancel } from '../cancel-state'

const EFFECT: CancelEffect = {
  generation: 2,
  comparison: 'a'.repeat(64),
  fileCount: 1,
  removed: { count: 1, spendingKrw: '9000', outflowKrw: null, unresolvedCount: 0, items: [] },
  changed: { count: 0, items: [] },
  remaining: { entryCount: 3, spendingKrw: '1', outflowKrw: null },
}
const FILE = { target: { batchId: 'f' }, name: '현대카드 파일' }

function store() {
  const box: { state: CancelState } = { state: idleCancel }
  const dispatch = (action: CancelAction) => void (box.state = cancelReducer(box.state, action))
  const lock = { current: false }
  let token = 0
  return {
    box,
    dispatch,
    open: (preview: () => Promise<CancelPreviewResult>, subject = FILE) => openCancel(subject, { preview, dispatch, newToken: () => ++token }),
    confirm: (cancel: (request: CancelRequest) => Promise<CancelActionResult>) => runCancel(box.state, { cancel, dispatch, lock }),
  }
}
const ready = async (): Promise<CancelPreviewResult> => ({ ok: true, effect: EFFECT })

describe('취소 영향 보기', () => {
  it('영향을 불러온 뒤에만 확정할 수 있다', async () => {
    const s = store()
    let reply: (result: CancelPreviewResult) => void = () => {}
    const opened = s.open(() => new Promise((resolve) => (reply = resolve)))
    expect(s.box.state.dialog).toMatchObject({ status: 'loading', name: '현대카드 파일' })
    const cancel = vi.fn()
    await s.confirm(cancel)
    expect(cancel).not.toHaveBeenCalled()
    reply({ ok: true, effect: EFFECT })
    await opened
    expect(s.box.state.dialog).toMatchObject({ status: 'ready', effect: EFFECT, changed: false })
  })

  it('닫은 뒤 도착한 영향은 창을 다시 열지 않고, 다른 대상의 창도 덮어쓰지 않는다', async () => {
    const s = store()
    const replies: ((result: CancelPreviewResult) => void)[] = []
    const slow = () => new Promise<CancelPreviewResult>((resolve) => replies.push(resolve))
    const first = s.open(slow)
    s.dispatch({ type: 'closed' })
    replies[0]({ ok: true, effect: EFFECT })
    await first
    expect(s.box.state.dialog).toBeNull()

    const a = s.open(slow)
    s.dispatch({ type: 'closed' })
    const b = s.open(slow, { target: { batchId: 'g' }, name: '하나은행 파일' })
    replies[1]({ ok: true, effect: EFFECT })
    await a
    expect(s.box.state.dialog).toMatchObject({ status: 'loading', name: '하나은행 파일' })
    replies[2]({ ok: true, effect: EFFECT })
    await b
    expect(s.box.state.dialog).toMatchObject({ status: 'ready', name: '하나은행 파일' })
  })

  it('이미 취소된 대상이면 확정을 받지 않고 알린다', async () => {
    const s = store()
    await s.open(async () => ({ ok: true, effect: { ...EFFECT, fileCount: 0 } }))
    expect(s.box.state).toEqual({ dialog: null, done: { status: 'already_cancelled', name: '현대카드 파일' } })
  })

  it('불러오지 못하면 이유를 남긴다', async () => {
    const s = store()
    await s.open(() => Promise.reject(new Error('x')))
    expect(s.box.state.dialog).toMatchObject({ status: 'load_failed', error: 'unavailable' })
  })
})

describe('취소 확정', () => {
  it('본 영향의 확인값을 한 번만 보내고 끝나면 창을 닫는다', async () => {
    const s = store()
    await s.open(ready)
    const cancel = vi.fn(async (): Promise<CancelActionResult> => ({ ok: true, status: 'cancelled', effect: EFFECT }))
    await Promise.all([s.confirm(cancel), s.confirm(cancel)])
    expect(cancel).toHaveBeenCalledExactlyOnceWith({ target: { batchId: 'f' }, generation: 2, comparison: 'a'.repeat(64) })
    expect(s.box.state).toEqual({ dialog: null, done: { status: 'cancelled', name: '현대카드 파일' } })
  })

  it('처리 중에는 닫히지 않는다', async () => {
    const s = store()
    await s.open(ready)
    let reply: (result: CancelActionResult) => void = () => {}
    const running = s.confirm(() => new Promise((resolve) => (reply = resolve)))
    s.dispatch({ type: 'closed' })
    expect(s.box.state.dialog?.status).toBe('cancelling')
    reply({ ok: true, status: 'already_cancelled', effect: EFFECT })
    await running
    expect(s.box.state.done?.status).toBe('already_cancelled')
  })

  it('영향이 달라지면 취소하지 않은 채 최신 영향을 보여 주고, 다시 누르면 새 확인값을 보낸다', async () => {
    const s = store()
    await s.open(ready)
    const latest = { ...EFFECT, comparison: 'b'.repeat(64), removed: { ...EFFECT.removed, count: 2 } }
    const cancel = vi
      .fn<(request: CancelRequest) => Promise<CancelActionResult>>()
      .mockResolvedValueOnce({ ok: true, status: 'needs_review', effect: latest })
      .mockResolvedValueOnce({ ok: true, status: 'cancelled', effect: latest })
    await s.confirm(cancel)
    expect(cancel).toHaveBeenCalledTimes(1)
    expect(s.box.state.dialog).toMatchObject({ status: 'ready', changed: true, effect: { removed: { count: 2 } } })
    await s.confirm(cancel)
    expect(cancel.mock.calls[1][0].comparison).toBe('b'.repeat(64))
    expect(s.box.state.done?.status).toBe('cancelled')
  })

  it('응답을 잃으면 다시 보내지 않고 처리 여부부터 확인하게 한다', async () => {
    const s = store()
    await s.open(ready)
    const cancel = vi.fn(() => Promise.reject(new Error('끊김')))
    await s.confirm(cancel)
    expect(s.box.state.dialog).toMatchObject({ status: 'uncertain' })
    await s.confirm(cancel)
    expect(cancel).toHaveBeenCalledTimes(1)
    // 다시 불러온 영향에 취소할 파일이 없으면 이미 취소된 것이다.
    await s.open(async () => ({ ok: true, effect: { ...EFFECT, fileCount: 0 } }))
    expect(s.box.state.done?.status).toBe('already_cancelled')
  })

  it('거절되면 이유를 남기고 취소되지 않았다고 알린다', async () => {
    const s = store()
    await s.open(ready)
    await s.confirm(async () => ({ ok: false, error: 'signed_out' }))
    expect(s.box.state.dialog).toMatchObject({ status: 'failed', error: 'signed_out' })
  })
})
