import { describe, expect, it } from 'vitest'
import { countJobRows, parseImportJob } from '../import-job'

const JOB_ID = '00000000-0000-4000-8000-000000000a01'
const BATCH_A = '00000000-0000-4000-8000-000000000b01'
const BATCH_B = '00000000-0000-4000-8000-000000000b02'
const CARD = '00000000-0000-4000-8000-000000000c01'
const BANK = '00000000-0000-4000-8000-000000000c02'

/** 현대카드 정규화 행 */
function card(overrides: Record<string, unknown> = {}) {
  return {
    rowNo: 1,
    day: '2026-12-09',
    timeKey: '09:30',
    merchant: 'cafe',
    kind: 'purchase',
    status: 'confirmed',
    amountKrw: '4500',
    originalAmount: null,
    originalCurrency: null,
    bankOutflow: false,
    approvalNo: null,
    ...overrides,
  }
}

/** 하나은행 정규화 행(출금) */
function bank(overrides: Record<string, unknown> = {}) {
  return {
    rowNo: 1,
    day: '2026-12-09',
    timeKey: '09:30:42',
    merchant: '가상식당',
    kind: 'unresolved',
    status: 'confirmed',
    amountKrw: '8000',
    originalAmount: null,
    originalCurrency: null,
    bankOutflow: true,
    approvalNo: null,
    ...overrides,
  }
}

function batch(batchId: string, rows: unknown[], overrides: Record<string, unknown> = {}) {
  return {
    batchId,
    instrumentId: CARD,
    rangeStart: '2026-12-01',
    rangeEnd: '2026-12-15',
    fullRange: true,
    parserVersion: 'fixture-1',
    rows,
    ...overrides,
  }
}

function job(batches: unknown[]) {
  return { jobId: JOB_ID, batches }
}

/** 첫 배치를 바꾸고 둘째 배치(다른 수단)는 정상으로 둔 작업의 배치별 오류 이유(정상이면 null) */
function errorsOf(first: unknown): (string | null)[] | null {
  const parsed = parseImportJob(job([first, batch(BATCH_B, [bank()], { instrumentId: BANK })]))
  return parsed && parsed.batches.map((b) => b.error)
}

/** 첫 배치에 행 하나를 넣었을 때 첫 배치가 통과하는지 */
function rowPasses(row: unknown): boolean {
  const errors = errorsOf(batch(BATCH_A, [row]))
  expect(errors?.[1]).toBeNull()
  return errors?.[0] === null
}

describe('작업 구조', () => {
  it('정상 작업은 값을 그대로 돌려준다', () => {
    const cardRows = [card(), card({ rowNo: 2, timeKey: '00:05', approvalNo: '00412873' })]
    const bankRows = [bank(), bank({ rowNo: 2, merchant: '' })]
    expect(
      parseImportJob(job([batch(BATCH_A, cardRows), batch(BATCH_B, bankRows, { instrumentId: BANK })])),
    ).toEqual({
      jobId: JOB_ID,
      batches: [
        { batchId: BATCH_A, instrumentId: CARD, batch: batch(BATCH_A, cardRows), error: null },
        {
          batchId: BATCH_B,
          instrumentId: BANK,
          batch: batch(BATCH_B, bankRows, { instrumentId: BANK }),
          error: null,
        },
      ],
    })
  })

  it('작업·배치 ID나 배치 목록이 잘못되면 작업 전체를 거절한다', () => {
    const cases: unknown[] = [
      null,
      { batches: [batch(BATCH_A, [card()])] },
      { jobId: 'not-a-uuid', batches: [batch(BATCH_A, [card()])] },
      job([]),
      job([batch('not-a-uuid', [card()])]),
      job([{ ...batch(BATCH_A, [card()]), instrumentId: undefined }]),
      job([batch(BATCH_A, [card()]), batch(BATCH_A, [bank()], { instrumentId: BANK })]),
      { ...job([batch(BATCH_A, [card()])]), note: '추가 키' },
      job(['batch']),
    ]
    for (const input of cases) expect(parseImportJob(input), JSON.stringify(input)).toBeNull()
  })

  it('한 작업에 같은 금융수단의 파일이 둘이면 대소문자와 관계없이 작업 전체를 거절한다', () => {
    expect(parseImportJob(job([batch(BATCH_A, [card()]), batch(BATCH_B, [card()])]))).toBeNull()
    expect(
      parseImportJob(job([batch(BATCH_A, [card()]), batch(BATCH_B, [card()], { instrumentId: CARD.toUpperCase() })])),
    ).toBeNull()
    // 내용이 잘못된 배치여도 수단이 같으면 구조 오류다.
    expect(parseImportJob(job([batch(BATCH_A, [card()]), batch(BATCH_B, [card()], { fullRange: false })]))).toBeNull()
  })

  it('UUID를 소문자로 맞춘 뒤 배치 ID 중복을 검사하고 소문자로 돌려준다', () => {
    expect(
      parseImportJob(job([batch(BATCH_A, [card()]), batch(BATCH_A.toUpperCase(), [bank()], { instrumentId: BANK })])),
    ).toBeNull()
    const upper = parseImportJob({ jobId: JOB_ID.toUpperCase(), batches: [batch(BATCH_B.toUpperCase(), [card()])] })
    expect(upper?.jobId).toBe(JOB_ID)
    expect(upper?.batches[0].batchId).toBe(BATCH_B)
    expect(upper?.batches[0].batch?.batchId).toBe(BATCH_B)
  })
})

