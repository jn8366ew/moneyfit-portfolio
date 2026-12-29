// 금융사 파일의 바이트를 글자로 바꾼다. 확인된 양식은 현대카드 CP949, 하나은행 UTF-8(BOM)이다.
// 바꿀 수 없는 바이트가 하나라도 있으면 거절한다. 깨진 글자로 거래처를 읽지 않기 위해서다.

export type FileEncoding = 'utf-8-bom' | 'utf-8' | 'cp949'

export class EncodingError extends Error {}

const BOM = [0xef, 0xbb, 0xbf]

function tryDecode(label: string, bytes: Uint8Array): string | null {
  try {
    return new TextDecoder(label, { fatal: true, ignoreBOM: true }).decode(bytes)
  } catch {
    return null
  }
}

export function decodeFinancialFile(bytes: Uint8Array): { text: string; encoding: FileEncoding } {
  if (bytes.length >= 3 && BOM.every((b, i) => bytes[i] === b)) {
    const text = tryDecode('utf-8', bytes.subarray(3))
    if (text === null) throw new EncodingError('UTF-8로 읽을 수 없다')
    return { text, encoding: 'utf-8-bom' }
  }
  const utf8 = tryDecode('utf-8', bytes)
  if (utf8 !== null) return { text: utf8, encoding: 'utf-8' }
  // WHATWG의 euc-kr은 CP949(windows-949)다.
  const cp949 = tryDecode('euc-kr', bytes)
  if (cp949 !== null) return { text: cp949, encoding: 'cp949' }
  throw new EncodingError('UTF-8도 CP949도 아니다')
}
