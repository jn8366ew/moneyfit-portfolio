// test:db가 어느 스택을 대상으로 무엇을 실행할지 정한다.
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const CLI = resolve(fileURLToPath(import.meta.url), '../../../node_modules/supabase/dist/supabase.js')

/** 이 스택이 쓰는 포트. supabase/config.toml의 [api]·[db] port와 같고, cliEnv가 CLI에 고정한다. */
export const STACK_PORTS = { api: 55321, db: 55322 }

/**
 * 체크아웃 경로마다 다른 프로젝트 ID. 다른 폴더의 스택과 컨테이너·볼륨 이름이 겹치지 않는다.
 * @param {string} root
 */
export function projectId(root) {
  const path = resolve(root)
  // Windows에서는 대소문자가 달라도 같은 폴더다.
  const key = process.platform === 'win32' ? path.toLowerCase() : path
  return `moneyfit-test-${createHash('sha256').update(key).digest('hex').slice(0, 8)}`
}

/** 실수로 운영 DB에 붙지 않게 접속과 초기화 전에 부른다. @param {string} url */
export function assertLocalUrl(url) {
  const hostname = URL.canParse(url) ? new URL(url).hostname : ''
  if (hostname !== '127.0.0.1' && hostname !== 'localhost') {
    // 주소에 비밀번호가 있을 수 있어 호스트만 알린다.
    throw new Error(`로컬 스택이 아닌 주소입니다: ${hostname || '(읽을 수 없는 주소)'}`)
  }
}

/**
 * CLI가 알려 준 주소가 이 스택의 것인지 초기화 전에 확인한다. 포트가 다르면 다른 로컬 프로젝트일 수 있다.
 * @param {string} url
 * @param {number} port
 */
export function assertStackUrl(url, port) {
  assertLocalUrl(url)
  const actual = new URL(url).port
  if (actual !== String(port)) throw new Error(`이 스택의 포트(${port})가 아닙니다: ${actual || '(없음)'}`)
}

/** @param {string} host Docker 엔진 주소 */
export function assertLocalEngine(host) {
  if (!/^(npipe:\/{4}\.\/pipe\/|unix:\/{3}(?!\/))/.test(host)) {
    throw new Error('이 컴퓨터의 Docker 엔진(npipe, unix 소켓)만 쓸 수 있습니다.')
  }
}

/**
 * CLI에 넘길 환경 변수. 셸의 SUPABASE_*를 빼고 대상 프로젝트, 포트, 접속 호스트, Docker 엔진을 고정한다.
 * 호스트와 API 주소를 고정하지 않으면 CLI가 시작할 때 환경 파일이 지정한 다른 서버에 접속한다.
 * 직접 지정한 SUPABASE_* 변수는 환경 파일(supabase/.env, .env, .env.local)과 config.toml보다 우선한다.
 * @param {NodeJS.ProcessEnv} env
 * @param {string} root
 * @param {string} dockerHost
 * @returns {NodeJS.ProcessEnv}
 */
export function cliEnv(env, root, dockerHost) {
  const rest = Object.fromEntries(Object.entries(env).filter(([name]) => !/^SUPABASE_/i.test(name)))
  return {
    ...rest,
    SUPABASE_PROJECT_ID: projectId(root),
    SUPABASE_API_PORT: String(STACK_PORTS.api),
    SUPABASE_DB_PORT: String(STACK_PORTS.db),
    SUPABASE_SERVICES_HOSTNAME: '127.0.0.1',
    SUPABASE_API_EXTERNAL_URL: `http://127.0.0.1:${STACK_PORTS.api}`,
    DOCKER_HOST: dockerHost,
  }
}

/**
 * Node로 실행할 Supabase CLI 인수
 * @param {string} root
 * @param {string[]} args
 */
export function cliArgs(root, args) {
  return [CLI, ...args, '--workdir', root, '--agent', 'no']
}

/**
 * 모두 동시에 실행하고 끝날 때까지 기다린다. 실행하지 못한 작업도 실패한 결과로 돌려준다.
 * @param {{ name: string, command: string, args: string[], env: NodeJS.ProcessEnv }[]} jobs
 * @returns {Promise<{ name: string, code: number, output: string }[]>} output은 stdout과 stderr를 나온 순서로 합친 것이다
 */
