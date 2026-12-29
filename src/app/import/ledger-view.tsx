// 금융수단 연결과 원장 대조 결과 표시. 판정과 금액은 서버가 돌려준 값만 쓰고, 모르는 금액을 0원으로 바꾸지 않는다.
import type { ReactNode } from 'react'
import { formatWonText } from '../../domain/financial-files/common'
import { formatTableDay } from '../../domain/financial-files/display'
import { type JudgedFile, type LedgerComparison, splitAmounts } from '../../domain/import-comparison'
import { MAX_JOB_ROWS } from '../../domain/import-job'
import type { ImportInstrument } from '../../server/import-setup'
import type { ImportActionError } from '../import-actions'

type Institution = ImportInstrument['institution']

export const INSTITUTION_NAME: Record<Institution, string> = { hyundai_card: '현대카드', hana_bank: '하나은행 계좌' }

export const MAX_LISTED = 20

export const signedWon = (value: string) => (BigInt(value) > 0n ? `+${formatWonText(value)}` : formatWonText(value))

export function Notice({ tone, title, children }: { tone: 'info' | 'warning' | 'error'; title: string; children?: ReactNode }) {
  return (
    <div className={`lf-notice lf-notice--${tone}`} role={tone === 'error' ? 'alert' : 'status'}>
      <span className="lf-notice__icon" aria-hidden="true">
        {tone === 'info' ? 'i' : '!'}
      </span>
      <p className="lf-notice__title">{title}</p>
      {children}
    </div>
  )
}

function Counts({ added, existing, error }: { added: number; existing: number; error: number }) {
  const cells = [
    { label: '신규', count: added, tone: '' },
    { label: '기존', count: existing, tone: '' },
    { label: '오류', count: error, tone: 'lf-count--error' },
  ]
  return (
    <ul className="lf-import__counts grid-cols-3!" aria-label="판정 건수">
      {cells.map(({ label, count, tone }) => (
        <li key={label} className={`lf-count ${count === 0 ? 'lf-count--zero' : tone}`}>
          <span className="lf-count__value">{`${label} ${count}건`}</span>
        </li>
      ))}
    </ul>
  )
}

/** 파일의 기관에 맞는 본인 수단. 하나면 자동으로 연결하고, 없으면 등록 버튼을 준다. */
export function InstrumentField({ institution, instruments, busy, error, onRegister }: {
  institution: Institution
  instruments: readonly ImportInstrument[]
  busy: boolean
  error: ImportActionError | null
  onRegister: () => void
}) {
  const matches = instruments.filter((instrument) => instrument.institution === institution)
  const name = INSTITUTION_NAME[institution]
  return (
    <div className="lf-field content-start">
      <span className="lf-field__label">금융수단</span>
      {matches.length === 1 ? <span className="body-md py-3">{matches[0].alias}</span> : null}
      {matches.length > 1 ? (
        <p className="lf-field__error m-0">등록된 {name}가 여러 개라 연결하지 않았어요. 지금은 기관마다 하나만 지원해요.</p>
      ) : null}
      {matches.length === 0 ? (
        <>
          <button className="lf-btn lf-btn--secondary lf-btn--sm justify-self-start" type="button" disabled={busy} onClick={onRegister}>
            {busy ? '등록하는 중…' : `${name} 등록`}
          </button>
          <p className="lf-field__hint m-0">아직 등록한 {name}가 없어요. 한 번만 등록하면 다음부터 자동으로 연결해요. 카드번호·계좌번호는 받지 않아요.</p>
          {error ? (
            <p className="lf-field__error m-0" role="alert">
              등록하지 못했어요. {ERROR_TEXT[error]}
            </p>
          ) : null}
        </>
      ) : null}
    </div>
  )
}

export const QUERY_CANCELED_TEXT = '서버에서 요청 처리가 취소됐어요. 처리에 시간이 오래 걸렸을 수 있어요.'

export const ERROR_TEXT: Record<ImportActionError, string> = {
  signed_out: '로그인이 만료됐어요. 화면을 새로고침해 다시 로그인한 뒤 파일을 다시 선택해 주세요.',
  not_approved: '원장을 사용할 수 없는 상태예요. 홈에서 승인 상태를 확인해 주세요.',
  too_large: `한 번에 ${MAX_JOB_ROWS.toLocaleString('en-US')}건까지 비교할 수 있어요. 파일을 하나씩 가져오거나 조회 기간을 나눠 다시 내려받아 주세요.`,
  invalid: '보낸 내용이 저장 형식과 맞지 않아요. 금융사에서 내려받은 원본 파일인지 확인해 주세요.',
  changed: '카드·계좌나 원장 정보가 바뀌었어요. 화면을 새로고침한 뒤 파일을 다시 선택해 주세요.',
  conflict: '같은 작업 번호가 다른 내용으로 이미 쓰였어요. 가져오기 이력을 확인한 뒤 파일을 다시 선택해 주세요.',
  query_canceled: `${QUERY_CANCELED_TEXT} 잠시 후 이 화면에서 다시 시도해 주세요.`,
  unavailable: '연결이 원활하지 않아요. 잠시 후 다시 시도해 주세요.',
}

