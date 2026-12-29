import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { parseCsv } from '../csv'
import { decodeFinancialFile } from '../decode'
import { parseHyundaiCard } from '../hyundai-card'
import { readFinancialFile } from '../read'
import { statementStatus } from '../status'

const HEADER = '승인일,승인시각,카드구분,카드종류,가맹점명,승인금액,이용구분,할부개월,승인번호,취소일,승인구분'

function fixture(name: string) {
  const bytes = new Uint8Array(readFileSync(new URL(`../../../../tests/fixtures/financial-files/${name}`, import.meta.url)))
  return parseHyundaiCard(parseCsv(decodeFinancialFile(bytes).text))
}

function inline(body: string[], totals?: { lump: string; inst: string; total: string }) {
  const tail = totals
    ? [`국내 일시불 소계,,,,,${totals.lump},,,,,`, `할부 소계,,,,,${totals.inst},,,,,`, `총합계,,,,,${totals.total},,,,,`]
    : []
  return parseHyundaiCard(parseCsv([HEADER, ...body, ...tail].join('\r\n')))
}

const row = (cells: Partial<Record<'day' | 'time' | 'merchant' | 'amount' | 'kind' | 'months' | 'approval' | 'cancel' | 'state', string>>) =>
  [
    cells.day ?? '2026년 03월 10일',
    cells.time ?? '8:07',
    '본인',
    '가상카드',
    cells.merchant ?? '가상카페',
    cells.amount ?? '"4,500"',
    cells.kind ?? '일시불',
    cells.months ?? '-',
    cells.approval ?? '00412873',
    cells.cancel ?? '-',
    cells.state ?? '전표접수',
  ].join(',')

describe('parseHyundaiCard · 가상 fixture', () => {
  it('CP949 파일의 거래 10건, 일시불 9건·할부 1건과 금액을 읽는다', () => {
    const s = fixture('hyundai-card-a.csv')
    expect(s.issues).toEqual([])
    expect(s.count).toBe(10)
    expect(s.amountKrw).toBe('1773100')
    expect(s.lumpSum).toEqual({ count: 9, amountKrw: '1413100' })
    expect(s.installment).toEqual({ count: 1, amountKrw: '360000' })
  })

  it('소계·총합계 행은 거래가 아니고 세 검산이 모두 일치한다', () => {
    const s = fixture('hyundai-card-a.csv')
    expect(s.checksums.map((c) => [c.kind, c.label, c.fileKrw, c.parsedKrw, c.matched])).toEqual([
      ['lump_sum', '국내 일시불 소계 9건', '1413100', '1413100', true],
      ['installment', '할부 소계 1건', '360000', '360000', true],
      ['total', '총 합계 소계 10건', '1773100', '1773100', true],
    ])
    expect(s.checksumState).toBe('matched')
    expect(s.rows.some((r) => r.merchant.includes('소계') || r.merchant.includes('합계'))).toBe(false)
  })

  it('제목·안내 두 줄 뒤 3번째 줄의 열 제목과 끝 빈 칸을 받아들이고 줄 번호는 파일 기준이다', () => {
    const s = fixture('hyundai-card-a.csv')
    expect(s.rows[0].line).toBe(4)
    expect(s.checksums.map((c) => c.line)).toEqual([14, 15, 16])
  })

  it('한 자리 시는 앞에 0을 붙여 HH:MM으로 정규화한다', () => {
    const s = fixture('hyundai-card-a.csv')
    expect(s.rows.map((r) => r.timeKey)).toEqual([
      '09:00', '21:03', '13:15', '08:07', '08:07', '19:42', '12:31', '08:05', '00:05', '15:20',
    ])
  })

  it('승인번호의 앞자리 0을 문자열로 보존한다', () => {
    const s = fixture('hyundai-card-a.csv')
    expect(s.rows.map((r) => r.approvalNo)).toContain('00000731')
    expect(s.rows.map((r) => r.approvalNo)).toContain('00412873')
  })

  it('할부는 구매일에 표시된 총액 한 번으로 읽고 개월 수를 함께 둔다', () => {
    const s = fixture('hyundai-card-a.csv')
    const inst = s.rows.filter((r) => r.paymentType === 'installment')
    expect(inst).toEqual([
      expect.objectContaining({ day: '2026-02-21', amountKrw: '360000', installmentMonths: '3' }),
    ])
  })

  it('두 달에 걸친 거래를 월별로 나눠 집계한다', () => {
    const s = fixture('hyundai-card-a.csv')
    expect(s.months).toEqual([
      { month: '2026-02', count: 2, amountKrw: '363200' },
      { month: '2026-03', count: 8, amountKrw: '1409900' },
    ])
    expect([s.firstDay, s.lastDay]).toEqual(['2026-02-21', '2026-03-16'])
  })

  it('같은 날·같은 분·같은 가맹점·같은 금액의 결제 두 건을 모두 유지한다', () => {
    const s = fixture('hyundai-card-a.csv')
    const same = s.rows.filter((r) => r.day === '2026-03-10' && r.timeKey === '08:07')
    expect(same).toHaveLength(2)
    expect(same.map((r) => r.rowNo)).toEqual([4, 5])
  })

  it('모든 거래는 확정 구매, 카드 출금 아님으로 일정하게 정규화한다', () => {
    const s = fixture('hyundai-card-b.csv')
    expect(new Set(s.rows.map((r) => `${r.kind}/${r.status}/${r.bankOutflow}`))).toEqual(new Set(['purchase/confirmed/false']))
    expect(s.amountKrw).toBe('1739800')
    expect(s.issues).toEqual([])
  })

  it('조회 기간은 파일에 없다', () => {
    expect(fixture('hyundai-card-a.csv')).not.toHaveProperty('range')
  })
})

