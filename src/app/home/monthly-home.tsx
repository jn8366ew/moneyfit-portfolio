'use client'

// 월별 홈(D4). 선택한 달의 소비·카테고리·계좌 출금과 그 달의 거래 목록을 한 화면에서 본다.
// 합계와 근거는 언제나 같은 조회 결과에서 나온다. 거래를 저장하면 선택한 달만 다시 읽는다.
import Link from 'next/link'
import { useCallback, useEffect, useEffectEvent, useReducer, useRef, useState } from 'react'
import { instrumentOptions } from '../../domain/entry-conditions'
import { type EvidenceRef, evidenceKey, findEvidence } from '../../domain/evidence'
import { formatWonText } from '../../domain/financial-files/common'
import { formatDateTime, formatMonth, formatPeriod } from '../../domain/financial-files/display'
import { lastRecordedPeriod } from '../../domain/monthly-analysis'
import type { MonthData } from '../../server/monthly-analysis'
import { EntryTable } from '../entries/entry-table'
import type { EvidenceResult, ForgetRuleRequest, SaveEntryRequest, SaveEntryResult } from '../entry-actions'
import type { LedgerActionError } from '../ledger-action'
import type { MonthResult } from '../month-actions'
import { CategoryDonut } from './category-donut'
import { OutflowPanel, SpendingPanel } from './composition'
import { EvidencePanel } from './evidence-panel'
import { type HomeState, homeReducer, initHome, latestOnly, otherMemory } from './home-state'
import { AppNav } from './home-view'
import { MonthPicker } from './month-picker'

type Props = {
  /** 서버가 읽은 이번 달 */
  initial: MonthData
  initialState?: HomeState
  signOut: () => Promise<void>
  loadMonth: (month: string) => Promise<MonthResult>
  save: (request: SaveEntryRequest) => Promise<SaveEntryResult>
  loadEvidence: (entryId: string) => Promise<EvidenceResult>
  forget: (request: ForgetRuleRequest) => Promise<SaveEntryResult>
}

/** 확보한 자료가 하나도 없는 달. 합계 대신 마지막 기록 기간을 안내한다. */
const isBlank = ({ entries, spending }: MonthData) => entries.length === 0 && spending.total.status === 'missing'

// ── 기간 ──

function CoverageInfo({ data }: { data: MonthData }) {
  const names = new Map(instrumentOptions(data.coverage.map(({ instrumentId, alias }) => ({ id: instrumentId, name: alias }))).map(({ id, name }) => [id, name]))
  const gaps = isBlank(data) ? [] : data.coverage.filter(({ missing }) => missing.length > 0)
  return (
    <>
      <ul className="lf-period__meta" aria-label="금융수단별 자료 범위">
        {data.coverage.map(({ instrumentId, covered, lastImportedAt }) => (
          <li key={instrumentId}>
            <b>{names.get(instrumentId)}</b> {covered.length > 0 ? `자료 ${covered.map(formatPeriod).join(', ')}` : '자료 없음'}
            {lastImportedAt ? ` · 마지막 가져온 시각 ${formatDateTime(lastImportedAt)}` : ''}
          </li>
        ))}
      </ul>
      {gaps.length > 0 ? (
        <div className="lf-gap">
          <span className="lf-badge lf-badge--warning lf-badge--sm">자료 누락</span>
          {gaps.map(({ instrumentId, missing }) => (
            <span key={instrumentId}>
              <b>{names.get(instrumentId)}</b> {missing.map(formatPeriod).join(', ')}
            </span>
          ))}
        </div>
      ) : null}
    </>
  )
}

/** 다른 달에 남은 입력. 그 달을 다시 열면 그대로 있다. */
export function MonthNotice({ months, onGo }: { months: readonly string[]; onGo: (month: string) => void }) {
  if (months.length === 0) return null
  return (
    <p className="lf-inline" role="status">
      <span>저장이 끝나지 않은 입력이 있어요.</span>
      {months.map((month) => (
        <button key={month} className="lf-link" type="button" onClick={() => onGo(month)}>
          {formatMonth(month)}로 가기
        </button>
      ))}
    </p>
  )
}