export function CompareError({ error }: { error: ImportActionError }) {
  return (
    <Notice tone="error" title="원장과 비교하지 못했어요">
      <p className="lf-notice__body">{ERROR_TEXT[error]} 원장은 바뀌지 않았어요.</p>
    </Notice>
  )
}

/** 서버가 파일 전체를 판정하지 못한 이유 */
function fileError(error: string): string {
  switch (error) {
    case 'missing_range':
      return '조회 기간이 없어요. 기간을 확인해 주세요.'
    case 'partial_range':
      return '조회 기간의 전체 내역 파일을 다시 선택해 주세요.'
    case 'occurrence_conflict':
      return '이미 가져온 거래와 하나씩 안전하게 맞출 수 없어 비교를 멈췄어요. 두 번 더해지지 않게 이 파일은 빼 주세요.'
    default:
      return '저장 형식과 맞지 않는 거래가 있어요. 금융사에서 내려받은 원본 파일인지 확인해 주세요.'
  }
}

/** 파일 카드 안의 판정. 파일 원본 합계와 새로 반영할 금액을 나눠 보여 준다. */
export function FileComparison({ file, rows, bank }: {
  file: JudgedFile
  rows: readonly { rowNo: number; amountKrw: string }[]
  bank: boolean
}) {
  const added = file.rows.filter((row) => row.outcome === 'new').length
  const counts = <Counts added={added} existing={file.rows.length - added} error={file.errorRows} />
  if (file.error !== null) {
    return (
      <section aria-label="원장 비교" className="grid gap-3">
        <h3 className="body-sm-strong m-0">원장과 비교</h3>
        {counts}
        <Notice tone="error" title="이 파일은 비교하지 못했어요">
          <p className="lf-notice__body">{fileError(file.error)} 다른 파일은 그대로예요.</p>
        </Notice>
      </section>
    )
  }
  const { newKrw, existingKrw } = splitAmounts(rows, file.rows)
  const restored = file.rows.filter((row) => row.reason === 'reused').length
  return (
    <section aria-label="원장 비교" className="grid gap-3">
      <h3 className="body-sm-strong m-0">원장과 비교</h3>
      {counts}
      <p className="lf-pending m-0">
        <span>
          파일 원본 합계 <b>{formatWonText(BigInt(newKrw) + BigInt(existingKrw))}</b>
        </span>
        <span>
          새로 반영할 금액 <b>{formatWonText(newKrw)}</b>
        </span>
        <span>
          이미 있는 금액 <b>{formatWonText(existingKrw)}</b>
        </span>
      </p>
      {bank ? <p className="lf-muted body-sm m-0">계좌에서 나간 금액이에요. 소비인지는 저장한 뒤 확인해요.</p> : null}
      {restored > 0 ? (
        <p className="lf-muted body-sm m-0">신규 중 {restored}건은 전에 취소한 거래를 되찾아요. 그때 수정한 내용도 함께 돌아와요.</p>
      ) : null}
    </section>
  )
}

const RESTORE_CAUSE: Record<string, string> = {
  approval_conflict: '승인번호가 달라요',
  multiple_candidates: '비슷한 취소 거래가 여러 건이에요',
  repeated_rows: '파일에 같은 거래가 여러 건이에요',
  shared_candidate: '취소 거래 하나에 여러 건이 맞아요',
}

export type SourceRow = { day: string; merchant: string; amountKrw: string }
type Confirm = { checked: boolean; disabled: boolean; onChange: (checked: boolean) => void }

export const describeRow = (row: SourceRow | null, rowNo: number) =>
  row ? `${formatTableDay(row.day)} ${row.merchant || '(적요 없음)'} ${formatWonText(row.amountKrw)}` : `${rowNo}번째 거래`

type FileName = (batchId: string) => string | null

