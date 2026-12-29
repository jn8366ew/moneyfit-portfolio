// 디자인 시스템의 숫자·날짜 표기(docs/design/README.md '숫자·날짜 표기')
import type { Period } from './common'

const WEEKDAYS = ['일', '월', '화', '수', '목', '금', '토']

export const formatDay = (day: string) => day.replaceAll('-', '.')

export const formatPeriod = (period: Period) => `${formatDay(period.start)} ~ ${formatDay(period.end)}`

export function formatTableDay(day: string): string {
  const [y, m, d] = day.split('-').map(Number)
  const weekday = WEEKDAYS[new Date(Date.UTC(y, m - 1, d)).getUTCDay()]
  return `${day.slice(5, 7)}.${day.slice(8, 10)} (${weekday})`
}

const SEOUL = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Seoul', dateStyle: 'short', timeStyle: 'short' })

/** 저장 시각. 서버와 브라우저의 시간대가 달라도 같은 한국 시각을 쓴다. */
export const formatDateTime = (instant: string) => formatDay(SEOUL.format(new Date(instant)))

export function formatMonth(month: string): string {
  const [y, m] = month.split('-')
  return `${y}년 ${Number(m)}월`
}
