// 홈과 전체 거래가 함께 쓰는 거래 목록(D4-9·D6)의 첫 모습. 열고 고르는 동작은 상태 시험과 브라우저 검증에서 본다.
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { DEFAULT_CONDITIONS, type EntryConditions } from '../../../domain/entry-conditions'
import type { EntryView } from '../../../domain/entry-list'
import type { BulkDraft, EntrySave, MemoryStatus } from '../entries-state'

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: () => {} }) }))
const { BulkBar, EntryRow, EntryTable, Filters, StaleListNotice } = await import('../entry-table')

const CATEGORIES = [{ id: 'food', name: '식비', children: [{ id: 'cafe', name: '카페' }] }]
const entry = (id: string, values: Partial<EntryView> = {}): EntryView => ({
  id, day: '2026-12-10', timeKey: '09:30', merchant: '가상 카페', amountKrw: '5000', kind: 'purchase', confirmed: true, bankOutflow: false,
  instrumentId: 'card', source: '현대카드', categoryId: null, note: null, categorySource: values.categoryId ? 'user' : null, kindSource: values.bankOutflow && values.kind !== 'unresolved' ? 'user' : null, ...values,
})
const withdrawal = (id: string, values: Partial<EntryView> = {}) =>
  entry(id, { merchant: '', amountKrw: '805000', kind: 'unresolved', bankOutflow: true, source: '하나은행 계좌', ...values })

/** 안내문의 ‘다시 시도해 주세요’가 아니라 누르는 버튼 */
const RETRY = /<button[^>]*>다시 시도/
const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ')
const noop = async () => ({ ok: false as const, error: 'unavailable' as const })
const view = (entries: EntryView[], conditions: Partial<EntryConditions> = {}, props: Partial<Parameters<typeof EntryTable>[0]> = {}) =>
  renderToStaticMarkup(
    <EntryTable
      list={{ generation: 1, entries, rules: [] }} categories={CATEGORIES} instruments={[{ id: 'card', name: '현대카드' }, { id: 'bank', name: '하나은행 계좌' }]}
      conditions={{ ...DEFAULT_CONDITIONS, ...conditions }} onConditions={() => {}} heading={{ current: null }} place="entries" save={noop} reload={noop} loadEvidence={noop} forget={noop} {...props}
    />,
  )

