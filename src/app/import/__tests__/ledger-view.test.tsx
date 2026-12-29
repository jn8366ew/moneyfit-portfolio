import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type { LedgerComparison } from '../../../domain/import-comparison'
import { CompareError, FileComparison, InstrumentField, JobComparison } from '../ledger-view'

const text = (node: React.ReactNode) => renderToStaticMarkup(node).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ')
const CARD = { instrument_id: 'c1', institution: 'hyundai_card' as const, alias: '현대카드' }
const field = (instruments: (typeof CARD)[], extra = {}) => (
  <InstrumentField institution="hyundai_card" instruments={instruments} busy={false} error={null} onRegister={() => {}} {...extra} />
)

const RESULT: LedgerComparison = {
  generation: 1,
  comparison: 'a'.repeat(64),
  files: [],
  links: [],
  counts: { new: 3, existing: 2, error: 1 },
  changed: 0,
  spendingDeltaKrw: '13500',
  outflowDeltaKrw: '30000',
  unresolved: { count: 1, amountKrw: '30000' },
  restore: { required: false, rowCount: 0, groups: [] },
}

it('쿼리 취소로 비교가 멈추면 지연 가능성을 안내하고 시간 초과로 단정하지 않는다', () => {
  const message = text(<CompareError error="query_canceled" />)
  expect(message).toMatch(/취소/)
  expect(message).toMatch(/오래|지연/)
  expect(message).not.toMatch(/연결|시간 초과|57014/)
})

describe('금융수단 연결', () => {
  it('하나면 고르게 하지 않고 연결한 수단을 보여 준다', () => {
    const html = renderToStaticMarkup(field([CARD]))
    expect(html).toContain('현대카드')
    expect(html).not.toMatch(/<select|<button|<input/)
  })

  it('없으면 등록 버튼을 주고 번호를 묻지 않는다', () => {
    const html = renderToStaticMarkup(field([]))
    expect(html).toMatch(/<button[^>]*>[^<]*현대카드 등록/)
    expect(html).not.toContain('<input')
    expect(text(field([]))).toContain('카드번호')
  })

  it('등록 중에는 버튼을 막고 실패하면 이유를 남긴다', () => {
    expect(renderToStaticMarkup(field([], { busy: true }))).toMatch(/<button[^>]*disabled/)
    expect(text(field([], { error: 'unavailable' }))).toContain('등록하지 못했어요')
  })

  it('여러 개면 고르지 않고 연결하지 않았다고 알린다', () => {
    expect(text(field([CARD, { ...CARD, instrument_id: 'c2' }]))).toContain('여러 개')
  })
})

