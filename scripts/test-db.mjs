// 이 체크아웃 전용 로컬 스택에서 pgTAP과 API 테스트를 실행한다. 실행할 때마다 DB를 초기화한다.
// 사용법: npm run test:db [-- 파일경로...] · 브라우저 핵심 경로: npm run test:e2e · 스택과 자료 지우기: npm run test:db:stop
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, readdirSync } from 'node:fs'
import { createServer } from 'node:net'
import { availableParallelism } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { assertLocalEngine, assertStackUrl, cliArgs, cliEnv, findSensitive, projectId, reportJob, runJobs, safeMessage, selectTests, STACK_PORTS, summarizeFailure } from './lib/test-stack.mjs'

const ROOT = resolve(fileURLToPath(import.meta.url), '../..')
// 이 포트를 잡고 있는 동안만 스택을 쓴다. 프로세스가 죽으면 OS가 풀어 준다.
const LOCK_PORT = 55329
const READY_WAIT_MS = 60_000
const RECOVERY = '`npm run test:db:stop`으로 스택을 지우고 다시 실행하세요.'

async function acquireLock() {
  const server = createServer()
  await new Promise((done, fail) => {
    server.once('error', () => fail(new Error(`다른 test:db가 실행 중입니다(${LOCK_PORT} 포트). 끝난 뒤 다시 실행하세요.`)))
    server.listen({ port: LOCK_PORT, host: '127.0.0.1', exclusive: true }, () => done(undefined))
  })
  return server
}

/** 지금 선택된 Docker 엔진. 실행 도중 컨텍스트가 바뀌어도 여기서 확인한 엔진만 쓴다. */
function readDockerHost() {
  const args = ['context', 'inspect', '--format', '{{.Endpoints.docker.Host}}']
  const host = execFileSync('docker', args, { encoding: 'utf8', windowsHide: true }).trim()
  assertLocalEngine(host)
  return host
}

/**
 * Supabase CLI를 실행한다. stdout에는 키가 나올 수 있어 출력하지 않고 돌려준다. 진행 기록(stderr)은 끝난 뒤 검사하고 보여 준다.
 * @param {NodeJS.ProcessEnv} env
 * @param {string[]} args
 * @param {boolean} quiet
 */
function supabase(env, args, quiet = false) {
  const options = { cwd: ROOT, env, encoding: /** @type {const} */ ('utf8'), windowsHide: true, maxBuffer: 64 * 1024 * 1024 }
  const { status, stdout, stderr } = spawnSync(process.execPath, cliArgs(ROOT, args), { ...options, stdio: ['ignore', 'pipe', 'pipe'] })
  const ok = status === 0
  const log = (stderr ?? '').trim()
  if (!quiet && log) console.error(ok && findSensitive(log).length === 0 ? log : summarizeFailure(log))
  return { ok, stdout }
}

/** @param {NodeJS.ProcessEnv} env */
function readConnection(env) {
  const { ok, stdout } = supabase(env, ['status', '-o', 'json'], true)
  if (!ok) return null
  let status
  try {
    status = JSON.parse(stdout)
  } catch {
    // JSON 오류 문구에는 키가 든 원문 일부가 들어간다.
    throw new Error(`스택의 접속 정보를 읽지 못했습니다. ${RECOVERY}`)
  }
  const { API_URL, DB_URL, PUBLISHABLE_KEY } = status
  return { apiUrl: API_URL, dbUrl: DB_URL, publishableKey: PUBLISHABLE_KEY }
}

/** @param {NodeJS.ProcessEnv} env */
function prepareDatabase(env) {
  if (!readConnection(env)) {
    console.log('로컬 스택을 시작합니다. 처음에는 이미지를 받느라 몇 분 걸립니다.')
    if (!supabase(env, ['start']).ok) {
      throw new Error(`스택을 시작하지 못했습니다. 다른 체크아웃의 스택이 포트를 쓰고 있으면 그 폴더에서, 아니면 여기서 ${RECOVERY}`)
    }
  }
  const connection = readConnection(env)
  if (!connection) throw new Error(`스택의 접속 정보를 읽지 못했습니다. ${RECOVERY}`)
  assertStackUrl(connection.dbUrl, STACK_PORTS.db)
  assertStackUrl(connection.apiUrl, STACK_PORTS.api)
  if (!supabase(env, ['db', 'reset']).ok) {
    throw new Error(`DB를 초기화하지 못했습니다. 마이그레이션 오류가 아니면 ${RECOVERY}`)
  }
  return connection
}

