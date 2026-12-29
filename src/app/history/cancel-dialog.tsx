'use client'

// 가져오기 취소 확인창. 사라지거나 달라지는 거래와 남는 기록을 보여 주고, 사용자가 실행 버튼을 눌러야 취소한다.
// 네이티브 dialog라 열려 있는 동안 바깥 화면은 조작할 수 없다.
import { type ReactNode, useEffect, useRef } from 'react'
import { formatWonText } from '../../domain/financial-files/common'
import { formatTableDay } from '../../domain/financial-files/display'
import type { CancelEffect } from '../../domain/import-cancel'
import type { LedgerActionError } from '../ledger-action'
import type { CancelDialogState } from './cancel-state'

const ERROR_TEXT: Record<LedgerActionError, string> = {
  signed_out: '로그인이 만료됐어요. 화면을 새로고침해 다시 로그인해 주세요.',
  not_approved: '원장을 사용할 수 없는 상태예요. 홈에서 승인 상태를 확인해 주세요.',
  too_large: '취소할 내용을 처리하지 못했어요. 화면을 새로고침한 뒤 다시 시도해 주세요.',
  invalid: '취소할 내용을 처리하지 못했어요. 화면을 새로고침한 뒤 다시 시도해 주세요.',
  changed: '가져오기 이력이 바뀌었어요. 최신 내용을 다시 불러와 주세요.',
  conflict: '가져오기 이력이 바뀌었어요. 최신 내용을 다시 불러와 주세요.',
  unavailable: '연결이 원활하지 않아요. 잠시 후 다시 시도해 주세요.',
}

type Item = CancelEffect['removed']['items'][number]

const amount = ({ amountKrw }: Item) => (amountKrw === null ? '원화 확인 전' : formatWonText(amountKrw))
const label = (item: Item) => `${formatTableDay(item.day)} ${item.merchant || '(적요 없음)'}`

/** 남는 소비가 0원인데 출금이 있으면 용도를 모르는 금액이 있을 수 있다. 확인된 0원으로 쓰지 않는다. */
function remainingSpending({ spendingKrw, outflowKrw }: CancelEffect['remaining']): string {
  if (spendingKrw === null) return '자료 없음'
  return spendingKrw === '0' && outflowKrw !== null && outflowKrw !== '0' ? '없음' : formatWonText(spendingKrw)
}

function More({ total, shown }: { total: number; shown: number }) {
  return total > shown ? <li>외 {total - shown}건</li> : null
}

function Effect({ effect, whole }: { effect: CancelEffect; whole: boolean }) {
  const { removed, changed, remaining } = effect
  return (
    <>
      <section className="grid gap-2">
        <h3 className="body-sm-strong m-0">사라지는 거래 {removed.count}건</h3>
        {removed.count > 0 ? (
          <>
            <p className="body-sm lf-num m-0">
              소비 {removed.spendingKrw === null ? '확인 전' : formatWonText(removed.spendingKrw)} · 출금{' '}
              {removed.outflowKrw === null ? '해당 없음' : formatWonText(removed.outflowKrw)}
              {removed.unresolvedCount > 0 ? ` · 용도 확인 전 ${removed.unresolvedCount}건` : ''}
            </p>
            <ul className="lf-dialog__list max-h-[160px] overflow-auto">
              {removed.items.map((item, i) => (
                <li key={i} className="lf-num">
                  {label(item)} {amount(item)}
                </li>
              ))}
              <More total={removed.count} shown={removed.items.length} />
            </ul>
          </>
        ) : (
          <p className="body-sm m-0">같은 거래가 다른 파일에도 있어 사라지는 거래가 없어요.</p>
        )}
      </section>
      {changed.count > 0 ? (
        <section className="grid gap-2">
          <h3 className="body-sm-strong m-0">달라지는 거래 {changed.count}건</h3>
          <ul className="lf-dialog__list max-h-[160px] overflow-auto">
            {changed.items.map(({ before, after }, i) => (
              <li key={i} className="lf-num">
                {label(before)} {amount(before)} → {before.day === after.day ? '' : `${formatTableDay(after.day)} `}
                {amount(after)}
              </li>
            ))}
            <More total={changed.count} shown={changed.items.length} />
          </ul>
        </section>
      ) : null}
      <section className="grid gap-2">
        <h3 className="body-sm-strong m-0">남는 거래 {remaining.entryCount}건</h3>
        <p className="body-sm lf-num m-0">
          확인된 소비 {remainingSpending(remaining)} · 출금 {remaining.outflowKrw === null ? '자료 없음' : formatWonText(remaining.outflowKrw)}
        </p>
        <ul className="lf-dialog__list">
          <li>{whole ? '다른 작업의 파일' : '다른 파일'}로 확인된 거래와 그 거래에 수정한 내용은 그대로 남아요.</li>
          <li>취소한 기록은 이력에 남아요. 다시 반영하려면 새로 가져와 주세요.</li>
        </ul>
      </section>
    </>
  )
}

