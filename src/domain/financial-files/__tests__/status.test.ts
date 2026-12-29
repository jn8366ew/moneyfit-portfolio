import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { readFinancialFile } from '../read'
import { cardPeriodSuggestion, periodIssues, statementStatus } from '../status'

const load = (name: string) =>
  new Uint8Array(readFileSync(new URL(`../../../../tests/fixtures/financial-files/${name}`, import.meta.url)))

describe('조회 기간과 저장 가능 상태', () => {
  const card = () => {
    const result = readFinancialFile(load('hyundai-card-a.csv'))
    if (!result.ok || result.statement.institution !== 'hyundai_card') throw new Error('fixture')
    return result.statement
  }

  it('현대카드는 사용자가 기간을 넣기 전에는 기간 입력이 필요하다', () => {
    expect(statementStatus(card(), null)).toEqual({ state: 'needs_period' })
  })

  it.each([
    ['2024-02-03', '2024-02-27', '2024-03-01', '2024-02-29'],
    ['2025-02-14', '2025-02-14', '2026-01-01', '2025-02-28'],
    ['2025-12-12', '2025-12-31', '2026-01-01', '2025-12-31'],
    ['2026-11-03', '2026-11-28', '2026-12-01', '2026-11-30'],
    ['2026-11-03', '2026-11-08', '2026-11-10', '2026-11-10'],
  ])('한 달 안의 %s ~ %s는 월초부터 월말 또는 오늘까지 제안한다', (firstDay, lastDay, today, end) => {
    expect(cardPeriodSuggestion({ ...card(), firstDay, lastDay }, today)).toEqual({ start: firstDay.slice(0, 7) + '-01', end })
  })

  it('여러 달, 거래 없음, 미래 거래, 검산 실패에는 기간을 제안하지 않는다', () => {
    const today = '2026-03-10'
    const one = { ...card(), firstDay: '2026-03-01', lastDay: '2026-03-07' }
    expect(cardPeriodSuggestion(card(), '2026-04-01')).toBeNull()
    expect(cardPeriodSuggestion({ ...one, firstDay: null, lastDay: null }, today)).toBeNull()
    expect(cardPeriodSuggestion({ ...one, lastDay: '2026-03-11' }, today)).toBeNull()
    expect(cardPeriodSuggestion({ ...one, checksumState: 'mismatch' }, today)).toBeNull()
    expect(cardPeriodSuggestion({ ...one, issues: [{ code: 'invalid_time', line: 4, message: '시각 오류' }] }, today)).toBeNull()
  })

  it('입력한 기간이 모든 거래를 덮으면 검산 완료다', () => {
    expect(statementStatus(card(), { start: '2026-02-20', end: '2026-03-16' })).toEqual({ state: 'ready' })
  })

  it('기간 밖 거래가 있거나 시작이 끝보다 늦으면 오류다', () => {
    expect(periodIssues(card().rows, { start: '2026-03-01', end: '2026-03-31' }).map((i) => i.code)).toEqual([
      'out_of_range',
      'out_of_range',
    ])
    expect(periodIssues(card().rows, { start: '2026-03-31', end: '2026-03-01' }).map((i) => i.code)).toEqual(['invalid_range'])
    expect(statementStatus(card(), { start: '2026-03-01', end: '2026-03-31' }).state).toBe('error')
  })

  it('하나은행은 파일의 조회 기간으로 판단한다', () => {
    const result = readFinancialFile(load('hana-bank-b.csv'))
    if (!result.ok || result.statement.institution !== 'hana_bank') throw new Error('fixture')
    expect(statementStatus(result.statement, null)).toEqual({ state: 'ready' })
  })
})
