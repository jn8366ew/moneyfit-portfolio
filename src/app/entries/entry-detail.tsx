'use client'

// 거래 상세(D7). 파일에 있던 원본과 지금 값을 나눠 보여 준다. 수정은 목록의 행에서 한다.
import { Fragment, useEffect, useRef, useState } from 'react'
import type { EntryView } from '../../domain/entry-list'
import { formatWonText } from '../../domain/financial-files/common'
import { formatDateTime, formatDay, formatPeriod } from '../../domain/financial-files/display'
import type { EntryEvidence } from '../../server/entry-list'
import type { EvidenceResult } from '../entry-actions'
import type { LedgerActionError } from '../ledger-action'
import { KIND_NAME, kindLabel } from './entry-menu'

export type EvidenceState = { status: 'loading' } | { status: 'failed'; error: LedgerActionError } | { status: 'ready'; evidence: EntryEvidence[] }

const won = (amount: string | null) => (amount === null ? '원화 확인 전' : formatWonText(amount))

function reason(error: LedgerActionError): string {
  if (error === 'signed_out') return '로그인이 만료됐어요. 화면을 새로고침해 다시 로그인해 주세요.'
  if (error === 'changed') return '이 거래가 바뀌었거나 취소됐어요. 화면을 새로고침해 주세요.'
  return '잠시 후 다시 시도해 주세요.'
}

/** 자동으로 정해진 값의 출처. 직접 정했거나 원본 그대로면 붙이지 않는다. */
const autoNote = (source: EntryView['categorySource']) => (source === 'memory' ? ' (거래처 기억)' : source === 'rule' ? ' (자동 규칙)' : '')

export function DetailBody({ entry, category, state, onRetry }: {
  entry: EntryView
  /** 지금 분류의 이름 */
  category: string | null
  state: EvidenceState
  onRetry: () => void
}) {
  // 은행 출금의 원본 유형은 어느 파일에서나 같다. 여러 근거 중 지금 거래와 같은 값을 가진 첫 근거를 견준다.
  const original = state.status === 'ready' ? state.evidence[0] : null
  const rows = [
    { name: '유형', before: original && KIND_NAME[original.kind], now: `${kindLabel(entry)}${entry.kindUnverified ? '' : autoNote(entry.kindSource)}`, edited: original !== null && !entry.kindUnverified && entry.kindSource === 'user' },
    { name: '분류', before: '—', now: category === null ? '없음' : `${category}${autoNote(entry.categorySource)}`, edited: category !== null && entry.categorySource === 'user' },
    { name: '메모', before: '—', now: entry.note ?? '없음', edited: entry.note !== null },
  ]
  return (
    <>
      <div className="grid gap-1">
        <p className="lf-detail__amount">{won(entry.amountKrw)}</p>
        <p className="lf-detail__meta lf-num">
          {formatDay(entry.day)} {entry.timeKey} · {entry.source}
        </p>
      </div>
      <dl className="lf-detail__rows">
        <dt className="is-head">항목</dt>
        <dd className="is-head">원본</dd>
        <dd className="is-head">지금</dd>
        {rows.map(({ name, before, now, edited }) => (
          <Fragment key={name}>
            <dt>{name}</dt>
            <dd>{before ?? '확인 전'}</dd>
            <dd className={`wrap-anywhere ${edited ? 'is-edited' : ''}`}>{now}</dd>
          </Fragment>
        ))}
      </dl>
      <section className="grid gap-3">
        <h3 className="body-sm-strong m-0">원본 근거</h3>
        {state.status === 'loading' ? (
          <p className="body-sm m-0" role="status">
            원본 근거를 불러오고 있어요…
          </p>
        ) : null}
        {state.status === 'failed' ? (
          <div className="grid justify-items-start gap-2">
            <p className="lf-inline lf-inline--error" role="alert">
              <span className="lf-inline__icon" aria-hidden="true">
                !
              </span>
              <span>원본 근거를 불러오지 못했어요. {reason(state.error)}</span>
            </p>
            <button className="lf-btn lf-btn--secondary lf-btn--sm" type="button" onClick={onRetry}>
              다시 시도
            </button>
          </div>
        ) : null}
        {state.status === 'ready' ? (
          <>
            {state.evidence.length > 1 ? (
              <p className="lf-detail__hint">같은 거래가 파일 {state.evidence.length}개에 있어요. 합계에는 한 번만 넣어요.</p>
            ) : null}
            {state.evidence.map((item) => (
              <div key={item.key} className="lf-detail__section">
                <b className="wrap-anywhere">{item.merchant || '(적요 없음)'}</b>
                <span className="body-sm lf-num">
                  {formatDay(item.day)} {item.timeKey} · {won(item.amountKrw)} · {KIND_NAME[item.kind]}
                </span>
                <span className="lf-muted body-sm lf-num">
                  {item.source}
                  {item.period ? ` ${formatPeriod(item.period)} 파일의 ${item.rowNo}번째 거래` : ''} · 가져온 시각 {formatDateTime(item.importedAt)}
                </span>
              </div>
            ))}
          </>
        ) : null}
      </section>
    </>
  )
}

/** 상세 창. 열 때마다 근거를 새로 읽는다. 닫으면 연 버튼으로 초점을 돌려준다. */
export function EntryDetail({ entry, category, load, onClose }: {
  entry: EntryView
  category: string | null
  load: (entryId: string) => Promise<EvidenceResult>
  onClose: () => void
}) {
  const element = useRef<HTMLDialogElement>(null)
  const [state, setState] = useState<EvidenceState>({ status: 'loading' })
  const [attempt, setAttempt] = useState(0)
  const { id } = entry

  useEffect(() => {
    let current = true
    load(id)
      .catch((): EvidenceResult => ({ ok: false, error: 'unavailable' }))
      .then((result) => {
        if (current) setState(result.ok ? { status: 'ready', evidence: result.evidence } : { status: 'failed', error: result.error })
      })
    return () => {
      current = false
    }
  }, [load, id, attempt])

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

  return (
    <dialog
      ref={element}
      className="lf-dialog m-auto max-h-[calc(100dvh-48px)] overflow-auto border-0 backdrop:bg-[rgba(8,9,7,.72)]"
      aria-labelledby="detail-title"
      onCancel={(event) => {
        event.preventDefault()
        onClose()
      }}
    >
      <h2 className="lf-dialog__title wrap-anywhere" id="detail-title">
        {entry.merchant || '(적요 없음)'}
      </h2>
      <DetailBody
        entry={entry}
        category={category}
        state={state}
        onRetry={() => {
          setState({ status: 'loading' })
          setAttempt(attempt + 1)
        }}
      />
      <div className="lf-dialog__actions">
        <button className="lf-btn lf-btn--tertiary" type="button" onClick={onClose}>
          닫기
        </button>
      </div>
    </dialog>
  )
}
