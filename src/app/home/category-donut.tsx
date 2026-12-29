'use client'

// 카테고리별 소비(D4-5). 조각은 실제 금액 비율이고 색은 분류에 고정한다. 이름·금액·비중은 범례에 모두 둔다.
import { useState } from 'react'
import { Sector } from 'recharts'
import { type EvidenceRef, evidenceKey, formatShare, shareOf } from '../../domain/evidence'
import { formatWonText } from '../../domain/financial-files/common'
import type { MonthData } from '../../server/monthly-analysis'

/** 대분류별 고정 색(UI 가이드 D4-5). 달이나 순위가 달라져도 바꾸지 않는다. */
export const CATEGORY_COLOR: Record<string, string> = {
  housing: '#338CED',
  shopping: '#FF843D',
  food: '#19C5A1',
  transport: '#F2BF42',
  leisure: '#EA579B',
  events: '#AB86F5',
  telecom: '#61D8F4',
  subscription: '#FF9994',
  health: '#8ACB73',
  education: '#FFD3A3',
  finance: '#ABB9E9',
  other: '#899288',
}

/** 분류의 색 표시. code가 null이면 미분류다. */
export function CategorySwatch({ code }: { code: string | null }) {
  return code === null ? (
    <span className="lf-swatch lf-swh" aria-hidden="true" />
  ) : (
    <span className="lf-swatch" style={{ background: CATEGORY_COLOR[code] }} aria-hidden="true" />
  )
}

// 도넛 치수(viewBox 200). 조각은 Recharts의 Sector로 그린 면이고 모서리를 둥글린다.
// Recharts의 PieChart는 서버 응답에 조각을 그리지 않으므로 Sector만 쓴다.
const CENTER = 100
const OUTER = 94
const INNER = 72
const CORNER = 9
/** 조각 길이와 간격을 재는 둘레. 고리 두께의 가운데를 지난다. */
const ROUND = Math.PI * (OUTER + INNER)
const GAP = 5
/** 둘레 위의 자리를 Sector의 각도로 바꾼다. 12시에서 시작해 시계 방향으로 간다. */
const angleAt = (at: number) => 90 - (at / ROUND) * 360

/** 둘레가 round인 고리에서 각 금액이 차지하는 자리. 시작점은 정확한 비율이고, 간격은 작은 조각의 30%를 넘지 않는다. */
export function toArcs(amounts: readonly string[], round: number): { start: number; length: number }[] {
  const total = amounts.reduce((sum, amount) => sum + BigInt(amount), 0n)
  if (total <= 0n) return []
  const at = (sum: bigint) => (Number((sum * 1_000_000_000_000n) / total) / 1_000_000_000_000) * round
  let sum = 0n
  return amounts.map((amount) => {
    const start = at(sum)
    sum += BigInt(amount)
    const length = at(sum) - start
    return { start, length: amounts.length === 1 ? length : length - Math.min(GAP, length * 0.3) }
  })
}

export function CategoryDonut({ data, selected, onOpen }: { data: MonthData; selected: EvidenceRef | null; onOpen: (ref: EvidenceRef) => void }) {
  const [pointed, setPointed] = useState<string | null>(null)
  const { total, categories, uncategorized } = data.spending
  const slices = [
    ...categories.map(({ id, code, name, amountKrw }) => ({ id: id as string | null, code: code as string | null, name, amountKrw: amountKrw ?? '0' })),
    ...(uncategorized ? [{ id: null, code: null, name: '미분류', amountKrw: uncategorized.amountKrw ?? '0' }] : []),
  ]
    .filter(({ amountKrw }) => BigInt(amountKrw) > 0n)
    .map((slice) => {
      const ref: EvidenceRef = { type: 'category', id: slice.id }
      return { ...slice, ref, key: evidenceKey(ref), share: formatShare(shareOf(slice.amountKrw, total.amountKrw)) }
    })
  const arcs = toArcs(slices.map(({ amountKrw }) => amountKrw), ROUND)
  const chosen = selected?.type === 'category' ? evidenceKey(selected) : null
  const active = pointed ?? chosen
  const dim = (key: string) => (active !== null && active !== key ? ' is-dim' : '')
  const sum = total.amountKrw === null ? null : formatWonText(total.amountKrw)

  return (
    <section className="lf-panel" aria-labelledby="donut-title">
      <div className="lf-panel__head">
        <h2 className="lf-panel__title" id="donut-title">
          카테고리별 소비
        </h2>
      </div>
      {slices.length === 0 ? (
        <p className="body-sm lf-muted m-0">{total.amountKrw === null ? '가져온 자료에 확인된 소비가 없어요.' : '이 달에는 확인된 소비가 없어요.'}</p>
      ) : (
        <div className="lf-donut mf-home-donut">
          <div className="lf-donut__chart">
            <svg viewBox="0 0 200 200" role="img" aria-label={`카테고리별 비중. ${slices.map(({ name, share }) => `${name} ${share}`).join(', ')}`}>
              <defs>
                <pattern id="lf-hatch" width="5" height="5" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
                  <rect width="5" height="5" fill="var(--viz-track)" />
                  <rect width="2" height="5" fill="var(--body)" />
                </pattern>
              </defs>
              {slices.map(({ key, ref, code, name, amountKrw, share }, i) => (
                <g
                  key={key}
                  className={`mf-home-donut__seg${dim(key)}`}
                  onClick={() => onOpen(ref)}
                  onPointerEnter={() => setPointed(key)}
                  onPointerLeave={() => setPointed(null)}
                >
                  <title>{`${name} ${formatWonText(amountKrw)} · ${share}`}</title>
                  {/* 하나뿐인 조각은 끊긴 곳이 없으므로 모서리를 두지 않는다. */}
                  <Sector
                    cx={CENTER}
                    cy={CENTER}
                    innerRadius={INNER}
                    outerRadius={OUTER}
                    startAngle={angleAt(arcs[i].start)}
                    endAngle={angleAt(arcs[i].start + arcs[i].length)}
                    cornerRadius={slices.length === 1 ? 0 : CORNER}
                    fill={code === null ? 'url(#lf-hatch)' : CATEGORY_COLOR[code]}
                  />
                </g>
              ))}
            </svg>
            <span className="lf-donut__center">
              <span className="lf-donut__label">{Number(data.month.slice(5))}월 확인된 소비</span>
              {/* 긴 금액은 고리 안쪽 폭(약 144px)에서 좌우 여백을 뺀 자리에 맞춰 줄인다. */}
              <span className="lf-donut__total" style={sum && sum.length > 9 ? { fontSize: Math.max(8, 112 / (sum.length * 0.58)) } : undefined}>
                {sum}
              </span>
            </span>
          </div>
          <ul className="lf-donut__list">
            {slices.map(({ key, ref, code, name, amountKrw, share }) => (
              <li key={key}>
                <button
                  className={`lf-donut__row${chosen === key ? ' is-selected' : ''}${dim(key)}`}
                  type="button"
                  data-evidence={key}
                  aria-haspopup="dialog"
                  onClick={() => onOpen(ref)}
                  onPointerEnter={() => setPointed(key)}
                  onPointerLeave={() => setPointed(null)}
                >
                  <CategorySwatch code={code} />
                  <span className="lf-donut__name">
                    {name}
                    {code === null ? <span className="lf-badge lf-badge--sm lf-badge--warning">확인 필요</span> : null}
                  </span>
                  <span className="lf-donut__amt">{formatWonText(amountKrw)}</span>
                  <span className="lf-donut__share">{share}</span>
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  )
}
