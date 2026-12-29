// 자동 분류한 값이 월별 카테고리 합계와 ‘확인 필요’에 어떻게 이어지는지 DB 없이 본다. 모두 가상 거래다.
import { expect, it } from 'vitest'
import { type ClassificationRow, suggestImport } from '../../src/domain/classification'
import { reviewType } from '../../src/domain/entry-list'
import { analyzeMonth } from '../../src/domain/monthly-analysis'
import { BANK, CARD, CATEGORIES, coverageOf, row, withdrawal } from '../support/month-data'

const TAXI = { id: 'taxi', parent_id: 'transport', code: 'transport.taxi', name: '택시' }
const categories = [...CATEGORIES, TAXI]

/** 가져온 행에 자동 분류를 적용해 그달을 분석한다. */
function analyze(merchants: readonly string[], instrumentId: string) {
  const bank = instrumentId === BANK
  const rows = merchants.map((merchant, index): ClassificationRow & { rowNo: number } => ({ rowNo: index + 1, merchant, kind: bank ? 'unresolved' : 'purchase', bankOutflow: bank, instrumentId }))
  const suggested = new Map(suggestImport([{ batchId: 'b', instrumentId, rows }], { digest: 'd', rules: [] }, categories).rows.map((item) => [item.rowNo, item]))
  const entries = rows.map(({ rowNo, merchant }) => {
    const found = suggested.get(rowNo)
    const values = { merchant, category_id: found?.categoryId ?? null, category_source: found?.categorySource ?? null }
    return bank ? withdrawal(`${rowNo}`, '10000', 'unresolved', values) : row(`${rowNo}`, '10000', values)
  })
  return analyzeMonth({ month: '2026-12', today: '2027-01-15', rows: entries, categories, coverage: coverageOf(), unused: [], reviewTotal: 0 })
}

it('지명이 든 거래처는 교통이 아니라 미분류로 집계하고 확인 필요에 남긴다', () => {
  const { spending, review, entries } = analyze(['평택시청', '평택시 상하수도', '평택시립도서관', '개인택시'], CARD)
  expect(spending.total.amountKrw).toBe('40000')
  expect(spending.categories.filter((item) => item.code === 'transport').map((item) => [item.amountKrw, item.lines.map((line) => line.entry.merchant)])).toEqual([['10000', ['개인택시']]])
  expect(review).toMatchObject({ count: 3, amountKrw: '30000' })
  expect(entries.filter((entry) => reviewType(entry) === 'uncategorized').map(({ merchant }) => merchant).sort()).toEqual(['평택시 상하수도', '평택시립도서관', '평택시청'])
})

it('은행 출금은 분류와 관계없이 용도 미확인으로 남고 소비에 넣지 않는다', () => {
  const { spending, outflow, review } = analyze(['평택시청', '개인택시'], BANK)
  expect(spending.total.count).toBe(0)
  expect(outflow.total.amountKrw).toBe('20000')
  expect(review).toMatchObject({ count: 2, amountKrw: '20000' })
})
