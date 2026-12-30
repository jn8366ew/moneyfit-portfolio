import 'server-only'
import { readFileSync } from 'node:fs'
import { dirname, relative, resolve } from 'node:path'
import { SourceMap, type SourceMapPayload } from 'node:module'

/** 이 저장소의 원본 위치. name은 그 줄을 감싼 최상위 함수이고, 확인할 수 없으면 null이다. */
export type Frame = { file: string; name: string | null; line: number }

type RawMap = SourceMapPayload & { sections?: { map: SourceMapPayload }[] }
type LoadedMap = { map: SourceMap; sources: Map<string, string> }

const FRAME = /^\s*at (?:async )?(?:(.+?) (?:\[as [^\]]+\] )?\()?(.+?):(\d+):(\d+)\)?$/
const OWN_SOURCE = /^src\/[\w@()[\]./-]+\.tsx?$/
/** 이 앱의 빌드 결과. Next.js 같은 라이브러리의 소스맵도 원본을 src/로 적으므로 앱 폴더 기준으로 확인한다. */
const BUILD_OUTPUT = /^(.*)\/\.next\/server\//
const DECLARATION = /^(?:export )?(?:default )?(?:async )?(?:function\*? |const |let |class )([A-Za-z_$][\w$]*)/

/** 운영 빌드의 .js 옆에 있는 .js.map을 읽는다. 없거나 깨졌으면 null이다. */
function loadMap(path: string): LoadedMap | null {
  try {
    const raw = JSON.parse(readFileSync(`${path}.map`, 'utf8')) as RawMap
    const sources = new Map<string, string>()
    for (const part of raw.sections?.map((section) => section.map) ?? [raw]) {
      part.sources.forEach((source, i) => source && sources.set(source, part.sourcesContent?.[i] ?? ''))
    }
    return { map: new SourceMap(raw), sources }
  } catch {
    return null
  }
}

/** 압축된 함수명 대신 원본에서 그 줄을 감싼 최상위 선언의 이름을 찾는다. 선언이 이미 끝난 뒤의 줄이면 null이다. */
function enclosingName(source: string, line: number): string | null {
  const lines = source.split(/\r?\n/)
  for (let i = line - 1; i >= 0; i -= 1) {
    const text = lines[i] ?? ''
    const name = DECLARATION.exec(text)?.[1]
    if (name) return name
    // 다른 최상위 문장이나 앞 선언의 끝이다. 여러 줄 매개변수의 끝 줄 `): T {`은 지나간다.
    if (/^[^\s)]/.test(text)) return null
  }
  return null
}

/**
 * 오류의 호출 경로에서 이 저장소 코드의 원본 위치만 돌려준다. 압축된 위치는 소스맵으로 되돌리고,
 * 되돌릴 수 없으면 추측하지 않고 뺀다. 원문 스택과 코드 본문은 돌려주지 않는다.
 */
export function traceOf(error: unknown): Frame[] {
  if (!(error instanceof Error) || typeof error.stack !== 'string') return []
  // 문구에 자료나 가짜 위치가 들어 있을 수 있어 먼저 잘라 낸다.
  const start = error.message ? error.stack.indexOf(error.message) : -1
  const stack = start < 0 ? error.stack : error.stack.slice(start + error.message.length)
  const maps = new Map<string, LoadedMap | null>()
  const ownFile = (root: string, path: string) => {
    const file = relative(root, path).replaceAll('\\', '/')
    return OWN_SOURCE.test(file) ? file : null
  }
  return stack.split('\n').flatMap((text): Frame[] => {
    const match = FRAME.exec(text)
    if (!match) return []
    const path = match[2]!.replace(/^file:\/\/(?:\/(?=[A-Za-z]:))?/, '')
    const line = Number(match[3])
    if (/\.tsx?$/.test(path)) {
      const file = ownFile(process.cwd(), path)
      const name = /^[\w$.]+$/.test(match[1] ?? '') ? match[1]! : null
      return file ? [{ file, name, line }] : []
    }
    const root = BUILD_OUTPUT.exec(path.replaceAll('\\', '/'))?.[1]
    if (root === undefined) return []
    if (!maps.has(path)) maps.set(path, loadMap(path))
    const loaded = maps.get(path)
    const entry = loaded?.map.findEntry(line - 1, Number(match[4]) - 1)
    if (!loaded || !entry || !('originalSource' in entry)) return []
    const file = ownFile(root, resolve(dirname(path), entry.originalSource))
    const original = entry.originalLine + 1
    return file ? [{ file, name: enclosingName(loaded.sources.get(entry.originalSource) ?? '', original), line: original }] : []
  })
}