// ── 확인 필요 ──

export function ReviewBar({ data, currentMonth, onReview }: { data: MonthData; currentMonth: string; onReview: () => void }) {
  const { count, amountKrw, totalCount } = data.review
  if (count === 0 && totalCount === 0) return null
  const month = data.month === currentMonth ? '이번 달' : `${Number(data.month.slice(5))}월`
  return (
    <section className="lf-reviewbar" aria-label="확인 필요">
      <span className="lf-badge lf-badge--warning">확인 필요</span>
      <span className="lf-reviewbar__text">
        {count > 0 ? (
          <>
            {month}{' '}
            <b>
              {count}건 · {formatWonText(amountKrw)}
            </b>
          </>
        ) : (
          `${month}에는 확인할 거래가 없어요`
        )}
      </span>
      <span className="mf-reviewbar__actions">
        {totalCount > count ? (
          <>
            <span className="lf-reviewbar__text lf-num">전체 {totalCount}건</span>
            <Link className="lf-link" href="/entries?filter=review">
              전체 보기
            </Link>
          </>
        ) : null}
        {count > 0 ? (
          <button className="lf-btn lf-btn--secondary lf-btn--sm" type="button" onClick={onReview}>
            검토하기
          </button>
        ) : null}
      </span>
    </section>
  )
}

// ── 상태 ──

function Loading({ month }: { month: string }) {
  return (
    <div className="lf-home" aria-busy="true">
      <p className="sr-only" role="status">
        {formatMonth(month)} 자료를 불러오는 중이에요.
      </p>
      <div className="lf-home__split" aria-hidden="true">
        <div className="lf-panel">
          <span className="lf-skel lf-skel--label" />
          <span className="lf-skel lf-skel--hero" />
          <span className="lf-skel lf-skel--bar" />
          <span className="lf-skel lf-skel--line" />
          <span className="lf-skel lf-skel--line" />
        </div>
        <div className="lf-panel">
          <span className="lf-skel lf-skel--label" />
          <span className="lf-skel lf-skel--ring" />
        </div>
      </div>
      <div className="lf-panel" aria-hidden="true">
        <span className="lf-skel lf-skel--label" />
        <span className="lf-skel lf-skel--bar" />
        <span className="lf-skel lf-skel--line" />
      </div>
    </div>
  )
}

const FAILED_TEXT: Partial<Record<LedgerActionError, string>> = {
  signed_out: '로그인이 만료됐어요. 화면을 새로고침해 다시 로그인해 주세요.',
  not_approved: '이 계정으로는 원장을 볼 수 없어요.',
}

function Failed({ month, error, onRetry }: { month: string; error: LedgerActionError | null; onRetry: () => void }) {
  return (
    <div className="lf-notice lf-notice--error" role="alert">
      <span className="lf-notice__icon" aria-hidden="true">
        !
      </span>
      <p className="lf-notice__title">{formatMonth(month)} 자료를 불러오지 못했어요</p>
      <p className="lf-notice__body">{(error && FAILED_TEXT[error]) ?? '잠시 연결이 원활하지 않아요. 잠시 후 다시 시도해 주세요.'}</p>
      <div className="lf-notice__actions">
        <button className="lf-btn lf-btn--secondary lf-btn--sm" type="button" onClick={onRetry}>
          다시 시도
        </button>
      </div>
    </div>
  )
}

function Blank({ data, onGo }: { data: MonthData; onGo: (month: string) => void }) {
  const last = lastRecordedPeriod(data.coverage)
  const lastMonth = last?.end.slice(0, 7)
  return (
    <div className="lf-empty">
      <span className="lf-empty__mark" aria-hidden="true" />
      <p className="lf-empty__title">{formatMonth(data.month)} 자료 없음</p>
      <p className="lf-empty__body">
        {last ? (
          <>
            마지막 기록 기간은 <span className="lf-num">{formatPeriod(last)}</span>이에요.
          </>
        ) : (
          '이 달의 카드·계좌 내역을 가져오면 분석을 볼 수 있어요.'
        )}
      </p>
      {lastMonth && lastMonth !== data.month ? (
        <div className="lf-empty__actions">
          <button className="lf-btn lf-btn--secondary" type="button" onClick={() => onGo(lastMonth)}>
            {formatMonth(lastMonth)} 보기
          </button>
        </div>
      ) : null}
    </div>
  )
}

