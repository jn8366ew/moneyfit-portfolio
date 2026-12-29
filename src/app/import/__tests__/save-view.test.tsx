import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { type LedgerComparison, type RowLink, summarizeComparison } from '../../../domain/import-comparison'
import type { RowChange } from '../../../domain/import-review'
import { type SavedImport, reflectedAmounts } from '../../../domain/import-result'
import { ReviewNotice, SaveAction, SaveNotice, SaveResultView } from '../save-view'

const text = (node: React.ReactNode) => renderToStaticMarkup(node).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ')
const link = (batchId: string, rowNo: number, day: string, amountKrw: string, bank = false, isNew = true): RowLink => {
  const after = { day, amountKrw, kind: bank ? 'unresolved' : 'purchase', outflowKrw: bank ? amountKrw : null }
  return { batchId, rowNo, target: isNew ? null : 'e', candidates: [], before: isNew ? null : after, after }
}
const judged = (batchId: string, outcomes: ('new' | 'existing')[]) => ({
  batchId,
  error: null,
  errorRows: 0,
  rows: outcomes.map((outcome, i) => ({ rowNo: i + 1, outcome, reason: null })),
})

const COMPARISON: LedgerComparison = {
  generation: 1,
  comparison: 'a'.repeat(64),
  files: [judged('c', ['new', 'existing']), judged('b', ['new'])],
  links: [link('c', 1, '2026-03-02', '9000'), link('c', 2, '2026-03-03', '4500', false, false), link('b', 1, '2026-03-04', '30000', true)],
  counts: { new: 2, existing: 1, error: 0 },
  changed: 0,
  spendingDeltaKrw: '9000',
  outflowDeltaKrw: '30000',
  unresolved: { count: 1, amountKrw: '30000' },
  restore: { required: false, rowCount: 0, groups: [] },
}
const SAVED: SavedImport = {
  status: 'saved',
  newEntries: 2,
  reusedEntries: 0,
  existingRows: 1,
  spendingDeltaKrw: '9000',
  outflowDeltaKrw: '30000',
  periods: [{ month: '2026-03', spendingBeforeKrw: '4500', spendingAfterKrw: '13500' }],
  jobStatus: null,
}
const INSTITUTIONS = { c: 'hyundai_card', b: 'hana_bank' } as const
const result = (saved: Partial<SavedImport> = {}, comparison: Partial<LedgerComparison> = {}) => (
  <SaveResultView saved={{ ...SAVED, ...saved }} comparison={{ ...COMPARISON, ...comparison }} institutions={INSTITUTIONS} onRestart={() => {}} />
)