// 요청서(claude-csv-preview-fixes.md 2장)의 실제 배치 예시. 첫 칸 '-', 문구 5열, 금액 6열, 끝 빈 칸.
const REAL_HEADER = `${HEADER},`
const REAL = [
  '가상 이용내역,,,,,,,,,,,',
  '가상 안내,,,,,,,,,,,',
  REAL_HEADER,
  '2026년 02월 10일,8:07,본인,가상카드,가상카페,"4,500",일시불,0,00000001,-,전표접수,',
  '2026년 03월 10일,12:30,본인,가상카드,가상상점,"36,000",할부,3,00000002,-,전표접수,',
  '-,,,,국내 일시불 소계 1건,"4,500",,,,,,',
  '-,,,,할부 소계 1건,"36,000",,,,,,',
  '-,,,,총 합계 소계 2건,"40,500",,,,,,',
]

function realCard(lines: string[]) {
  const result = readFinancialFile(new TextEncoder().encode(lines.join('\r\n') + '\r\n'))
  if (!result.ok || result.statement.institution !== 'hyundai_card') throw new Error('현대카드로 읽지 못했다')
  return result.statement
}

describe('parseHyundaiCard · 실제 하단 배치(M1)', () => {
  it('하단 세 줄을 합계로 읽고 거래에서 뺀다', () => {
    const s = realCard(REAL)
    expect(s.issues).toEqual([])
    expect([s.count, s.amountKrw]).toEqual([2, '40500'])
    expect(s.lumpSum).toEqual({ count: 1, amountKrw: '4500' })
    expect(s.installment).toEqual({ count: 1, amountKrw: '36000' })
    expect(s.checksums.map((c) => [c.kind, c.line, c.fileKrw, c.matched])).toEqual([
      ['lump_sum', 6, '4500', true],
      ['installment', 7, '36000', true],
      ['total', 8, '40500', true],
    ])
    expect(s.months.map((m) => m.month)).toEqual(['2026-02', '2026-03'])
  })

  it('조회 기간 입력 전에는 needs_period, 모든 거래를 덮는 기간 입력 후에는 ready다', () => {
    const s = realCard(REAL)
    expect(statementStatus(s, null)).toEqual({ state: 'needs_period' })
    expect(statementStatus(s, { start: '2026-02-01', end: '2026-03-31' })).toEqual({ state: 'ready' })
  })

  it('가맹점명에 합계·소계가 들어간 거래도 거래로 보존한다', () => {
    const lines = [...REAL]
    lines[3] = lines[3].replace('가상카페', '가상합계카페')
    lines[4] = lines[4].replace('가상상점', '총 합계 소계 상점')
    const s = realCard(lines)
    expect(s.issues).toEqual([])
    expect(s.rows.map((r) => r.merchant)).toEqual(['가상합계카페', '총 합계 소계 상점'])
  })

  it('문구 속 건수나 다른 칸의 숫자를 금액으로 쓰지 않는다', () => {
    const lines = [...REAL]
    lines[5] = '-,,,,국내 일시불 소계 4500건,,"4,500",,,,,'
    const s = realCard(lines)
    expect(s.checksums.some((c) => c.kind === 'lump_sum')).toBe(false)
    expect(s.issues.map((i) => [i.code, i.line])).toEqual([['invalid_total', 6]])
    expect(s.checksumState).toBe('incomplete')
  })

  it('공백 없이 쓰거나 건수를 괄호로 쓴 문구도 같은 합계로 읽는다', () => {
    const lines = [...REAL]
    lines[5] = '-,,,,국내일시불소계(1건),"4,500",,,,,,'
    lines[7] = '-,,,,총합계,"40,500",,,,,,'
    expect(realCard(lines).checksums.map((c) => [c.kind, c.matched])).toEqual([
      ['lump_sum', true],
      ['installment', true],
      ['total', true],
    ])
  })

  it('알 수 없는 합계 문구는 해당 줄 오류다', () => {
    const lines = [...REAL]
    lines.splice(7, 0, '-,,,,해외 이용 소계 0건,0,,,,,,')
    expect(realCard(lines).issues.map((i) => [i.code, i.line])).toEqual([['invalid_row', 8]])
  })
})

