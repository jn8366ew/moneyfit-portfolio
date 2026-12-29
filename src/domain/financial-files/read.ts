// 금융사 파일 한 개를 읽어 기관 양식을 알아보고 거래를 정규화한다. 브라우저 메모리에서만 쓴다.
// 지원 양식은 현대카드 국내 이용내역 CSV와 하나은행 거래내역 CSV뿐이다(요청서 5장).
// 열 이름·순서가 다르면 다른 양식으로 추측하지 않고 거절한다.
import { findHeader } from './common'
import { CsvFormatError, parseCsv } from './csv'
import { EncodingError, type FileEncoding, decodeFinancialFile } from './decode'
import { HANA_BANK_HEADER, type HanaBankStatement, parseHanaBank } from './hana-bank'
import { HYUNDAI_CARD_HEADER, type HyundaiCardStatement, parseHyundaiCard } from './hyundai-card'

/** 실제 하나은행 13개월 파일(1,120건)보다 넉넉한 상한 */
export const MAX_FILE_BYTES = 5 * 1024 * 1024

export type FinancialStatement = HyundaiCardStatement | HanaBankStatement

export type ReadFailure = 'too_large' | 'empty' | 'encoding' | 'csv' | 'unsupported' | 'unreadable'

export type ReadResult =
  | { ok: true; encoding: FileEncoding; statement: FinancialStatement }
  | { ok: false; reason: ReadFailure; message: string }

const MESSAGES: Record<ReadFailure, string> = {
  too_large: '파일이 5MB보다 커서 읽지 않았어요. 조회 기간을 나눠 다시 내려받아 주세요.',
  empty: '빈 파일이에요. 금융사에서 내려받은 CSV를 다시 선택해 주세요.',
  encoding: '글자 인코딩을 읽을 수 없어요. 금융사에서 내려받은 CSV 원본을 그대로 선택해 주세요.',
  csv: 'CSV 형식이 올바르지 않아요. 따옴표가 닫히지 않은 칸이 있어요.',
  unsupported: '지원하는 양식이 아니에요. 현대카드 국내 이용내역 또는 하나은행 거래내역 CSV를 선택해 주세요.',
  unreadable: '브라우저가 파일을 읽지 못했어요. 파일이 옮겨지거나 열려 있는지 확인하고 같은 파일을 다시 선택해 주세요.',
}

const fail = (reason: ReadFailure): ReadResult => ({ ok: false, reason, message: MESSAGES[reason] })

/** 브라우저가 파일 내용을 넘겨주지 못한 경우(NotReadableError 등). 파일별로 표시하고 다시 선택하게 한다. */
export const unreadableFile = (): ReadResult => fail('unreadable')

export function readFinancialFile(bytes: Uint8Array): ReadResult {
  if (bytes.length > MAX_FILE_BYTES) return fail('too_large')
  if (bytes.length === 0) return fail('empty')
  let decoded: ReturnType<typeof decodeFinancialFile>
  try {
    decoded = decodeFinancialFile(bytes)
  } catch (error) {
    if (error instanceof EncodingError) return fail('encoding')
    throw error
  }
  if (decoded.text.trim() === '') return fail('empty')
  let grid: string[][]
  try {
    grid = parseCsv(decoded.text)
  } catch (error) {
    if (error instanceof CsvFormatError) return fail('csv')
    throw error
  }
  if (findHeader(grid, HYUNDAI_CARD_HEADER) >= 0) {
    return { ok: true, encoding: decoded.encoding, statement: parseHyundaiCard(grid) }
  }
  if (findHeader(grid, HANA_BANK_HEADER) >= 0) {
    return { ok: true, encoding: decoded.encoding, statement: parseHanaBank(grid) }
  }
  return fail('unsupported')
}
