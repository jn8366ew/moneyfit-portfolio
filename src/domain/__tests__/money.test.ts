import { describe, expect, it } from 'vitest'
import { formatKrw, parseKrw } from '../money'

describe('parseKrw', () => {
  it('정수 문자열을 bigint로 바꾼다', () => {
    expect(parseKrw('0')).toBe(0n)
    expect(parseKrw('4500')).toBe(4500n)
    expect(parseKrw('-3000')).toBe(-3000n)
  })

  it('사례 21: JS number로 표현할 수 없는 9,007,199,254,740,993원을 정확히 읽는다', () => {
    expect(parseKrw('9007199254740993')).toBe(9007199254740993n)
    expect(formatKrw(parseKrw('9007199254740993'))).toBe('9007199254740993')
  })

  it.each(['', ' ', '4500 ', ' 4500', '4,500', '4500.0', '4.5e3', '1e3', '0x10', '+4500', '-', '-0', '007', '４５００', 'abc', '4500원'])(
    '정수 문자열이 아닌 %j는 거절한다',
    (value) => {
      expect(() => parseKrw(value)).toThrow(TypeError)
    },
  )

  it('문자열이 아닌 값은 거절한다', () => {
    expect(() => parseKrw(4500 as unknown as string)).toThrow(TypeError)
    expect(() => parseKrw(null as unknown as string)).toThrow(TypeError)
  })
})

describe('formatKrw', () => {
  it('bigint를 정수 문자열로 바꾼다', () => {
    expect(formatKrw(0n)).toBe('0')
    expect(formatKrw(4500n)).toBe('4500')
    expect(formatKrw(-3000n)).toBe('-3000')
  })
})