describe('필터와 정렬', () => {
  it('상호 분류는 전체 거래에만 제공한다', () => {
    expect(view([withdrawal('a')], {}, { match: noop })).toContain('상호로 자동 분류')
    expect(view([withdrawal('a')], {}, { place: 'home' })).not.toContain('상호로 자동 분류')
  })
  const entries = [entry('a', { categoryId: 'cafe' }), withdrawal('b', { instrumentId: 'bank' })]

  const ADVANCED = ['최소 금액', '최대 금액', '거래 유형', '수정 여부']
  const filters = (conditions: Partial<EntryConditions>, open: boolean) =>
    renderToStaticMarkup(
      <Filters conditions={{ ...DEFAULT_CONDITIONS, ...conditions }} categories={CATEGORIES} instruments={[]} kinds={['purchase']} open={open} onToggle={() => {}} onChange={() => {}} />,
    )

  it.each(['home', 'entries'] as const)('%s 화면은 금융수단·대분류·세부만 보이고 상세 필터는 접어 둔다', (place) => {
    const html = view(entries, {}, { place })
    for (const label of ['금융수단', '대분류', '세부 카테고리']) expect(html).toContain(`aria-label="${label}"`)
    for (const label of ADVANCED) expect(html).not.toContain(`aria-label="${label}"`)
    expect(html).toMatch(/<button[^>]*aria-expanded="false"[^>]*>상세 필터/)
    for (const part of ['전체 2', '확인 필요 1', '미분류', '용도 미확인']) expect(text(html)).toContain(part)
  })

  it('상세 필터를 펼치면 금액·유형·수정 여부를 고를 수 있다', () => {
    const html = filters({}, true)
    for (const label of ADVANCED) expect(html).toContain(`aria-label="${label}"`)
    expect(html).toMatch(/<button[^>]*aria-expanded="true"[^>]*>상세 필터/)
  })

  it('접어도 상세 필터를 적용하고, 적용한 수와 잘못된 금액을 알린다', () => {
    const html = view(entries, { min: '10000', kind: 'unresolved' })
    expect(html).not.toContain('aria-label="최소 금액"')
    expect(html.match(/<tr data-entry/g)).toHaveLength(1)
    expect(text(html)).toContain('상세 필터 2개 적용')
    expect(text(html)).toContain('초기화')
    expect(text(view(entries))).not.toContain('개 적용')
    expect(text(view(entries, { min: '천원' }))).toContain('금액은 숫자로 입력해 주세요')
  })

  it('세부는 대분류를 고른 뒤에 연다', () => {
    const html = view(entries)
    expect(html).toMatch(/<select[^>]*aria-label="세부 카테고리"[^>]*disabled=""/)
    const chosen = view(entries, { categoryId: 'food' })
    expect(chosen).not.toMatch(/<select[^>]*aria-label="세부 카테고리"[^>]*disabled=""/)
    for (const part of ['카페', '세부 미지정']) expect(chosen).toMatch(new RegExp(`<option[^>]*>${part}</option>`))
    expect(chosen.match(/<tr data-entry/g)).toHaveLength(1)
  })

  it('날짜와 금액 열은 지금 방향을 알리고, 조건이 있을 때만 초기화를 보인다', () => {
    const html = view(entries)
    expect(html).toMatch(/<th[^>]*aria-sort="descending"[^>]*><button[^>]*>날짜/)
    expect(html).toMatch(/<button[^>]*>금액/)
    expect(text(html)).not.toContain('초기화')
    const sorted = view(entries, { sort: { key: 'amount', descending: false } })
    expect(sorted).toMatch(/aria-sort="ascending"[^>]*><button[^>]*>금액/)
    expect(sorted.match(/aria-sort=/g)).toHaveLength(1)
    expect(text(sorted)).toContain('초기화')
  })

  it('잘못 입력한 금액은 이유를 알리고 목록을 비우지 않는다', () => {
    expect(filters({ min: '천원' }, true)).toContain('aria-invalid="true"')
    const html = view(entries, { min: '천원' })
    expect(text(html)).toContain('금액은 숫자로 입력해 주세요')
    expect(html.match(/<tr data-entry/g)).toHaveLength(2)
  })

  it('조건에 맞는 거래가 없으면 초기화를 안내하고 검토를 모두 끝냈다고 하지 않는다', () => {
    const html = view([entry('a', { categoryId: 'food' })], { filter: 'review', instrumentId: 'bank' })
    expect(text(html)).toContain('조건에 맞는 거래가 없어요')
    expect(text(html)).not.toContain('모두 정리했어요')
  })

  it('목록에서 사라진 금융수단 조건은 적용하지 않는다', () => {
    expect(view(entries, { instrumentId: 'gone' }).match(/<tr data-entry/g)).toHaveLength(2)
  })
})

