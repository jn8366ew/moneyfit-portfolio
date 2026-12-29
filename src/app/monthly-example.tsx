'use client'

import { useEffect, useReducer, useRef, useState } from 'react'
import { NO_EMPHASIS, emphasized, nextEmphasis, type EmphasisInput } from './example-emphasis'
import { DURATION_MS, EXAMPLE, FINAL_FRAME, exampleFrame, playOnce } from './example-playback'

// D1 랜딩 오른쪽의 월간 예시. 처음 보일 때 한 번만 움직이고, 항목 강조 외의 조작은 없다.
// 서버 응답에는 최종값을 담아 스크립트 없이도 읽을 수 있게 한다.
// 움직이는 숫자는 화면 낭독기에서 숨기고 최종값만 읽게 한다.

const won = (value: number) => value.toLocaleString('ko-KR')

/** 분류 순서에 맞춘 랜딩 전용 색(D1). 조각과 행이 함께 쓴다. */
const MARKS = ['--primary', '--accent-cyan', '--accent-orange', '--viz-5', '--viz-3']
const mark = (index: number) => ({ '--mf-mark': `var(${MARKS[index]})` }) as React.CSSProperties
/** 강조가 없을 때 보여 주는 항목. 분류는 금액순이므로 가장 많이 쓴 분류다. */
const DEFAULT_ACTIVE = 0

// 도넛 치수(viewBox 216 기준). 확정 시안 ‘컬러 포커스’를 따른다.
const CENTER = 108
const INNER = 77
const THICK = 20
const THICK_ACTIVE = 25
/** 조각 사이 여백(라디안). */
const GAP = 0.055

/** 각도 from~to(12시부터 시계 방향)를 채우고 모서리 네 곳을 둥글린 조각. 좁은 조각은 모서리도 작게 한다. */
function sector(from: number, to: number, thick: number) {
  const outer = INNER + thick
  const corner = Math.min(5, (to - from) * INNER * 0.22, thick / 2)
  const inset = { inner: corner / INNER, outer: corner / outer }
  // 서버와 브라우저의 계산 끝자리가 달라도 같은 문자열이 되도록 반올림한다.
  const at = (radius: number, angle: number) =>
    `${(CENTER + radius * Math.sin(angle)).toFixed(2)} ${(CENTER - radius * Math.cos(angle)).toFixed(2)}`
  return [
    `M${at(outer, from + inset.outer)}`,
    `A${outer} ${outer} 0 0 1 ${at(outer, to - inset.outer)}`,
    `Q${at(outer, to)} ${at(outer - corner, to)}`,
    `L${at(INNER + corner, to)}`,
    `Q${at(INNER, to)} ${at(INNER, to - inset.inner)}`,
    `A${INNER} ${INNER} 0 0 0 ${at(INNER, from + inset.inner)}`,
    `Q${at(INNER, from)} ${at(INNER + corner, from)}`,
    `L${at(outer - corner, from)}`,
    `Q${at(outer, from)} ${at(outer, from + inset.outer)}`,
    'Z',
  ].join('')
}

/** 조각마다 최종 위치의 가운데 각도와 여백을 뺀 절반 폭. */
const SLICES = EXAMPLE.categories.map(({ amount }, i) => {
  const before = EXAMPLE.categories.slice(0, i).reduce((sum, c) => sum + c.amount, 0)
  const turn = (2 * Math.PI) / EXAMPLE.spend
  const middle = (before + amount / 2) * turn
  const half = (amount * turn) / 2
  return {
    middle,
    half: half - GAP / 2,
    // 강조로 조각이 커져도 포인터가 벗어나지 않도록, 마우스는 크기가 변하지 않는 영역으로 감지한다.
    hit: sector(middle - half, middle + half, THICK_ACTIVE),
  }
})

function Amount({ value, final }: { value: number; final: number }) {
  return (
    <>
      <span className="lf-sr">{won(final)}원</span>
      <span className="mf-example__value" aria-hidden="true">
        {won(value)}원
      </span>
    </>
  )
}