describe('parseHyundaiCard · 총합계 필수와 부분 검산(M3)', () => {
  it('할부 소계와 총합계를 지우면 검산 완료가 되지 않는다', () => {
    const lines = REAL.filter((_, i) => i !== 6 && i !== 7)
    const s = realCard(lines)
    expect(s.issues.map((i) => i.code)).toEqual(['missing_total'])
    expect(s.checksumState).toBe('incomplete')
    expect(statementStatus(s, { start: '2026-02-01', end: '2026-03-31' }).state).toBe('error')
  })

  it('할부 금액을 바꾸고 일시불 소계만 남기면 통과하지 못한다', () => {
    const lines = REAL.filter((_, i) => i !== 6 && i !== 7)
    lines[4] = lines[4].replace('"36,000"', '"37,000"')
    expect(realCard(lines).issues.map((i) => i.code)).toEqual(['missing_total'])
  })

  it('총합계가 맞아도 제공된 소계가 틀리면 그 줄의 불일치다', () => {
    const lines = [...REAL]
    lines[6] = '-,,,,할부 소계 1건,"35,000",,,,,,'
    const s = realCard(lines)
    expect(s.issues.map((i) => [i.code, i.line])).toEqual([['total_mismatch', 7]])
    expect(s.checksumState).toBe('mismatch')
  })

  it('총합계 금액 칸을 읽을 수 없으면 누락과 구분해 금액 칸 오류로 알린다', () => {
    const lines = [...REAL]
    lines[7] = '-,,,,총 합계 소계 2건,,,,,,,'
    const s = realCard(lines)
    expect(s.issues.map((i) => [i.code, i.line])).toEqual([['invalid_total', 8]])
    expect(s.issues[0].message).toContain('금액')
  })

  it('소계 금액 칸 오류와 총합계 누락을 함께 알린다', () => {
    const lines = REAL.filter((_, i) => i !== 7)
    lines[5] = '-,,,,국내 일시불 소계 1건,-,,,,,,'
    expect(realCard(lines).issues.map((i) => [i.code, i.line])).toEqual([
      ['invalid_total', 6],
      ['missing_total', null],
    ])
  })

  it('같은 종류의 합계 행이 두 번 있으면 오류다', () => {
    const lines = [...REAL, '-,,,,총 합계 소계 2건,"40,500",,,,,,']
    expect(realCard(lines).issues.map((i) => [i.code, i.line])).toEqual([['invalid_total', 9]])
  })
})