describe('홈의 목록', () => {
  it('근거 거래만 보이고 건수도 그 안에서 센다', () => {
    const html = view([entry('a'), entry('b'), withdrawal('c')], {}, { place: 'home', within: new Set(['a', 'c']) })
    expect(html.match(/<tr data-entry/g)).toHaveLength(2)
    expect(text(html)).toContain('전체 2')
    expect(text(view([entry('a')], {}, { place: 'home', within: new Set() }))).toContain('남은 근거 거래가 없어요')
  })

  it('최신 근거를 확인할 수 없으면 근거 거래를 고르거나 고칠 수 없다', () => {
    const rows = [withdrawal('a'), withdrawal('b')]
    const within = new Set(['a', 'b'])
    const html = view(rows, {}, { place: 'home', within, frozen: true })
    expect(html.match(/<input type="checkbox"[^>]*disabled=""/g)).toHaveLength(3)
    // 행마다 메모·유형·분류를 막는다.
    expect(html.match(/aria-disabled="true"/g)).toHaveLength(6)
    expect(html).not.toContain('popoverTarget')
    expect(view(rows, {}, { place: 'home', within })).not.toContain('aria-disabled="true"')
  })

  it('검토를 마치거나 거래가 없어도 홈으로 가는 링크와 라임 버튼을 더 만들지 않는다', () => {
    const done = view([entry('a', { categoryId: 'food' })], { filter: 'review' }, { place: 'home' })
    expect(text(done)).toContain('확인할 거래를 모두 정리했어요')
    expect(done).not.toContain('href="/home"')
    const none = view([], {}, { place: 'home' })
    expect(text(none)).toContain('이 달의 거래가 없어요')
    expect(none).not.toContain('lf-btn--primary')
  })

  it('다른 달을 보는 동안에는 입력을 보관한 채 화면에 그리지 않는다', () => {
    expect(view([entry('a')], {}, { hidden: true })).not.toContain('가상 카페')
  })
})