describe('파일 내용은 그 배치만 오류다', () => {
  it('기간이 없으면 missing_range, 부분 조회면 partial_range다', () => {
    expect(errorsOf(batch(BATCH_A, [card()], { rangeStart: null, rangeEnd: null }))).toEqual(['missing_range', null])
    const noRange: Record<string, unknown> = batch(BATCH_A, [card()])
    delete noRange.rangeStart
    delete noRange.rangeEnd
    expect(errorsOf(noRange)).toEqual(['missing_range', null])
    expect(errorsOf(batch(BATCH_A, [card()], { rangeEnd: null }))).toEqual(['missing_range', null])
    expect(errorsOf(batch(BATCH_A, [card()], { fullRange: false }))).toEqual(['partial_range', null])
  })

  it('sourceTxId, 원본 잔액, 입금액 같은 추가 열은 거절한다', () => {
    expect(rowPasses(card({ sourceTxId: 'T1' }))).toBe(false)
    expect(rowPasses(card({ refundOfTxId: 'T1' }))).toBe(false)
    expect(rowPasses(bank({ balance: '1000000' }))).toBe(false)
    expect(rowPasses(bank({ inflowKrw: '0' }))).toBe(false)
    expect(rowPasses(card({ installmentMonths: '3' }))).toBe(false)
    expect(errorsOf({ ...batch(BATCH_A, [card()]), fileName: 'card.csv' })).toEqual(['invalid', null])
  })

  it('원화는 양의 정수 문자열만 받고 비울 수 없다', () => {
    for (const amountKrw of ['4500.5', '4.5e3', '1e3', '-4500', '0', '04500', ' 4500', '4,500', 4500, null]) {
      expect(rowPasses(card({ amountKrw })), String(amountKrw)).toBe(false)
      expect(rowPasses(bank({ amountKrw })), String(amountKrw)).toBe(false)
    }
  })

  it('안전 범위를 넘는 정수 문자열을 그대로 보존하고 DB 표현 범위를 넘으면 그 배치만 거절한다', () => {
    const parsed = parseImportJob(job([batch(BATCH_A, [card({ amountKrw: '9007199254740993' })])]))
    expect(parsed?.batches[0].batch?.rows[0].amountKrw).toBe('9007199254740993')
    expect(rowPasses(card({ amountKrw: '9223372036854775807' }))).toBe(true)
    expect(rowPasses(card({ amountKrw: '9223372036854775808' }))).toBe(false)
  })

  it('외화 두 필드는 null이어야 한다', () => {
    expect(rowPasses(card({ originalAmount: '12.50', originalCurrency: 'USD' }))).toBe(false)
    expect(rowPasses(card({ originalAmount: null, originalCurrency: 'KRW' }))).toBe(false)
    expect(rowPasses(bank({ originalAmount: '1', originalCurrency: null }))).toBe(false)
  })

  it('행 번호는 양의 정수이고 배치 안에서 겹치지 않는다', () => {
    expect(errorsOf(batch(BATCH_A, [card(), card()]))).toEqual(['invalid', null])
    for (const rowNo of [0, -1, 1.5, '1', 2147483648, null]) {
      expect(rowPasses(card({ rowNo })), String(rowNo)).toBe(false)
    }
  })
})

