// 확인된 소비와 계좌 출금의 구성(D4-3·D4-7)
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import { coverageOf, monthData, row, withdrawal } from '../../../../tests/support/month-data'
import { findEvidence } from '../../../domain/evidence'
import type { MonthData } from '../../../server/monthly-analysis'
import { OutflowPanel, SpendingPanel, itemText } from '../composition'

const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ')
const spending = (data: MonthData) => renderToStaticMarkup(<SpendingPanel data={data} onOpen={() => {}} />)
const outflow = (data: MonthData, open: string[] = []) => renderToStaticMarkup(<OutflowPanel data={data} onOpen={() => {}} initialOpen={open} />)

it('확인된 소비와 카드·계좌 구성, 비중과 근거 보기를 보인다', () => {
  const html = spending(monthData())
  for (const part of ['805,000', '카드 소비 300,000원 37%', '계좌 소비 505,000원 63%']) expect(text(html)).toContain(part)
  for (const name of ['확인된 소비', '카드 소비', '계좌 소비']) expect(html).toContain(`aria-label="${name} 근거 보기"`)
})

it('총출금과 네 구성을 보이고 소비와 더하지 않는다고 알린다', () => {
  const html = outflow(monthData())
  const shown = text(html)
  for (const part of ['소비와 더하지 않아요', '1,155,000원', '직접 소비 505,000원', '카드대금 납부 420,000원', '본인 이체 200,000원', '용도 미확인 30,000원']) expect(shown).toContain(part)
  expect(shown).not.toContain('1,960,000')
})

it('계좌를 펼치면 그 계좌의 같은 구성과 근거를 보인다. 별칭이 같아도 계좌 ID로 구분한다', () => {
  const coverage = [...coverageOf(), { ...coverageOf()[1], instrumentId: 'bank2' }]
  const data = monthData({ coverage, rows: [withdrawal('가', '7000', 'purchase'), withdrawal('나', '9000', 'own_transfer', { instrument_id: 'bank2', outflow_instrument_id: 'bank2' })] })
  const html = outflow(data, ['bank2'])
  expect(html.match(/lf-acct__row/g)).toHaveLength(2)
  expect(html.match(/aria-expanded="true"/g)).toHaveLength(1)
  expect(html).toContain('data-evidence="outflow:ownTransfer:bank2"')
  expect(html).not.toContain('data-evidence="outflow:ownTransfer:bank"')
  expect(text(html)).toContain('하나은행 계좌 (2)')
  expect(findEvidence(data, [], { type: 'outflow', part: 'ownTransfer', instrumentId: 'bank2' }).title).toBe('하나은행 계좌 (2) · 본인 이체')
})

it('자료 없음, 일부 자료, 확보된 0원을 구분한다', () => {
  const zero = monthData({ rows: [] })
  expect(itemText(zero.spending.total)).toBe('0원')
  const partial = monthData({ rows: [], coverage: coverageOf([]) })
  expect(itemText(partial.spending.card)).toBe('자료 없음')
  expect(itemText(partial.spending.total)).toBe('일부 자료만 있어요')
  const some = monthData({ rows: [row('가', '1000')], coverage: coverageOf([{ start: '2026-12-01', end: '2026-12-10' }]) })
  expect(itemText(some.spending.card)).toBe('1,000원')
  expect(text(spending(some))).toContain('일부 자료')
  expect(text(spending(zero))).not.toContain('일부 자료')
  expect(spending(zero)).not.toContain('근거 보기')
})
