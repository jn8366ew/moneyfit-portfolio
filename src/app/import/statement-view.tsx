// 파일 한 개의 미리보기 카드. 파일 내용과 하단 합계 검산을 보여 준다.
// 금융수단 연결과 원장 대조 결과는 가져오기 화면(import-preview.tsx)이 넘긴다.
import type { ReactNode } from 'react'
import {
  type Checksum,
  type ChecksumState,
  type FileIssue,
  type MonthSummary,
  type Period,
  formatWonText,
} from '../../domain/financial-files/common'
import { formatDay, formatMonth, formatPeriod, formatTableDay } from '../../domain/financial-files/display'
import type { HanaBankStatement } from '../../domain/financial-files/hana-bank'
import type { HyundaiCardStatement } from '../../domain/financial-files/hyundai-card'
import type { ReadResult } from '../../domain/financial-files/read'
import { type StatementStatus, cardPeriodSuggestion, statementStatus } from '../../domain/financial-files/status'
import type { RowOutcome } from '../../domain/import-comparison'

export type PeriodInput = { start: string; end: string }

type Props = {
  id: string
  fileName: string
  result: ReadResult
  period: PeriodInput
  onPeriodChange?: (period: PeriodInput) => void
  onRemove?: () => void
  /** 저장할 파일로 고르는 칸. 저장할 수 없는 파일은 disabled다. */
  selection?: { checked: boolean; disabled: boolean; onChange: (checked: boolean) => void }
  /** 연결한 금융수단 칸 */
  instrument?: ReactNode
  /** 원장 대조 뒤 행 번호별 판정. 대조 전에는 없다. */
  outcomes?: ReadonlyMap<number, RowOutcome>
  /** 파일의 원장 대조 결과 */
  comparison?: ReactNode
}

type Outcomes = Props['outcomes']

const MAX_ISSUES = 20

const INSTITUTION = { hyundai_card: '현대카드 국내 이용내역', hana_bank: '하나은행 거래내역' } as const
const ENCODING = { cp949: 'CP949', 'utf-8': 'UTF-8', 'utf-8-bom': 'UTF-8 (BOM)' } as const

/**
 * 화면의 건수·금액이 무엇인지. 하단 합계와 모두 일치할 때만 '파일 원본 합계'라고 부른다(fixes 요청서 m1).
 * full은 안내 문장에, short는 건수 칸과 월별 집계에 쓴다.
 */
const BASIS: Record<ChecksumState, { full: string; short: string; caution: string | null }> = {
  matched: { full: '파일 원본 합계', short: '파일 원본 합계', caution: null },
  skipped: {
    full: '정상적으로 읽은 거래만 집계한 임시 합계',
    short: '임시 합계',
    caution: '읽지 못한 줄이 빠져 있어 파일 전체 금액과 달라요.',
  },
  incomplete: {
    full: '파일 하단 합계로 대조하지 못한 임시 합계',
    short: '임시 합계',
    caution: '하단 합계 행을 확인하지 못해 파일 전체 금액인지 알 수 없어요.',
  },
  mismatch: {
    full: '파일 하단 합계와 맞지 않는 읽은 거래 합계',
    short: '하단 합계와 다름',
    caution: '파일 하단 합계와 달라 그대로 믿을 수 없어요.',
  },
}

export function toPeriod(input: PeriodInput): Period | null {
  return input.start && input.end ? { start: input.start, end: input.end } : null
}

function StatusBadge({ status }: { status: StatementStatus }) {
  if (status.state === 'ready') {
    return (
      <span className="lf-badge lf-badge--positive">
        <span aria-hidden="true">✓</span> 검산 완료
      </span>
    )
  }
  if (status.state === 'needs_period') {
    return (
      <span className="lf-badge lf-badge--warning">
        <span aria-hidden="true">!</span> 조회 기간 입력 필요
      </span>
    )
  }
  return (
    <span className="lf-badge lf-badge--negative">
      <span aria-hidden="true">✕</span> 저장할 수 없어요
    </span>
  )
}

function Count({ label, value, sub }: { label: string; value: string; sub?: string }) {
  return (
    <li className="lf-count">
      <span className="lf-count__label">{label}</span>
      <span className="lf-count__value">{value}</span>
      {sub ? <span className="lf-count__label lf-num">{sub}</span> : null}
    </li>
  )
}

