// 선택하거나 끌어다 놓은 파일을 브라우저 메모리에서 읽는다(요청서 13장). 파일마다 따로 처리해
// 한 파일의 읽기 실패(NotReadableError 등)가 다른 파일의 결과나 '읽는 중' 상태에 번지지 않게 한다.
import { MAX_FILE_BYTES, type ReadResult, readFinancialFile, unreadableFile } from '../../domain/financial-files/read'
import type { PeriodInput } from './statement-view'

export type LoadedFile = { id: string; name: string; result: ReadResult; period: PeriodInput }

/** File 중 여기서 쓰는 부분. 시험에서 읽기 실패를 흉내 내기 위해 좁혀 둔다. */
export type FileLike = Pick<File, 'name' | 'size' | 'arrayBuffer'>

let nextId = 0

async function readResult(file: FileLike): Promise<ReadResult> {
  if (file.size > MAX_FILE_BYTES) return readFinancialFile(new Uint8Array(MAX_FILE_BYTES + 1))
  let buffer: ArrayBuffer
  try {
    buffer = await file.arrayBuffer()
  } catch {
    return unreadableFile()
  }
  return readFinancialFile(new Uint8Array(buffer))
}

export function loadFiles(files: readonly FileLike[]): Promise<LoadedFile[]> {
  return Promise.all(
    files.map(async (file) => ({
      id: `file-${(nextId += 1)}`,
      name: file.name,
      period: { start: '', end: '' },
      result: await readResult(file),
    })),
  )
}

type Handlers = {
  setReading: (reading: boolean) => void
  append: (files: LoadedFile[]) => void
  /** 같은 파일을 다시 고를 수 있게 파일 선택 칸을 비운다. */
  resetInput: () => void
}

/** 읽는 중 표시와 선택 칸은 성공·실패와 상관없이 항상 되돌린다. 기존 목록에는 덧붙이기만 한다. */
export async function addSelectedFiles(list: ArrayLike<FileLike> | null, handlers: Handlers): Promise<void> {
  const files = list ? Array.from(list) : []
  if (files.length === 0) {
    handlers.resetInput()
    return
  }
  handlers.setReading(true)
  try {
    handlers.append(await loadFiles(files))
  } finally {
    handlers.setReading(false)
    handlers.resetInput()
  }
}
