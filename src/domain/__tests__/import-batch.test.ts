// CSV 한 파일의 미리보기 결과를 저장 입력으로 바꾸는 규칙. 가상 CSV를 실제 파서로 읽어 확인한다.
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { type FinancialStatement, readFinancialFile } from '../financial-files/read'
import { type ImportBatchInput, toImportBatch } from '../import-batch'
import { type ImportBatch, importBatchSchema, parseImportJob } from '../import-job'

const BATCH = '00000000-0000-4000-8000-00000000b001'
const BATCH_2 = '00000000-0000-4000-8000-00000000b002'
const CARD_ID = '00000000-0000-4000-8000-00000000c001'
const BANK_ID = '00000000-0000-4000-8000-00000000c002'
const OTHER_ID = '00000000-0000-4000-8000-00000000c003'

const CARD = { instrument_id: CARD_ID, institution: 'hyundai_card' as const }
const BANK = { instrument_id: BANK_ID, institution: 'hana_bank' as const }
const CARD_PERIOD = { start: '2026-02-21', end: '2026-03-16' }

const BATCH_KEYS = ['batchId', 'fullRange', 'instrumentId', 'parserVersion', 'rangeEnd', 'rangeStart', 'rows']
const ROW_KEYS = [
  'amountKrw',
  'approvalNo',
  'bankOutflow',
  'day',
  'kind',
  'merchant',
  'originalAmount',
  'originalCurrency',
  'rowNo',
  'status',
  'timeKey',
]

function read(bytes: Uint8Array): FinancialStatement {
  const result = readFinancialFile(bytes)
  if (!result.ok) throw new Error(`가상 파일을 읽지 못했습니다: ${result.reason}`)
  return result.statement
}

const bytesOf = (name: string) =>
  new Uint8Array(readFileSync(new URL(`../../../tests/fixtures/financial-files/${name}`, import.meta.url)))

const cardA = () => read(bytesOf('hyundai-card-a.csv'))
const bankA = () => read(bytesOf('hana-bank-a.csv'))

/** 가상 CSV의 한 곳만 바꿔 다시 읽는다. */
function edited(name: string, encoding: string, from: string, to: string): FinancialStatement {
  const text = new TextDecoder(encoding).decode(bytesOf(name))
  if (text.split(from).length !== 2) throw new Error(`바꿀 곳이 하나가 아닙니다: ${from}`)
  return read(new TextEncoder().encode(text.replace(from, () => to)))
}
const editedCard = (from: string, to: string) => edited('hyundai-card-a.csv', 'euc-kr', from, to)
const editedBank = (from: string, to: string) => edited('hana-bank-a.csv', 'utf-8', from, to)

/** 거래 한 건짜리 현대카드 파일 */
function cardOn(day: string, approvalNo = '00000001'): FinancialStatement {
  const [y, m, d] = day.split('-')
  return read(
    new TextEncoder().encode(
      [
        '승인일,승인시각,카드구분,카드종류,가맹점명,승인금액,이용구분,할부개월,승인번호,취소일,승인구분',
        `${y}년 ${m}월 ${d}일,23:59,본인,가상카드,가상서점,"1,000",일시불,0,${approvalNo},-,전표접수`,
        '-,,,,총 합계 소계 1건,"1,000",,,,,',
      ].join('\r\n'),
    ),
  )
}

/** 출금 한 건짜리 하나은행 파일 */
function bankOn(day: string, start: string, end: string): FinancialStatement {
  return read(
    new TextEncoder().encode(
      [
        `조회기간,${start} ~ ${end},,,,,`,
        '거래일시,구분,적요,출금액,입금액,잔액,거래점',
        `${day} 23:59:59,이체,가상서점,1000,0,5000,가상지점`,
        ',,합 계,1000,0,5000,',
      ].join('\r\n'),
    ),
  )
}

const convert = (statement: FinancialStatement, over: Partial<ImportBatchInput> = {}) =>
  toImportBatch({
    statement,
    batchId: BATCH,
    instruments: [CARD, BANK],
    period: statement.institution === 'hyundai_card' ? CARD_PERIOD : null,
    fullRange: true,
    ...over,
  })

function batchOf(statement: FinancialStatement, over: Partial<ImportBatchInput> = {}): ImportBatch {
  const result = convert(statement, over)
  if (!result.ok) throw new Error(`변환하지 못했습니다: ${result.reason}`)
  return result.batch
}

const failed = (reason: string) => ({ ok: false, reason })
const sum = (batch: ImportBatch) => batch.rows.reduce((total, row) => total + BigInt(row.amountKrw), 0n)

