// 카테고리와 소비 유형 선택지. 펼치는 동작과 고르는 동작이 다른 버튼인지 본다.
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import type { EntryView } from '../../../domain/entry-list'
import { planMemory } from '../../../domain/merchant-memory'
import { CategoryOptions, ChangeOptions, KindOptions, RememberPreview } from '../entry-menu'

const CATEGORIES = [
  { id: 'food', name: '식비', children: [{ id: 'cafe', name: '카페' }] },
  { id: 'other', name: '기타', children: [] },
]
const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ')
const options = (current: string | null | undefined) => renderToStaticMarkup(<CategoryOptions categories={CATEGORIES} current={current} onChoose={() => {}} />)

it('대분류를 고르는 버튼과 세부 항목을 펼치는 버튼을 나눈다', () => {
  const html = options(null)
  expect(html).toMatch(/<button[^>]*>식비<\/button>/)
  expect(html).toMatch(/<button[^>]*aria-expanded="false"[^>]*aria-label="식비 세부 항목"/)
  expect(html).not.toContain('기타 세부 항목')
  expect(text(html)).not.toContain('카페')
})

it('세부 항목으로 분류한 거래는 그 대분류를 펼쳐 지금 값을 표시한다', () => {
  const html = options('cafe')
  expect(html).toContain('aria-expanded="true"')
  expect(html).toMatch(/<button[^>]*aria-current="true"[^>]*>카페/)
  expect(text(html)).toContain('분류 해제')
})

it('은행 출금 유형은 소비·본인 이체·카드대금과 지정 해제다', () => {
  const html = renderToStaticMarkup(<KindOptions current="own_transfer" onChoose={() => {}} />)
  for (const part of ['소비', '본인 이체', '카드대금', '용도 미확인으로 되돌리기']) expect(text(html)).toContain(part)
  expect(html).toMatch(/<button[^>]*aria-current="true"[^>]*>본인 이체/)
})

const entry: EntryView = {
  id: 'a', day: '2026-12-10', timeKey: '09:30', merchant: '가상 카페', amountKrw: '5000', kind: 'purchase', kindSource: null, confirmed: true, bankOutflow: false,
  instrumentId: 'card', source: '현대카드', categoryId: null, categorySource: null, note: null,
}

it('기억은 기본으로 꺼져 있고, 거래처를 알 수 없으면 켤 수 없는 이유를 알린다', () => {
  const change = (merchant: string) =>
    renderToStaticMarkup(<ChangeOptions field="category" entry={{ ...entry, merchant }} categories={CATEGORIES} rules={[]} memory="ready" current={null} onChoose={() => {}} />)
  const html = change('가상 카페')
  expect(html).toContain('type="checkbox"')
  expect(html).not.toContain('checked=""')
  expect(html).not.toMatch(/<input[^>]*disabled=""/)
  expect(change('토스')).toMatch(/<input[^>]*disabled=""/)
  expect(text(change(''))).toContain('거래처를 알 수 없어')
})

it('기억할 대상과 적용할 값, 바뀔 기존 기억을 보이고, 나머지는 펼쳐 모두 볼 수 있다', () => {
  const previous = { id: 'r', field: 'category', merchant: '가상 카페', categoryId: 'food', source: null } as const
  const targets = Array.from({ length: 7 }, (_, index) => ({ merchant: `가상 ${index}`, source: null, previous: index === 0 ? previous : null }))
  const html = renderToStaticMarkup(<RememberPreview plan={{ targets, blocked: null }} value="식비 · 카페" categories={CATEGORIES} />)
  for (const part of ['가상 0', '→ 식비 · 카페', '지금 기억: 식비', '기존 기억이 바뀌는 곳 1곳', '나머지 2곳 보기']) expect(text(html)).toContain(part)
  for (const { merchant } of targets) expect(text(html)).toContain(merchant)
  expect(text(renderToStaticMarkup(<RememberPreview plan={{ targets, blocked: '이유' }} value="기타" categories={CATEGORIES} />))).toContain('기억을 끄면')
})

const KIND_RULE = { id: 'k', field: 'kind', merchant: '가상 5', instrumentId: 'bank', kind: 'own_transfer', source: '하나은행 계좌' } as const
const CATEGORY_RULE = { id: 'c', field: 'category', merchant: '가상 5', categoryId: 'food', source: null } as const
it.each([
  ['소비 유형', { field: 'kind', value: 'purchase' }, KIND_RULE, '소비', '지금 기억: 본인 이체'],
  ['카테고리', { field: 'category', value: 'cafe' }, CATEGORY_RULE, '식비 · 카페', '지금 기억: 식비'],
] as const)('여섯 번째 거래처의 기존 %s 기억이 바뀌는 것도 펼치지 않고 보인다', (_, change, rule, value, previous) => {
  const rows = Array.from({ length: 6 }, (_, index) => ({ ...entry, id: `e${index}`, merchant: `가상 ${index}`, instrumentId: 'bank', source: '하나은행 계좌', bankOutflow: true }))
  const html = renderToStaticMarkup(<RememberPreview plan={planMemory(rows, change, CATEGORIES, [rule])} value={value} categories={CATEGORIES} />)
  const [open, folded] = html.split('<details')
  expect(text(open)).toContain(previous)
  expect(text(open)).toContain('가상 5')
  expect(text(open)).toContain('기존 기억이 바뀌는 곳 1곳')
  expect(text(folded)).toContain('가상 4')
})

it('바뀔 기존 기억이 다섯 곳을 넘어도 모두 펼치지 않고 보인다', () => {
  const targets = Array.from({ length: 8 }, (_, index) => ({ merchant: `가상 ${index}`, source: null, previous: index > 0 ? { ...CATEGORY_RULE, id: `r${index}`, merchant: `가상 ${index}` } : null }))
  const html = renderToStaticMarkup(<RememberPreview plan={{ targets, blocked: null }} value="식비 · 카페" categories={CATEGORIES} />)
  expect(text(html.split('<details')[0]).match(/지금 기억:/g)).toHaveLength(7)
})

it.each([
  ['checking', '최신 기억을 확인하는 중'],
  ['failed', '최신 기억을 확인하지 못해'],
  ['pending', '끝나지 않은 기억'],
] as const)('최신 기억을 확인하지 못한 동안(%s)에는 기억을 켤 수 없지만 값은 고를 수 있다', (memory, reason) => {
  const html = renderToStaticMarkup(<ChangeOptions field="kind" entry={{ ...entry, bankOutflow: true }} categories={CATEGORIES} rules={[]} memory={memory} current="unresolved" onChoose={() => {}} />)
  expect(html).toMatch(/<input[^>]*disabled=""/)
  expect(text(html)).toContain(reason)
  expect(html).not.toMatch(/<button[^>]*disabled=""/)
  expect(text(html)).toContain('본인 이체')
})
