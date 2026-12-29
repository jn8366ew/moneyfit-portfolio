import { describe, expect, it } from 'vitest'
import { formatDateTime, formatDay, formatMonth, formatPeriod, formatTableDay } from '../display'

describe('표시 형식(디자인 시스템 숫자·날짜 표기)', () => {
  it('조회 기간은 전체 날짜와 물결로 쓴다', () => {
    expect(formatDay('2026-03-02')).toBe('2026.03.02')
    expect(formatPeriod({ start: '2026-02-01', end: '2026-03-20' })).toBe('2026.02.01 ~ 2026.03.20')
  })

  it('표의 날짜는 월.일 (요일)이다', () => {
    expect(formatTableDay('2026-03-16')).toBe('03.16 (월)')
    expect(formatTableDay('2026-03-15')).toBe('03.15 (일)')
  })

  it('저장 시각은 서버의 시간대와 관계없이 한국 시각으로 쓴다', () => {
    expect(formatDateTime('2026-03-20T15:30:00+00:00')).toBe('2026.03.21 00:30')
    expect(formatDateTime('2026-03-20T15:30:00.123456+09:00')).toBe('2026.03.20 15:30')
  })

  it('월은 연·월로 쓴다', () => {
    expect(formatMonth('2026-03')).toBe('2026년 3월')
  })
})
