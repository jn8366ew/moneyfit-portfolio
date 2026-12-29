import { describe, expect, it } from 'vitest'
import { CsvFormatError, parseCsv } from '../csv'

describe('parseCsv', () => {
  it('쉼표로 칸을 나누고 CRLF·LF 줄바꿈을 모두 읽는다', () => {
    expect(parseCsv('a,b,c\r\n1,2,3\n4,5,6')).toEqual([
      ['a', 'b', 'c'],
      ['1', '2', '3'],
      ['4', '5', '6'],
    ])
  })

  it('큰따옴표 안의 쉼표와 이중 따옴표를 값으로 읽는다', () => {
    expect(parseCsv('"1,250,000","가상 ""카페""",x')).toEqual([['1,250,000', '가상 "카페"', 'x']])
  })

  it('빈 칸과 끝의 빈 줄을 보존하거나 버린다', () => {
    expect(parseCsv(',,\r\n\r\n')).toEqual([['', '', ''], ['']])
  })

  it('맨 앞의 BOM을 지운다', () => {
    expect(parseCsv('\uFEFF거래일시,구분')).toEqual([['거래일시', '구분']])
  })

  it('닫히지 않은 따옴표는 형식 오류다', () => {
    expect(() => parseCsv('a,"b\n1,2')).toThrow(CsvFormatError)
  })

  it('따옴표로 감싼 칸 뒤에 다른 글자가 붙으면 형식 오류다', () => {
    expect(() => parseCsv('"a"b,c')).toThrow(CsvFormatError)
  })
})
