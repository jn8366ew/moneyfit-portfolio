'use client'

// 기간 이동(D4-1). 이전·다음 달과 월 선택기, 이번 달 복귀. 미래의 달은 고를 수 없다.
import { useEffect, useRef, useState } from 'react'
import { formatMonth } from '../../domain/financial-files/display'
import { shiftMonth } from '../../domain/monthly-analysis'

function Chevron({ to }: { to: 'left' | 'right' | 'down' }) {
  const path = { left: 'M12.5 4.5 7 10l5.5 5.5', right: 'M7.5 4.5 13 10l-5.5 5.5', down: 'M4.5 7.5 10 13l5.5-5.5' }[to]
  return (
    <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={path} />
    </svg>
  )
}

export function MonthGrid({ month, currentMonth, year, onYear, onPick }: {
  month: string
  currentMonth: string
  year: number
  onYear: (year: number) => void
  onPick: (month: string) => void
}) {
  return (
    <>
      <div className="lf-picker__head">
        <button className="lf-btn lf-btn--icon lf-btn--sm" type="button" aria-label="이전 해" onClick={() => onYear(year - 1)}>
          <Chevron to="left" />
        </button>
        <span className="lf-num" role="status">
          {year}년
        </span>
        <button className="lf-btn lf-btn--icon lf-btn--sm" type="button" aria-label="다음 해" disabled={`${year + 1}-01` > currentMonth} onClick={() => onYear(year + 1)}>
          <Chevron to="right" />
        </button>
      </div>
      <div className="lf-picker__grid">
        {Array.from({ length: 12 }, (_, i) => {
          const value = `${year}-${String(i + 1).padStart(2, '0')}`
          return (
            <button
              key={value}
              className="lf-picker__cell mf-month"
              type="button"
              aria-label={formatMonth(value)}
              aria-pressed={value === month}
              disabled={value > currentMonth}
              onClick={() => onPick(value)}
            >
              {i + 1}월
            </button>
          )
        })}
      </div>
    </>
  )
}

export function MonthPicker({ month, currentMonth, onChange }: { month: string; currentMonth: string; onChange: (month: string) => void }) {
  const [year, setYear] = useState<number | null>(null)
  const wrap = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const open = year !== null

  const close = () => {
    setYear(null)
    trigger.current?.focus()
  }
  // 열면 고른 달에 초점을 두고, 바깥을 누르면 닫는다.
  useEffect(() => {
    if (!open) return
    wrap.current?.querySelector<HTMLElement>('.mf-month[aria-pressed="true"]')?.focus()
    const onPointer = (event: PointerEvent) => {
      if (event.target instanceof Node && !wrap.current?.contains(event.target)) setYear(null)
    }
    document.addEventListener('pointerdown', onPointer)
    return () => document.removeEventListener('pointerdown', onPointer)
  }, [open])

  return (
    <div className="lf-period__step">
      <button className="lf-btn lf-btn--icon lf-btn--sm" type="button" aria-label="이전 달" onClick={() => onChange(shiftMonth(month, -1))}>
        <Chevron to="left" />
      </button>
      <div
        className="lf-period__wrap"
        ref={wrap}
        onKeyDown={(event) => {
          if (open && event.key === 'Escape') close()
        }}
        onBlur={(event) => {
          // Tab으로 선택기를 벗어나면 닫는다.
          if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) setYear(null)
        }}
      >
        <h1 className="m-0">
          <button
            className="lf-period__pick lf-num"
            type="button"
            ref={trigger}
            aria-haspopup="dialog"
            aria-expanded={open}
            onClick={() => setYear(open ? null : Number(month.slice(0, 4)))}
          >
            {formatMonth(month)}
            <Chevron to="down" />
          </button>
        </h1>
        {open ? (
          <div className="lf-picker" role="dialog" aria-label="월 선택">
            <MonthGrid
              month={month}
              currentMonth={currentMonth}
              year={year}
              onYear={setYear}
              onPick={(next) => {
                close()
                if (next !== month) onChange(next)
              }}
            />
          </div>
        ) : null}
      </div>
      <button className="lf-btn lf-btn--icon lf-btn--sm" type="button" aria-label="다음 달" disabled={month >= currentMonth} onClick={() => onChange(shiftMonth(month, 1))}>
        <Chevron to="right" />
      </button>
      {month === currentMonth ? null : (
        <button
          className="lf-btn lf-btn--tertiary lf-btn--sm"
          type="button"
          onClick={() => {
            // 누른 뒤 사라지는 버튼이라 초점을 월 이름으로 옮긴다.
            trigger.current?.focus()
            onChange(currentMonth)
          }}
        >
          이번 달
        </button>
      )}
    </div>
  )
}
