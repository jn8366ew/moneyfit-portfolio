// 카테고리별 소비 도넛(D4-5). 색은 분류에 고정하고, 조각은 실제 금액 비율이다.
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import { CATEGORIES, monthData, row } from '../../../../tests/support/month-data'
import type { MonthData } from '../../../server/monthly-analysis'
import { CATEGORY_COLOR, CategoryDonut, toArcs } from '../category-donut'

const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ')
const donut = (data: MonthData) => renderToStaticMarkup(<CategoryDonut data={data} selected={null} onOpen={() => {}} />)
/** 조각마다 그린 면(path)의 속성. 그린 순서대로 */
const segments = (html: string) =>
  html
    .split('class="mf-home-donut__seg')
    .slice(1)
    .map((part) => ({ fill: /<path[^>]*\sfill="([^"]+)"/.exec(part)?.[1], d: /<path[^>]*\sd="([^"]+)"/.exec(part)?.[1] ?? '' }))
/** 조각의 색을 그린 순서대로 */
const fills = (html: string) => segments(html).map(({ fill }) => fill)
/** 조각이 시작하는 점 */
const startOf = (d: string) => /^M\s*([\d.]+),([\d.]+)/.exec(d)!.slice(1).map(Number)

it('열두 대분류의 고정 색은 오너가 정한 값이다', () => {
  expect(CATEGORY_COLOR).toEqual({
    housing: '#338CED', shopping: '#FF843D', food: '#19C5A1', transport: '#F2BF42', leisure: '#EA579B', events: '#AB86F5',
    telecom: '#61D8F4', subscription: '#FF9994', health: '#8ACB73', education: '#FFD3A3', finance: '#ABB9E9', other: '#899288',
  })
})

it('달마다 순위가 달라져도 같은 분류는 같은 색이다', () => {
  const spent = (food: string, housing: string) => donut(monthData({ rows: [row('식사', food, { category_id: 'food' }), row('집', housing, { category_id: 'housing' })] }))
  expect(fills(spent('9000', '1000'))).toEqual(['#19C5A1', '#338CED'])
  expect(fills(spent('1000', '9000'))).toEqual(['#338CED', '#19C5A1'])
})

it('열두 대분류와 미분류를 모두 그리고, 1% 미만도 이름과 금액으로 남긴다. 미분류는 마지막에 사선으로 둔다', () => {
  const tops = CATEGORIES.filter((category) => category.parent_id === null)
  const html = donut(monthData({ rows: [...tops.map(({ id }, i) => row(id, i === 11 ? '10' : String((12 - i) * 10_000), { category_id: id })), row('모름', '5000')] }))
  const colors = fills(html)
  expect(colors).toHaveLength(13)
  expect(new Set(colors).size).toBe(13)
  expect(colors.at(-1)).toMatch(/^url\(#/)
  expect(html.match(/lf-donut__row/g)).toHaveLength(13)
  const shown = text(html)
  expect(shown).toContain('1% 미만')
  for (const part of ['기타', '10원', '미분류', '확인 필요', '5,000원']) expect(shown).toContain(part)
  expect(shown).not.toContain('그 외')
})

it('가운데에 기간과 합계를 두고, 소비가 없으면 이유를 구분한다', () => {
  expect(text(donut(monthData()))).toMatch(/12월 확인된 소비 805,000원/)
  const none = donut(monthData({ rows: [] }))
  expect(none).not.toContain('mf-home-donut__seg')
  expect(text(none)).toContain('확인된 소비가 없어요')
  const partial = text(donut(monthData({ rows: [], coverage: [] })))
  expect(partial).not.toContain('0원')
})

it('조각 길이는 금액 비율이고, 간격은 작은 조각을 지우지 않는다', () => {
  const arcs = toArcs(['990000', '9000', '1000'], 1000)
  expect(arcs.map(({ start }) => start)).toEqual([0, 990, 999])
  expect(arcs[0].length).toBeCloseTo(985, 5)
  expect(arcs[2].length).toBeGreaterThan(0.6)
  expect(arcs[2].length).toBeLessThan(1)
  // 하나뿐이면 끊긴 곳이 없다.
  expect(toArcs(['5'], 1000)).toEqual([{ start: 0, length: 1000 }])
  // 안전한 정수보다 큰 금액도 비율이 깨지지 않는다.
  expect(toArcs(['9007199254740993', '9007199254740993'], 1000)[1].start).toBeCloseTo(500, 3)
})

it('조각은 모서리를 둥글린 면이고 서버 응답에도 그린다. 점선 원과 고리 바탕은 쓰지 않는다', () => {
  const html = donut(monthData({ rows: [row('집', '6000', { category_id: 'housing' }), row('식사', '3000', { category_id: 'food' }), row('모름', '1000')] }))
  const drawn = segments(html)
  expect(drawn).toHaveLength(3)
  // 넓은 조각의 네 모서리는 반지름 9로 둥글린다.
  expect(drawn[0].d.match(/A9,9,/g)).toHaveLength(4)
  expect(drawn.at(-1)?.fill).toBe('url(#lf-hatch)')
  expect(html).not.toContain('stroke-dasharray')
  expect(html).not.toContain('lf-donut__track')
  // 조각의 fill을 지우는 사본의 규칙(.lf-donut__seg)을 피한다.
  expect(html).not.toContain('lf-donut__seg')
})

it('첫 조각은 12시에서 시작하고 시계 방향으로 이어진다', () => {
  const html = donut(monthData({ rows: [row('집', '2500', { category_id: 'housing' }), row('식사', '2500', { category_id: 'food' }), row('옷', '5000', { category_id: 'shopping' })] }))
  const [first, second, third] = segments(html).map(({ d }) => startOf(d))
  // 금액순이므로 쇼핑(50%), 주거·식비(25%씩) 순이다. 시작점은 12시, 6시, 9시다.
  expect(first[0]).toBeCloseTo(100, 1)
  expect(first[1]).toBeLessThan(40)
  expect(second[0]).toBeCloseTo(100, 1)
  expect(second[1]).toBeGreaterThan(160)
  expect(third[0]).toBeLessThan(40)
  expect(third[1]).toBeCloseTo(100, 1)
})

it('하나뿐인 조각은 모서리 없이 끊긴 곳 없는 고리다', () => {
  const [only] = segments(donut(monthData({ rows: [row('집', '5000', { category_id: 'housing' })] })))
  expect(only.fill).toBe('#338CED')
  expect(only.d).not.toContain('A9,9,')
})