function Issues({ issues }: { issues: FileIssue[] }) {
  if (issues.length === 0) return null
  const shown = issues.slice(0, MAX_ISSUES)
  return (
    <div className="lf-notice lf-notice--error" role="alert">
      <span className="lf-notice__icon" aria-hidden="true">
        !
      </span>
      <p className="lf-notice__title">이 파일은 저장할 수 없어요 · 문제 {issues.length}건</p>
      <ul className="lf-notice__body m-0 list-disc pl-5">
        {shown.map((item, i) => (
          <li key={i}>{item.message}</li>
        ))}
        {issues.length > shown.length ? <li>외 {issues.length - shown.length}건</li> : null}
      </ul>
      <p className="lf-notice__body">원본 파일을 고치지 말고, 금융사에서 다시 내려받은 전체 내역 파일인지 확인해 주세요.</p>
    </div>
  )
}

function ChecksumNote({ tone, children }: { tone: 'info' | 'error' | 'positive'; children: ReactNode }) {
  return (
    <p className={`lf-inline ${tone === 'error' ? 'lf-inline--error' : ''}`}>
      <span className="lf-inline__icon" aria-hidden="true">
        {tone === 'error' ? '✕' : tone === 'positive' ? '✓' : 'i'}
      </span>
      <span>{children}</span>
    </p>
  )
}

function Checksums({ checksums, state, status }: { checksums: Checksum<string>[]; state: ChecksumState; status: StatementStatus }) {
  return (
    <section aria-label="하단 합계 검산" className="grid gap-2">
      <h3 className="body-sm-strong m-0">하단 합계 검산</h3>
      {state === 'skipped' ? (
        <ChecksumNote tone="info">줄 오류가 있어 합계를 대조하지 않았어요.</ChecksumNote>
      ) : (
        <ul className="m-0 grid list-none gap-1 p-0">
          {checksums.map((c) => (
            <li key={c.line} className={`lf-inline ${c.matched ? '' : 'lf-inline--error'}`}>
              <span className="lf-inline__icon" aria-hidden="true">
                {c.matched ? '✓' : '✕'}
              </span>
              <span>
                {c.label} · 파일 <b className="lf-num">{formatWonText(c.fileKrw)}</b> · 읽은 거래{' '}
                <b className="lf-num">{formatWonText(c.parsedKrw)}</b> · {c.matched ? '일치' : '불일치'}
              </span>
            </li>
          ))}
        </ul>
      )}
      {state === 'incomplete' ? (
        <ChecksumNote tone="error">파일 하단 합계로 대조하지 못했어요. 아래 문제를 확인해 주세요.</ChecksumNote>
      ) : null}
      {state === 'matched' && status.state === 'needs_period' ? (
        <ChecksumNote tone="info">하단 합계는 모두 일치해요. 조회 기간을 입력하면 검산이 끝나요.</ChecksumNote>
      ) : null}
    </section>
  )
}

function Months({ months, provisional }: { months: MonthSummary[]; provisional: boolean }) {
  if (months.length === 0) return null
  return (
    <p className="lf-muted body-sm m-0">
      {provisional ? '월별(임시 합계)' : '월별'} ·{' '}
      {months.map((m, i) => (
        <span key={m.month} className="lf-num">
          {i > 0 ? ' · ' : ''}
          {formatMonth(m.month)} {m.count}건 {formatWonText(m.amountKrw)}
        </span>
      ))}
    </p>
  )
}

function CardFields({ id, statement, encoding, period, onPeriodChange, periodError, instrument }: {
  id: string
  statement: HyundaiCardStatement
  encoding: string
  period: PeriodInput
  onPeriodChange?: (period: PeriodInput) => void
  periodError: boolean
  instrument?: ReactNode
}) {
  const suggestion = !period.start && !period.end ? cardPeriodSuggestion(statement) : null
  const hintId = `${id}-period-hint`
  return (
    <div className="lf-import__fields">
      <div className="lf-field content-start">
        <span className="lf-field__label">양식</span>
        <span className="body-md py-3">
          {INSTITUTION.hyundai_card} · {encoding}
        </span>
      </div>
      <div className="lf-field content-start">
        <label className="lf-field__label" htmlFor={`${id}-start`}>
          조회 시작일
        </label>
        <input
          className="lf-input lf-num"
          id={`${id}-start`}
          aria-describedby={hintId}
          type="date"
          value={period.start}
          aria-invalid={periodError}
          onChange={(e) => onPeriodChange?.({ ...period, start: e.target.value })}
        />
        {statement.firstDay && <span className="lf-field__hint lf-num">첫 거래일 {formatDay(statement.firstDay)}</span>}
      </div>
      <div className="lf-field content-start">
        <label className="lf-field__label" htmlFor={`${id}-end`}>
          조회 종료일
        </label>
        <input
          className="lf-input lf-num"
          id={`${id}-end`}
          aria-describedby={hintId}
          type="date"
          value={period.end}
          aria-invalid={periodError}
          onChange={(e) => onPeriodChange?.({ ...period, end: e.target.value })}
        />
        {statement.lastDay && <span className="lf-field__hint lf-num">마지막 거래일 {formatDay(statement.lastDay)}</span>}
      </div>
      {instrument}
      <div className="col-span-2 flex flex-wrap items-center gap-3">
        <p className="lf-field__hint m-0" id={hintId}>
          {suggestion ? '카드사에서 조회한 기간과 같으면 적용하세요.' : '거래가 없는 날도 포함해 카드사에서 조회한 기간을 입력해 주세요.'}
        </p>
        {suggestion && (
          <button type="button" className="lf-btn lf-btn--secondary lf-btn--sm lf-num" onClick={() => onPeriodChange?.(suggestion)}>
            {formatPeriod(suggestion)} 조회 기간으로 적용
          </button>
        )}
      </div>
    </div>
  )
}

