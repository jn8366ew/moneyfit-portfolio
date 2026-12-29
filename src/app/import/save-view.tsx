// 저장 버튼, 저장 직전 재확인, 저장 상태와 결과 표시. 건수와 합계는 서버가 돌려준 값만 쓰고 모르는 금액을 0원으로 바꾸지 않는다.
// 결과의 전후 금액은 파일을 더해 달라진 값이다. 소비 추세처럼 색이나 증가 표현을 쓰지 않는다.
import Link from 'next/link'
import { formatWonText } from '../../domain/financial-files/common'
import { formatMonth } from '../../domain/financial-files/display'
import type { LedgerComparison } from '../../domain/import-comparison'
import type { SavedImport } from '../../domain/import-result'
import type { JudgedSide, RowChange } from '../../domain/import-review'
import type { ImportInstrument } from '../../server/import-setup'
import { KIND_NAME } from '../entries/entry-menu'
import type { SaveReview, SaveState } from './import-state'
import { ERROR_TEXT, INSTITUTION_NAME, MAX_LISTED, Notice, QUERY_CANCELED_TEXT, type SourceRow, describeRow, signedWon } from './ledger-view'
import type { SaveBlocker } from './save-state'

const BLOCKED_TEXT: Record<SaveBlocker, string> = {
  not_compared: '원장과 비교하면 저장할 수 있어요.',
  file_error: '비교하지 못한 파일이 있어요. 그 파일을 저장할 파일에서 빼고 다시 비교해 주세요.',
  confirm_restore: '새 거래로 저장할 거래를 확인하면 저장할 수 있어요.',
}

/** 비교한 파일을 하나의 작업으로 저장한다. */
export function SaveAction({ files, blocker, save, onSave }: {
  files: number
  blocker: SaveBlocker | null
  save: SaveState | null
  onSave: () => void
}) {
  const saving = save?.status === 'saving'
  const open = save === null || save.status === 'failed' || save.status === 'not_saved'
  return (
    <div className="flex items-center justify-between gap-4">
      <span className="body-sm" role="status">
        {saving
          ? '원장에 저장하고 있어요. 이 화면을 닫지 말아 주세요.'
          : blocker
            ? BLOCKED_TEXT[blocker]
            : '선택한 파일을 한 번에 저장해요. 하나라도 저장하지 못하면 모두 저장하지 않아요.'}
      </span>
      <button className="lf-btn lf-btn--primary" type="button" disabled={!open || blocker !== null} onClick={onSave}>
        {saving ? '저장하는 중…' : `정상 파일 ${files}개 저장`}
      </button>
    </div>
  )
}

const CAUSE: Record<RowChange['causes'][number], string> = {
  outcome: '신규·기존 판정이 바뀌었어요',
  target: '연결할 거래가 바뀌었어요',
  value: '유형이나 날짜, 금액이 바뀌었어요',
  restore: '취소한 거래를 되찾는 판정이 바뀌었어요',
}

/** other는 견줄 반대쪽이다. 유형이 다르면 금액이 같아도 구분할 수 있게 유형을 함께 쓴다. */
function sideText(side: JudgedSide | null, other: JudgedSide | null): string {
  if (!side) return '판정 없음'
  const kind = other && other.kind !== side.kind ? [`유형 ${KIND_NAME[side.kind as keyof typeof KIND_NAME] ?? '확인 전'}`] : []
  const parts: string[] = []
  if (side.spendingKrw !== '0') parts.push(`소비 ${signedWon(side.spendingKrw)}`)
  if (side.outflowKrw !== null && side.outflowKrw !== '0') parts.push(`출금 ${signedWon(side.outflowKrw)}`)
  if (parts.length === 0) parts.push(side.outcome === 'existing' ? '더해지지 않음' : '소비에 넣지 않음')
  if (side.reason === 'reused') parts.push('취소한 거래를 되찾음')
  return [side.outcome === 'new' ? '신규' : '기존', ...kind, ...parts].join(' · ')
}

