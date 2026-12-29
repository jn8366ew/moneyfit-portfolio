// 파일 미리보기는 브라우저 메모리에서만 처리한다(요청서 13장 · A4). 이 단계의 파서와 화면 코드에
// 네트워크 전송, 서버 함수, 브라우저 영구 저장, 콘솔 기록이 들어오지 않게 막는다.
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const ROOTS = ['src/domain/financial-files', 'src/app/import', 'src/app/history']

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name)
    if (statSync(path).isDirectory()) return sources(path)
    return /\.(ts|tsx)$/.test(name) && !/\.test\.tsx?$/.test(name) ? [path] : []
  })
}

const FORBIDDEN: [string, RegExp][] = [
  ['fetch', /\bfetch\s*\(/],
  ['XMLHttpRequest', /XMLHttpRequest/],
  ['sendBeacon', /sendBeacon/],
  ['WebSocket', /WebSocket/],
  ['서버 함수', /['"]use server['"]/],
  ['localStorage', /localStorage/],
  ['sessionStorage', /sessionStorage/],
  ['indexedDB', /indexedDB/],
  ['console', /\bconsole\./],
]

describe('금융 파일 미리보기의 개인정보 보호', () => {
  const files = ROOTS.flatMap(sources)

  it('검사할 소스가 있다', () => {
    expect(files.length).toBeGreaterThan(3)
  })

  it.each(FORBIDDEN)('%s를 쓰지 않는다', (_, pattern) => {
    const hits = files.filter((file) => pattern.test(readFileSync(file, 'utf8')))
    expect(hits).toEqual([])
  })
})