function CardBody({ statement }: { statement: HyundaiCardStatement }) {
  const basis = BASIS[statement.checksumState]
  return (
    <>
      <ul className="lf-import__counts grid-cols-3!">
        <Count label={`거래 (${basis.short})`} value={`거래 ${statement.count}건`} sub={formatWonText(statement.amountKrw)} />
        <Count label="일시불" value={`일시불 ${statement.lumpSum.count}건`} sub={formatWonText(statement.lumpSum.amountKrw)} />
        <Count label="할부 (구매일에 총액 1회)" value={`할부 ${statement.installment.count}건`} sub={formatWonText(statement.installment.amountKrw)} />
      </ul>
      <Months months={statement.months} provisional={statement.checksumState !== 'matched'} />
    </>
  )
}

function BankFields({ statement, encoding, instrument }: { statement: HanaBankStatement; encoding: string; instrument?: ReactNode }) {
  return (
    <div className="lf-import__fields">
      <div className="lf-field content-start">
        <span className="lf-field__label">양식</span>
        <span className="body-md py-3">
          {INSTITUTION.hana_bank} · {encoding}
        </span>
      </div>
      <div className="lf-field content-start">
        <span className="lf-field__label">조회 기간 (파일)</span>
        <span className="body-md lf-num py-3">{statement.range ? formatPeriod(statement.range) : '읽지 못함'}</span>
      </div>
      {instrument}
    </div>
  )
}

function BankBody({ statement }: { statement: HanaBankStatement }) {
  const basis = BASIS[statement.checksumState]
  return (
    <>
      <ul className="lf-import__counts grid-cols-3!">
        <Count label="전체 거래" value={`전체 거래 ${statement.transactionCount}건`} />
        <Count label={`출금 (${basis.short})`} value={`출금 ${statement.outflowCount}건`} sub={formatWonText(statement.outflowKrw)} />
        <Count label="가져오지 않음" value={`제외한 입금 ${statement.inflowCount}건`} />
      </ul>
      <Months months={statement.months} provisional={statement.checksumState !== 'matched'} />
    </>
  )
}

function OutcomeCell({ outcome }: { outcome: RowOutcome | undefined }) {
  if (!outcome) return <td>—</td>
  return (
    <td>
      <span className={`lf-badge lf-badge--sm ${outcome === 'new' ? 'lf-badge--positive' : 'lf-badge--neutral'}`}>
        {outcome === 'new' ? '신규' : '기존'}
      </span>
    </td>
  )
}