describe('parseHyundaiCard · 검산과 거절', () => {
  it('하단 합계가 거래 합계와 다르면 total_mismatch다', () => {
    const s = inline([row({}), row({ approval: '00412874' })], { lump: '"9,000"', inst: '0', total: '"9,500"' })
    expect(s.checksums.find((c) => c.kind === 'total')).toMatchObject({ fileKrw: '9500', parsedKrw: '9000', matched: false })
    expect(s.issues.map((i) => i.code)).toEqual(['total_mismatch'])
  })

  it('합계 행이 없으면 missing_total이다', () => {
    expect(inline([row({})]).issues.map((i) => i.code)).toEqual(['missing_total'])
  })

  it.each([
    ['초가 있는 시각', '8:07:12'],
    ['시각 없음', ''],
    ['잘못된 시각', '24:00'],
  ])('%s은 시각 형식 오류다', (_, time) => {
    const s = inline([row({ time })], { lump: '"4,500"', inst: '0', total: '"4,500"' })
    expect(s.issues.map((i) => [i.code, i.line])).toEqual([['invalid_time', 2]])
  })

  it('취소일이 있거나 승인구분이 취소이거나 금액이 음수인 행은 아직 지원하지 않는다', () => {
    const s = inline(
      [row({ cancel: '2026년 03월 11일' }), row({ state: '승인취소' }), row({ amount: '"-4,500"' })],
      { lump: '"4,500"', inst: '0', total: '"4,500"' },
    )
    expect(s.issues.filter((i) => i.code === 'cancelled_row').map((i) => i.line)).toEqual([2, 3, 4])
  })

  it('승인구분이 환불이면 금액이 양수이고 취소일이 없어도 해당 줄 오류이고 합산하지 않는다(M4)', () => {
    const s = inline([row({}), row({ state: '환불', approval: '00412874' })], { lump: '"4,500"', inst: '0', total: '"4,500"' })
    expect(s.issues.map((i) => [i.code, i.line])).toEqual([['cancelled_row', 3]])
    expect([s.count, s.amountKrw]).toEqual([1, '4500'])
  })

  it('가맹점명으로 환불을 추정하지 않는다', () => {
    const s = inline([row({ merchant: '가상환불센터' })], { lump: '"4,500"', inst: '0', total: '"4,500"' })
    expect(s.issues).toEqual([])
    expect(s.rows[0].merchant).toBe('가상환불센터')
  })

  it('승인구분이 전표접수가 아니어도 취소 표시가 없으면 확정 구매로 같게 읽는다', () => {
    const a = inline([row({ state: '전표접수' })], { lump: '"4,500"', inst: '0', total: '"4,500"' })
    const b = inline([row({ state: '승인' })], { lump: '"4,500"', inst: '0', total: '"4,500"' })
    expect(b.issues).toEqual([])
    const key = (r: (typeof a.rows)[number]) => [r.day, r.timeKey, r.merchant, r.amountKrw, r.kind, r.status]
    expect(key(b.rows[0])).toEqual(key(a.rows[0]))
  })

  it('알 수 없는 이용구분, 잘못된 날짜·금액, 칸 수가 다른 행은 해당 줄 오류다', () => {
    const s = inline(
      [row({ kind: '리볼빙' }), row({ day: '2026년 02월 30일' }), row({ amount: '4.5' }), '2026년 03월 10일,8:07,본인'],
      { lump: '0', inst: '0', total: '0' },
    )
    expect(s.issues.map((i) => [i.code, i.line])).toEqual([
      ['unknown_payment_type', 2],
      ['invalid_date', 3],
      ['invalid_amount', 4],
      ['invalid_row', 5],
    ])
  })

  it('첫 열에 문구를 둔 소계·총합계 형식도 읽는다', () => {
    const s = inline([row({}), row({ kind: '할부', months: '3', amount: '"36,000"' })], { lump: '"4,500"', inst: '"36,000"', total: '"40,500"' })
    expect(s.checksums.map((c) => [c.kind, c.label, c.matched])).toEqual([
      ['lump_sum', '국내 일시불 소계', true],
      ['installment', '할부 소계', true],
      ['total', '총합계', true],
    ])
    expect(s.checksumState).toBe('matched')
  })

  it('거래 줄 오류가 있으면 합계를 대조하지 않는다', () => {
    const s = inline([row({ time: '25:00' })], { lump: '"4,500"', inst: '0', total: '"4,500"' })
    expect(s.checksums).toEqual([])
    expect(s.checksumState).toBe('skipped')
  })

  it('표 위의 제목 줄과 빈 줄은 건너뛰고 줄 번호는 파일 기준이다', () => {
    const s = parseHyundaiCard(
      parseCsv(['국내 이용내역', '', HEADER, row({ time: '25:00' }), '국내 일시불 소계,,,,,"4,500",,,,,', '총합계,,,,,"4,500",,,,,'].join('\n')),
    )
    expect(s.issues.map((i) => [i.code, i.line])).toEqual([['invalid_time', 4]])
  })

  it('거래처명의 앞뒤 공백만 정리하고 그 밖의 글자는 바꾸지 않는다', () => {
    const s = inline([row({ merchant: '  가상  카페(본점) ' })], { lump: '"4,500"', inst: '0', total: '"4,500"' })
    expect(s.rows[0].merchant).toBe('가상  카페(본점)')
  })
})
