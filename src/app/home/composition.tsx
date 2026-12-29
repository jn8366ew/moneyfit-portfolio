'use client'

// 확인된 소비(D4-3)와 계좌 출금 분석(D4-7). 소비와 총출금은 더하지 않는다.
import { useState } from 'react'
import { instrumentOptions } from '../../domain/entry-conditions'
import { type EvidenceRef, OUTFLOW_NAME, SPENDING_NAME, evidenceKey, formatShare, shareOf } from '../../domain/evidence'
import { formatWonText } from '../../domain/financial-files/common'
import type { Item, OutflowItems } from '../../domain/monthly-analysis'
import type { MonthData } from '../../server/monthly-analysis'

type Open = (ref: EvidenceRef) => void

/** 금액. 거래가 없을 때는 자료를 모두 확보한 0원과 자료가 없거나 일부인 상태를 구분한다. */
export function itemText({ amountKrw, status }: Item): string {
  if (amountKrw !== null) return formatWonText(amountKrw)
  return status === 'missing' ? '자료 없음' : '일부 자료만 있어요'
}

function EvidenceButton({ name, item, evidence, onOpen }: { name: string; item: Item; evidence: EvidenceRef; onOpen: Open }) {
  if (item.count === 0) return <span />
  return (
    <button className="lf-link" type="button" aria-label={`${name} 근거 보기`} aria-haspopup="dialog" data-evidence={evidenceKey(evidence)} onClick={() => onOpen(evidence)}>
      근거 보기
    </button>
  )
}

const PartialBadge = ({ item }: { item: Item }) =>
  item.status === 'partial' && item.amountKrw !== null ? <span className="lf-badge lf-badge--sm lf-badge--neutral">일부 자료</span> : null

type Part = { name: string; item: Item; mark: string; evidence: EvidenceRef }

function Composition({ label, total, parts, context = '', onOpen }: {
  label: string
  total: Item
  parts: Part[]
  /** 같은 항목이 여러 번 나올 때 근거 버튼의 이름 앞에 붙인다. */
  context?: string
  onOpen: Open
}) {
  const shown = parts.filter(({ item }) => BigInt(item.amountKrw ?? 0) > 0n)
  return (
    <div className="lf-compose">
      {shown.length > 0 ? (
        <div className="lf-compose__bar" role="img" aria-label={`${label}. ${shown.map(({ name, item }) => `${name} ${formatShare(shareOf(item.amountKrw, total.amountKrw))}`).join(', ')}`}>
          {shown.map(({ name, item, mark }) => (
            <span key={name} className={`lf-compose__seg ${mark}`} style={{ flex: `${shareOf(item.amountKrw, total.amountKrw)} 1 0%` }} />
          ))}
        </div>
      ) : null}
      <ul className="lf-compose__list">
        {parts.map(({ name, item, mark, evidence }) => (
          <li className="lf-compose__row mf-compose__row" key={name}>
            <span className={`lf-swatch ${mark}`} aria-hidden="true" />
            <span className="lf-compose__name">{name}</span>
            <span className="lf-compose__amt">{itemText(item)}</span>
            <span className="lf-compose__share">{item.amountKrw !== null && BigInt(total.amountKrw ?? 0) > 0n ? formatShare(shareOf(item.amountKrw, total.amountKrw)) : ''}</span>
            <EvidenceButton name={`${context}${name}`} item={item} evidence={evidence} onOpen={onOpen} />
          </li>
        ))}
      </ul>
    </div>
  )
}