describe('행의 저장 상태', () => {
  const props = {
    categories: CATEGORIES, rules: [], memory: 'ready' as const, showYear: false, selected: false, selectable: true, locked: false, saves: {}, draft: undefined,
    frozen: false, onSelect: () => {}, onChange: () => {}, onDraft: () => {}, onDismiss: () => {}, onCheck: () => {}, onReload: () => {}, onDetail: () => {},
  }
  const row = (values: Partial<Parameters<typeof EntryRow>[0]>) =>
    renderToStaticMarkup(<table><tbody><EntryRow {...props} entry={entry('a')} {...values} /></tbody></table>)
  const saveOf = (status: 'saving' | 'failed' | 'uncertain' | 'checking' | 'not_saved', error: 'invalid' | 'changed' | null = null) => ({
    category: { ids: ['a'], change: { field: 'category' as const, value: 'cafe' }, status, error },
  })

  it('저장 중에는 고른 값을 보이고 그 행의 조작을 막는다', () => {
    const html = row({ locked: true, saves: saveOf('saving') })
    expect(text(html)).toContain('식비 · 카페')
    expect(text(html)).toContain('저장하는 중')
    expect(html).toContain('aria-disabled="true"')
    expect(html).not.toContain('popoverTarget')
  })

  it('실패하면 고른 값과 다시 시도, 되돌리기를 보인다', () => {
    const html = row({ saves: saveOf('failed', 'invalid') })
    expect(html).toContain('role="alert"')
    for (const part of ['식비 · 카페', '저장하지 못했어요', '다시 시도', '되돌리기']) expect(text(html)).toContain(part)
    expect(text(row({ saves: saveOf('failed', 'changed') }))).toContain('목록 다시 불러오기')
    expect(text(row({ saves: saveOf('not_saved') }))).toContain('확인해 보니 저장되지 않았어요')
  })

  it('용도 미확인 출금은 저장에 성공하기 전까지 고른 카테고리만 보이고 유형은 그대로 보인다', () => {
    for (const status of ['saving', 'failed', 'uncertain'] as const) {
      const shown = text(row({ entry: withdrawal('a'), locked: status !== 'failed', saves: saveOf(status) }))
      expect(shown).toContain('식비 · 카페')
      expect(shown).toContain('용도 미확인')
      expect(shown).not.toMatch(/ 소비 /)
    }
    expect(text(row({ entry: withdrawal('a', { kind: 'purchase', categoryId: 'cafe' }) }))).toMatch(/ 소비 /)
  })

  it.each(['unresolved', 'own_transfer', 'card_payment'] as const)('확인한 유형이 %s로 예상과 다르면 저장 여부를 단정하지 않고 지금 값을 확인하게 한다', (kind) => {
    const shown = text(row({ entry: withdrawal('a', { kind, categoryId: 'cafe' }), saves: saveOf('not_saved', 'changed') }))
    expect(shown).toContain('저장됐는지 단정할 수 없어요')
    expect(shown).toContain('지금 유형과 분류를 확인해 주세요')
    expect(shown).not.toContain('저장되지 않았어요')
    // 다시 보내는 버튼을 두지 않는다.
    expect(shown).not.toContain('다시 시도')
    expect(shown).toContain('되돌리기')
  })

  it('저장한 뒤 유형을 확인하지 못했으면 짐작한 유형 대신 확인 전으로 보이고, 유형을 직접 고를 수 있게 둔다', () => {
    const html = row({ entry: withdrawal('a', { categoryId: 'cafe', kindUnverified: true }) })
    expect(text(html)).toContain('유형 확인 전')
    expect(text(html)).not.toMatch(/ 소비 | 용도 미확인 /)
    expect(html).toContain('유형 바꾸기: 유형 확인 전')
    expect(html).not.toContain('aria-disabled="true"')
    // 고른 유형을 저장하는 동안에는 고른 값을 보인다.
    const choosing = { kind: { ids: ['a'], change: { field: 'kind' as const, value: 'purchase' as const }, status: 'saving' as const, error: null } }
    expect(text(row({ entry: withdrawal('a', { categoryId: 'cafe', kindUnverified: true }), saves: choosing }))).toMatch(/ 소비 /)
  })

  it('결과를 모르면 다시 저장하는 대신 저장 여부를 확인하게 한다', () => {
    const shown = text(row({ locked: true, saves: saveOf('uncertain') }))
    expect(shown).toContain('저장 여부 확인')
    expect(shown).not.toContain('다시 시도')
    expect(shown).not.toContain('되돌리기')
  })

  it('다른 저장이 끝나지 않은 거래는 이전 실패를 보이되 다시 시도하지 못한다', () => {
    const shown = text(row({ locked: true, saves: saveOf('not_saved') }))
    expect(shown).toContain('확인해 보니 저장되지 않았어요')
    expect(shown).not.toContain('다시 시도')
  })

  it('일괄 저장이 끝나지 않으면 다른 거래를 고를 수 없지만 개별 수정은 할 수 있다', () => {
    const html = row({ selectable: false })
    expect(html).toMatch(/<input type="checkbox"[^>]*disabled=""/)
    expect(html).not.toContain('aria-disabled="true"')
    expect(row({})).not.toMatch(/<input type="checkbox"[^>]*disabled=""/)
  })

  it('최신 근거를 기다리는 동안 다시 시도는 막고, 쓰던 메모는 계속 쓸 수 있다', () => {
    const html = row({ frozen: true, draft: '쓰던 메모', saves: saveOf('failed', 'invalid') })
    expect(text(html)).not.toContain('다시 시도')
    expect(text(html)).toContain('되돌리기')
    expect(html).not.toMatch(/<input[^>]*readOnly=""[^>]*value="쓰던 메모"/i)
  })

  it('최신 기억을 확인하지 못했으면 실패한 기억 저장만 다시 시도하지 못하고, 일반 저장은 할 수 있다', () => {
    const failed = (remember?: true) => ({ category: { ids: ['a'], change: { field: 'category' as const, value: 'cafe', remember }, status: 'failed' as const, error: 'conflict' as const } })
    expect(row({ memory: 'failed', saves: failed(true) })).not.toMatch(RETRY)
    expect(text(row({ memory: 'failed', saves: failed(true) }))).toContain('되돌리기')
    expect(row({ memory: 'ready', saves: failed(true) })).toMatch(RETRY)
    const plain = row({ memory: 'failed', saves: failed() })
    expect(plain).toMatch(RETRY)
    expect(plain).not.toContain('aria-disabled="true"')
  })

  it('메모를 쓰는 동안 입력창과 확정·취소 방법을 보인다', () => {
    const html = row({ draft: '쓰던 메모' })
    expect(html).toMatch(/<input[^>]*value="쓰던 메모"/)
    expect(text(html)).toContain('Enter로 저장, Esc로 취소')
  })
})

