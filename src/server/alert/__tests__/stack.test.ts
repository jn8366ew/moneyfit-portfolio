// 운영 빌드의 압축된 위치를 소스맵으로 되돌리는지, 확인할 수 없으면 추측하지 않는지 본다.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import { traceOf } from '../stack'

vi.mock('server-only', () => ({}))

let root: string
let dir: string
const SOURCE = [
  "import 'server-only'",
  'export async function readVirtual() {',
  '  const run = () => {',
  '    throw new Error()',
  '  }',
  '  run()',
  '}',
  'export const loadVirtual = async () => {',
  '  await readVirtual()',
  '}',
  '',
  'boot()',
].join('\n')

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'mf-stack-'))
  dir = join(root, '.next/server/chunks/ssr')
  mkdirSync(dir, { recursive: true })
  const map = (source: string, mappings: string) => ({ version: 3, sources: [source], sourcesContent: [SOURCE], names: [], mappings })
  // 압축된 한 줄: 0열 → 4행 5열, 10열 → 9행 3열, 20열 → 12행 1열
  const mappings = 'AAGI,UAKF,UAGF'
  writeFileSync(
    join(dir, 'app.js.map'),
    JSON.stringify({ version: 3, sources: [], sections: [{ offset: { line: 0, column: 0 }, map: map('../../../../src/server/db/virtual.ts', mappings) }] }),
  )
  writeFileSync(join(dir, 'lib.js.map'), JSON.stringify(map('../../../../node_modules/lib/src/index.ts', mappings)))
  // Next.js 자체 코드의 소스맵도 원본을 src/server로 적는다.
  const next = join(root, 'node_modules/next/dist/server')
  mkdirSync(next, { recursive: true })
  writeFileSync(join(next, 'base-server.js.map'), JSON.stringify(map('../../src/server/base-server.ts', mappings)))
  writeFileSync(join(dir, 'broken.js.map'), '{')
})
afterAll(() => rmSync(root, { recursive: true, force: true }))

function thrown(message: string, frames: string[]): Error {
  const error = new Error(message)
  error.stack = [`Error: ${message}`, ...frames.map((frame) => `    at ${frame}`)].join('\n')
  return error
}

it('소스맵으로 원본 파일·바깥 함수·줄을 찾고 라이브러리는 건너뛴다', () => {
  const error = thrown('x', [
    `a (${join(dir, 'lib.js')}:1:1)`,
    `n (${join(root, 'node_modules/next/dist/server/base-server.js')}:1:1)`,
    `t (${join(dir, 'app.js')}:1:1)`,
    `async b (${join(dir, 'app.js')}:1:11)`,
    `${join(dir, 'app.js')}:1:21`,
    'process.processTicksAndRejections (node:internal/process/task_queues:105:5)',
  ])
  expect(traceOf(error)).toEqual([
    { file: 'src/server/db/virtual.ts', name: 'readVirtual', line: 4 },
    { file: 'src/server/db/virtual.ts', name: 'loadVirtual', line: 9 },
    // 함수 밖에서 실행된 줄에는 함수명을 지어내지 않는다.
    { file: 'src/server/db/virtual.ts', name: null, line: 12 },
  ])
})

it('소스맵이 없거나 깨졌으면 압축된 위치를 원본처럼 내보내지 않는다', () => {
  expect(traceOf(thrown('x', [`t (${join(dir, 'missing.js')}:1:1)`, `t (${join(dir, 'broken.js')}:1:1)`]))).toEqual([])
  expect(traceOf('가상상점')).toEqual([])
  expect(traceOf(Object.assign(new Error('x'), { stack: undefined }))).toEqual([])
})

it('오류 문구에 섞인 가짜 위치를 읽지 않는다', () => {
  expect(traceOf(thrown('가상상점\n    at secret (C:/x/src/server/db/a.ts:1:1)', []))).toEqual([])
})

it('원본을 바로 실행하면 그 위치를 쓴다', () => {
  const [top] = traceOf(new Error('x'))
  expect(top).toMatchObject({ file: 'src/server/alert/__tests__/stack.test.ts' })
})
