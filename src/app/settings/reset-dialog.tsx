'use client'

// 초기화 확인창(D8). 지워지는 것과 남는 것을 다시 보여 주고, ‘초기화’를 정확히 입력해야 실행할 수 있다.
// 네이티브 dialog라 열려 있는 동안 바깥 화면은 조작할 수 없다.
import { type ReactNode, useEffect, useRef } from 'react'
import { RESET_NAME, type ResetItem, type ResetPreview, canReset, resetItems } from '../../domain/ledger-reset'
import type { LedgerActionError } from '../ledger-action'
import type { ResetDialogState, ResetNotice } from './reset-state'

const RELOAD = '대상이 바뀌었을 수 있어요. 최신 내용을 다시 불러와 확인해 주세요.'
const ERROR_TEXT: Record<LedgerActionError, string> = {
  signed_out: '로그인이 만료됐어요. 화면을 새로고침해 다시 로그인해 주세요.',
  not_approved: '원장을 사용할 수 없는 상태예요. 홈에서 승인 상태를 확인해 주세요.',
  too_large: RELOAD,
  invalid: RELOAD,
  changed: RELOAD,
  conflict: RELOAD,
  unavailable: '연결이 원활하지 않아요. 잠시 후 다시 시도해 주세요.',
}
const NOTICE_TEXT: Record<ResetNotice, string> = {
  changed: '지울 내용이 달라졌어요. 아직 지우지 않았어요. 아래 최신 건수를 확인한 뒤 다시 입력해 주세요.',
  not_done: '아직 초기화되지 않았어요. 아래 최신 건수를 확인한 뒤 다시 입력해 주세요.',
  unknown: '이전에 보낸 초기화가 끝났는지 확정할 수 없어요. 그 뒤 다른 초기화로 원장이 바뀌었어요. 창을 닫고 홈과 가져오기 이력에서 남은 자료를 확인한 뒤 지울지 다시 결정해 주세요.',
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

function Items({ title, items }: { title: string; items: ResetItem[] }) {
  return (
    <section className="grid gap-2">
      <h3 className="body-sm-strong m-0">{title}</h3>
      <ul className="lf-dialog__list">
        {items.map(([label, count]) => (
          <li key={label} className="lf-num">
            {label}
            {count ? <b> {count}</b> : null}
          </li>
        ))}
      </ul>
    </section>
  )
}

export function ResetDialog({ dialog, preview, onClose, onType, onConfirm, onCheck }: {
  dialog: ResetDialogState
  preview: ResetPreview
  onClose: () => void
  onType: (phrase: string) => void
  onConfirm: () => void
  /** 최신 건수를 불러온다. 초기화를 보내지 않는다. */
  onCheck: () => void
}) {
  const element = useRef<HTMLDialogElement>(null)
  const input = useRef<HTMLInputElement>(null)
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
  const { status, phrase } = dialog
  const editing = status === 'ready'
  // 처음 열 때와 최신 내용으로 다시 확인받을 때 입력에 초점을 둔다.
  useEffect(() => {
    if (editing) input.current?.focus()
  }, [editing])

  const name = RESET_NAME[dialog.scope]
  const busy = status === 'resetting'
  const { records, settings, kept } = resetItems(preview)
  const wrong = phrase !== '' && !canReset(phrase)
  const reload = status === 'uncertain' ? '초기화 여부 확인' : status === 'failed' && dialog.error !== 'signed_out' && dialog.error !== 'not_approved' ? '최신 내용 불러오기' : null
  return (
    <dialog
      ref={element}
      className="lf-dialog m-auto max-h-[calc(100dvh-48px)] overflow-auto border-0 backdrop:bg-[rgba(8,9,7,.72)]"
      aria-labelledby="reset-title"
      aria-describedby="reset-body"
      onCancel={(e) => {
        // 닫을지는 상태 규칙이 정한다. 처리 중에는 닫지 않는다.
        e.preventDefault()
        onClose()
      }}
      onMouseDown={(e) => {
        // 창 바깥(반투명 배경)을 누르면 닫는다. 배경을 눌러도 대상은 dialog라 좌표로 구분한다.
        const box = e.currentTarget.getBoundingClientRect()
        if (e.clientX < box.left || e.clientX > box.right || e.clientY < box.top || e.clientY > box.bottom) onClose()
      }}
    >
      <h2 className="lf-dialog__title" id="reset-title">
        {name}
      </h2>
      <p className="lf-dialog__body" id="reset-body">
        되돌릴 수 없어요. 앱 안에서 복원할 수 없고, 다시 쓰려면 파일을 다시 가져와야 해요.
      </p>
      {status === 'ready' && dialog.notice ? <Alert>{NOTICE_TEXT[dialog.notice]}</Alert> : null}
      {status === 'failed' ? <Alert>초기화하지 못했어요. {ERROR_TEXT[dialog.error]}</Alert> : null}
      {status === 'uncertain' ? (
        <Alert>
          {dialog.checkFailed ? '아직 확인하지 못했어요. 잠시 후 다시 확인해 주세요.' : '초기화됐는지 확인하지 못했어요. 결과를 받지 못했으니 초기화 여부를 먼저 확인해 주세요.'}
        </Alert>
      ) : null}
      {status === 'checking' ? (
        <p className="body-sm m-0" role="status">
          최신 내용을 확인하고 있어요…
        </p>
      ) : null}
      {editing || busy ? (
        <>
          <Items title="지워지는 것" items={records} />
          {settings.length > 0 ? <Items title="함께 사라지는 설정" items={settings} /> : null}
          <Items title="남는 것" items={kept} />
          <div className="lf-field">
            <label className="lf-field__label" htmlFor="reset-phrase">
              확인하려면 ‘초기화’를 입력해 주세요
            </label>
            <input
              ref={input}
              className="lf-input"
              id="reset-phrase"
              autoComplete="off"
              value={phrase}
              disabled={busy}
              aria-invalid={wrong}
              aria-describedby={wrong ? 'reset-phrase-error' : undefined}
              onChange={(e) => onType(e.target.value)}
            />
            {wrong ? (
              <p className="lf-field__error m-0" id="reset-phrase-error">
                ‘초기화’를 정확히 입력해 주세요.
              </p>
            ) : null}
          </div>
        </>
      ) : null}
      <div className="lf-dialog__actions">
        <button className="lf-btn lf-btn--tertiary" type="button" disabled={busy} onClick={onClose}>
          {editing || busy ? '취소' : '닫기'}
        </button>
        {reload ? (
          <button className="lf-btn lf-btn--secondary" type="button" onClick={onCheck}>
            {reload}
          </button>
        ) : editing || busy ? (
          <button className="lf-btn lf-btn--danger" type="button" disabled={busy || !canReset(phrase)} onClick={onConfirm}>
            {busy ? `${name}하는 중…` : name}
          </button>
        ) : null}
      </div>
    </dialog>
  )
}
