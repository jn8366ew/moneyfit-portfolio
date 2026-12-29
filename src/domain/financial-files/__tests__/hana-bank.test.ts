import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { parseCsv } from '../csv'
import { decodeFinancialFile } from '../decode'
import { parseHanaBank } from '../hana-bank'
import { readFinancialFile } from '../read'
import { statementStatus } from '../status'

const HEADER = '거래일시,구분,적요,출금액,입금액,잔액,거래점'

function fixture(name: string) {
  const bytes = new Uint8Array(readFileSync(new URL(`../../../../tests/fixtures/financial-files/${name}`, import.meta.url)))
  return parseHanaBank(parseCsv(decodeFinancialFile(bytes).text))
}

function inline(body: string[], options: { range?: string | null; total?: string | null } = {}) {
  const range = options.range === undefined ? '2026-03-01 ~ 2026-03-31' : options.range
  const head = range === null ? [] : [`조회기간,${range},,,,,`]
  const total = options.total === undefined ? null : options.total
  const tail = total === null ? [] : [`합계,,,${total},0,,`]
  return parseHanaBank(parseCsv([...head, ',,,,,,', HEADER, ...body, ...tail].join('\r\n')))
}

describe('parseHanaBank · 가상 fixture', () => {
  it('UTF-8 BOM 파일에서 조회 기간, 전체 16건 중 출금 13건과 합계를 읽는다', () => {
    const s = fixture('hana-bank-a.csv')
    expect(s.issues).toEqual([])
    expect(s.range).toEqual({ start: '2026-02-01', end: '2026-03-20' })
    expect(s.transactionCount).toBe(16)
    expect(s.outflowCount).toBe(13)
    expect(s.outflowKrw).toBe('2081500')
    expect(s.inflowCount).toBe(3)
  })

  it('하단 출금 합계와 읽은 출금 합계가 일치한다', () => {
    const s = fixture('hana-bank-a.csv')
    expect(s.checksums).toEqual([
      expect.objectContaining({ kind: 'outflow', label: '합 계', fileKrw: '2081500', parsedKrw: '2081500', matched: true }),
    ])
    expect(s.checksumState).toBe('matched')
  })

  it('입금 행과 잔액은 출금 거래에 들어가지 않는다', () => {
    const s = fixture('hana-bank-a.csv')
    expect(s.rows.some((r) => r.merchant.includes('급여') || r.merchant.includes('환급'))).toBe(false)
    expect(s.rows.every((r) => !('balance' in r))).toBe(true)
  })

  it('적요가 빈 출금도 빈 거래처 그대로 가져온다', () => {
    const empty = fixture('hana-bank-a.csv').rows.filter((r) => r.merchant === '')
    expect(empty.map((r) => [r.day, r.timeKey, r.amountKrw])).toEqual([
      ['2026-03-19', '21:05:10', '3500'],
      ['2026-02-14', '13:20:05', '7000'],
    ])
  })

  it('같은 초의 출금 여러 건을 모두 유지하고 초 단위 시각을 보존한다', () => {
    const s = fixture('hana-bank-a.csv')
    expect(s.rows.filter((r) => r.day === '2026-03-18' && r.timeKey === '14:22:09')).toHaveLength(2)
    expect(s.rows.filter((r) => r.day === '2026-03-16' && r.timeKey === '09:00:00')).toHaveLength(2)
  })

  it('같은 분이지만 초가 다른 출금은 서로 다른 시각으로 남는다', () => {
    const s = fixture('hana-bank-a.csv')
    expect(s.rows.filter((r) => r.merchant === '가상분식').map((r) => r.timeKey)).toEqual(['12:30:48', '12:30:15'])
  })

  it('모든 출금은 용도 미확인(unresolved)·확정·은행 출금으로 일정하게 정규화한다', () => {
    const s = fixture('hana-bank-a.csv')
    expect(new Set(s.rows.map((r) => `${r.kind}/${r.status}/${r.bankOutflow}`))).toEqual(new Set(['unresolved/confirmed/true']))
  })

  it('두 달에 걸친 조회 기간을 월별로 집계한다', () => {
    expect(fixture('hana-bank-a.csv').months).toEqual([
      { month: '2026-02', count: 3, amountKrw: '887000' },
      { month: '2026-03', count: 10, amountKrw: '1194500' },
    ])
  })

  it('천 단위 쉼표와 따옴표로 쓴 금액도 같은 값으로 읽는다', () => {
    const s = fixture('hana-bank-b.csv')
    expect(s.issues).toEqual([])
    expect(s.range).toEqual({ start: '2026-03-15', end: '2026-04-10' })
    expect([s.transactionCount, s.outflowCount, s.inflowCount, s.outflowKrw]).toEqual([11, 9, 2, '1273800'])
  })
})