it('저장한 뒤 목록만 다시 읽지 못하면 저장은 끝났다고 알리고 조회만 다시 시도하게 한다', () => {
  const html = renderToStaticMarkup(<StaleListNotice onRetry={() => {}} />)
  expect(text(html)).toContain('저장한 변경은 그대로예요')
  expect(text(html)).toContain('유형을 확인하지 못했어요')
  expect(text(html)).toContain('다시 시도')
  expect(html).toContain('role="alert"')
})

it('최신 기억을 확인하지 못하면 무엇을 할 수 없고 할 수 있는지 알리고 조회만 다시 시도하게 한다', () => {
  const html = renderToStaticMarkup(<StaleListNotice memory onRetry={() => {}} />)
  for (const part of ['최신 기억을 확인하지 못했어요', '저장한 변경은 그대로예요', '기억을 저장하거나 해제할 수 없어요', '값만 바꾸는 저장은 할 수 있어요']) expect(text(html)).toContain(part)
  expect(html).toMatch(RETRY)
})

describe('일괄 분류', () => {
  const bar = (selected: EntryView[], save?: EntrySave, locked = false, quiet = false, draft: BulkDraft | null = null, memory: MemoryStatus = 'ready') =>
    renderToStaticMarkup(
      <BulkBar selected={selected} categories={CATEGORIES} rules={[]} memory={memory} save={save} draft={draft} locked={locked} quiet={quiet} onApply={() => {}} onClear={() => {}} onDismiss={() => {}} onRevise={() => {}} onCheck={() => {}} onReload={() => {}} />,
    )

  it('선택 건수와 바꿀 항목을 보이고, 값을 고르기 전에는 적용할 수 없다', () => {
    const html = bar([entry('a', { categoryId: 'food' }), entry('b')])
    expect(text(html)).toContain('2건 선택')
    expect(text(html)).toContain('값을 고르면 적용할 수 있어요')
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>적용/)
    expect(html.match(/lf-btn--primary/g)).toHaveLength(1)
    expect(text(html)).not.toContain('메모')
  })

  it('은행 출금이 아닌 거래가 섞이면 소비 유형을 바꿀 수 없는 이유를 알린다', () => {
    expect(text(bar([entry('a'), withdrawal('b')]))).toContain('은행 출금이 아닌 거래 1건')
    expect(text(bar([withdrawal('b')]))).not.toContain('은행 출금이 아닌 거래')
  })

  it('끝나지 않은 일괄 저장은 보낸 값과 확인 동작을 보이고, 다시 적용하지 못한다', () => {
    const save: EntrySave = { ids: ['b'], change: { field: 'kind', value: 'own_transfer' }, status: 'uncertain', error: null }
    const html = bar([withdrawal('b')], save, true)
    const shown = text(html)
    for (const part of ['1건 선택', '본인 이체', '저장 여부 확인', '끝나야 다른 거래를 선택할 수 있어요']) expect(shown).toContain(part)
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>적용/)
    expect(shown).not.toContain('다시 시도')
    expect(text(bar([withdrawal('b')], { ...save, status: 'failed', error: 'conflict' }))).toContain('다시 시도')
  })

  it('실패한 뒤 값을 다시 고르는 동안은 같은 거래를 고른 채 이전 값과 실패 안내를 지운다', () => {
    const save: EntrySave = { ids: ['b'], change: { field: 'category', value: 'cafe' }, status: 'editing', error: null }
    const shown = text(bar([withdrawal('b')], save))
    expect(shown).toContain('1건 선택')
    for (const part of ['식비 · 카페', '저장하지 못했어요', '되돌리기']) expect(shown).not.toContain(part)
  })

  it('다른 달에 다녀와 다시 그려도 새로 고른 항목과 값을 보이고 바로 적용할 수 있다', () => {
    const editing = (change: EntrySave['change']): EntrySave => ({ ids: ['b'], change, status: 'editing', error: null })
    const category = bar([withdrawal('b')], editing({ field: 'category', value: 'food' }), false, false, { field: 'category', change: { field: 'category', value: 'cafe' } })
    expect(text(category)).toContain('식비 · 카페')
    expect(category).not.toMatch(/<button[^>]*disabled=""[^>]*>적용/)
    const kind = bar([withdrawal('b')], editing({ field: 'kind', value: 'purchase' }), false, false, { field: 'kind', change: { field: 'kind', value: 'own_transfer' } })
    expect(text(kind)).toContain('본인 이체')
    expect(kind).toMatch(/aria-pressed="true"[^>]*>소비 유형/)
  })

  const drafted = (value: string, remember?: true): BulkDraft => ({ field: 'category', change: { field: 'category', value }, remember })

  it('기억은 기본으로 꺼져 있고, 켜면 고유한 거래처와 값을 적용 전에 보인다', () => {
    const rows = [entry('a'), entry('b'), entry('c', { merchant: '가상 책방' })]
    const off = bar(rows, undefined, false, false, drafted('cafe'))
    expect(off).not.toContain('checked=""')
    expect(text(off)).not.toContain('기억할 거래처')
    const html = bar(rows, undefined, false, false, drafted('cafe', true))
    expect(html).toContain('checked=""')
    for (const part of ['기억할 거래처 2곳', '가상 카페', '가상 책방', '→ 식비 · 카페']) expect(text(html)).toContain(part)
    expect(html).not.toMatch(/<button[^>]*disabled=""[^>]*>적용/)
  })

  it('기억할 수 없는 거래가 섞이면 이유를 알리고, 기억을 끄면 그대로 적용할 수 있다', () => {
    const rows = [entry('a'), withdrawal('b')]
    const html = bar(rows, undefined, false, false, drafted('cafe', true))
    for (const part of ['1건', '기억을 끄면']) expect(text(html)).toContain(part)
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>적용/)
    expect(bar(rows, undefined, false, false, drafted('cafe'))).not.toMatch(/<button[^>]*disabled=""[^>]*>적용/)
  })

  it.each(['checking', 'failed', 'pending'] as const)('최신 기억을 확인하지 못한 동안(%s)에는 기억하며 적용할 수 없고, 기억을 끄면 값만 적용할 수 있다', (memory) => {
    const rows = [entry('a'), entry('b')]
    const on = bar(rows, undefined, false, false, drafted('cafe', true), memory)
    expect(on).toMatch(/<button[^>]*disabled=""[^>]*>적용/)
    expect(text(on)).toContain('기억을 끄면')
    // 켠 기억은 끌 수 있어야 한다.
    expect(on).not.toMatch(/<input type="checkbox"[^>]*disabled=""/)
    const off = bar(rows, undefined, false, false, drafted('cafe'), memory)
    expect(off).toMatch(/<input type="checkbox"[^>]*disabled=""/)
    expect(text(off)).toContain('지금은 기억할 수 없어요')
    expect(off).not.toMatch(/<button[^>]*disabled=""[^>]*>적용/)
    const failed: EntrySave = { ids: ['a', 'b'], change: { field: 'category', value: 'cafe', remember: true }, status: 'failed', error: 'conflict' }
    expect(bar(rows, failed, false, false, null, memory)).not.toMatch(RETRY)
    expect(bar(rows, failed)).toMatch(RETRY)
  })

  it('홈에서는 적용을 보조 버튼으로 둔다', () => {
    expect(bar([entry('a')], undefined, false, true)).not.toContain('lf-btn--primary')
  })
})

it('지금 기억의 수와 관리 버튼을 보인다', () => {
  expect(text(view([entry('a')]))).toContain('기억 관리 0')
})
