'use client'

// 가져오기 이력(D4-8). 작업마다 저장 당시 결과와 지금의 취소 상태를 나눠 보여 주고, 확인창을 거쳐 파일이나 작업을 취소한다.
// 별도 시안이 없어 배치는 UI 가이드를 따른다.
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { useEffect, useReducer, useRef } from 'react'
import { formatWonText } from '../../domain/financial-files/common'
import { formatDateTime, formatPeriod } from '../../domain/financial-files/display'
import type { HistoryFile, HistoryJob, HistoryView as History } from '../../domain/import-history'
import type { CancelActionResult, CancelPreviewResult, CancelRequest } from '../history-actions'
import { AppNav } from '../home/home-view'
import { Notice, signedWon } from '../import/ledger-view'
import { CancelDialog } from './cancel-dialog'
import { type CancelSubject, cancelReducer, idleCancel, openCancel, runCancel } from './cancel-state'

type Props = {
  signOut: () => Promise<void>
  history: History
  preview: (target: CancelRequest['target']) => Promise<CancelPreviewResult>
  cancel: (request: CancelRequest) => Promise<CancelActionResult>
}

const STATUS = {
  active: { text: '정상', tone: 'lf-badge--positive' },
  partially_cancelled: { text: '일부 취소', tone: 'lf-badge--warning' },
  cancelled: { text: '취소됨', tone: 'lf-badge--neutral' },
} as const

function StatusBadge({ status }: { status: HistoryJob['status'] }) {
  return <span className={`lf-badge lf-badge--sm ${STATUS[status].tone}`}>{STATUS[status].text}</span>
}

const fileName = (file: HistoryFile) => `${file.alias} ${formatPeriod(file.period)}`

function JobSummary({ job }: { job: HistoryJob }) {
  const { result } = job
  return (
    <span className="grid flex-1 gap-1">
      <span className="flex flex-wrap items-center gap-2">
        <b className="lf-num">{formatDateTime(job.savedAt)}</b>
        <StatusBadge status={job.status} />
        <span className="lf-muted body-sm">파일 {job.files.length}개</span>
      </span>
      {result ? (
        <span className="body-sm lf-num">
          저장 당시 새로 반영 {result.newEntries + result.reusedEntries}건 · 이미 있던 거래 {result.existingRows}건 ·{' '}
          {result.spendingKrw === null ? '소비 확인 전' : `소비 ${signedWon(result.spendingKrw)}`} ·{' '}
          {result.outflowKrw === null ? '출금 해당 없음' : `출금 ${signedWon(result.outflowKrw)}`}
        </span>
      ) : (
        <span className="body-sm">저장 당시 결과를 읽을 수 없어요. 저장된 거래와 다른 작업은 그대로예요.</span>
      )}
    </span>
  )
}

function FileRow({ file, onCancel }: { file: HistoryFile; onCancel: () => void }) {
  const id = `file-${file.batchId}`
  return (
    <li className="flex flex-wrap items-center justify-between gap-4 py-3" style={{ borderTop: '1px solid var(--line-subtle)' }}>
      <div className="grid gap-1">
        <span className="flex flex-wrap items-center gap-2" id={id}>
          <b>{file.alias}</b>
          <span className="lf-num body-sm">{formatPeriod(file.period)}</span>
          <StatusBadge status={file.cancelled ? 'cancelled' : 'active'} />
        </span>
        <span className="lf-muted body-sm lf-num">
          {file.saved
            ? `저장 당시 ${file.saved.rowCount}건 · 파일 원본 합계 ${formatWonText(file.saved.amountKrw)} · 신규 ${file.saved.newCount}건 · 기존 ${file.saved.existingCount}건`
            : '저장 당시 건수와 금액을 읽을 수 없어요.'}
        </span>
      </div>
      {file.cancelled ? null : (
        <button className="lf-btn lf-btn--tertiary lf-btn--sm" type="button" aria-describedby={id} onClick={onCancel}>
          이 파일만 취소
        </button>
      )}
    </li>
  )
}

