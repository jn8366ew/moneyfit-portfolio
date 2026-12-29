import { readFileSync } from 'node:fs'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { decodeFinancialFile } from '../../../domain/financial-files/decode'
import { HYUNDAI_CARD_HEADER } from '../../../domain/financial-files/hyundai-card'
import { readFinancialFile, unreadableFile } from '../../../domain/financial-files/read'
import { StatementView } from '../statement-view'

const load = (name: string) =>
  readFinancialFile(new Uint8Array(readFileSync(new URL(`../../../../tests/fixtures/financial-files/${name}`, import.meta.url))))

const render = (name: string, period = { start: '', end: '' }) =>
  renderToStaticMarkup(<StatementView id="f1" fileName={name} result={load(name)} period={period} />)

const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ')

/** 가상 fixture를 글자로 바꿔 한 곳을 고친 뒤 UTF-8 바이트로 다시 읽는다. */
function edited(name: string, from: string, to: string) {
  const bytes = new Uint8Array(readFileSync(new URL(`../../../../tests/fixtures/financial-files/${name}`, import.meta.url)))
  const source = decodeFinancialFile(bytes).text
  if (!source.includes(from)) throw new Error(`fixture에 ${from}이 없다`)
  return readFinancialFile(new TextEncoder().encode(source.replace(from, to)))
}

const renderResult = (result: ReturnType<typeof readFinancialFile>, period = { start: '', end: '' }) =>
  text(renderToStaticMarkup(<StatementView id="f1" fileName="가상.csv" result={result} period={period} />))

describe('현대카드 미리보기', () => {
  it('파일명, 거래 건수, 총 이용 금액, 일시불·할부 구분을 보여 준다', () => {
    const t = text(render('hyundai-card-a.csv'))
    expect(t).toContain('hyundai-card-a.csv')
    expect(t).toContain('현대카드 국내 이용내역')
    expect(t).toContain('거래 10건')
    expect(t).toContain('1,773,100원')
    expect(t).toContain('일시불 9건')
    expect(t).toContain('1,413,100원')
    expect(t).toContain('할부 1건')
    expect(t).toContain('360,000원')
  })

  it('중복 판정 전의 파일 원본 합계임을 밝힌다', () => {
    expect(text(render('hyundai-card-a.csv'))).toContain('파일 원본 합계')
  })

  it('조회 기간 입력란이 있고 입력 전에는 기간 입력이 필요하다고 알린다', () => {
    const html = render('hyundai-card-a.csv')
    expect(html).toContain('type="date"')
    expect(text(html)).toContain('조회 기간 입력 필요')
  })

  it('여러 달에 걸친 파일은 첫 거래일과 마지막 거래일을 나눠 표시하고 기간을 제안하지 않는다', () => {
    const t = text(render('hyundai-card-a.csv'))
    expect(t).toContain('첫 거래일 2026.02.21')
    expect(t).toContain('마지막 거래일 2026.03.16')
    expect(t).not.toContain('조회 기간으로 적용')
  })

  it('월별 파일은 조회 기간을 선택할 수 있고 사용자가 적용하기 전까지는 두 칸을 비워 둔다', () => {
    const month = readFinancialFile(new TextEncoder().encode([
      HYUNDAI_CARD_HEADER.join(','),
      '2024-02-27,11:30,본인,가상카드,가상카페,1500,일시불,-,00000002,-,전표접수',
      '2024-02-03,10:30,본인,가상카드,가상카페,2500,일시불,-,00000001,-,전표접수',
      '총합계,,,,,4000,,,,,',
    ].join('\n')))
    if (!month.ok || month.statement.institution !== 'hyundai_card') throw new Error('fixture')
    const t = renderResult(month)
    expect(t).toContain('첫 거래일 2024.02.03')
    expect(t).toContain('마지막 거래일 2024.02.27')
    expect(t).toContain('2024.02.01 ~ 2024.02.29')
    expect(t).toContain('조회 기간으로 적용')
    expect(t).toContain('조회 기간 입력 필요')
    expect(renderResult(month, { start: '2024-02-01', end: '2024-02-29' })).toContain('검산 완료')
    expect(renderResult(month, { start: '2024-02-02', end: '' })).not.toContain('조회 기간으로 적용')
    expect(renderResult({ ...month, statement: { ...month.statement, checksumState: 'skipped' } })).not.toContain('조회 기간으로 적용')
  })

  it('기간을 입력하면 검산 완료이고 하단 세 합계의 일치를 보여 준다', () => {
    const t = text(render('hyundai-card-a.csv', { start: '2026-02-20', end: '2026-03-16' }))
    expect(t).toContain('검산 완료')
    expect(t).toContain('국내 일시불 소계')
    expect(t).toContain('할부 소계')
    expect(t).toContain('총 합계 소계')
    expect(t.match(/일치/g)?.length).toBeGreaterThanOrEqual(3)
  })

  it('기간 밖 거래가 있으면 줄 번호와 함께 오류를 알린다', () => {
    const t = text(render('hyundai-card-a.csv', { start: '2026-03-01', end: '2026-03-31' }))
    expect(t).toContain('저장할 수 없어요')
    expect(t).toContain('번째 줄: 거래일이 조회 기간 밖이에요.')
  })

  it('거래 목록에 할부 개월과 앞자리 0인 승인번호를 보여 준다', () => {
    const t = text(render('hyundai-card-a.csv'))
    expect(t).toContain('할부 3개월')
    expect(t).toContain('00000731')
    expect(t).toContain('02.21 (토)')
  })
})