function Alert({ children }: { children: ReactNode }) {
  return (
    <p className="lf-inline lf-inline--error" role="alert">
      <span className="lf-inline__icon" aria-hidden="true">
        !
      </span>
      <span>{children}</span>
    </p>
  )
}

export function CancelDialog({ dialog, onClose, onConfirm, onReload }: {
  dialog: CancelDialogState
  onClose: () => void
  onConfirm: () => void
  /** 영향을 새로 불러온다. 취소를 보내지 않는다. */
  onReload: () => void
}) {
  const element = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const node = element.current
    // React가 창을 먼저 떼어 내 브라우저가 초점을 되돌리지 못한다. 연 버튼을 기억했다가 직접 돌려준다.
    const opener = document.activeElement
    node?.showModal()
    return () => {
      node?.close()
      if (opener instanceof HTMLElement) opener.focus()
    }
  }, [])

  const { status } = dialog
  const whole = 'jobId' in dialog.target
  const action = whole ? '작업 전체 취소' : '이 파일만 취소'
  const busy = status === 'cancelling'
  const stale = status === 'failed' && (dialog.error === 'changed' || dialog.error === 'conflict')
  const reload = status === 'uncertain' ? '취소 여부 확인' : status === 'load_failed' || stale ? '다시 불러오기' : null
  return (
    <dialog
      ref={element}
      className="lf-dialog m-auto max-h-[calc(100dvh-48px)] overflow-auto border-0 backdrop:bg-[rgba(8,9,7,.72)]"
      aria-labelledby="cancel-title"
      aria-describedby="cancel-body"
      onCancel={(e) => {
        // 닫을지는 상태 규칙이 정한다. 처리 중에는 닫지 않는다.
        e.preventDefault()
        onClose()
      }}
    >
      <h2 className="lf-dialog__title" id="cancel-title">
        {action}
      </h2>
      <p className="lf-dialog__body" id="cancel-body">
        되돌릴 수 없어요. {dialog.name}
      </p>
      {status === 'loading' ? (
        <p className="body-sm m-0" role="status">
          취소하면 달라지는 거래를 확인하고 있어요…
        </p>
      ) : null}
      {status === 'load_failed' ? <Alert>취소하면 달라지는 거래를 불러오지 못했어요. {ERROR_TEXT[dialog.error]}</Alert> : null}
      {status === 'ready' && dialog.changed ? (
        <Alert>확인하는 사이 취소할 내용이 달라졌어요. 아직 취소하지 않았어요. 아래 최신 내용을 확인한 뒤 다시 눌러 주세요.</Alert>
      ) : null}
      {status === 'failed' ? <Alert>취소하지 못했어요. {ERROR_TEXT[dialog.error]}</Alert> : null}
      {status === 'uncertain' ? <Alert>취소됐는지 확인하지 못했어요. 연결이 끊겨 결과를 받지 못했어요. 취소 여부를 먼저 확인해 주세요.</Alert> : null}
      {'effect' in dialog && status !== 'uncertain' ? <Effect effect={dialog.effect} whole={whole} /> : null}
      <div className="lf-dialog__actions">
        <button className="lf-btn lf-btn--tertiary" type="button" disabled={busy} onClick={onClose}>
          {status === 'uncertain' ? '닫기' : '그대로 두기'}
        </button>
        {reload ? (
          <button className="lf-btn lf-btn--secondary" type="button" onClick={onReload}>
            {reload}
          </button>
        ) : status === 'ready' || status === 'failed' || busy ? (
          <button className="lf-btn lf-btn--danger" type="button" disabled={busy} onClick={onConfirm}>
            {busy ? '취소하는 중…' : action}
          </button>
        ) : null}
      </div>
    </dialog>
  )
}
