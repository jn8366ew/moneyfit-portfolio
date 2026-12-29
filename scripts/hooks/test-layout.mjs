// 편집 전 검사와 npm run lint가 같은 배치 기준을 사용한다. 경로는 저장소 기준으로 비교한다.
import { globSync, readFileSync, statSync } from 'node:fs'
import { join, posix, relative, resolve } from 'node:path'

const root = resolve(import.meta.dirname, '../..')
const unitExtensions = ['ts', 'tsx', 'mjs']
const testName = /\.(test|spec)\.([cm]?[jt]sx?)$/

function placementError(file) {
  if (!file.startsWith('src/') && !file.startsWith('tests/')) return
  const match = testName.exec(file)
  if (!match || file.startsWith('tests/e2e/')) return

  const name = posix.basename(file, match[0])
  const ext = unitExtensions.includes(match[2]) ? match[2] : 'ts'
  let expected
  if (file.startsWith('tests/api/')) {
    expected = posix.dirname(file) + '/' + name + '.test.ts'
  } else if (file.startsWith('tests/integration/')) {
    expected = posix.dirname(file) + '/' + name + '.test.' + ext
  } else if (file.startsWith('src/') || file.startsWith('tests/support/')) {
    const dir = posix.dirname(file).replace(/\/__tests__$/, '')
    expected = dir + '/__tests__/' + name + '.test.' + ext
  } else {
    return file + ' — 단위·컴포넌트 시험은 기능별 __tests__/, 통합 시험은 tests/integration/에 둔다.'
  }
  if (file !== expected) return file + ' — 시험 경로를 ' + expected + '로 바꾼다.'
}

function editError(file) {
  if (testName.test(file)) return placementError(file)
  // 시험 도우미·자료와 프레임워크 진입점은 기존처럼 구현 파일 검사에서 제외한다.
  if (!/\.[jt]sx?$/.test(file) || /^(tests|\.claude|workflows)\//.test(file)) return
  if (/(^|\/)(types\/|types(?:\.d)?\.ts$)|\.config\./.test(file)) return
  if (/\/(?:(?:layout|page)\.tsx?|(?:loading|error|not-found)\.tsx)$/.test(file)) return

  const { dir, name } = posix.parse(file)
  const base = posix.join(dir, '__tests__', name + '.test.')
  if (unitExtensions.some((ext) => statSync(join(root, base + ext), { throwIfNoEntry: false })?.isFile())) return
  const example = base + (file.endsWith('x') ? 'tsx' : 'ts')
  return `'${name}' 구현 전에 ${example}에 시험을 먼저 작성하세요.`
}

if (process.argv[2] === '--check') {
  for (const path of globSync(['src/**/*.{test,spec}.*', 'tests/**/*.{test,spec}.*'], { cwd: root })) {
    const reason = placementError(path.replaceAll('\\', '/'))
    if (reason) {
      console.error(reason)
      process.exitCode = 1
    }
  }
} else if (process.argv[2] === '--edit') {
  const input = JSON.parse(readFileSync(0, 'utf8'))
  const path = input.tool_input?.file_path
  if (path) {
    const file = relative(root, resolve(input.cwd || process.cwd(), path.replaceAll('\\', '/'))).replaceAll('\\', '/')
    const reason = editError(file)
    if (reason) {
      process.stdout.write(JSON.stringify({
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason: 'TDD GUARD: ' + reason,
        },
      }))
    }
  }
}