describe('하나은행 미리보기', () => {
  it('파일의 조회 기간, 전체 거래, 출금 건수·합계, 제외한 입금 건수를 보여 준다', () => {
    const t = text(render('hana-bank-a.csv'))
    expect(t).toContain('하나은행 거래내역')
    expect(t).toContain('2026.02.01 ~ 2026.03.20')
    expect(t).toContain('전체 거래 16건')
    expect(t).toContain('출금 13건')
    expect(t).toContain('2,081,500원')
    expect(t).toContain('제외한 입금 3건')
    expect(t).toContain('검산 완료')
  })

  it('적요가 빈 출금은 거래처를 지어내지 않고 빈 값임을 표시한다', () => {
    const t = text(render('hana-bank-a.csv'))
    expect(t).toContain('적요 없음')
  })

  it('입금 거래와 잔액은 목록에 나오지 않는다', () => {
    const html = render('hana-bank-a.csv')
    expect(text(html)).not.toContain('가상회사 급여')
    const headers = [...html.matchAll(/<th[^>]*>([^<]*)<\/th>/g)].map((m) => m[1])
    expect(headers).toEqual(['거래일', '시각', '구분', '적요', '출금액'])
    // 파일의 잔액 값(예: 마지막 거래 뒤 잔액)이 화면에 나오지 않는다.
    expect(text(html)).not.toContain('6,530,500')
    expect(html).not.toContain('6530500')
  })
})

describe('검산 상태에 따른 합계 표시(m1)', () => {
  it('거래 한 줄을 읽지 못하면 파일 원본 합계라고 하지 않고 임시 합계로 밝힌다', () => {
    const t = renderResult(edited('hyundai-card-a.csv', ',21:03,', ',25:03,'), { start: '2026-02-20', end: '2026-03-16' })
    expect(t).not.toContain('파일 원본 합계')
    expect(t).toContain('정상적으로 읽은 거래만 집계한 임시 합계')
    expect(t).toContain('거래 9건')
    expect(t).toContain('월별(임시 합계)')
    expect(t).toContain('줄 오류가 있어 합계를 대조하지 않았어요')
    expect(t).toContain('저장할 수 없어요')
  })

  it('하나은행도 줄 오류가 있으면 임시 합계로 밝힌다', () => {
    const t = renderResult(edited('hana-bank-a.csv', '2026-03-19 21:05:10', '2026-03-19 21:05:10 PM'))
    expect(t).not.toContain('파일 원본 합계')
    expect(t).toContain('정상적으로 읽은 거래만 집계한 임시 합계')
    expect(t).toContain('출금 12건')
  })

  it('하단 합계와 다르면 불일치를 밝히고 원본 합계라고 하지 않는다', () => {
    const t = renderResult(edited('hyundai-card-a.csv', '"1,773,100"', '"1,773,200"'), { start: '2026-02-20', end: '2026-03-16' })
    expect(t).not.toContain('파일 원본 합계')
    expect(t).toContain('파일 하단 합계와 맞지 않는 읽은 거래 합계')
    expect(t).toContain('불일치')
  })

  it('총합계 행이 없으면 대조하지 못했다고 알린다', () => {
    const result = edited('hyundai-card-a.csv', '-,,,,총 합계 소계 10건,"1,773,100",,,,,,\r\n', '')
    const t = renderResult(result, { start: '2026-02-20', end: '2026-03-16' })
    expect(t).not.toContain('파일 원본 합계')
    expect(t).toContain('파일 하단 합계로 대조하지 못한')
    expect(t).toContain('총합계 행을 찾지 못했어요')
  })

  it('합계가 일치하고 조회 기간만 남았으면 검산 일치와 기간 입력 대기를 함께 보여 준다', () => {
    const t = text(render('hyundai-card-a.csv'))
    expect(t).toContain('조회 기간 입력 필요')
    expect(t).toContain('하단 합계는 모두 일치해요. 조회 기간을 입력하면 검산이 끝나요.')
    expect(t).toContain('파일 원본 합계')
  })
})