// 요청서(claude-csv-preview-fixes.md 2장)의 실제 배치 예시. 조회기간은 3번째 줄 7·8열, 합계는 3열 문구와 4열 출금액.
const REAL = [
  '가상 거래내역,,,,,,,,',
  ',,,,,,,,',
  '계좌번호,가상계좌,,예금종류,가상통장,,조회기간,2026-02-01 ~ 2026-03-31,',
  '잔액,"2,000",,기타,0,,,,',
  ',,,,,,,,',
  '거래일시,구분,적요,출금액,입금액,잔액,거래점,,',
  '2026-03-19 21:05:10,이체,,"7,000",0,"2,000",가상점,,',
  '2026-02-10 10:00:00,입금,가상입금,0,"9,000","9,000",가상점,,',
  ',,합 계,"7,000","9,000","2,000",,,',
]

function realBank(lines: string[]) {
  const bytes = new TextEncoder().encode('\uFEFF' + lines.join('\r\n') + '\r\n')
  const result = readFinancialFile(bytes)
  if (!result.ok || result.statement.institution !== 'hana_bank') throw new Error('하나은행으로 읽지 못했다')
  return { encoding: result.encoding, statement: result.statement }
}

describe('parseHanaBank · 실제 조회기간·합계 배치(M2)', () => {
  it('7열 라벨과 짝인 8열에서 조회 기간을 읽고 3열 합계 행의 출금액으로 검산한다', () => {
    const { encoding, statement: s } = realBank(REAL)
    expect(encoding).toBe('utf-8-bom')
    expect(s.issues).toEqual([])
    expect(s.range).toEqual({ start: '2026-02-01', end: '2026-03-31' })
    expect([s.transactionCount, s.outflowCount, s.inflowCount, s.outflowKrw]).toEqual([2, 1, 1, '7000'])
    expect(s.checksums).toEqual([expect.objectContaining({ label: '합 계', line: 9, fileKrw: '7000', matched: true })])
    expect(s.rows.map((r) => [r.merchant, r.timeKey])).toEqual([['', '21:05:10']])
    expect(statementStatus(s, null)).toEqual({ state: 'ready' })
  })

  it('표 위의 다른 날짜는 조회 기간으로 쓰지 않는다', () => {
    const lines = [...REAL]
    lines[1] = '출력일시,2026-12-20 10:00:00,,,,,,,'
    lines[3] = '잔액,"2,000",,기준일,2026-04-01,,,,'
    expect(realBank(lines).statement.range).toEqual({ start: '2026-02-01', end: '2026-03-31' })
  })

  it('조회기간 라벨이 없으면 다른 칸의 날짜로 추정하지 않는다', () => {
    const lines = [...REAL]
    lines[2] = '계좌번호,가상계좌,,예금종류,가상통장,,기간,2026-02-01 ~ 2026-03-31,'
    const s = realBank(lines).statement
    expect(s.range).toBeNull()
    expect(s.issues.map((i) => i.code)).toEqual(['missing_range'])
  })

  it('적요에 합계가 들어간 거래 행은 거래로 유지한다', () => {
    const lines = [...REAL]
    lines[6] = '2026-03-19 21:05:10,이체,가상합계,"7,000",0,"2,000",가상점,,'
    const s = realBank(lines).statement
    expect(s.issues).toEqual([])
    expect(s.rows.map((r) => r.merchant)).toEqual(['가상합계'])
  })

  it('합계 행의 출금액이 다르면 total_mismatch, 출금액 칸을 읽을 수 없으면 invalid_total이다', () => {
    const mismatch = [...REAL]
    mismatch[8] = ',,합 계,"7,500","9,000","2,000",,,'
    expect(realBank(mismatch).statement.issues.map((i) => [i.code, i.line])).toEqual([['total_mismatch', 9]])
    const unreadable = [...REAL]
    unreadable[8] = ',,합 계,,"9,000","2,000",,,'
    const s = realBank(unreadable).statement
    expect(s.issues.map((i) => [i.code, i.line])).toEqual([['invalid_total', 9]])
    expect(s.checksumState).toBe('incomplete')
  })

  it('입금 합계 칸은 검산에 쓰지 않는다', () => {
    const lines = [...REAL]
    lines[8] = ',,합 계,"7,000","1",,,,'
    expect(realBank(lines).statement.issues).toEqual([])
  })
})

