'use client'

// 근거 거래 패널(D4-6). 선택한 달의 항목 하나와 그 금액을 이루는 거래를 보인다. 홈의 스크롤과 목록 조건은 바꾸지 않는다.
import { useEffect, useRef, useState } from 'react'
import { type EvidenceRef, findEvidence, formatShare, shareOf } from '../../domain/evidence'
import { categoryLabel } from '../../domain/entry-list'
import { formatWonText } from '../../domain/financial-files/common'
import { formatMonth, formatTableDay } from '../../domain/financial-files/display'
import type { MonthData } from '../../server/monthly-analysis'
import { KIND_NAME } from '../entries/entry-menu'
import { CATEGORY_COLOR, CategorySwatch } from './category-donut'
import { itemText } from './composition'

const PAGE_SIZE = 100

export function EvidencePanel({ data, evidence, initialSub, onClose, onOpenList }: {
  data: MonthData
  evidence: EvidenceRef
  initialSub?: string | null
  onClose: () => void
  /** 홈 하단의 목록에서 이 근거 거래를 연다. */
  onOpenList: (ref: EvidenceRef) => void
}) {
  /** 고른 세부. undefined면 대분류 전체, null이면 세부 미지정이다. */
  const [sub, setSub] = useState(initialSub)
  const [limit, setLimit] = useState(PAGE_SIZE)
  const title = useRef<HTMLHeadingElement>(null)
  useEffect(() => {
    title.current?.focus({ preventScroll: true })
  }, [])

  const { title: name, item } = findEvidence(data, data.categoryGroups, evidence)
  const category = evidence.type === 'category' ? data.spending.categories.find(({ id }) => id === evidence.id) : undefined
  const children = category?.children ?? []
  // 수정한 뒤 고른 세부의 거래가 모두 옮겨 갔으면 대분류 전체를 보인다.
  const child = sub === undefined ? undefined : children.find(({ id }) => id === sub)
  const { lines, count, amountKrw } = child ?? item
  const largest = children.reduce((max, { amountKrw: amount }) => (BigInt(amount ?? 0) > max ? BigInt(amount ?? 0) : max), 0n).toString()
  const total = data.spending.total.amountKrw
  const pick = (next: string | null | undefined) => {
    setSub(next)
    setLimit(PAGE_SIZE)
  }

  return (
    <aside
      className="lf-drawer"
      role="dialog"
      aria-labelledby="evidence-title"
      onKeyDown={(event) => {
        if (event.key === 'Escape') onClose()
      }}
    >
      <div className="lf-drawer__head">
        <div>
          <h2 className="lf-drawer__title" id="evidence-title" tabIndex={-1} ref={title}>
            {evidence.type === 'category' ? <CategorySwatch code={evidence.id === null ? null : (category?.code ?? 'other')} /> : null}
            {name}
          </h2>
          <p className="lf-drawer__meta">
            {formatMonth(data.month)} · {item.count}건
            {evidence.type === 'category' && item.count > 0 ? ` · 소비의 ${formatShare(shareOf(item.amountKrw, total))}` : ''}
            {item.status === 'partial' ? ' · 일부 자료' : ''}
          </p>
        </div>
        <button className="lf-btn lf-btn--icon lf-btn--sm" type="button" aria-label="닫기" onClick={onClose}>
          <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
            <path d="m5 5 10 10M15 5 5 15" />
          </svg>
        </button>
      </div>
      <p className="lf-drawer__total wrap-anywhere">{itemText(item)}</p>
      {children.length > 0 ? (
        <section className="lf-drawer__section">
          <h3 className="lf-drawer__label">세부별 금액</h3>
          <ul className="lf-subs">
            {children.map(({ id, name: childName, amountKrw: amount }) => (
              <li key={id ?? 'unset'}>
                <button className={`lf-sub mf-sub${id === null ? ' is-unset' : ''}`} type="button" aria-pressed={child !== undefined && child.id === id} onClick={() => pick(child?.id === id ? undefined : id)}>
                  <span className="lf-sub__name">{childName}</span>
                  <span className="lf-sub__bar" aria-hidden="true">
                    <span style={{ width: `${shareOf(amount, largest)}%`, background: CATEGORY_COLOR[category?.code ?? 'other'] }} />
                  </span>
                  <span className="lf-sub__amt">{formatWonText(amount ?? '0')}</span>
                  <span className="lf-sub__share">{formatShare(shareOf(amount, category?.amountKrw ?? null))}</span>
                </button>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
      <section className="lf-drawer__section">
        <div className="lf-drawer__label">
          <h3 className="m-0 lf-num" role="status">
            {child ? `${child.name} ` : ''}거래 {count}건{amountKrw === null ? '' : ` · ${formatWonText(amountKrw)}`}
          </h3>
          {child ? (
            <button className="lf-link" type="button" onClick={() => pick(undefined)}>
              세부 선택 해제
            </button>
          ) : null}
        </div>
        {lines.length === 0 ? (
          <p className="body-sm lf-muted m-0">남은 근거 거래가 없어요. 수정한 거래는 바뀐 항목에서 볼 수 있어요.</p>
        ) : (
          <>
            <button
              className="lf-btn lf-btn--secondary lf-btn--sm justify-self-start"
              type="button"
              onClick={() => onOpenList(evidence.type === 'category' && child ? { ...evidence, sub: child.id } : evidence)}
            >
              거래 목록에서 보기
            </button>
            <ul className="lf-txlist">
              {lines.slice(0, limit).map(({ entry, day, amountKrw: amount }) => (
                <li className="lf-tx" key={entry.id}>
                  <span className="lf-tx__date">{formatTableDay(day)}</span>
                  <span className="wrap-anywhere">
                    {entry.merchant || '(적요 없음)'}
                    <span className="lf-tx__sub">
                      {entry.source} · {entry.kind === 'purchase' ? (categoryLabel(data.categoryGroups, entry.categoryId) ?? '미분류') : KIND_NAME[entry.kind]}
                    </span>
                  </span>
                  <span className="lf-tx__amt">{formatWonText(amount)}</span>
                </li>
              ))}
            </ul>
            {lines.length > limit ? (
              <button className="lf-btn lf-btn--secondary lf-btn--sm justify-self-center" type="button" onClick={() => setLimit(limit + PAGE_SIZE)}>
                {Math.min(PAGE_SIZE, lines.length - limit)}건 더 보기
              </button>
            ) : null}
          </>
        )}
      </section>
    </aside>
  )
}
