import { describe, expect, it } from 'vitest'
import { formatWonText, nextDay, parseClock, parseDay, parseWon } from '../common'

describe('parseWon', () => {
  it.each([
    ['4500', 4500n],
    ['4,500', 4500n],
    ['1,250,000', 1250000n],
    [' 0 ', 0n],
    ['9,007,199,254,740,993', 9007199254740993n],
  ])('%j는 %s원이다', (cell, value) => {
    expect(parseWon(cell)).toBe(value)
  })

  it.each(['', '-4,500', '4.5', '45,00', '4,5000', '01', '4500원', '1e3'])('%j는 원화로 읽지 않는다', (cell) => {
    expect(parseWon(cell)).toBeNull()
  })
})

describe('parseDay', () => {
  it.each([
    ['2026년 03월 16일', '2026-03-16'],
    ['2026년 3월 6일', '2026-03-06'],
    ['2026-03-16', '2026-03-16'],
    ['2026.03.16', '2026-03-16'],
    ['2028/02/29', '2028-02-29'],
  ])('%j는 %s다', (cell, day) => {
    expect(parseDay(cell)).toBe(day)
  })

  it.each(['2026-02-29', '2026년 13월 01일', '26-03-16', '2026-03-16 09:00:00', ''])('%j는 날짜가 아니다', (cell) => {
    expect(parseDay(cell)).toBeNull()
  })
})

describe('parseClock', () => {
  it('한 자리 시를 두 자리로 맞추고 초를 따로 돌려준다', () => {
    expect(parseClock('8:07')).toEqual({ minutes: '08:07', seconds: null })
    expect(parseClock('23:59:58')).toEqual({ minutes: '23:59', seconds: '58' })
  })

  it.each(['24:00', '12:60', '12:30:60', '1230', '', '12:3'])('%j는 시각이 아니다', (value) => {
    expect(parseClock(value)).toBeNull()
  })
})

describe('nextDay와 표시', () => {
  it('월말과 윤년을 넘긴다', () => {
    expect(nextDay('2026-03-31')).toBe('2026-04-01')
    expect(nextDay('2028-02-28')).toBe('2028-02-29')
    expect(nextDay('2026-12-31')).toBe('2027-01-01')
  })

  it('원화를 천 단위 쉼표와 원으로 표시한다', () => {
    expect(formatWonText('1773100')).toBe('1,773,100원')
    expect(formatWonText(0n)).toBe('0원')
  })
})