describe('정상 변환', () => {
  it('현대카드는 입력한 기간을 쓰고 건수와 금액을 보존한다', () => {
    const batch = batchOf(cardA())
    expect([batch.rows.length, sum(batch)]).toEqual([10, 1773100n])
    expect([batch.rangeStart, batch.rangeEnd]).toEqual(['2026-02-21', '2026-03-17'])
    expect([batch.batchId, batch.fullRange, batch.parserVersion]).toEqual([BATCH, true, 'csv-1'])
  })

  it('하나은행은 출금만 담고 다른 기간을 입력해도 파일의 기간을 쓴다', () => {
    const batch = batchOf(bankA())
    expect([batch.rows.length, sum(batch)]).toEqual([13, 2081500n])
    expect([batch.rangeStart, batch.rangeEnd]).toEqual(['2026-02-01', '2026-03-21'])
    expect([batch.batchId, batch.fullRange, batch.parserVersion]).toEqual([BATCH, true, 'csv-1'])
    expect(batchOf(bankA(), { period: { start: '2026-01-01', end: '2026-12-31' } })).toEqual(batch)
    expect(batchOf(bankA(), { period: { start: '2026-02-30', end: '2026-01-01' } })).toEqual(batch)
  })

  it('두 결과가 저장 계약과 한 작업의 검증을 통과한다', () => {
    const card = batchOf(cardA())
    const bank = batchOf(bankA(), { batchId: BATCH_2 })
    expect(importBatchSchema.parse(card)).toEqual(card)
    expect(importBatchSchema.parse(bank)).toEqual(bank)
    const job = parseImportJob({ jobId: '00000000-0000-4000-8000-00000000a001', batches: [card, bank] })
    expect(job?.batches.map((b) => b.error)).toEqual([null, null])
  })

  it('거래 순서와 행 번호가 파서 출력과 같다', () => {
    for (const statement of [cardA(), bankA()]) {
      const pick = (row: { rowNo: number; day: string; timeKey: string; merchant: string; amountKrw: string }) => [
        row.rowNo,
        row.day,
        row.timeKey,
        row.merchant,
        row.amountKrw,
      ]
      expect(batchOf(statement).rows.map(pick)).toEqual(statement.rows.map(pick))
    }
  })
})

describe('금융수단 연결', () => {
  it('파일과 같은 기관의 ID를 쓰고 목록 순서에 영향받지 않는다', () => {
    for (const instruments of [[CARD, BANK], [BANK, CARD]]) {
      expect(batchOf(cardA(), { instruments }).instrumentId).toBe(CARD_ID)
      expect(batchOf(bankA(), { instruments }).instrumentId).toBe(BANK_ID)
    }
  })

  it('같은 기관의 수단이 없으면 no_instrument다', () => {
    expect(convert(cardA(), { instruments: [] })).toEqual(failed('no_instrument'))
    expect(convert(bankA(), { instruments: [] })).toEqual(failed('no_instrument'))
    expect(convert(cardA(), { instruments: [BANK] })).toEqual(failed('no_instrument'))
    expect(convert(bankA(), { instruments: [CARD] })).toEqual(failed('no_instrument'))
  })

  it('같은 기관의 수단이 두 개면 하나가 사용 안 함이어도 multiple_instruments다', () => {
    for (const [statement, own] of [[cardA(), CARD], [bankA(), BANK]] as const) {
      const full = { ...own, alias: '가상 수단', in_use: true, period_start: null, period_end: null }
      const other = { ...full, instrument_id: OTHER_ID }
      expect(convert(statement, { instruments: [full, other] })).toEqual(failed('multiple_instruments'))
      const unused = { ...other, in_use: false, period_end: '2026-01-01' }
      expect(convert(statement, { instruments: [full, unused] })).toEqual(failed('multiple_instruments'))
    }
  })
})

describe('입력을 만들지 않는 경우', () => {
  it('조회 기간이 없으면 missing_range다', () => {
    expect(convert(cardA(), { period: null })).toEqual(failed('missing_range'))
    const bank = editedBank('조회기간,2026-02-01 ~ 2026-03-20', ',')
    expect(convert(bank)).toEqual(failed('missing_range'))
    // 입력한 기간으로 파일의 기간을 대신하지 않는다.
    expect(convert(bank, { period: { start: '2026-02-01', end: '2026-03-20' } })).toEqual(failed('missing_range'))
  })

  it('전체 내역이 아니면 partial_range다', () => {
    expect(convert(cardA(), { fullRange: false })).toEqual(failed('partial_range'))
    expect(convert(bankA(), { fullRange: false })).toEqual(failed('partial_range'))
  })

  it('현대카드의 기간이 뒤집혔거나 거래가 기간 밖이면 invalid다', () => {
    for (const period of [
      { start: '2026-03-16', end: '2026-02-21' },
      { start: '2026-02-22', end: '2026-03-16' },
      { start: '2026-02-21', end: '2026-03-15' },
    ]) {
      expect(convert(cardA(), { period })).toEqual(failed('invalid'))
    }
  })

  it('없는 날짜가 들어간 기간은 invalid다', () => {
    // 글자 비교로는 거래가 기간 안에 드는 자료라서 날짜 확인만이 막는다.
    expect(convert(cardOn('2026-02-20'), { period: { start: '2026-02-01', end: '2026-02-30' } })).toEqual(failed('invalid'))
    expect(convert(cardOn('2026-03-10'), { period: { start: '2026-02-30', end: '2026-03-31' } })).toEqual(failed('invalid'))
    expect(convert(bankOn('2026-02-20', '2026-02-01', '2026-02-30'))).toEqual(failed('invalid'))
  })

  it('하나은행 파일의 기간이 뒤집혔거나 거래가 기간 밖이면 invalid다', () => {
    expect(convert(bankOn('2026-02-20', '2026-02-28', '2026-02-01'))).toEqual(failed('invalid'))
    expect(convert(bankOn('2026-03-01', '2026-02-01', '2026-02-28'))).toEqual(failed('invalid'))
  })

  it('하단 합계가 거래 합계와 다르면 invalid다', () => {
    expect(convert(editedCard('"1,773,100"', '"1,773,101"'))).toEqual(failed('invalid'))
    expect(convert(editedBank('합 계,2081500', '합 계,2081501'))).toEqual(failed('invalid'))
  })

  it('읽을 수 없는 거래 줄이 있으면 invalid다', () => {
    expect(convert(editedCard('16일,9:00', '16일,99:00'))).toEqual(failed('invalid'))
    expect(convert(editedBank('21:05:10', '21:05'))).toEqual(failed('invalid'))
  })

  it('저장 계약에 맞지 않으면 예외 없이 invalid다', () => {
    expect(convert(cardA(), { batchId: 'batch-1' })).toEqual(failed('invalid'))
    expect(convert(editedCard('가상서점', ''))).toEqual(failed('invalid'))
  })
})