describe('현대카드 행 형식', () => {
  it('시각은 두 자리 시와 분(HH:MM)만 받는다', () => {
    for (const timeKey of ['09:30', '00:05', '23:59']) expect(rowPasses(card({ timeKey })), timeKey).toBe(true)
    for (const timeKey of ['', '9:30', '09:30:42', '24:00', '09:60', '09:30 ', '0930', null]) {
      expect(rowPasses(card({ timeKey })), String(timeKey)).toBe(false)
    }
  })

  it('유형은 purchase, 상태는 confirmed, 출금 여부는 false로 일정하다', () => {
    for (const overrides of [
      { kind: 'refund' },
      { kind: 'unresolved' },
      { status: 'pending' },
      { status: 'cancelled' },
      { bankOutflow: true },
    ]) {
      expect(rowPasses(card(overrides)), JSON.stringify(overrides)).toBe(false)
    }
  })

  it('가맹점명은 비울 수 없다', () => {
    expect(rowPasses(card({ merchant: '' }))).toBe(false)
    expect(rowPasses(card({ merchant: '  ' }))).toBe(false)
  })

  it('승인번호는 앞자리 0을 보존한 숫자 문자열이거나 null이다', () => {
    const parsed = parseImportJob(job([batch(BATCH_A, [card({ approvalNo: '00412873' })])]))
    expect(parsed?.batches[0].batch?.rows[0].approvalNo).toBe('00412873')
    for (const approvalNo of [412873, 'A1', '', ' 0041']) {
      expect(rowPasses(card({ approvalNo })), String(approvalNo)).toBe(false)
    }
  })
})

describe('하나은행 행 형식', () => {
  it('시각은 초까지 있는 HH:MM:SS만 받는다', () => {
    for (const timeKey of ['09:30:42', '00:00:00', '23:59:59']) expect(rowPasses(bank({ timeKey })), timeKey).toBe(true)
    for (const timeKey of ['', '09:30', '9:30:42', '09:30:60', '24:00:00', '09:30:42.5', null]) {
      expect(rowPasses(bank({ timeKey })), String(timeKey)).toBe(false)
    }
  })

  it('빈 적요는 빈 문자열 그대로 받는다', () => {
    const parsed = parseImportJob(job([batch(BATCH_A, [bank({ merchant: '' })], { instrumentId: BANK })]))
    expect(parsed?.batches[0].batch?.rows[0].merchant).toBe('')
    expect(rowPasses(bank({ merchant: null }))).toBe(false)
  })

  it('유형은 unresolved, 상태는 confirmed, 출금 여부는 true이고 승인번호는 없다', () => {
    for (const overrides of [
      { kind: 'purchase' },
      { kind: 'card_payment' },
      { status: 'pending' },
      { bankOutflow: false },
      { approvalNo: '0041' },
    ]) {
      expect(rowPasses(bank(overrides)), JSON.stringify(overrides)).toBe(false)
    }
  })

  it('카드 행과 은행 행을 한 배치에 섞으면 그 배치는 오류다', () => {
    expect(errorsOf(batch(BATCH_A, [card(), bank({ rowNo: 2 })]))).toEqual(['invalid', null])
  })
})

describe('조회 기간', () => {
  it('시작 포함·끝 제외이고 시작이 끝보다 앞서야 한다', () => {
    expect(rowPasses(card({ day: '2026-12-01' }))).toBe(true)
    expect(rowPasses(card({ day: '2026-12-14' }))).toBe(true)
    expect(rowPasses(card({ day: '2026-12-15' }))).toBe(false)
    expect(rowPasses(card({ day: '2026-11-30' }))).toBe(false)
    expect(errorsOf(batch(BATCH_A, [card()], { rangeStart: '2026-12-15', rangeEnd: '2026-12-15' }))).toEqual([
      'invalid',
      null,
    ])
    expect(errorsOf(batch(BATCH_A, [card()], { rangeStart: '2026-12-15', rangeEnd: '2026-12-01' }))).toEqual([
      'invalid',
      null,
    ])
  })

  it('월말·연말의 마지막 날 거래는 다음 날을 끝으로 둔 기간에 들어간다', () => {
    const yearEnd = batch(BATCH_A, [card({ day: '2026-12-31' })], { rangeStart: '2026-12-01', rangeEnd: '2027-01-01' })
    expect(errorsOf(yearEnd)).toEqual([null, null])
    const february = batch(BATCH_A, [card({ day: '2027-02-28' })], { rangeStart: '2027-02-01', rangeEnd: '2027-03-01' })
    expect(errorsOf(february)).toEqual([null, null])
    const inclusiveEnd = batch(BATCH_A, [card({ day: '2026-12-31' })], { rangeStart: '2026-12-01', rangeEnd: '2026-12-31' })
    expect(errorsOf(inclusiveEnd)).toEqual(['invalid', null])
  })
})

