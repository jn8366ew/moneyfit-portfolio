import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { decodeFinancialFile, EncodingError } from '../decode'

const load = (name: string) =>
  new Uint8Array(readFileSync(new URL(`../../../../tests/fixtures/financial-files/${name}`, import.meta.url)))

const utf8 = (text: string) => new TextEncoder().encode(text)

describe('decodeFinancialFile', () => {
  it('현대카드 fixture는 CP949, 하나은행 fixture는 UTF-8 BOM으로 읽는다', () => {
    expect(decodeFinancialFile(load('hyundai-card-a.csv')).encoding).toBe('cp949')
    expect(decodeFinancialFile(load('hana-bank-a.csv')).encoding).toBe('utf-8-bom')
    expect(decodeFinancialFile(load('hyundai-card-a.csv')).text.split('\r\n')[2].startsWith('승인일,승인시각')).toBe(true)
  })

  it('BOM 없는 UTF-8도 읽는다', () => {
    expect(decodeFinancialFile(utf8('거래일시,구분'))).toEqual({ text: '거래일시,구분', encoding: 'utf-8' })
  })

  it('UTF-8도 CP949도 아닌 바이트는 거절한다', () => {
    expect(() => decodeFinancialFile(new Uint8Array([0xff, 0xff, 0xff]))).toThrow(EncodingError)
  })
})