function CardTable({ statement, outcomes }: { statement: HyundaiCardStatement; outcomes: Outcomes }) {
  return (
    <table className="lf-table">
      <thead>
        <tr>
          {outcomes ? <th scope="col">판정</th> : null}
          <th scope="col">승인일</th>
          <th scope="col">시각</th>
          <th scope="col">가맹점</th>
          <th scope="col">이용구분</th>
          <th scope="col">승인번호</th>
          <th scope="col" className="is-num">
            승인금액
          </th>
        </tr>
      </thead>
      <tbody>
        {statement.rows.map((row) => (
          <tr key={row.line}>
            {outcomes ? <OutcomeCell outcome={outcomes.get(row.rowNo)} /> : null}
            <td className="lf-table__date">{formatTableDay(row.day)}</td>
            <td className="lf-num">{row.timeKey}</td>
            <td>{row.merchant}</td>
            <td>{row.paymentType === 'lump_sum' ? '일시불' : `할부${row.installmentMonths ? ` ${row.installmentMonths}개월` : ''}`}</td>
            <td className="lf-num">{row.approvalNo ?? '—'}</td>
            <td className="is-num lf-table__amt">{formatWonText(row.amountKrw)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  )
}

function BankTable({ statement, outcomes }: { statement: HanaBankStatement; outcomes: Outcomes }) {
  return (
    <table className="lf-table">
      <thead>
        <tr>
          {outcomes ? <th scope="col">판정</th> : null}
          <th scope="col">거래일</th>
          <th scope="col">시각</th>
          <th scope="col">구분</th>
          <th scope="col">적요</th>
          <th scope="col" className="is-num">
            출금액
          </th>
        </tr>
      </thead>
      <tbody>
        {statement.rows.map((row) => (
          <tr key={row.line}>
            {outcomes ? <OutcomeCell outcome={outcomes.get(row.rowNo)} /> : null}
            <td className="lf-table__date">{formatTableDay(row.day)}</td>
            <td className="lf-num">{row.timeKey}</td>
            <td>{row.transactionType}</td>
            <td>{row.merchant === '' ? <span className="lf-muted">(적요 없음)</span> : row.merchant}</td>
            <td className="is-num lf-table__amt">{formatWonText(row.amountKrw)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  )
}

export function StatementView({ id, fileName, result, period, onPeriodChange, onRemove, selection, instrument, outcomes, comparison }: Props) {
  const remove = onRemove ? (
    <button className="lf-btn lf-btn--tertiary lf-btn--sm" type="button" onClick={onRemove}>
      목록에서 빼기
    </button>
  ) : null

  if (!result.ok) {
    return (
      <article className="lf-import is-error" aria-label={fileName}>
        <div className="lf-import__head">
          <p className="lf-import__file">{fileName}</p>
          <span className="lf-badge lf-badge--negative">
            <span aria-hidden="true">✕</span> 읽을 수 없음
          </span>
          {remove}
        </div>
        <div className="lf-notice lf-notice--error" role="alert">
          <span className="lf-notice__icon" aria-hidden="true">
            !
          </span>
          <p className="lf-notice__title">{result.message}</p>
          <p className="lf-notice__body">이 파일은 미리보기와 저장 대상에서 빠져요. 다른 파일은 그대로예요.</p>
        </div>
      </article>
    )
  }

  const { statement } = result
  const validPeriod = toPeriod(period)
  const status = statementStatus(statement, validPeriod)
  const issues = status.state === 'error' ? status.issues : []
  const periodError = statement.institution === 'hyundai_card' && statement.issues.length === 0 && status.state === 'error'
  const encoding = ENCODING[result.encoding]
  const basis = BASIS[statement.checksumState]

  return (
    <article className={`lf-import ${status.state === 'error' ? 'is-error' : ''}`} aria-label={fileName}>
      <div className="lf-import__head">
        <p className="lf-import__file">{fileName}</p>
        {selection ? (
          <label className="lf-check">
            <input
              type="checkbox"
              checked={selection.checked}
              disabled={selection.disabled}
              onChange={(e) => selection.onChange(e.target.checked)}
            />
            저장할 파일
          </label>
        ) : null}
        <StatusBadge status={status} />
        {remove}
      </div>
      {statement.institution === 'hyundai_card' ? (
        <CardFields
          id={id}
          statement={statement}
          encoding={encoding}
          period={period}
          onPeriodChange={onPeriodChange}
          periodError={periodError}
          instrument={instrument}
        />
      ) : (
        <BankFields statement={statement} encoding={encoding} instrument={instrument} />
      )}
      <p className="lf-inline" role="note">
        <span className="lf-inline__icon" aria-hidden="true">
          i
        </span>
        <span>
          아래 금액은 <b>{basis.full}</b>예요.
          {basis.caution ? ` ${basis.caution}` : ''}
          {outcomes
            ? ' 이미 가져온 거래도 포함한 금액이에요.'
            : ' 원장과 비교한 중복 판정 전이라 이미 가져온 거래가 포함될 수 있어요.'}
          {statement.institution === 'hyundai_card'
            ? ' 취소 표시가 없는 결제를 그대로 반영하며 금융사의 매입 완료 여부와는 다를 수 있어요.'
            : ' 입금과 잔액은 가져오지 않아요.'}
        </span>
      </p>
      {statement.institution === 'hyundai_card' ? <CardBody statement={statement} /> : <BankBody statement={statement} />}
      <Checksums checksums={statement.checksums} state={statement.checksumState} status={status} />
      <Issues issues={issues} />
      {comparison}
      <details>
        <summary className="lf-link">
          {statement.institution === 'hyundai_card' ? '거래' : '출금 거래'} {statement.rows.length}건 목록
        </summary>
        <div className="lf-table-wrap mt-3 max-h-[480px] overflow-auto!">
          {statement.institution === 'hyundai_card' ? <CardTable statement={statement} outcomes={outcomes} /> : <BankTable statement={statement} outcomes={outcomes} />}
        </div>
      </details>
    </article>
  )
}