export function SpendingPanel({ data, onOpen }: { data: MonthData; onOpen: Open }) {
  const { total, card, account } = data.spending
  const ref = (part: keyof typeof SPENDING_NAME): EvidenceRef => ({ type: 'spending', part })
  return (
    <section className="lf-panel" aria-labelledby="spending-title">
      <div className="lf-spend">
        <div className="lf-panel__head">
          <h2 className="lf-spend__label" id="spending-title">
            {SPENDING_NAME.total} <PartialBadge item={total} />
          </h2>
          <EvidenceButton name={SPENDING_NAME.total} item={total} evidence={ref('total')} onOpen={onOpen} />
        </div>
        <p className={`lf-spend__amount lf-num mf-home-amount${(total.amountKrw?.length ?? 0) > 9 ? ' is-long' : ''}`}>
          {total.amountKrw === null ? (
            itemText(total)
          ) : (
            <>
              {formatWonText(total.amountKrw).slice(0, -1)}
              <small>원</small>
            </>
          )}
        </p>
      </div>
      <Composition
        label="확인된 소비 구성"
        total={total}
        parts={[
          { name: SPENDING_NAME.card, item: card, mark: 'lf-v1', evidence: ref('card') },
          { name: SPENDING_NAME.account, item: account, mark: 'lf-v2', evidence: ref('account') },
        ]}
        onOpen={onOpen}
      />
    </section>
  )
}

const OUTFLOW_PARTS = [
  ['direct', 'lf-v1'],
  ['cardPayment', 'lf-v2'],
  ['ownTransfer', 'lf-v3'],
  ['unresolved', 'lf-swatch--hold'],
] as const

const outflowParts = (items: OutflowItems, instrumentId: string | null): Part[] =>
  OUTFLOW_PARTS.map(([part, mark]) => ({ name: OUTFLOW_NAME[part], item: items[part], mark, evidence: { type: 'outflow', part, instrumentId } }))

export function OutflowPanel({ data, onOpen, initialOpen = [] }: { data: MonthData; onOpen: Open; initialOpen?: string[] }) {
  const [opened, setOpened] = useState<readonly string[]>(initialOpen)
  const { outflow } = data
  const names = new Map(instrumentOptions(outflow.accounts.map(({ instrumentId, alias }) => ({ id: instrumentId, name: alias }))).map(({ id, name }) => [id, name]))
  return (
    <section className="lf-panel" aria-labelledby="outflow-title">
      <div className="lf-panel__head">
        <h2 className="lf-panel__title" id="outflow-title">
          계좌 출금 <PartialBadge item={outflow.total} />
        </h2>
        <span className="lf-panel__meta">소비와 더하지 않아요</span>
      </div>
      <div className="flex flex-wrap items-baseline justify-between gap-3">
        <p className="m-0">
          <span className="lf-spend__label block">{OUTFLOW_NAME.total}</span>
          <b className="amount-md lf-num mf-outflow__total">{itemText(outflow.total)}</b>
        </p>
        <EvidenceButton name={OUTFLOW_NAME.total} item={outflow.total} evidence={{ type: 'outflow', part: 'total', instrumentId: null }} onOpen={onOpen} />
      </div>
      <Composition label="계좌 출금 구성" total={outflow.total} parts={outflowParts(outflow, null)} onOpen={onOpen} />
      {outflow.accounts.length > 0 ? (
        <ul className="lf-accts" aria-label="계좌별 출금">
          {outflow.accounts.map((account) => {
            const { instrumentId: id, total } = account
            const open = opened.includes(id)
            const name = names.get(id) ?? account.alias
            return (
              <li key={id}>
                <button
                  className="lf-acct__row"
                  type="button"
                  aria-expanded={open}
                  aria-controls={`acct-${id}`}
                  onClick={() => setOpened(open ? opened.filter((item) => item !== id) : [...opened, id])}
                >
                  <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <path d="M7.5 4.5 13 10l-5.5 5.5" />
                  </svg>
                  <span className="wrap-anywhere">
                    {name}
                    <span className="lf-acct__meta lf-num">{total.count}건</span>
                  </span>
                  <span className="lf-acct__amt">{itemText(total)}</span>
                </button>
                {open ? (
                  <div className="lf-acct__body" id={`acct-${id}`}>
                    <div className="flex justify-end">
                      <EvidenceButton name={`${name} ${OUTFLOW_NAME.total}`} item={total} evidence={{ type: 'outflow', part: 'total', instrumentId: id }} onOpen={onOpen} />
                    </div>
                    <Composition label={`${name} 출금 구성`} total={total} parts={outflowParts(account, id)} context={`${name} `} onOpen={onOpen} />
                  </div>
                ) : null}
              </li>
            )
          })}
        </ul>
      ) : null}
    </section>
  )
}
