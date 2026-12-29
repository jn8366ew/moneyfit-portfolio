import { readFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'
import { MAX_FILE_BYTES, readFinancialFile, unreadableFile } from '../read'

const load = (name: string) =>
  new Uint8Array(readFileSync(new URL(`../../../../tests/fixtures/financial-files/${name}`, import.meta.url)))

const utf8 = (text: string) => new TextEncoder().encode(text)

describe('readFinancialFile', () => {
  it('열 구조로 현대카드와 하나은행 양식을 알아본다', () => {
    const card = readFinancialFile(load('hyundai-card-a.csv'))
    const bank = readFinancialFile(load('hana-bank-a.csv'))
    expect(card.ok && card.statement.institution).toBe('hyundai_card')
    expect(bank.ok && bank.statement.institution).toBe('hana_bank')
    expect(card.ok && card.encoding).toBe('cp949')
  })

  it.each([
    ['지정 양식이 아닌 CSV', utf8('날짜,내용,금액\n2026-03-01,가상,1000\n'), 'unsupported'],
    ['열 순서가 다른 하나은행 파일', utf8('거래일시,적요,구분,출금액,입금액,잔액,거래점\n'), 'unsupported'],
    ['빈 파일', new Uint8Array(), 'empty'],
    ['따옴표가 닫히지 않은 파일', utf8('거래일시,"구분\n'), 'csv'],
    ['인코딩을 알 수 없는 파일', new Uint8Array([0xff, 0xfe, 0xff, 0xff]), 'encoding'],
  ])('%s은 거절하고 이유를 알린다', (_, bytes, reason) => {
    const result = readFinancialFile(bytes)
    expect(result).toMatchObject({ ok: false, reason })
    if (!result.ok) expect(result.message).toMatch(/요\.$/)
  })

  it('크기 상한을 넘는 파일은 읽지 않는다', () => {
    expect(readFinancialFile(new Uint8Array(MAX_FILE_BYTES + 1))).toMatchObject({ ok: false, reason: 'too_large' })
  })

  it('브라우저가 읽지 못한 파일은 다시 선택하라는 실패 결과다', () => {
    const result = unreadableFile()
    expect(result).toMatchObject({ ok: false, reason: 'unreadable' })
    if (!result.ok) expect(result.message).toMatch(/다시 선택해 주세요\.$/)
  })

  it('파일을 읽는 동안 네트워크를 쓰지 않는다', () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
    readFinancialFile(load('hana-bank-a.csv'))
    readFinancialFile(load('hyundai-card-a.csv'))
    expect(fetchSpy).not.toHaveBeenCalled()
    fetchSpy.mockRestore()
  })
})
