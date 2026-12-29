// 금융사 CSV를 칸 격자로 읽는다. 구분자는 쉼표, 칸은 큰따옴표로 감쌀 수 있고 ""는 따옴표 한 개다.

export class CsvFormatError extends Error {}

/** 맨 앞 BOM은 지우고, 마지막 줄바꿈 뒤의 빈 줄은 버린다. 중간의 빈 줄은 [''] 한 줄로 남긴다. */
export function parseCsv(text: string): string[][] {
  const source = text.startsWith('\uFEFF') ? text.slice(1) : text
  const rows: string[][] = []
  let row: string[] = []
  let cell = ''
  let quoted = false
  let afterQuote = false
  let i = 0

  const endCell = () => {
    row.push(cell)
    cell = ''
    afterQuote = false
  }
  const endRow = () => {
    endCell()
    rows.push(row)
    row = []
  }

  while (i < source.length) {
    const ch = source[i]
    if (quoted) {
      if (ch === '"') {
        if (source[i + 1] === '"') {
          cell += '"'
          i += 2
          continue
        }
        quoted = false
        afterQuote = true
      } else {
        cell += ch
      }
      i += 1
      continue
    }
    if (ch === ',') {
      endCell()
    } else if (ch === '\r' || ch === '\n') {
      endRow()
      if (ch === '\r' && source[i + 1] === '\n') i += 1
    } else if (afterQuote) {
      throw new CsvFormatError('따옴표로 감싼 칸 뒤에 다른 글자가 있다')
    } else if (ch === '"' && cell === '') {
      quoted = true
    } else {
      cell += ch
    }
    i += 1
  }
  if (quoted) throw new CsvFormatError('닫히지 않은 따옴표가 있다')
  if (cell !== '' || row.length > 0 || afterQuote) endRow()
  return rows
}
