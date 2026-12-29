// 실제 파서 출력과 저장 입력 계약의 연결(6단계 재작업 요청서 3장 A). 가상 CSV 네 개만 쓴다.
import { describe, expect, it } from 'vitest'
import type { HyundaiCardStatement } from '../../src/domain/financial-files/hyundai-card'
import { parseImportJob } from '../../src/domain/import-job'
import { bankBatch, cardBatch, readBankFixture, readCardFixture } from '../support/import-batch'

const JOB = '00000000-0000-4000-8000-00000000a001'
const CARD = '00000000-0000-4000-8000-00000000c001'
const BANK = '00000000-0000-4000-8000-00000000c002'
const ids = (n: number, instrumentId: string) => ({
  batchId: `00000000-0000-4000-8000-00000000b00${n}`,
  instrumentId,
})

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

// 카드 조회 기간은 생성기(tests/fixtures/financial-files/generate.py)의 파일별 기간을 양끝 포함으로 입력한다.
const CARD_FILES = [
  { name: 'hyundai-card-a.csv', period: { start: '2026-02-21', end: '2026-03-16' }, end: '2026-03-17', count: 10, sum: 1773100n },
  { name: 'hyundai-card-b.csv', period: { start: '2026-03-10', end: '2026-04-03' }, end: '2026-04-04', count: 9, sum: 1739800n },
]
const BANK_FILES = [
  { name: 'hana-bank-a.csv', start: '2026-02-01', end: '2026-03-21', count: 13, sum: 2081500n },
  { name: 'hana-bank-b.csv', start: '2026-03-15', end: '2026-04-11', count: 9, sum: 1273800n },
]

const sum = (rows: { amountKrw: string }[]) => rows.reduce((total, row) => total + BigInt(row.amountKrw), 0n)

describe('파서 출력에서 저장 입력 만들기', () => {
  it('가상 CSV 네 개의 정규화 행이 저장 입력 검증을 통과하고 건수·금액이 파일 대상과 같다', () => {
    for (const [i, file] of CARD_FILES.entries()) {
      const bankFile = BANK_FILES[i]
      const card = cardBatch(readCardFixture(file.name), ids(1, CARD), file.period)
      const bank = bankBatch(readBankFixture(bankFile.name), ids(2, BANK))
      const parsed = parseImportJob({ jobId: JOB, batches: [card, bank] })
      expect(parsed?.batches.map((b) => b.error)).toEqual([null, null])

      expect([card.rangeStart, card.rangeEnd]).toEqual([file.period.start, file.end])
      expect([bank.rangeStart, bank.rangeEnd]).toEqual([bankFile.start, bankFile.end])
      expect([card.rows.length, sum(card.rows)]).toEqual([file.count, file.sum])
      expect([bank.rows.length, sum(bank.rows)]).toEqual([bankFile.count, bankFile.sum])
      // 허용 필드만 보낸다. 입금·잔액·구분·할부개월·줄 번호는 없다.
      for (const row of [...card.rows, ...bank.rows]) expect(Object.keys(row).sort()).toEqual(ROW_KEYS)
      expect(parsed?.batches[0].batch).toEqual(card)
      expect(parsed?.batches[1].batch).toEqual(bank)
    }
  })

  it('하나은행 빈 적요 출금은 빈 문자열 그대로이고 카드 승인번호는 앞자리 0을 보존한다', () => {
    const bank = bankBatch(readBankFixture('hana-bank-a.csv'), ids(2, BANK))
    const blanks = bank.rows.filter((row) => row.merchant === '').map((row) => [row.day, row.timeKey, row.amountKrw])
    expect(blanks.sort()).toEqual([
      ['2026-02-14', '13:20:05', '7000'],
      ['2026-03-19', '21:05:10', '3500'],
    ])
    const card = cardBatch(readCardFixture('hyundai-card-a.csv'), ids(1, CARD), CARD_FILES[0].period)
    expect(card.rows.some((row) => row.approvalNo?.startsWith('0'))).toBe(true)
    expect(card.rows.every((row) => /^\d{2}:\d{2}$/.test(row.timeKey))).toBe(true)
    expect(bank.rows.every((row) => /^\d{2}:\d{2}:\d{2}$/.test(row.timeKey))).toBe(true)
  })

  it('포함 종료일은 다음 날로 한 번만 바꾸고 월말·연말의 마지막 날 거래가 기간 안에 든다', () => {
    const statement = readCardFixture('hyundai-card-a.csv')
    const lastDay = (day: string): HyundaiCardStatement => ({ ...statement, rows: [{ ...statement.rows[0], day }] })
    const cases = [
      { start: '2026-12-01', end: '2026-12-31', next: '2027-01-01' },
      { start: '2027-02-01', end: '2027-02-28', next: '2027-03-01' },
      { start: '2028-02-01', end: '2028-02-29', next: '2028-03-01' },
      { start: '2026-04-01', end: '2026-04-30', next: '2026-05-01' },
    ]
    for (const { start, end, next } of cases) {
      const card = cardBatch(lastDay(end), ids(1, CARD), { start, end })
      expect(card.rangeEnd).toBe(next)
      expect(parseImportJob({ jobId: JOB, batches: [card] })?.batches[0].error).toBeNull()
      // 이미 바꾼 끝을 한 번 더 바꾸면 하루가 더해진다. 도우미는 입력 기간을 한 번만 바꾼다.
      expect(cardBatch(lastDay(end), ids(1, CARD), { start, end: card.rangeEnd }).rangeEnd).not.toBe(next)
    }
  })
})