describe('읽지 못한 파일', () => {
  it('브라우저가 파일을 읽지 못하면 같은 파일을 다시 선택하라고 안내한다', () => {
    const html = renderToStaticMarkup(<StatementView id="f3" fileName="가상.csv" result={unreadableFile()} period={{ start: '', end: '' }} />)
    expect(text(html)).toContain('파일을 읽지 못했어요')
    expect(text(html)).toContain('같은 파일을 다시 선택')
    expect(html).not.toContain('<table')
  })

  it('이유와 다음 행동을 알리고 거래 목록을 보여 주지 않는다', () => {
    const html = renderToStaticMarkup(
      <StatementView id="f2" fileName="memo.csv" result={readFinancialFile(new TextEncoder().encode('a,b\n1,2'))} period={{ start: '', end: '' }} />,
    )
    expect(text(html)).toContain('지원하는 양식이 아니에요')
    expect(html).not.toContain('<table')
  })
})

describe('원장 대조 표시', () => {
  const card = load('hyundai-card-a.csv')
  const view = (outcomes?: ReadonlyMap<number, 'new' | 'existing'>) =>
    renderToStaticMarkup(
      <StatementView
        id="f1"
        fileName="가상.csv"
        result={card}
        period={{ start: '2026-02-21', end: '2026-03-16' }}
        outcomes={outcomes}
        instrument={<b>연결한 카드</b>}
      />,
    )

  it('대조한 뒤에만 거래 목록에 신규·기존을 표시한다', () => {
    expect(view()).not.toMatch(/<th[^>]*>판정/)
    const outcomes = new Map(Array.from({ length: 10 }, (_, i) => [i + 1, i < 4 ? ('existing' as const) : ('new' as const)]))
    const html = view(outcomes)
    expect(html).toMatch(/<th[^>]*>판정/)
    expect(html.match(/>신규</g)).toHaveLength(6)
    expect(html.match(/>기존</g)).toHaveLength(4)
    // 대조한 뒤에도 원본 합계에는 이미 가져온 거래가 들어 있다고 밝힌다.
    expect(text(html)).not.toContain('중복 판정 전')
    expect(text(html)).toContain('이미 가져온 거래도 포함')
  })

  it('저장할 파일은 체크로 고르고, 저장할 수 없는 파일은 고르지 못한다', () => {
    const select = (selection: { checked: boolean; disabled: boolean }) =>
      renderToStaticMarkup(
        <StatementView id="f1" fileName="a.csv" result={load('hyundai-card-a.csv')} period={{ start: '', end: '' }} selection={{ ...selection, onChange: () => {} }} />,
      ).match(/<input[^>]*type="checkbox"[^>]*>/)?.[0]
    expect(select({ checked: true, disabled: false })).toMatch(/checked/)
    expect(select({ checked: true, disabled: false })).not.toMatch(/disabled/)
    expect(select({ checked: false, disabled: true })).toMatch(/disabled/)
    expect(view()).not.toContain('type="checkbox"')
  })

  it('파일 정보 옆에 연결한 금융수단을 둔다', () => {
    expect(text(view())).toContain('연결한 카드')
  })
})