describe('대조 결과', () => {
  it('신규·기존·오류 건수와 소비·출금 증감, 용도 확인 전 금액을 따로 보여 준다', () => {
    const t = text(<JobComparison result={RESULT} excluded={1} rows={() => null} />)
    for (const part of ['신규 3건', '기존 2건', '오류 1건', '+13,500원', '+30,000원', '용도 확인 전 1건', '비교에서 뺀 파일 1개', '저장하지 않았어요']) {
      expect(t).toContain(part)
    }
  })

  it('저장 결과를 모르는 동안에는 저장하지 않았다고 쓰지 않는다', () => {
    expect(text(<JobComparison result={RESULT} excluded={0} rows={() => null} unsaved={false} />)).not.toContain('저장하지 않았어요')
  })

  it('모르는 소비와 해당 없는 출금을 0원으로 쓰지 않는다', () => {
    const t = text(<JobComparison result={{ ...RESULT, spendingDeltaKrw: null, outflowDeltaKrw: null, unresolved: null }} excluded={0} rows={() => null} />)
    expect(t).not.toMatch(/[^\d,]0원/)
    expect(t).toContain('확인 전')
    expect(t).toContain('해당 없음')
  })

  it('확인된 0원과 감소는 그대로 보여 준다', () => {
    const t = text(<JobComparison result={{ ...RESULT, spendingDeltaKrw: '0', outflowDeltaKrw: '-500' }} excluded={0} rows={() => null} />)
    expect(t).toMatch(/[^\d,]0원/)
    expect(t).toContain('-500원')
  })

  it('복구 확인이 필요하면 대상 거래와 수정이 돌아오지 않는다는 사실을, 변경이 있으면 건수를 알린다', () => {
    const t = text(
      <JobComparison
        result={{
          ...RESULT,
          changed: 2,
          restore: { required: true, rowCount: 1, groups: [{ batchId: 'b1', rowNos: [7], cause: 'approval_conflict' }] },
        }}
        excluded={0}
        rows={(batchId, rowNo) => (batchId === 'b1' && rowNo === 7 ? { day: '2026-03-02', merchant: '가상서점', amountKrw: '9000' } : null)}
      />,
    )
    for (const part of ['금액이나 날짜가 바뀌는 기존 거래 2건', '전에 취소한 거래', '1건', '가상서점', '9,000원', '돌아오지 않아요']) expect(t).toContain(part)
  })

  it('복구할 수 없는 거래가 있을 때만 대상 옆에서 확인을 받는다', () => {
    const view = (required: boolean) =>
      renderToStaticMarkup(
        <JobComparison
          result={{ ...RESULT, restore: { required, rowCount: 1, groups: [{ batchId: 'b1', rowNos: [7], cause: 'approval_conflict' }] } }}
          excluded={0}
          rows={() => null}
          confirm={{ checked: false, disabled: false, onChange: () => {} }}
        />,
      )
    expect(view(true)).toMatch(/<label[^>]*><input[^>]*type="checkbox"[^>]*>[^<]*새 거래로 저장/)
    for (const part of ['유형', '카테고리', '메모']) expect(view(true)).toContain(part)
    expect(view(false)).not.toContain('type="checkbox"')
  })

  describe('복구되지 않는 거래의 대상 파일', () => {
    const rowNos = (count: number, from = 1) => Array.from({ length: count }, (_, i) => from + i)
    const view = (rowCount: number, groups: LedgerComparison['restore']['groups']) =>
      text(
        <JobComparison
          result={{ ...RESULT, restore: { required: true, rowCount, groups } }}
          excluded={0}
          rows={() => null}
          fileName={(batchId) => ({ b1: 'card.csv', b2: 'bank.csv' })[batchId] ?? null}
        />,
      )

    it('거래 예시가 상한을 넘어도 파일과 건수는 빠뜨리지 않는다', () => {
      const t = view(21, [
        { batchId: 'b1', rowNos: rowNos(20), cause: 'repeated_rows' },
        { batchId: 'b2', rowNos: [1], cause: 'approval_conflict' },
      ])
      for (const part of ['21건 있어요', 'card.csv 20건', 'bank.csv 1건', '외 1건']) expect(t).toContain(part)
    })

    it('같은 파일의 여러 묶음은 하나로 더한다', () => {
      const t = view(6, [
        { batchId: 'b1', rowNos: rowNos(2), cause: 'repeated_rows' },
        { batchId: 'b2', rowNos: [1], cause: 'approval_conflict' },
        { batchId: 'b1', rowNos: rowNos(3, 5), cause: 'multiple_candidates' },
      ])
      expect(t).toContain('6건 있어요')
      expect(t).toContain('card.csv 5건')
      expect(t).toContain('bank.csv 1건')
      expect(t.match(/card\.csv/g)).toHaveLength(1)
    })

    it('파일 이름을 모르면 건수를 숨기지 않고 모른다고 쓴다', () => {
      expect(view(2, [{ batchId: 'b9', rowNos: [1, 2], cause: 'repeated_rows' }])).toContain('이름을 알 수 없는 파일 2건')
    })
  })

  it('파일 카드는 원본 합계와 새로 반영할 금액을 구분한다', () => {
    const rows = [
      { rowNo: 1, amountKrw: '4500' },
      { rowNo: 2, amountKrw: '9000' },
    ]
    const judged = {
      batchId: 'b1',
      error: null,
      errorRows: 0,
      rows: [
        { rowNo: 1, outcome: 'existing' as const, reason: 'occurrence' },
        { rowNo: 2, outcome: 'new' as const, reason: 'reused' },
      ],
    }
    const t = text(<FileComparison file={judged} rows={rows} bank={false} />)
    for (const part of ['신규 1건', '기존 1건', '오류 0건', '파일 원본 합계 13,500원', '새로 반영할 금액 9,000원', '이미 있는 금액 4,500원', '되찾아요']) {
      expect(t).toContain(part)
    }
  })

  it('판정하지 못한 파일은 금액 없이 이유만 보여 준다', () => {
    const t = text(<FileComparison file={{ batchId: 'b1', error: 'occurrence_conflict', errorRows: 2, rows: [] }} rows={[]} bank={false} />)
    expect(t).toContain('오류 2건')
    expect(t).not.toContain('원본 합계')
    expect(t).not.toContain('occurrence_conflict')
  })

  it.each(['signed_out', 'not_approved', 'too_large', 'invalid', 'changed', 'query_canceled', 'unavailable'] as const)('실패(%s)는 코드 대신 다음 행동을 안내한다', (error) => {
    const t = text(<CompareError error={error} />)
    expect(t).not.toContain(error)
    expect(t).toMatch(/주세요/)
  })
})