export function ExampleCard({
  elapsed,
  active,
  onInput,
  ref,
}: {
  /** 재생을 시작하고 지난 시간(ms). null은 재생 준비 전의 첫 응답이며 최종값을 그린다. */
  elapsed: number | null
  /** 강조한 대분류의 순서. 없으면 가장 많이 쓴 분류를 강조한다. */
  active: number | null
  onInput?: (input: EmphasisInput) => void
  ref?: React.Ref<HTMLElement>
}) {
  const frame = elapsed === null ? FINAL_FRAME : exampleFrame(elapsed)
  const current = active ?? DEFAULT_ACTIVE
  const selected = frame.rows[current]
  const decrease = EXAMPLE.previous - EXAMPLE.spend
  const tone = (index: number) => (current === index ? ' is-selected' : '')
  const pointer = (index: number) => ({
    onMouseEnter: () => onInput?.({ type: 'enter', index }),
    onMouseMove: () => onInput?.({ type: 'move', index }),
    onMouseLeave: () => onInput?.({ type: 'leave' }),
  })

  return (
    <section
      ref={ref}
      className="lf-panel lf-mini mf-example"
      aria-label="월간 소비 예시, 가상 수치"
      data-play={elapsed === null ? 'ready' : elapsed < DURATION_MS ? 'playing' : 'done'}
    >
      <div className="lf-panel__head">
        <span className="lf-panel__meta">예시 화면 · 가상 수치</span>
      </div>
      <div className="lf-spend">
        <p className="lf-spend__label">{EXAMPLE.month} 확인된 소비</p>
        <p className="lf-spend__amount lf-num">
          <span className="lf-sr">{won(EXAMPLE.spend)}원</span>
          <span className="mf-example__value" aria-hidden="true">
            {won(frame.spend)}
            <small>원</small>
          </span>
        </p>
        <span className="mf-example__value">
          <span className="lf-delta lf-delta--down" style={{ opacity: frame.progress }}>
            <span className="lf-delta__arrow" aria-hidden="true">
              ▼
            </span>
            {`${won(decrease)}원 감소 (−${((decrease / EXAMPLE.previous) * 100).toFixed(1)}%)`}
            <span className="lf-delta__basis">{`지난달 같은 기간 ${won(EXAMPLE.previous)}원 대비`}</span>
          </span>
        </span>
      </div>
      <div className="lf-metrics">
        <div className="lf-metric">
          <span className="lf-metric__label">고정비</span>
          <span className="lf-metric__value">
            <Amount value={frame.fixed} final={EXAMPLE.fixed} />
          </span>
        </div>
        <div className="lf-metric">
          <span className="lf-metric__label">고정비 제외 일평균</span>
          <span className="lf-metric__value">
            <Amount value={frame.daily} final={EXAMPLE.daily} />
          </span>
        </div>
      </div>
      <div className="lf-donut">
        <div className="lf-donut__chart" aria-hidden="true">
          <svg viewBox="0 0 216 216">
            {frame.progress > 0 &&
              SLICES.map(({ middle, half }, i) => (
                <path
                  key={EXAMPLE.categories[i].name}
                  className={`mf-donut__seg mf-example__value${tone(i)}`}
                  style={mark(i)}
                  d={sector(middle - half * frame.progress, middle + half * frame.progress, current === i ? THICK_ACTIVE : THICK)}
                />
              ))}
            {SLICES.map(({ hit }, i) => (
              <path
                key={EXAMPLE.categories[i].name}
                className="mf-donut__hit"
                d={hit}
                {...pointer(i)}
              />
            ))}
          </svg>
          <div className="lf-donut__center">
            <span className="lf-donut__label">{selected.name}</span>
            <span className="mf-donut__share mf-example__value">
              {selected.share}
              <small>%</small>
            </span>
            <span className="lf-donut__total mf-example__value">{`${won(selected.amount)}원`}</span>
          </div>
        </div>
        <ul className="lf-donut__list">
          {frame.rows.map((row, i) => {
            const final = FINAL_FRAME.rows[i]
            return (
              <li key={row.name}>
                <div
                  className={`lf-donut__row${tone(i)}`}
                  style={mark(i)}
                  role="img"
                  tabIndex={0}
                  aria-label={`${row.name} ${won(final.amount)}원 ${final.share}%`}
                  {...pointer(i)}
                  // 마우스로 누른 초점은 강조를 남기지 않는다. 키보드 초점만 강조한다.
                  onFocus={(event) => onInput?.(event.currentTarget.matches(':focus-visible') ? { type: 'focus', index: i } : { type: 'blur' })}
                  onBlur={() => onInput?.({ type: 'blur' })}
                >
                  <span className="lf-swatch" />
                  <span className="lf-donut__name">{row.name}</span>
                  <span className="lf-donut__amt mf-example__value">{`${won(row.amount)}원`}</span>
                  <span className="lf-donut__share mf-example__value">{`${row.share}%`}</span>
                </div>
              </li>
            )
          })}
        </ul>
      </div>
    </section>
  )
}

export function MonthlyExample() {
  const card = useRef<HTMLElement>(null)
  const [elapsed, setElapsed] = useState<number | null>(null)
  const [emphasis, onInput] = useReducer(nextEmphasis, NO_EMPHASIS)

  useEffect(() => {
    const element = card.current
    if (!element) return
    const motion = window.matchMedia('(prefers-reduced-motion: reduce)')
    return playOnce(
      {
        reducedMotion: () => motion.matches,
        observe:
          typeof IntersectionObserver === 'undefined'
            ? null
            : (onChange) => {
                const observer = new IntersectionObserver(
                  (entries) => {
                    const entry = entries[entries.length - 1]
                    onChange({
                      isIntersecting: entry.isIntersecting,
                      intersectionRatio: entry.intersectionRatio,
                      visibleHeight: entry.intersectionRect.height,
                      rootHeight: entry.rootBounds?.height ?? window.innerHeight,
                    })
                  },
                  { threshold: [0, 0.05, 0.1, 0.15, 0.2, 0.25, 0.3] },
                )
                observer.observe(element)
                return () => observer.disconnect()
              },
        requestFrame: (run) => requestAnimationFrame(run),
        cancelFrame: (handle) => cancelAnimationFrame(handle),
      },
      setElapsed,
    )
  }, [])

  return <ExampleCard ref={card} elapsed={elapsed} active={emphasized(emphasis)} onInput={onInput} />
}