export function runJobs(jobs) {
  return Promise.all(
    jobs.map(
      ({ name, command, args, env }) =>
        new Promise((done) => {
          let output = ''
          const child = spawn(command, args, { env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
          for (const stream of [child.stdout, child.stderr]) {
            stream.setEncoding('utf8').on('data', (text) => (output += text))
          }
          child.on('error', (error) => done({ name, code: 1, output: `${output}${error.message}\n` }))
          child.on('close', (code) => done({ name, code: code ?? 1, output }))
        }),
    ),
  )
}

/**
 * 실행할 테스트 파일을 계층별로 고른다. 경로는 저장소 루트 기준이고 구분자는 `/`다.
 * @param {string[]} args
 * @param {{ pgtap: string[], api: string[] }} files
 */
export function selectTests(args, files) {
  if (args.length === 0) {
    if (files.pgtap.length === 0) throw new Error('pgTAP 테스트 파일이 없습니다(supabase/tests).')
    if (files.api.length === 0) throw new Error('API 테스트 파일이 없습니다(tests/api).')
    return files
  }
  const wanted = args.map((arg) => arg.replaceAll('\\', '/').replace(/^\.\//, ''))
  const missing = wanted.filter((path) => !files.pgtap.includes(path) && !files.api.includes(path))
  if (missing.length > 0) throw new Error(`맞는 테스트 파일이 없습니다: ${missing.join(', ')}`)
  return {
    pgtap: files.pgtap.filter((path) => wanted.includes(path)),
    api: files.api.filter((path) => wanted.includes(path)),
  }
}

/** 이름 뒤에 값이 오는 모양. JSON, 문자열 안의 JSON(\"), 객체, 환경 변수, 주소의 값을 함께 찾는다. */
const VALUE = String.raw`["'\\]*\s*[:=]\s*\S`
/** @param {string} names */
const field = (names) => `(?:${names})${VALUE}`
/** @param {string[]} parts */
const anyOf = (...parts) => new RegExp(parts.join('|'), 'i')

/**
 * 화면과 로그에 남기면 안 되는 값. 찾은 값이 아니라 종류만 알린다.
 * 코드의 이름(refreshToken, amountKrw)과 DB·API의 이름(refresh_token, amount_krw, p_amount)을 함께 찾도록 이름의 끝부분으로 고른다.
 * @type {[string, RegExp][]}
 */
const SENSITIVE = [
  ['토큰', /eyJ[\w-]{10,}\.eyJ|\bBearer\s+[\w.-]{8,}|\bsb_(?:publishable|secret)_\w+/i],
  [
    '인증 정보',
    anyOf(
      String.raw`\bmf-(?:access|refresh|pkce|sid)(?:=[^;\s]|["'\\]+\s*[:,]\s*\S)`,
      String.raw`\w+:\/\/[^\s/:@]+:[^\s/@]+@`,
      field('password|secret|token|verifier|api_?key|auth_?code|email'),
      // 로그인 콜백의 인증 코드. 오류 코드(code: 'STALE_LEDGER')와 달리 주소의 값이거나 UUID다.
      String.raw`[?&]code=[^&\s]`,
      String.raw`\bcode["'\\]*\s*[:=]\s*["'\\]*[0-9a-f]{8}-[0-9a-f]{4}-`,
    ),
  ],
  // 시험 자료의 거래처와 메모는 모두 ‘가상’으로 시작한다. 시험 제목에 쓰는 말만 뺀다.
  ['거래처', /가상(?! ?(?:CSV|파일|자료|데이터|사례|값|행))/],
  [
    '거래 내용',
    anyOf(
      String.raw`Failing row contains|\bKey \(.*?\)=\(`,
      field('krw|amounts?|balance|merchant(?:_?(?:raw|key))?|approval_?no'),
      String.raw`(?:\b|_|\bnew)${field('note|memo|alias')}`,
      String.raw`\d{4}[-.년]\s?\d{1,2}[-.월]\s?\d{1,2}일?,.*,|(?:\d{1,3}(?:,\d{3})+|\d{4,})\s*원`,
    ),
  ],
]
const plain = (/** @type {string} */ text) => text.replace(/\u001b\[[0-9;?]*[A-Za-z]/g, '')

/** 출력에 섞인 위험한 값의 종류. @param {string} text */
export function findSensitive(text) {
  // 다른 주소의 값으로 담기면 구분 기호가 %3D처럼 바뀐다.
  const visible = plain(text).replace(/%(?:22|26|27|3A|3D|3F)/gi, decodeURIComponent)
  return SENSITIVE.filter(([, pattern]) => pattern.test(visible)).map(([kind]) => kind)
}

/** 실패 출력에서 남길 수 있는 정보. 값이 들어가는 줄(기대값, 받은 값, 코드 조각)은 형식을 몰라도 빠지도록 남길 것만 고른다. */
const KEPT = [
  /^\s*((?:FAIL|✗|✘|×|x)\s+.+)$/,
  /(Failed test(?: \d+)?: ".*")/,
  /(Error: expect\((?:locator|page|received)?\)\.(?:(?:not|resolves|rejects)\.)*\w+\((?:expected)?\) failed)/,
  /((?:supabase|tests|src|scripts)[\\/][\w./\\-]+\.(?:tsx?|m[jt]s|sql):\d+(?::\d+)?)/,
  /(violates [\w -]+ constraint "\w+")/,
  /(ERROR: +(?:column|relation|function|permission denied) [\w "().,]*)/,
  /(SQLSTATE:? \w{5})\b/,
  /^\s*(Applying migration [\w.]+)/,
  /^\s*(At statement: \d+)/,
  /^\s*(Test Files\s.*|Tests\s.*|Files=.*|Result: \w+|Failed \d+\/\d+ subtests|\d+ (?:failed|passed|flaky|did not run)\b.*)$/,
]

/** 실패한 도구의 출력에서 어디서 실패했는지만 남긴다. @param {string} output */
export function summarizeFailure(output) {
  const kept = plain(output)
    .split(/\r?\n/)
    .flatMap((line) => KEPT.flatMap((pattern) => pattern.exec(line)?.[1].trimEnd() ?? []))
    // 제목에 값이 섞이면 제목을 버린다. pgTAP은 다른 위치 정보가 없어 번호를 남긴다.
    .flatMap((line) => (findSensitive(line).length === 0 ? line : (/^Failed test \d+/.exec(line)?.[0] ?? [])))
  // 시험 제목 줄에서 다시 찾은 위치처럼 겹치는 줄은 한 번만 쓴다.
  const lines = [...new Set(kept)].slice(0, 200)
  return lines.length > 0 ? lines.join('\n') : '보여 줄 수 있는 실패 위치가 없습니다. 시험 파일을 하나씩 지정해 범위를 좁히세요.'
}

/**
 * 한 계층의 결과를 출력해도 되는 글로 바꾼다. 통과한 출력에 위험한 값이 있으면 앱이나 시험이 로그로 흘린 것이므로 실패다.
 * @param {{ name: string, code: number, output: string }} result
 */
export function reportJob({ name, code, output }) {
  const found = findSensitive(output)
  if (code === 0 && found.length === 0) return { ok: true, text: `\n=== ${name} 테스트: 통과 ===\n${output.trim()}` }
  const leaked = found.length > 0 ? `\n출력에 남기면 안 되는 값이 있어 원문을 숨겼습니다: ${found.join(', ')}` : ''
  const status = code === 0 ? '실패(출력 안전성)' : `실패(종료 코드 ${code})`
  return { ok: false, text: `\n=== ${name} 테스트: ${status} ===${leaked}\n${summarizeFailure(output)}` }
}

/** 스크립트 자신의 오류 문구. 도구의 출력이 섞였으면 숨긴다. @param {unknown} error */
export function safeMessage(error) {
  const message = error instanceof Error ? error.message : String(error)
  return findSensitive(message).length === 0 ? message : '오류 내용에 남기면 안 되는 값이 있어 숨겼습니다.'
}