describe('저장 결과', () => {
  it('반영 건수, 저장 전후 소비, 변경 이유를 보여 주고 소비와 출금을 나눈다', () => {
    const t = text(result())
    for (const part of ['새로 반영한 거래 2건', '이미 있던 거래 1건', '2026년 3월', '4,500원 → 13,500원', '현대카드 구매 1건 9,000원', '하나은행 계좌 출금 1건 30,000원', '+9,000원', '+30,000원', '파일을 더해']) {
      expect(t).toContain(part)
    }
  })

  it('소비 추세처럼 쓰지 않고 이력과 홈으로 가는 길을 준다', () => {
    const html = renderToStaticMarkup(result())
    expect(text(result())).not.toMatch(/전월|지난달|대비|늘었어요/)
    expect(html).not.toMatch(/trend|lf-delta|lf-btn--primary/)
    expect(html).toContain('href="/history"')
    expect(html).toContain('href="/home"')
  })

  it('새로 반영한 거래가 있으면 ‘확인 필요’ 목록으로 이어 주고, 건너뛰어도 된다고 알린다', () => {
    const html = renderToStaticMarkup(result())
    expect(html).toMatch(/<a[^>]*href="\/entries\?filter=review"[^>]*>검토하기<\/a>/)
    expect(text(result())).toContain('나중에 홈에서')
    expect(renderToStaticMarkup(result({ newEntries: 0 }))).not.toContain('검토하기')
    expect(renderToStaticMarkup(result({ jobStatus: 'cancelled' }))).not.toContain('검토하기')
  })

  it('이전 자료가 없거나 용도를 모르는 달은 0원으로 쓰지 않는다', () => {
    const bankOnly = result(
      { newEntries: 1, existingRows: 0, spendingDeltaKrw: '0', periods: [{ month: '2026-03', spendingBeforeKrw: null, spendingAfterKrw: '0' }] },
      { files: [judged('b', ['new'])], links: [link('b', 1, '2026-03-04', '30000', true)], spendingDeltaKrw: null },
    )
    expect(text(bankOnly)).not.toMatch(/[^\d,]0원/)
    expect(text(bankOnly)).toContain('자료 없음 → 확인 전')
    const cardOnly = result({ outflowDeltaKrw: '0' }, { files: [judged('c', ['new'])], links: [link('c', 1, '2026-03-02', '9000')], outflowDeltaKrw: null })
    expect(text(cardOnly)).toContain('해당 없음')
    expect(text(cardOnly)).not.toMatch(/[^\d,]0원/)
  })

  it('자료가 있는데 지출이 없는 달은 0원이다', () => {
    const t = text(result({ periods: [{ month: '2026-02', spendingBeforeKrw: '0', spendingAfterKrw: '0' }] }))
    expect(t).toMatch(/2026년 2월 0원 → 0원/)
  })

  it('모두 이미 있던 거래면 새로 반영한 것처럼 쓰지 않는다', () => {
    const t = text(result({ newEntries: 0, reusedEntries: 0, existingRows: 3, spendingDeltaKrw: '0', outflowDeltaKrw: '0' }, { files: [judged('c', ['existing'])] }))
    expect(t).toContain('새로 반영한 거래가 없어요')
    expect(t).not.toContain('현대카드 구매')
  })

  it('같은 은행 파일을 다시 저장하면 이력과 똑같이 소비 증감이 0원이고, 새 출금만 있으면 둘 다 확인 전이다', () => {
    const BATCH = '00000000-0000-4000-8000-00000000b002'
    const amounts = (isNew: boolean) => {
      const outflow = { day: '2026-03-04', amountKrw: '30000', status: 'confirmed', kind: 'unresolved', outflowKrw: '30000' }
      const entryRef = isNew ? `${BATCH}/1` : '00000000-0000-4000-8000-00000000d001'
      const comparison = summarizeComparison({
        generation: 1,
        batches: [{ batchId: BATCH, status: 'ok', reason: null, rows: [{ rowNo: 1, outcome: isNew ? 'new' : 'existing', entryRef, reason: null }] }],
        entries: [{ entryRef, before: isNew ? null : outflow, after: outflow, changed: false }],
        totals: { before: { spendingKrw: '0', outflowKrw: isNew ? '0' : '30000' }, after: { spendingKrw: '0', outflowKrw: '30000' } },
        restore: { required: false, rowCount: 0, groups: [] },
        comparison: 'a'.repeat(64),
      })
      const saved = { ...SAVED, newEntries: isNew ? 1 : 0, existingRows: isNew ? 0 : 1, spendingDeltaKrw: '0', outflowDeltaKrw: isNew ? '30000' : '0', periods: [] }
      const shown = text(<SaveResultView saved={saved} comparison={comparison} institutions={{ [BATCH]: 'hana_bank' }} onRestart={() => {}} />)
      const history = reflectedAmounts({
        files: [{ institution: 'hana_bank', rowCount: 1, newCount: isNew ? 1 : 0 }],
        added: saved.newEntries,
        changed: 0,
        unresolved: isNew ? 1 : 0,
        spendingDeltaKrw: '0',
        outflowDeltaKrw: saved.outflowDeltaKrw,
      })
      return { shown: /확인된 소비에 반영한 금액 (\S+( 전)?)/.exec(shown)?.[1], history: history.spendingKrw }
    }
    expect(amounts(false)).toEqual({ shown: '0원', history: '0' })
    expect(amounts(true)).toEqual({ shown: '확인 전', history: null })
  })

  it('이미 저장한 작업은 처음 저장한 결과라고 알리고 취소된 파일이 있으면 되살리지 않았음을 알린다', () => {
    expect(text(result({ status: 'already_saved' }))).toContain('이미 저장한 작업')
    expect(text(result({ status: 'already_saved', jobStatus: 'partially_cancelled' }))).toMatch(/취소한 파일[^.]*그대로 취소/)
  })
})