describe('parseHanaBank · 거래일시 전체 검사(m2)', () => {
  const at = (dateTime: string) => {
    const lines = [...REAL]
    lines[6] = `${dateTime},이체,,"7,000",0,"2,000",가상점,,`
    return realBank(lines).statement
  }

  it.each([
    ['오후 표시가 붙은 시각', '2026-03-19 09:05:10 PM'],
    ['초가 없는 시각', '2026-03-19 21:05'],
    ['잘못된 시각', '2026-03-19 24:05:10'],
    ['시각 없음', '2026-03-19'],
  ])('%s은 해당 줄의 시각 오류다', (_, value) => {
    const s = at(value)
    expect(s.issues.map((i) => [i.code, i.line])).toEqual([['invalid_time', 7]])
    expect(s.checksumState).toBe('skipped')
  })

  it('날짜 뒤에 다른 글자가 붙으면 날짜 오류다', () => {
    expect(at('2026-03-19x 21:05:10').issues.map((i) => i.code)).toEqual(['invalid_date'])
  })

  it('정상 초 단위 시각은 그대로 유지한다', () => {
    expect(at('2026-03-19 09:05:10').rows[0].timeKey).toBe('09:05:10')
  })
})

describe('parseHanaBank · 검산과 거절', () => {
  const out = (time: string, amount: string, memo = '가상식당') => `${time},체크카드,${memo},${amount},0,1000000,가상지점`

  it('하단 출금 합계가 다르면 total_mismatch다', () => {
    const s = inline([out('2026-03-10 12:30:15', '8000')], { total: '9000' })
    expect(s.checksums[0]).toMatchObject({ fileKrw: '9000', parsedKrw: '8000', matched: false })
    expect(s.issues.map((i) => i.code)).toEqual(['total_mismatch'])
  })

  it('합계 행이 없으면 missing_total이다', () => {
    expect(inline([out('2026-03-10 12:30:15', '8000')]).issues.map((i) => i.code)).toEqual(['missing_total'])
  })

  it('조회 기간이 없으면 missing_range, 읽을 수 없으면 invalid_range다', () => {
    expect(inline([], { range: null, total: '0' }).issues.map((i) => i.code)).toEqual(['missing_range'])
    expect(inline([], { range: '2026-03-31 ~ 2026-03-01', total: '0' }).issues.map((i) => i.code)).toEqual(['invalid_range'])
    expect(inline([], { range: '최근 1개월', total: '0' }).issues.map((i) => i.code)).toEqual(['invalid_range'])
  })

  it('점으로 구분한 조회 기간도 읽는다', () => {
    expect(inline([], { range: '2026.03.01 ~ 2026.03.31', total: '0' }).range).toEqual({ start: '2026-03-01', end: '2026-03-31' })
  })

  it('조회 기간 밖의 거래는 out_of_range다', () => {
    const s = inline([out('2026-04-01 00:00:01', '8000')], { total: '8000' })
    expect(s.issues.map((i) => [i.code, i.line])).toEqual([['out_of_range', 4]])
  })

  it('초가 없는 거래일시는 시각 형식 오류다', () => {
    const s = inline([out('2026-03-10 12:30', '8000')], { total: '8000' })
    expect(s.issues.map((i) => i.code)).toEqual(['invalid_time'])
  })

  it('출금과 입금이 모두 있거나 모두 없으면 방향을 정할 수 없다', () => {
    const s = inline(
      ['2026-03-10 12:30:15,이체,가상,8000,100,1000000,가상지점', '2026-03-10 12:30:16,이체,가상,0,0,1000000,가상지점'],
      { total: '8000' },
    )
    expect(s.issues.filter((i) => i.code === 'ambiguous_direction').map((i) => i.line)).toEqual([4, 5])
  })

  it('빈 입금 칸은 0으로 본다', () => {
    const s = inline(['2026-03-10 12:30:15,체크카드,가상식당,8000,,1000000,가상지점'], { total: '8000' })
    expect(s.issues).toEqual([])
    expect(s.outflowKrw).toBe('8000')
  })
})