describe('종료일 변환', () => {
  it.each([
    ['2026-04-01', '2026-04-30', '2026-05-01'],
    ['2026-12-01', '2026-12-31', '2027-01-01'],
    ['2027-02-01', '2027-02-28', '2027-03-01'],
    ['2028-02-01', '2028-02-29', '2028-03-01'],
  ])('%s~%s의 끝은 %s이고 마지막 날 거래가 남는다', (start, end, next) => {
    for (const batch of [batchOf(cardOn(end), { period: { start, end } }), batchOf(bankOn(end, start, end))]) {
      expect([batch.rangeStart, batch.rangeEnd]).toEqual([start, next])
      expect(batch.rows.map((row) => row.day)).toEqual([end])
    }
  })
})

describe('보존과 제외', () => {
  it('내용이 같은 정상 반복 거래가 모두 남는다', () => {
    const same = (batch: ImportBatch, day: string, timeKey: string, merchant: string, amountKrw: string) =>
      batch.rows.filter(
        (r) => r.day === day && r.timeKey === timeKey && r.merchant === merchant && r.amountKrw === amountKrw,
      )
    expect(same(batchOf(cardA()), '2026-03-10', '08:07', '가상카페 한강점', '4500')).toHaveLength(2)
    expect(same(batchOf(bankA()), '2026-03-18', '14:22:09', '가상모임통장', '10000')).toHaveLength(2)
  })

  it('현대카드의 승인번호, 할부 총액, 분 단위 시각과 확정 구매 상태를 보존한다', () => {
    const { rows } = batchOf(cardA())
    expect(rows.filter((row) => row.approvalNo === '00000731')).toHaveLength(1)
    expect(rows.filter((row) => row.amountKrw === '360000').map((row) => row.day)).toEqual(['2026-02-21'])
    for (const row of rows) {
      expect(row.timeKey).toMatch(/^\d{2}:\d{2}$/)
      expect(row).toMatchObject({ kind: 'purchase', status: 'confirmed', bankOutflow: false })
    }
    const noApproval = batchOf(cardOn('2026-03-10', '-'))
    expect(noApproval.rows.map((row) => row.approvalNo)).toEqual([null])
  })

  it('하나은행의 빈 적요, 초 단위 시각과 미확인 유형을 보존한다', () => {
    const { rows } = batchOf(bankA())
    expect(rows.filter((row) => row.merchant === '').map((row) => [row.day, row.timeKey, row.amountKrw])).toEqual([
      ['2026-03-19', '21:05:10', '3500'],
      ['2026-02-14', '13:20:05', '7000'],
    ])
    for (const row of rows) {
      expect(row.timeKey).toMatch(/^\d{2}:\d{2}:\d{2}$/)
      expect(row).toMatchObject({ kind: 'unresolved', status: 'confirmed', bankOutflow: true, approvalNo: null })
    }
  })

  it('계약이 허용한 필드만 있고 외화 필드는 null이다', () => {
    for (const batch of [batchOf(cardA()), batchOf(bankA())]) {
      expect(Object.keys(batch).sort()).toEqual(BATCH_KEYS)
      for (const row of batch.rows) {
        expect(Object.keys(row).sort()).toEqual(ROW_KEYS)
        expect([row.originalAmount, row.originalCurrency]).toEqual([null, null])
      }
    }
  })

  it('입력을 바꾸지 않는다', () => {
    for (const statement of [cardA(), bankA()]) {
      const input: ImportBatchInput = {
        statement,
        batchId: BATCH,
        instruments: [BANK, CARD],
        period: { ...CARD_PERIOD },
        fullRange: true,
      }
      const before = structuredClone(input)
      expect(toImportBatch(input).ok).toBe(true)
      expect(input).toEqual(before)
    }
  })
})