describe('재확인', () => {
  const row = () => ({ day: '2026-03-02', merchant: '가상서점', amountKrw: '9000' })
  const side = (outcome: 'new' | 'existing', spendingKrw: string) => ({ outcome, reason: null, kind: 'purchase', spendingKrw, outflowKrw: null })
  const change = (causes: RowChange['causes'], rowNo = 1): RowChange => ({ batchId: 'c', rowNo, causes, before: side('new', '9000'), after: side('existing', '0') })

  it('바뀐 거래를 확인한 값과 지금 값으로 나란히 보여 주고 저장하지 않았음을 알린다', () => {
    const t = text(<ReviewNotice review={{ reason: 'changed', changes: [change(['outcome'])] }} rows={row} />)
    for (const part of ['저장하지 않았어요', '1건', '가상서점', '신규 · 소비 +9,000원', '기존 · 더해지지 않음']) expect(t).toContain(part)
  })

  it('금액이 같아도 연결 대상이 바뀌었으면 그 이유를 쓴다', () => {
    const same = { ...change(['target']), before: side('existing', '0') }
    expect(text(<ReviewNotice review={{ reason: 'changed', changes: [same] }} rows={row} />)).toContain('연결할 거래가 바뀌었어요')
  })

  const outflow = (kind: string, spendingKrw = '0', outcome: 'new' | 'existing' = 'new', outflowKrw = '30000') => ({ outcome, reason: null, kind, spendingKrw, outflowKrw })
  const review = (before: RowChange['before'], after: RowChange['after'], causes: RowChange['causes'] = ['value']) => {
    const html = renderToStaticMarkup(<ReviewNotice review={{ reason: 'changed', changes: [{ batchId: 'b', rowNo: 1, causes, before, after }] }} rows={row} />)
    return [...html.matchAll(/<td class="lf-num">(.*?)<\/td>/g)].slice(1).map((cell) => cell[1])
  }

  it('금액이 같아도 유형이 달라지면 변경 전후의 유형을 함께 쓴다', () => {
    expect(review(outflow('own_transfer'), outflow('card_payment'))).toEqual(['신규 · 유형 본인 이체 · 출금 +30,000원', '신규 · 유형 카드대금 · 출금 +30,000원'])
    expect(review(outflow('unresolved'), outflow('purchase', '30000'))).toEqual(['신규 · 유형 용도 미확인 · 출금 +30,000원', '신규 · 유형 소비 · 소비 +30,000원 · 출금 +30,000원'])
    expect(review(outflow('unresolved', '0', 'existing', '0'), outflow('own_transfer', '0', 'existing', '0'))).toEqual(['기존 · 유형 용도 미확인 · 더해지지 않음', '기존 · 유형 본인 이체 · 더해지지 않음'])
  })

  it('유형이 그대로이거나 한쪽 판정이 없으면 유형을 덧붙이지 않는다', () => {
    expect(review(outflow('own_transfer'), outflow('own_transfer', '0', 'existing', '0'), ['outcome'])).toEqual(['신규 · 출금 +30,000원', '기존 · 더해지지 않음'])
    expect(review(null, outflow('own_transfer'), ['outcome'])).toEqual(['판정 없음', '신규 · 출금 +30,000원'])
  })

  it('달라진 행을 찾지 못해도 저장된 것처럼 쓰지 않고, 많으면 일부만 보여 준다', () => {
    expect(text(<ReviewNotice review={{ reason: 'changed', changes: [] }} rows={row} />)).toContain('저장하지 않았어요')
    const many = Array.from({ length: 25 }, (_, i) => change(['outcome'], i + 1))
    expect(text(<ReviewNotice review={{ reason: 'changed', changes: many }} rows={row} />)).toContain('외 5건')
  })

  it('복구 확인이 필요하다는 응답은 확인을 요청한다', () => {
    expect(text(<ReviewNotice review={{ reason: 'confirm' }} rows={row} />)).toMatch(/저장하지 않았어요[\s\S]*확인/)
  })
})

