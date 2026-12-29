import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import { MonthGrid, MonthPicker } from '../month-picker'

const picker = (month: string, currentMonth = '2026-12') => renderToStaticMarkup(<MonthPicker month={month} currentMonth={currentMonth} onChange={() => {}} />)

it('이번 달에는 다음 달로 갈 수 없고 복귀 버튼이 없다', () => {
  const html = picker('2026-12')
  expect(html).toContain('2026년 12월')
  expect(html).toMatch(/<button[^>]*aria-label="다음 달"[^>]*disabled=""/)
  expect(html).not.toMatch(/<button[^>]*aria-label="이전 달"[^>]*disabled=""/)
  expect(html).not.toContain('이번 달')
})

it('지난달에서는 다음 달과 이번 달로 갈 수 있다', () => {
  const html = picker('2026-11')
  expect(html).not.toMatch(/<button[^>]*aria-label="다음 달"[^>]*disabled=""/)
  expect(html).toContain('>이번 달</button>')
})

it('월 선택기는 열두 달을 보이고 미래의 달과 해를 막는다', () => {
  const grid = (year: number) => renderToStaticMarkup(<MonthGrid month="2026-10" currentMonth="2026-11" year={year} onYear={() => {}} onPick={() => {}} />)
  const html = grid(2026)
  expect(html.match(/lf-picker__cell/g)).toHaveLength(12)
  expect(html).toMatch(/aria-label="2026년 10월"[^>]*aria-pressed="true"/)
  expect(html).toMatch(/aria-label="2026년 12월"[^>]*disabled=""/)
  expect(html).not.toMatch(/aria-label="2026년 11월"[^>]*disabled=""/)
  expect(html).toMatch(/aria-label="다음 해"[^>]*disabled=""/)
  expect(grid(2025)).not.toContain('disabled=""')
})