function JobItem({ job, onCancel }: { job: HistoryJob; onCancel: (subject: CancelSubject) => void }) {
  const id = `job-${job.jobId}`
  return (
    <li className="lf-panel">
      <details>
        <summary className="flex cursor-pointer items-center gap-4" id={id}>
          <JobSummary job={job} />
          <span className="lf-link body-sm">파일별 내역</span>
        </summary>
        <ul className="m-0 mt-4 list-none p-0">
          {job.files.map((file) => (
            <FileRow key={file.batchId} file={file} onCancel={() => onCancel({ target: { batchId: file.batchId }, name: fileName(file) })} />
          ))}
        </ul>
      </details>
      {job.status === 'cancelled' ? null : (
        <button
          className="lf-btn lf-btn--tertiary lf-btn--sm justify-self-end"
          type="button"
          aria-describedby={id}
          onClick={() => onCancel({ target: { jobId: job.jobId }, name: `${formatDateTime(job.savedAt)}에 저장한 작업` })}
        >
          작업 전체 취소
        </button>
      )}
    </li>
  )
}

function CoveragePanel({ coverage }: { coverage: History['coverage'] }) {
  if (coverage.length === 0) return null
  return (
    <section className="lf-panel" aria-labelledby="coverage-title">
      <h2 className="lf-panel__title" id="coverage-title">
        카드·계좌별 자료
      </h2>
      <ul className="m-0 grid list-none gap-3 p-0">
        {coverage.map((item) => (
          <li key={item.instrumentId} className="grid gap-1">
            <b>{item.alias}</b>
            <span className="body-sm lf-num">
              {item.periods.length > 0 ? `반영된 기간 ${item.periods.map(formatPeriod).join(', ')}` : '반영된 자료 없음'}
            </span>
            {item.lastImportedAt ? <span className="lf-muted body-sm lf-num">마지막 가져온 시각 {formatDateTime(item.lastImportedAt)}</span> : null}
          </li>
        ))}
      </ul>
      <p className="lf-muted body-sm m-0">취소한 파일의 기간은 빼고 보여 줘요.</p>
    </section>
  )
}

export function HistoryView({ signOut, history, preview, cancel }: Props) {
  const router = useRouter()
  const [state, dispatch] = useReducer(cancelReducer, idleCancel)
  const lock = useRef(false)
  const token = useRef(0)
  const { dialog, done } = state

  // 취소가 끝나면 취소 상태와 자료 범위를 서버에서 다시 읽는다.
  useEffect(() => {
    if (done) router.refresh()
  }, [done, router])

  const open = (subject: CancelSubject) => void openCancel(subject, { preview, dispatch, newToken: () => (token.current += 1) })

  return (
    <>
      <AppNav signOut={signOut}>
        <Link className="lf-btn lf-btn--secondary lf-btn--sm" href="/import">
          파일 가져오기
        </Link>
        <Link className="lf-btn lf-btn--tertiary lf-btn--sm" href="/home">
          홈
        </Link>
      </AppNav>
      <main className="mx-auto grid max-w-[1200px] gap-6 px-6 py-8">
        <header className="grid gap-2">
          <h1 className="display-xs m-0">가져오기 이력</h1>
          <p className="body-md m-0" style={{ color: 'var(--body)' }}>
            건수와 금액은 저장할 때의 결과예요. 취소해도 바뀌지 않고, 지금 상태는 표시로 구분해요.
          </p>
        </header>
        {done ? (
          <Notice tone="info" title={done.status === 'cancelled' ? '가져오기를 취소했어요' : '이미 취소된 가져오기예요'}>
            <p className="lf-notice__body">{done.name} · 이력에는 취소한 기록이 남아요.</p>
          </Notice>
        ) : null}
        <CoveragePanel coverage={history.coverage} />
        {history.jobs.length > 0 ? (
          <ul className="m-0 grid list-none gap-4 p-0" aria-label="가져오기 작업">
            {history.jobs.map((job) => (
              <JobItem key={job.jobId} job={job} onCancel={open} />
            ))}
          </ul>
        ) : (
          <div className="lf-empty">
            <span className="lf-empty__mark" aria-hidden="true" />
            <p className="lf-empty__title">아직 가져온 파일이 없어요</p>
            <p className="lf-empty__body">파일을 저장하면 작업마다 결과를 보고 취소할 수 있어요.</p>
          </div>
        )}
      </main>
      {dialog ? (
        <CancelDialog
          dialog={dialog}
          onClose={() => dispatch({ type: 'closed' })}
          onConfirm={() => void runCancel(state, { cancel, dispatch, lock })}
          onReload={() => open({ target: dialog.target, name: dialog.name })}
        />
      ) : null}
    </>
  )
}