// ── 화면 ──

export function MonthlyHome({ initial, initialState, signOut, loadMonth, save, loadEvidence, forget }: Props) {
  const [state, dispatch] = useReducer(homeReducer, initial, (data) => initialState ?? initHome(data))
  const { month, data, status, totals, conditions, scope, panel } = state
  const currentMonth = initial.month
  const request = useRef(0)
  const listHeading = useRef<HTMLHeadingElement>(null)
  /** 목록으로 옮겨 갈 때마다 늘린다. */
  const [jump, setJump] = useState(0)

  // 빠르게 여러 번 옮겨도 마지막에 고른 달만 이어서 읽는다.
  const [fetchLatest] = useState(() =>
    latestOnly(async (load: Props['loadMonth'], target: string, id: number) => {
      const result = await load(target).catch((): MonthResult => ({ ok: false, error: 'unavailable' }))
      dispatch({ type: 'received', request: id, result })
    }),
  )
  const load = (target: string, keep = false) => {
    const id = ++request.current
    dispatch({ type: 'requested', month: target, request: id, keep })
    void fetchLatest(loadMonth, target, id)
  }

  // 서버가 화면을 새로 만들었다. 다른 달을 보는 중이면 그 달을 다시 읽는다.
  const applied = useRef(initial)
  const serve = useEffectEvent((next: MonthData) => {
    dispatch({ type: 'served', data: next })
    if (next.month !== month) load(month, true)
  })
  useEffect(() => {
    if (applied.current === initial) return
    applied.current = initial
    serve(initial)
  }, [initial])

  useEffect(() => {
    if (jump === 0) return
    listHeading.current?.scrollIntoView({ block: 'start' })
    listHeading.current?.focus({ preventScroll: true })
  }, [jump])

  const open = useCallback((ref: EvidenceRef) => dispatch({ type: 'opened', ref }), [])
  const close = () => {
    if (panel) document.querySelector<HTMLElement>(`[data-evidence="${evidenceKey(panel)}"]`)?.focus({ preventScroll: true })
    dispatch({ type: 'closed' })
  }
  const toList = (action: { type: 'reviewed' } | { type: 'unscoped' } | { type: 'scoped'; ref: EvidenceRef }) => {
    dispatch(action)
    setJump(jump + 1)
  }

  const evidence = data && scope ? findEvidence(data, data.categoryGroups, scope.ref) : null
  // 저장한 변경이 아직 근거에 반영되지 않았다. 이미 다른 항목으로 옮겨 간 거래가 남아 있을 수 있어 고치지 못하게 한다.
  const stale = evidence !== null && totals !== 'ready'
  const blank = data !== null && isBlank(data)

  return (
    <>
      <AppNav signOut={signOut}>
        <Link className="lf-btn lf-btn--primary lf-btn--sm" href="/import">
          파일 가져오기
        </Link>
        <Link className="lf-btn lf-btn--tertiary lf-btn--sm" href="/entries">
          전체 거래
        </Link>
        <Link className="lf-btn lf-btn--tertiary lf-btn--sm" href="/history">
          가져오기 이력
        </Link>
        <Link className="lf-btn lf-btn--tertiary lf-btn--sm" href="/settings">
          설정
        </Link>
      </AppNav>
      <main className="mx-auto grid max-w-[1200px] grid-cols-[minmax(0,1fr)] gap-6 px-6 py-8">
        <div className="lf-period">
          <MonthPicker month={month} currentMonth={currentMonth} onChange={(next) => load(next)} />
          {data ? <CoverageInfo data={data} /> : null}
        </div>
        <MonthNotice months={state.unfinished.filter((item) => item !== month)} onGo={(next) => load(next)} />
        {status === 'loading' ? <Loading month={month} /> : null}
        {status === 'failed' ? <Failed month={month} error={state.error} onRetry={() => load(month)} /> : null}
        {data ? (
          <>
            {totals === 'refreshing' ? (
              <p className="lf-inline" role="status">
                합계를 새로 계산하는 중…
              </p>
            ) : null}
            {totals === 'failed' ? (
              <div className="lf-inline lf-inline--error" role="alert">
                <span className="lf-inline__icon" aria-hidden="true">
                  !
                </span>
                <span>합계를 새로 계산하지 못했어요. 저장한 변경은 그대로예요.</span>
                <button className="lf-link" type="button" onClick={() => load(month, true)}>
                  다시 시도
                </button>
              </div>
            ) : null}
            <ReviewBar data={data} currentMonth={currentMonth} onReview={() => toList({ type: 'reviewed' })} />
            {blank ? (
              <Blank data={data} onGo={(next) => load(next)} />
            ) : (
              <div className="lf-home" aria-busy={totals === 'refreshing'}>
                <div className="lf-home__split">
                  <SpendingPanel data={data} onOpen={open} />
                  <CategoryDonut data={data} selected={panel} onOpen={open} />
                </div>
                <OutflowPanel data={data} onOpen={open} />
              </div>
            )}
          </>
        ) : null}
        <section className={data && !blank ? 'mf-home-list' : 'hidden'} aria-labelledby="list-title">
          <div className="flex flex-wrap items-center gap-3">
            <h2 className="lf-panel__title" id="list-title" tabIndex={-1} ref={listHeading}>
              {formatMonth(month)} 거래 목록
            </h2>
            {evidence ? (
              <>
                <span className="lf-badge lf-badge--neutral">{evidence.title} 근거 거래</span>
                <button className="lf-btn lf-btn--tertiary lf-btn--sm" type="button" onClick={() => toList({ type: 'unscoped' })}>
                  이전 목록으로
                </button>
              </>
            ) : null}
          </div>
          {stale && totals === 'refreshing' ? (
            <p className="lf-inline" role="status">
              최신 근거 거래를 확인하는 중… 끝나면 이어서 고칠 수 있어요.
            </p>
          ) : null}
          {stale && totals === 'failed' ? (
            <div className="lf-inline lf-inline--error" role="alert">
              <span className="lf-inline__icon" aria-hidden="true">
                !
              </span>
              <span>최신 근거 거래를 확인하지 못했어요. 저장한 변경은 그대로예요. 다시 확인할 때까지 이 근거 목록에서는 고칠 수 없어요.</span>
              <button className="lf-link" type="button" onClick={() => load(month, true)}>
                다시 시도
              </button>
            </div>
          ) : null}
          {/* 달마다 목록을 따로 두어, 다른 달을 보는 동안에도 끝나지 않은 저장과 메모 초안을 지킨다. */}
          {Object.entries(state.lists).map(([key, list]) => {
            const shown = data !== null && !blank && key === month
            return (
              <EntryTable<MonthData>
                key={key}
                list={list}
                categories={list.categoryGroups}
                instruments={list.coverage.map(({ instrumentId, alias }) => ({ id: instrumentId, name: alias }))}
                conditions={conditions}
                onConditions={(next) => dispatch({ type: 'narrowed', conditions: next })}
                within={shown && evidence ? new Set(evidence.item.lines.map(({ entry }) => entry.id)) : undefined}
                scopeKey={shown && scope ? JSON.stringify(scope.ref) : undefined}
                frozen={shown && stale}
                heading={listHeading}
                place="home"
                hidden={!shown}
                save={save}
                reload={() => loadMonth(key)}
                loadEvidence={loadEvidence}
                forget={forget}
                onLoaded={(next) => dispatch({ type: 'refreshed', data: next })}
                onTotals={(next) => dispatch({ type: 'totals', month: key, status: next })}
                onUnfinished={(unfinished) => dispatch({ type: 'unfinished', month: key, unfinished })}
                others={otherMemory(state, key)}
                onMemory={(pending) => dispatch({ type: 'memory', month: key, pending })}
              />
            )
          })}
        </section>
      </main>
      {data && panel ? (
        <EvidencePanel key={evidenceKey(panel)} data={data} evidence={panel} onClose={close} onOpenList={(ref) => toList({ type: 'scoped', ref })} />
      ) : null}
    </>
  )
}