describe('저장 버튼', () => {
  const action = (props: Partial<Parameters<typeof SaveAction>[0]>) =>
    renderToStaticMarkup(<SaveAction files={2} blocker={null} save={null} onSave={() => {}} {...props} />)

  it('저장할 정상 파일 수를 쓰고, 막혔거나 처리 중이거나 결과를 모르면 누를 수 없다', () => {
    expect(action({})).toMatch(/<button[^>]*>정상 파일 2개 저장</)
    expect(action({})).not.toContain('disabled')
    expect(action({ blocker: 'confirm_restore' })).toMatch(/<button[^>]*disabled/)
    expect(text(<SaveAction files={2} blocker="file_error" save={null} onSave={() => {}} />)).toContain('다시 비교')
    expect(action({ save: { status: 'saving', retry: false } })).toMatch(/<button[^>]*disabled[^>]*>저장하는 중/)
    expect(action({ save: { status: 'uncertain', error: null } })).toMatch(/<button[^>]*disabled/)
    expect(action({ save: { status: 'not_saved' } })).not.toContain('disabled')
  })
})

describe('저장 상태', () => {
  const notice = (save: Parameters<typeof SaveNotice>[0]['save']) => <SaveNotice save={save} onCheck={() => {}} />

  it('처리 취소와 이전 요청의 결과 불명을 구분한다', () => {
    const failed = text(notice({ status: 'failed', error: 'query_canceled' }))
    expect(failed).toMatch(/취소/)
    expect(failed).toMatch(/오래|지연/)
    expect(failed).toContain('잠시 후')
    expect(failed).not.toMatch(/연결|시간 초과|57014/)
    const unknown = text(notice({ status: 'uncertain', error: 'query_canceled' }))
    expect(unknown).toMatch(/취소/)
    expect(unknown).toContain('저장 여부 확인')
    expect(unknown).not.toMatch(/원장은 바뀌지|연결이 끊겨|다시 저장/)
  })

  it('결과를 모르면 저장됐는지 확인하는 버튼을 주고 저장 여부를 단정하지 않는다', () => {
    const t = text(notice({ status: 'uncertain', error: null }))
    expect(t).toContain('저장됐는지 확인하지 못했어요')
    expect(t).toContain('연결')
    expect(t).not.toContain('원장은 바뀌지 않았어요')
    expect(renderToStaticMarkup(notice({ status: 'uncertain', error: null }))).toMatch(/<button[^>]*>저장 여부 확인/)
    expect(renderToStaticMarkup(notice({ status: 'checking' }))).toMatch(/<button[^>]*disabled/)
    const signedOut = notice({ status: 'uncertain', error: 'signed_out' })
    expect(text(signedOut)).toContain('이력')
  })

  it('저장되지 않은 작업, 거절된 저장, 읽을 수 없는 결과를 구분한다', () => {
    expect(text(notice({ status: 'not_saved' }))).toContain('저장되지 않았어요')
    expect(text(notice({ status: 'failed', error: 'conflict' }))).toMatch(/저장하지 못했어요[\s\S]*원장은 바뀌지 않았어요/)
    const unreadable = notice({ status: 'unreadable' })
    expect(text(unreadable)).toContain('저장은 끝났지만')
    expect(text(unreadable)).not.toMatch(/\d원/)
    expect(renderToStaticMarkup(unreadable)).toContain('href="/history"')
  })
})