// m1: 서버(Zod)와 DB(private.import_batch_error)가 같은 공백·날짜 판정을 쓴다. 미리보기는 오류 배치도 DB로 보내므로
// 같은 입력을 양쪽이 다르게 판정하면 안 된다. 공백은 JS의 \s 집합(U+FEFF 포함)이고 날짜는 0001~9999년이다.
describe('서버와 DB의 공백·날짜 판정 일치(m1)', () => {
  const SPACES = [
    '\t', '\n', '\v', '\f', '\r', ' ', '\u00a0', '\u1680', '\u2000', '\u200a', '\u2028', '\u2029', '\u202f', '\u205f',
    '\u3000', '\ufeff',
  ]

  it('현대카드 가맹점명이 공백 문자(U+FEFF 포함)만이면 거절하고, 실제 글자가 있으면 원문 그대로 받는다', () => {
    for (const merchant of [...SPACES, '\ufeff\u3000 ']) {
      expect(rowPasses(card({ merchant })), JSON.stringify(merchant)).toBe(false)
    }
    for (const merchant of ['\ufeffcafe', ' 가상 카페 ', '\u3000카페']) {
      const parsed = parseImportJob(job([batch(BATCH_A, [card({ merchant })])]))
      expect(parsed?.batches[0].batch?.rows[0].merchant, JSON.stringify(merchant)).toBe(merchant)
    }
  })

  it('parserVersion이 공백 문자(U+FEFF 포함)만이면 그 배치를 거절한다', () => {
    for (const parserVersion of [...SPACES, '\ufeff \ufeff']) {
      expect(errorsOf(batch(BATCH_A, [card()], { parserVersion })), JSON.stringify(parserVersion)).toEqual(['invalid', null])
    }
    expect(errorsOf(batch(BATCH_A, [card()], { parserVersion: '\ufefffixture-1' }))).toEqual([null, null])
  })

  it('0000년 날짜는 조회 시작·종료일과 거래일 모두 거절한다', () => {
    const start = batch(BATCH_A, [card({ day: '2026-12-09' })], { rangeStart: '0000-01-01' })
    expect(errorsOf(start)).toEqual(['invalid', null])
    const end = batch(BATCH_A, [], { rangeStart: '0000-01-01', rangeEnd: '0000-12-31' })
    expect(errorsOf(end)).toEqual(['invalid', null])
    const day = batch(BATCH_A, [card({ day: '0000-01-02' })])
    expect(errorsOf(day)).toEqual(['invalid', null])
    const first = batch(BATCH_A, [card({ day: '0001-01-01' })], { rangeStart: '0001-01-01', rangeEnd: '0001-01-02' })
    expect(errorsOf(first)).toEqual([null, null])
  })

  it('정상 윤일, 앞자리 0 승인번호, 하나은행 빈 적요는 계속 받는다', () => {
    const leap = batch(BATCH_A, [card({ day: '2028-02-29', approvalNo: '0012' })], {
      rangeStart: '2028-02-01',
      rangeEnd: '2028-03-01',
    })
    expect(errorsOf(leap)).toEqual([null, null])
    expect(errorsOf(batch(BATCH_A, [card({ day: '2027-02-29' })], { rangeStart: '2027-02-01', rangeEnd: '2027-03-01' }))).toEqual([
      'invalid',
      null,
    ])
    expect(rowPasses(bank({ merchant: '' }))).toBe(true)
    expect(rowPasses(bank({ merchant: '\ufeff' }))).toBe(true)
  })
})

it('작업의 행 수는 검증 전에 모든 배치를 더해 세고 모양이 다르면 0으로 본다', () => {
  expect(countJobRows({ jobId: JOB_ID, batches: [batch(BATCH_A, [card(), card()]), { rows: [1, 2, 3] }, { rows: 'x' }, null] })).toBe(5)
  for (const input of [null, 'x', {}, { batches: 'x' }]) expect(countJobRows(input)).toBe(0)
})