function RestoreNotice({ restore, rows, fileName, confirm }: {
  restore: LedgerComparison['restore']
  rows: (batchId: string, rowNo: number) => SourceRow | null
  fileName?: FileName
  confirm?: Confirm
}) {
  const targets = restore.groups.flatMap((group) => group.rowNos.map((rowNo) => ({ ...group, rowNo, row: rows(group.batchId, rowNo) })))
  // 한 파일에 묶음이 여러 개일 수 있다. 한 행은 한 묶음에만 있어 더하면 파일의 대상 건수다.
  const perFile = new Map<string, number>()
  for (const { batchId, rowNos } of restore.groups) perFile.set(batchId, (perFile.get(batchId) ?? 0) + rowNos.length)
  return (
    <Notice tone="warning" title={`전에 취소한 거래인지 확실하지 않은 거래가 ${restore.rowCount}건 있어요`}>
      <div className="lf-notice__body grid gap-2">
        <p className="m-0">새 거래로 표시했어요. 이대로 저장하면 취소 전에 수정한 유형·카테고리·메모는 돌아오지 않아요.</p>
        <ul className="m-0 list-none p-0" aria-label="파일별 대상 건수">
          {[...perFile].map(([batchId, count]) => (
            <li key={batchId} className="lf-num">
              {fileName?.(batchId) ?? '이름을 알 수 없는 파일'} <b>{count}건</b>
            </li>
          ))}
        </ul>
        <ul className="m-0 list-disc pl-5" aria-label="대상 거래">
          {targets.slice(0, MAX_LISTED).map(({ batchId, rowNo, row, cause }) => (
            <li key={`${batchId}/${rowNo}`} className="lf-num">
              {describeRow(row, rowNo)}
              {RESTORE_CAUSE[cause] ? ` · ${RESTORE_CAUSE[cause]}` : ''}
            </li>
          ))}
          {targets.length > MAX_LISTED ? <li>외 {targets.length - MAX_LISTED}건</li> : null}
        </ul>
        {confirm ? (
          <label className="lf-check">
            <input type="checkbox" checked={confirm.checked} disabled={confirm.disabled} onChange={(e) => confirm.onChange(e.target.checked)} />
            위 거래를 새 거래로 저장할게요. 전에 수정한 내용이 돌아오지 않는 것을 확인했어요
          </label>
        ) : null}
      </div>
    </Notice>
  )
}

/** 작업 전체의 판정. 소비와 출금은 겹칠 수 있어 더하지 않고 따로 보여 준다. */
export function JobComparison({ result, excluded, rows, fileName, confirm, unsaved = true }: {
  result: LedgerComparison
  /** 저장하지 않은 것이 확실하다. 저장 중이거나 결과를 모르면 false다. */
  unsaved?: boolean
  /** 비교에 보내지 않은 파일 수 */
  excluded: number
  rows: (batchId: string, rowNo: number) => SourceRow | null
  /** 배치 ID로 찾은 화면 파일의 이름. 없으면 null이다. */
  fileName?: FileName
  /** 되찾을지 모호한 거래를 새 거래로 저장하겠다는 확인 */
  confirm?: Confirm
}) {
  const { counts, unresolved } = result
  return (
    <section className="lf-panel" aria-labelledby="comparison-title" role="status">
      <h2 className="lf-panel__title" id="comparison-title">
        원장과 비교한 결과
      </h2>
      <Counts added={counts.new} existing={counts.existing} error={counts.error} />
      {excluded > 0 ? <p className="lf-muted body-sm m-0">비교에서 뺀 파일 {excluded}개는 위 건수와 금액에 없어요.</p> : null}
      <dl className="m-0 grid grid-cols-2 items-start gap-4">
        <div className="grid gap-1">
          <dt className="body-sm-strong">확인된 소비 예상 증감</dt>
          <dd className="amount-md lf-num m-0">{result.spendingDeltaKrw === null ? '확인 전' : signedWon(result.spendingDeltaKrw)}</dd>
          {unresolved && unresolved.count > 0 ? (
            <dd className="lf-muted body-sm m-0">
              용도 확인 전 {unresolved.count}건 {formatWonText(unresolved.amountKrw)}은 소비에 넣지 않았어요.
            </dd>
          ) : null}
        </div>
        <div className="grid gap-1">
          <dt className="body-sm-strong">계좌 출금 예상 증감</dt>
          <dd className="amount-md lf-num m-0">{result.outflowDeltaKrw === null ? '해당 없음' : signedWon(result.outflowDeltaKrw)}</dd>
        </div>
      </dl>
      <p className="lf-muted body-sm m-0">이미 가져온 거래를 뺀 금액이에요. 소비와 출금에는 같은 거래가 들어갈 수 있어 더하지 않아요.</p>
      {result.changed > 0 ? <Notice tone="warning" title={`금액이나 날짜가 바뀌는 기존 거래 ${result.changed}건이 있어요`} /> : null}
      {result.restore.required ? <RestoreNotice restore={result.restore} rows={rows} fileName={fileName} confirm={confirm} /> : null}
      {unsaved ? <p className="body-sm m-0">아직 원장에 저장하지 않았어요.</p> : null}
    </section>
  )
}