/** 초기화 뒤 다시 시작한 Auth와 PostgREST가 응답할 때까지 기다린다. */
async function waitUntilReady({ apiUrl, publishableKey }) {
  const deadline = Date.now() + READY_WAIT_MS
  for (const path of ['/auth/v1/health', '/rest/v1/']) {
    for (;;) {
      const response = await fetch(apiUrl + path, { headers: { apikey: publishableKey } }).catch(() => null)
      if (response && response.status < 500) break
      if (Date.now() > deadline) throw new Error(`로컬 API가 응답하지 않습니다(${path}). ${RECOVERY}`)
      await sleep(200)
    }
  }
}

/**
 * @param {string} directory
 * @param {RegExp} pattern
 */
function listFiles(directory, pattern) {
  if (!existsSync(join(ROOT, directory))) return []
  return readdirSync(join(ROOT, directory), { recursive: true, encoding: 'utf8' })
    .map((path) => `${directory}/${path.replaceAll('\\', '/')}`)
    .filter((path) => pattern.test(path))
    .sort()
}

async function main() {
  const args = process.argv.slice(2)
  const stop = args.length === 1 && args[0] === '--stop'
  const e2e = args.length === 1 && args[0] === '--e2e'
  const files = { pgtap: listFiles('supabase/tests', /\.(sql|pg)$/), api: listFiles('tests/api', /\.test\.ts$/) }
  const tests = stop ? null : e2e ? { pgtap: [], api: [] } : selectTests(args, files)
  const lock = await acquireLock()
  try {
    const env = cliEnv(process.env, ROOT, readDockerHost())
    if (!tests) {
      if (!supabase(env, ['stop', '--no-backup']).ok) throw new Error('스택을 내리지 못했습니다.')
      console.log(`${projectId(ROOT)} 스택과 자료를 지웠습니다.`)
      return true
    }
    const connection = prepareDatabase(env)
    await waitUntilReady(connection)
    const testEnv = {
      ...env,
      MONEYFIT_TEST_API_URL: connection.apiUrl,
      MONEYFIT_TEST_DB_URL: connection.dbUrl,
      MONEYFIT_TEST_PUBLISHABLE_KEY: connection.publishableKey,
    }
    const jobs = []
    if (e2e) {
      const playwright = join(ROOT, 'node_modules', '@playwright', 'test', 'cli.js')
      jobs.push({ name: 'E2E', command: process.execPath, args: [playwright, 'test', '--config', join(ROOT, 'playwright.config.ts')], env: testEnv })
    }
    if (tests.pgtap.length > 0) {
      const workers = String(Math.min(8, availableParallelism()))
      const paths = tests.pgtap.map((path) => join(ROOT, path))
      jobs.push({ name: 'pgTAP', command: process.execPath, args: cliArgs(ROOT, ['test', 'db', '--jobs', workers, ...paths]), env })
    }
    if (tests.api.length > 0) {
      const vitest = join(ROOT, 'node_modules', 'vitest', 'vitest.mjs')
      jobs.push({
        name: 'API',
        command: process.execPath,
        args: [vitest, 'run', '--root', ROOT, '--config', 'vitest.api.config.mts', ...tests.api],
        env: testEnv,
      })
    }
    const reports = (await runJobs(jobs)).map(reportJob)
    for (const { text } of reports) console.log(text)
    return reports.every(({ ok }) => ok)
  } finally {
    lock.close()
  }
}

try {
  process.exitCode = (await main()) ? 0 : 1
} catch (error) {
  console.error(`test:db 실패: ${safeMessage(error)}`)
  process.exitCode = 1
}