/** 저장 직전 판정이 달라져 저장하지 않았다. 사용자가 다시 눌러야 저장한다. */
export function ReviewNotice({ review, rows }: { review: SaveReview; rows: (batchId: string, rowNo: number) => SourceRow | null }) {
  if (review.reason === 'confirm') {
    return (
      <Notice tone="warning" title="아직 저장하지 않았어요">
        <p className="lf-notice__body">전에 취소한 거래인지 확실하지 않은 거래가 있어요. 위 결과에서 대상을 확인한 뒤 다시 저장해 주세요.</p>
      </Notice>
    )
  }
  const { changes } = review
  return (
    <Notice tone="warning" title="비교한 뒤 원장이 달라져 저장하지 않았어요">
      <div className="lf-notice__body grid gap-3">
        {changes.length > 0 ? (
          <>
            <p className="m-0">판정이 달라진 거래가 {changes.length}건 있어요. 위 결과를 최신 내용으로 바꿨어요. 확인한 뒤 다시 저장해 주세요.</p>
            <div className="lf-table-wrap max-h-[360px] overflow-auto!">
              <table className="lf-table">
                <thead>
                  <tr>
                    <th scope="col">거래</th>
                    <th scope="col">확인한 내용</th>
                    <th scope="col">지금 내용</th>
                    <th scope="col">달라진 이유</th>
                  </tr>
                </thead>
                <tbody>
                  {changes.slice(0, MAX_LISTED).map(({ batchId, rowNo, causes, before, after }) => (
                    <tr key={`${batchId}/${rowNo}`}>
                      <td className="lf-num">{describeRow(rows(batchId, rowNo), rowNo)}</td>
                      <td className="lf-num">{sideText(before, after)}</td>
                      <td className="lf-num">{sideText(after, before)}</td>
                      <td>{causes.map((cause) => CAUSE[cause]).join(' · ')}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {changes.length > MAX_LISTED ? <p className="m-0">외 {changes.length - MAX_LISTED}건</p> : null}
          </>
        ) : (
          <p className="m-0">위 결과를 최신 내용으로 바꿨어요. 확인한 뒤 다시 저장해 주세요.</p>
        )}
      </div>
    </Notice>
  )
}

const HistoryLink = () => (
  <Link className="lf-btn lf-btn--secondary lf-btn--sm justify-self-start" href="/history">
    가져오기 이력 보기
  </Link>
)

/** 저장 요청의 상태. 결과를 모르면 저장 여부를 단정하지 않고 확인하게 한다. */
export function SaveNotice({ save, onCheck }: { save: SaveState; onCheck: () => void }) {
  switch (save.status) {
    case 'saving':
    case 'saved':
      return null
    case 'unreadable':
      return (
        <Notice tone="warning" title="저장은 끝났지만 결과를 읽을 수 없어요">
          <div className="lf-notice__body grid gap-3">
            <p className="m-0">같은 파일을 다시 저장하지 않아도 돼요. 반영된 파일은 가져오기 이력에서 확인해 주세요.</p>
            <HistoryLink />
          </div>
        </Notice>
      )
    case 'failed':
      return (
        <Notice tone="error" title="저장하지 못했어요">
          <p className="lf-notice__body">{ERROR_TEXT[save.error]} 원장은 바뀌지 않았어요.</p>
        </Notice>
      )
    case 'not_saved':
      return (
        <Notice tone="warning" title="확인해 보니 저장되지 않았어요">
          <p className="lf-notice__body">입력한 내용은 그대로예요. 다시 저장해 주세요.</p>
        </Notice>
      )
    case 'uncertain':
    case 'checking': {
      const checking = save.status === 'checking'
      const error = save.status === 'uncertain' ? save.error : null
      return (
        <Notice tone="warning" title="저장됐는지 확인하지 못했어요">
          <div className="lf-notice__body grid gap-3">
            <p className="m-0">
              {error === 'query_canceled' ? QUERY_CANCELED_TEXT : '저장 결과를 받지 못했어요. 연결이 끊겼을 수 있어요.'}
              {' '}두 번 저장하지 않도록 저장 여부를 먼저 확인해 주세요.
            </p>
            {error === 'signed_out' ? (
              <p className="m-0">로그인이 만료됐어요. 다시 로그인한 뒤 가져오기 이력에서 저장됐는지 확인해 주세요.</p>
            ) : error && error !== 'query_canceled' ? (
              <p className="m-0">{ERROR_TEXT[error]}</p>
            ) : null}
            <button className="lf-btn lf-btn--secondary lf-btn--sm justify-self-start" type="button" disabled={checking} onClick={onCheck}>
              {checking ? '확인하는 중…' : '저장 여부 확인'}
            </button>
          </div>
        </Notice>
      )
    }
  }
}

type Institutions = Readonly<Record<string, ImportInstrument['institution']>>

/** 새로 반영한 거래를 파일별로 센다. 어느 자료가 금액을 바꿨는지 알리는 데 쓴다. */
function addedByFile(comparison: LedgerComparison, institutions: Institutions) {
  return comparison.files.flatMap(({ batchId }) => {
    const institution = institutions[batchId]
    const values = comparison.links.flatMap((link) => (link.batchId === batchId && link.before === null && link.after ? [link.after] : []))
    if (!institution || values.length === 0) return []
    const total = values.reduce((sum, value) => sum + BigInt((institution === 'hana_bank' ? value.outflowKrw : value.amountKrw) ?? 0), 0n)
    return [{ batchId, text: `${INSTITUTION_NAME[institution]} ${institution === 'hana_bank' ? '출금' : '구매'} ${values.length}건 ${formatWonText(total)}` }]
  })
}

/** 그달 소비가 0원이어도 용도를 모르는 출금이 있으면 확인된 0원이 아니다. */
function monthSpending(amount: string | null, unresolved: boolean): string {
  if (amount === null) return '자료 없음'
  return amount === '0' && unresolved ? '확인 전' : formatWonText(amount)
}

export function SaveResultView({ saved, comparison, institutions, onRestart }: {
  saved: SavedImport
  /** 저장한 비교. 변경 이유와 모르는 금액을 구분하는 데 쓴다. */
  comparison: LedgerComparison
  /** 배치 ID별 기관 */
  institutions: Institutions
  onRestart: () => void
}) {
  const added = saved.newEntries + saved.reusedEntries
  const reviewable = added > 0 && saved.jobStatus !== 'cancelled'
  const reasons = added > 0 ? addedByFile(comparison, institutions) : []
  const unresolvedIn = (month: string, side: 'before' | 'after') =>
    comparison.links.some((link) => link[side]?.kind === 'unresolved' && link[side]?.day.startsWith(month))
  return (
    <section className="lf-panel" aria-labelledby="saved-title" role="status">
      <h2 className="lf-panel__title" id="saved-title">
        {saved.status === 'already_saved' ? '이미 저장한 작업이에요' : added > 0 ? '원장에 저장했어요' : '새로 반영한 거래가 없어요'}
      </h2>
      {saved.status === 'already_saved' ? (
        <p className="body-sm m-0">다시 저장하지 않았어요. 아래는 처음 저장했을 때의 결과예요.</p>
      ) : added === 0 ? (
        <p className="body-sm m-0">모두 이미 있던 거래예요. 가져온 기록만 남겼고 같은 거래를 두 번 더하지 않았어요.</p>
      ) : null}
      {saved.jobStatus === 'partially_cancelled' || saved.jobStatus === 'cancelled' ? (
        <Notice tone="warning" title={saved.jobStatus === 'cancelled' ? '이 작업은 취소됐어요' : '이 작업의 일부 파일은 취소됐어요'}>
          <p className="lf-notice__body">취소한 파일은 그대로 취소된 상태예요. 다시 반영하려면 새로 가져와 주세요.</p>
        </Notice>
      ) : null}
      <ul className="m-0 grid list-none gap-1 p-0 body-md">
        <li>
          새로 반영한 거래 <b className="lf-num">{added}건</b>
          {saved.reusedEntries > 0 ? ` (전에 취소한 거래를 되찾은 ${saved.reusedEntries}건 포함)` : ''}
        </li>
        <li>
          이미 있던 거래 <b className="lf-num">{saved.existingRows}건</b>
        </li>
      </ul>
      <dl className="m-0 grid grid-cols-2 items-start gap-4">
        <div className="grid gap-1">
          <dt className="body-sm-strong">확인된 소비에 반영한 금액</dt>
          <dd className="amount-md lf-num m-0">{comparison.spendingDeltaKrw === null ? '확인 전' : signedWon(saved.spendingDeltaKrw)}</dd>
        </div>
        <div className="grid gap-1">
          <dt className="body-sm-strong">계좌 출금에 반영한 금액</dt>
          <dd className="amount-md lf-num m-0">{comparison.outflowDeltaKrw === null ? '해당 없음' : signedWon(saved.outflowDeltaKrw)}</dd>
        </div>
      </dl>
      <p className="lf-muted body-sm m-0">소비와 출금에는 같은 거래가 들어갈 수 있어 더하지 않아요.</p>
      {saved.periods.length > 0 ? (
        <div className="grid gap-2">
          <h3 className="body-sm-strong m-0">같은 달의 확인된 소비 · 저장 전 → 저장 후</h3>
          <dl className="lf-sumrows">
            {saved.periods.map(({ month, spendingBeforeKrw, spendingAfterKrw }) => (
              <div key={month} className="contents">
                <dt>{formatMonth(month)}</dt>
                <dd>
                  {monthSpending(spendingBeforeKrw, unresolvedIn(month, 'before'))} → {monthSpending(spendingAfterKrw, unresolvedIn(month, 'after'))}
                </dd>
              </div>
            ))}
          </dl>
          <p className="lf-muted body-sm m-0">
            파일을 더해 달라진 금액이에요.
            {comparison.unresolved && comparison.unresolved.count > 0 ? ' 용도를 확인하지 않은 계좌 출금은 소비에 넣지 않았어요.' : ''}
          </p>
        </div>
      ) : null}
      {reasons.length > 0 || comparison.changed > 0 ? (
        <div className="grid gap-1">
          <h3 className="body-sm-strong m-0">달라진 이유</h3>
          <ul className="body-sm m-0 list-disc pl-5">
            {reasons.map((reason) => (
              <li key={reason.batchId} className="lf-num">
                {reason.text} 반영
              </li>
            ))}
            {comparison.changed > 0 ? <li>기존 거래 {comparison.changed}건의 금액이나 날짜 변경</li> : null}
          </ul>
        </div>
      ) : null}
      {reviewable ? (
        <p className="body-sm m-0">분류하지 않은 소비와 용도를 모르는 출금은 거래 목록에서 정리할 수 있어요. 지금 건너뛰어도 나중에 홈에서 이어서 할 수 있어요.</p>
      ) : null}
      <div className="flex flex-wrap gap-2">
        {reviewable ? (
          <Link className="lf-btn lf-btn--secondary" href="/entries?filter=review">
            검토하기
          </Link>
        ) : null}
        <Link className="lf-btn lf-btn--tertiary" href="/history">
          가져오기 이력 보기
        </Link>
        <Link className="lf-btn lf-btn--tertiary" href="/home">
          홈으로
        </Link>
        <button className="lf-btn lf-btn--tertiary" type="button" onClick={onRestart}>
          다른 파일 가져오기
        </button>
      </div>
    </section>
  )
}
