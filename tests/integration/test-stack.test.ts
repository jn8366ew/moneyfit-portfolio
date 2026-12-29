import { spawn } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { assertLocalEngine, assertStackUrl, cliArgs, cliEnv, findSensitive, projectId, reportJob, runJobs, safeMessage, selectTests, STACK_PORTS, summarizeFailure } from '../../scripts/lib/test-stack.mjs'

describe('체크아웃별 프로젝트 ID', () => {
  it('같은 폴더에서는 항상 같고 다른 폴더에서는 다르다', () => {
    const id = projectId('/work/moneyfit')
    expect(id).toMatch(/^moneyfit-test-[0-9a-f]{8}$/)
    expect(projectId('/work/moneyfit/')).toBe(id)
    expect(projectId('/work/moneyfit-2')).not.toBe(id)
  })

  it.runIf(process.platform === 'win32')('Windows에서는 대소문자와 구분자가 달라도 같은 폴더다', () => {
    expect(projectId('c:/Work/MoneyFit')).toBe(projectId('C:\\work\\moneyfit'))
  })
})

describe('Docker 엔진 확인', () => {
  it.each(['npipe:////./pipe/docker_engine', 'unix:///var/run/docker.sock'])('이 컴퓨터의 %s을(를) 허용한다', (host) => {
    expect(() => assertLocalEngine(host)).not.toThrow()
  })

  it.each(['tcp://10.0.0.5:2375', 'ssh://user@server', 'npipe:////server/pipe/docker_engine', 'unix:////server/docker.sock', ''])(
    '다른 컴퓨터일 수 있는 %j을(를) 거절한다',
    (host) => {
      expect(() => assertLocalEngine(host)).toThrow('이 컴퓨터의 Docker')
    },
  )
})

describe('스택 주소 확인', () => {
  it('이 스택의 포트를 쓰는 로컬 주소만 허용한다', () => {
    expect(() => assertStackUrl('http://127.0.0.1:55321', 55321)).not.toThrow()
    expect(() => assertStackUrl('postgresql://user:pw@127.0.0.1:55322/postgres', 55322)).not.toThrow()
  })

  it('다른 로컬 프로젝트의 포트와 로컬이 아닌 주소를 거절한다', () => {
    expect(() => assertStackUrl('http://127.0.0.1:54321', 55321)).toThrow('54321')
    expect(() => assertStackUrl('postgresql://user:pw@127.0.0.1:54322/postgres', 55322)).toThrow('54322')
    expect(() => assertStackUrl('http://127.0.0.1', 55321)).toThrow('포트')
    expect(() => assertStackUrl('https://abc.supabase.co:55321', 55321)).toThrow('로컬 스택이 아닌')
  })
})

describe('실제 CLI가 고르는 프로젝트', () => {
  // 54321·54322는 다른 로컬 Supabase 프로젝트가 쓰는 CLI 기본 포트다.
  const OTHER = 'SUPABASE_PROJECT_ID=other-project\nSUPABASE_API_PORT=54321\nSUPABASE_DB_PORT=54322\n'
  // CLI가 시작할 때 접속하는 DB 호스트와 API 주소다. .invalid는 실제로 풀리지 않는 이름이다.
  const REMOTE = 'SUPABASE_SERVICES_HOSTNAME=other-server.invalid\nSUPABASE_API_EXTERNAL_URL=https://other-server.invalid\n'
  let directory: string
  let engine: Server
  let host: string
  let seen: string[]
  let running: boolean

  // 실제 Docker 대신 요청만 받아 적는 엔진이다.
  beforeEach(async () => {
    directory = mkdtempSync(join(tmpdir(), 'mf-cli-'))
    mkdirSync(join(directory, 'supabase'))
    copyFileSync('supabase/config.toml', join(directory, 'supabase', 'config.toml'))
    seen = []
    running = false
    engine = createServer((req, res) => {
      const { method, url } = req
      if (!url?.endsWith('/_ping')) seen.push(`${method} ${decodeURIComponent(url ?? '')}`)
      let body = ''
      req.on('data', (chunk) => (body += chunk))
      req.on('end', () => {
        if (body) seen.push(body)
        if (url?.endsWith('/_ping')) return res.writeHead(200, { 'api-version': '1.47', ostype: 'linux' }).end()
        const json = (status: number, value: unknown) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(value))
        if (!running) return json(404, { message: 'none' })
        // status가 접속 정보를 내도록 이 프로젝트의 컨테이너가 모두 켜져 있다고 답한다.
        if (/\/containers\/[^/]+\/json/.test(url ?? '')) return json(200, { State: { Running: true, Status: 'running' } })
        json(200, ['db', 'kong', 'auth', 'rest'].map((name) => ({ Id: name, Names: [`/supabase_${name}_${projectId(directory)}`], State: 'running' })))
      })
    })
    const windows = process.platform === 'win32'
    const path = windows ? `//./pipe/mf-cli-${process.pid}-${Date.now()}` : join(directory, 'engine.sock')
    host = `${windows ? 'npipe' : 'unix'}://${path}`
    await new Promise<void>((done) => engine.listen(path, done))
  })

  /** 다른 프로젝트를 가리키는 셸에서 실제 CLI를 실행하고 stdout을 돌려준다. */
  function runCli(command: string[]) {
    const shell = {
      ...process.env,
      SUPABASE_PROJECT_ID: 'other-project',
      SUPABASE_API_PORT: '54321',
      supabase_db_port: '54322',
      SUPABASE_SERVICES_HOSTNAME: 'other-server.invalid',
      SUPABASE_API_EXTERNAL_URL: 'https://other-server.invalid',
    }
    const env = cliEnv(shell, directory, host)
    return new Promise<string>((done, fail) => {
      let stdout = ''
      const child = spawn(process.execPath, cliArgs(directory, command), { cwd: directory, env, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true })
      child.stdout.setEncoding('utf8').on('data', (text) => (stdout += text))
      child.on('error', fail).on('close', () => done(stdout))
    })
  }

  afterEach(() => {
    engine.close()
    engine.closeAllConnections()
    rmSync(directory, { recursive: true, force: true })
  })

  it.each([[['status']], [['start']], [['db', 'reset']], [['stop', '--no-backup']]])(
    '셸과 환경 파일이 다른 프로젝트를 가리켜도 %j은(는) 이 체크아웃의 프로젝트만 찾는다',
    { timeout: 60_000 },
    async (command) => {
      writeFileSync(join(directory, 'supabase', '.env'), OTHER)
      writeFileSync(join(directory, '.env.local'), OTHER)
      await runCli(command)
      const requests = seen.join('\n')
      expect(requests).toContain(projectId(directory))
      expect(requests).not.toContain('other-project')
      // 체크아웃 표시가 빠진 공용 이름이 하나라도 있으면 다른 폴더의 스택을 건드릴 수 있다.
      expect(requests.replaceAll(projectId(directory), '')).not.toContain('moneyfit-test')
    },
  )

  it('셸과 환경 파일이 다른 프로젝트의 포트를 가리켜도 실제 CLI는 이 스택의 주소를 돌려준다', { timeout: 60_000 }, async () => {
    for (const file of ['supabase/.env', '.env', '.env.local']) writeFileSync(join(directory, file), OTHER)
    running = true
    const { API_URL, DB_URL } = JSON.parse(await runCli(['status', '-o', 'json']))
    expect(new URL(API_URL).port).toBe(String(STACK_PORTS.api))
    expect(new URL(DB_URL).port).toBe(String(STACK_PORTS.db))
    expect(() => assertStackUrl(API_URL, STACK_PORTS.api)).not.toThrow()
    expect(() => assertStackUrl(DB_URL, STACK_PORTS.db)).not.toThrow()
  })

  it('환경 파일이 다른 서버를 가리켜도 실제 CLI는 이 컴퓨터의 DB와 API 주소만 쓴다', { timeout: 60_000 }, async () => {
    for (const file of ['supabase/.env', '.env', '.env.local']) writeFileSync(join(directory, file), REMOTE)
    running = true
    const stdout = await runCli(['status', '-o', 'json'])
    expect(stdout).not.toContain('other-server')
    const { API_URL, DB_URL } = JSON.parse(stdout)
    expect(API_URL).toBe(`http://127.0.0.1:${STACK_PORTS.api}`)
    expect(new URL(DB_URL).host).toBe(`127.0.0.1:${STACK_PORTS.db}`)
  })
})

describe('두 계층 실행', () => {
  const node = (name: string, script: string) => ({ name, command: process.execPath, args: ['-e', script], env: process.env })

  it('동시에 실행하고 종료 코드와 출력을 모두 돌려준다', async () => {
    const started = Date.now()
    const wait = 'setTimeout(() => {}, 1500)'
    const results = await runJobs([
      node('가', `console.log('하나'); ${wait}`),
      node('나', `console.error('둘'); process.exitCode = 3; ${wait}`),
    ])
    expect(Date.now() - started).toBeLessThan(2900)
    expect(results).toEqual([
      { name: '가', code: 0, output: '하나\n' },
      { name: '나', code: 3, output: '둘\n' },
    ])
  })

  it('한 계층을 실행하지 못해도 다른 계층의 결과를 돌려주고 실패로 표시한다', async () => {
    const [missing, ok] = await runJobs([{ ...node('없음', ''), command: 'no-such-command-mf' }, node('있음', "console.log('통과')")])
    expect(missing.code).not.toBe(0)
    expect(missing.output).toContain('no-such-command-mf')
    expect(ok).toEqual({ name: '있음', code: 0, output: '통과\n' })
  })
})

describe('실행할 테스트 선택', () => {
  const files = { pgtap: ['supabase/tests/a_test.sql', 'supabase/tests/b_test.sql'], api: ['tests/api/a.test.ts'] }

  it('인수가 없으면 두 계층을 모두 고르고, 한 계층에 파일이 없으면 실패한다', () => {
    expect(selectTests([], files)).toEqual(files)
    expect(() => selectTests([], { ...files, api: [] })).toThrow('tests/api')
    expect(() => selectTests([], { ...files, pgtap: [] })).toThrow('supabase/tests')
  })

  it('파일을 주면 그 파일이 속한 계층만 고른다', () => {
    expect(selectTests(['supabase/tests/b_test.sql'], files)).toEqual({ pgtap: ['supabase/tests/b_test.sql'], api: [] })
    expect(selectTests(['./tests/api/a.test.ts'], files)).toEqual({ pgtap: [], api: ['tests/api/a.test.ts'] })
    expect(selectTests(['tests\\api\\a.test.ts'], files)).toEqual({ pgtap: [], api: ['tests/api/a.test.ts'] })
  })

  it('맞는 파일이 없는 인수가 하나라도 있으면 실패한다', () => {
    expect(() => selectTests(['tests/api/a.test.ts', 'tests/api/none.test.ts'], files)).toThrow('none.test.ts')
    expect(() => selectTests(['--passWithNoTests'], files)).toThrow()
  })
})

describe('출력 안전성', () => {
  // 모두 지어낸 값이다. 실제 도구가 내보내는 모양만 같다.
  const JWT = `eyJ${'a'.repeat(20)}.eyJ${'b'.repeat(20)}.${'c'.repeat(20)}`
  const LEAKS: [string, string][] = [
    ['토큰', JWT],
    ['끊어 색칠한 토큰', `eyJ${'a'.repeat(8)}\u001b[32m${'a'.repeat(12)}.eyJ${'b'.repeat(20)}`],
    ['인증 헤더', 'authorization: Bearer abcdefghijklmnop'],
    ['세션 쿠키', 'cookie: mf-refresh=abcdef123456'],
    ['관리 키', `sb_${'secret'}_abcdefghijklmnop`],
    ['접속 주소', 'connect postgresql://postgres:postgres@127.0.0.1:55322/postgres'],
    ['비밀번호', '{"password":"abcd1234"}'],
    ['거래처', "Received: '가상서점'"],
    ['띄어 쓴 거래처', 'Received: "가상 카페"'],
    ['행 원문', 'DETAIL:  Failing row contains (a0000000, 2026-03-16, 4500, null).'],
    ['키 원문', 'DETAIL:  Key (merchant)=(어떤 상점) already exists.'],
    ['거래 행', '2026-03-16,9:00,본인,어떤 상점,"4,500",일시불'],
    ['거래 객체', "{ merchant: '어떤 상점', amount_krw: 4500 }"],
    ['메모', '"note": "병원 다녀온 날"'],
    ['금액', 'Expected: 1,250,000원'],
    ['쉼표 없는 금액', 'Expected: 1250000원'],
    ['로그인 콜백의 인증 코드', 'GET /auth/callback?code=DEMO_VALUE_0088 307 in 11ms'],
    ['뒤에 붙은 인증 코드', 'GET /auth/callback?next=home&code=DEMO_VALUE_0088 307'],
    ['주소에 다시 담긴 인증 코드', 'GET /login?next=%2Fauth%2Fcallback%3Fcode%3DDEMO_VALUE_0088 307'],
    ['객체로 찍힌 인증 코드', "{ code: 'a0000000-0000-4000-8000-000000000088' }"],
    ['교환 요청의 인증 코드', '{"auth_code":"DEMO_VALUE_0088","code_verifier":"DEMO_VALUE_0088"}'],
    ['코드의 갱신 토큰', '{"refreshToken":"DEMO_VALUE_0088"}'],
    ['코드의 접근 토큰', "{ accessToken: 'DEMO_VALUE_0088' }"],
    ['새 토큰', 'newToken=DEMO_VALUE_0088'],
    ['두 번 감싼 JSON의 토큰', String.raw`"{\"refreshToken\":\"DEMO_VALUE_0088\"}"`],
    ['PKCE 검증값', "codeVerifier: 'DEMO_VALUE_0088'"],
    ['쿠키 객체', "{ name: 'mf-refresh', value: 'DEMO_VALUE_0088' }"],
    ['코드의 금액', '{"amountKrw":"512345","day":"2026-03-01"}'],
    ['원래 금액', "{ originalAmount: '512345' }"],
    ['DB의 원래 금액', 'original_amount=512345'],
    ['출금 합계', '{"outflowKrw":"512345"}'],
    ['소비 증감', "spendingDeltaKrw: '512345'"],
    ['DB의 소비', '"spend_krw": 512345'],
    ['거래처 기억의 키', "merchantKey: '어떤 상점'"],
    ['DB의 거래처 키', '"merchant_key":"어떤 상점"'],
    ['함수에 넘긴 메모', '{"p_note":"병원 다녀온 날"}'],
    ['함수에 넘긴 별칭', '{"p_alias":"어떤 상점"}'],
    ['승인번호', '"approval_no":"512345"'],
  ]
  const NOISE = '\n ✓ tests/api/a.test.ts (3 tests)\n'

  it.each(LEAKS)('%s을(를) 찾고, 찾은 값은 돌려주지 않는다', (_name, leak) => {
    const found = findSensitive(`앞 줄\n${leak}\n뒤 줄`)
    expect(found.length).toBeGreaterThan(0)
    for (const kind of found) expect(leak).not.toContain(kind)
  })

  it('시험 이름, 건수와 접속 기록은 위험하다고 보지 않는다', () => {
    for (const line of [
      '/work/supabase/tests/ledger_reset_test.sql ... ok',
      'Files=15, Tests=486,  3 wallclock secs ( 0.19 usr  0.06 sys)',
      '  ✓  1 tests\\e2e\\core.spec.ts:12:1 › 로그인한 사용자가 가상 CSV를 가져와 합계와 근거를 확인하고 취소한다 (18.2s)',
      ' FAIL  tests/api/a.test.ts > 메모 내용이 달라지면 지우지 않는다',
      '[WebServer]  GET /home 200 in 512ms (next.js: 3ms, application-code: 509ms)',
      '   Start at  19:29:06',
      '[WebServer]  GET /auth/callback?error=access_denied 307 in 11ms',
      ' FAIL  tests/api/a.test.ts > amountKrw는 문자열이고 refreshToken을 다시 쓰지 않는다',
      "{ code: 'STALE_LEDGER' }",
    ]) expect(findSensitive(line), line).toEqual([])
  })

  it.each(LEAKS)('통과한 시험의 출력에 %s이(가) 있으면 원문 없이 실패로 바꾼다', (_name, leak) => {
    const { ok, text } = reportJob({ name: 'E2E', code: 0, output: `${NOISE}[WebServer] ${leak}\n` })
    expect(ok).toBe(false)
    expect(text).not.toContain(leak)
    expect(findSensitive(text)).toEqual([])
    expect(text).toContain('E2E 테스트: 실패')
  })

  it('안전한 통과 출력은 그대로 보여 준다', () => {
    expect(reportJob({ name: 'API', code: 0, output: NOISE })).toEqual({ ok: true, text: `\n=== API 테스트: 통과 ===\n${NOISE.trim()}` })
  })

  it.each(LEAKS)('실패한 시험은 어디서 실패했는지만 남기고 %s을(를) 버린다', (_name, leak) => {
    const vitest = ` FAIL  tests/api/a.test.ts > 취소하면 사라진다\nAssertionError: expected ${leak} to be 1\n${leak}\n ❯ tests/api/a.test.ts:20:5\n     20|  expect(${leak})\n      Tests  1 failed | 2 passed (3)\n`
    const { ok, text } = reportJob({ name: 'API', code: 1, output: vitest })
    expect(ok).toBe(false)
    expect(text).toContain('API 테스트: 실패(종료 코드 1)')
    expect(text).toContain('FAIL  tests/api/a.test.ts > 취소하면 사라진다')
    expect(text).toContain('tests/api/a.test.ts:20:5')
    expect(text).toContain('Tests  1 failed | 2 passed (3)')
    expect(text).not.toContain(leak)
    expect(text).not.toMatch(/어떤 상점|병원|4500|4,500|512345|DEMO_VALUE/)
  })

  it.each(LEAKS)('시험 제목에 든 %s도 버리고 위치와 건수는 남긴다', (_name, leak) => {
    const output = [
      ` FAIL  tests/api/a.test.ts > ${leak}`,
      ' ❯ tests/api/a.test.ts:20:5',
      `  ✘  1 tests\\e2e\\core.spec.ts:12:1 › ${leak} (1.2s)`,
      `#   Failed test 12: "${leak}"`,
      ' FAIL  tests/api/b.test.ts > 취소하면 사라진다',
      '      Tests  2 failed | 2 passed (4)',
    ].join('\n')
    const { text } = reportJob({ name: 'API', code: 1, output })
    expect(text).not.toContain(leak)
    expect(text).not.toMatch(/어떤 상점|병원|4500|4,500|512345|DEMO_VALUE/)
    for (const safe of ['tests/api/a.test.ts:20:5', 'tests\\e2e\\core.spec.ts:12:1', 'Failed test 12', 'FAIL  tests/api/b.test.ts > 취소하면 사라진다', 'Tests  2 failed | 2 passed (4)']) expect(text).toContain(safe)
  })

  it('도구가 알 수 없는 모양으로 출력한 값도 실패 보고에 넣지 않는다', () => {
    const output = '모르는 거래처 한강점 12000\npsql:/work/supabase/tests/a_test.sql:164: ERROR:  new row for relation "entries" violates check constraint "entries_one_kind_source"\nDETAIL:  Failing row contains (한강점).\n#   Failed test 12: "합계가 맞다"\n#         have: 한강점\n'
    const summary = summarizeFailure(output)
    expect(summary).not.toMatch(/한강점|12000/)
    expect(summary).toContain('supabase/tests/a_test.sql:164')
    expect(summary).toContain('entries_one_kind_source')
    expect(summary).toContain('Failed test 12: "합계가 맞다"')
    // 이름과 자료형만 있는 스키마 오류는 이유를 남긴다. 값이 들어가는 오류는 남기지 않는다.
    expect(summarizeFailure('ERROR:  column "auto_kind" is of type entry_kind but expression is of type text')).toContain('column "auto_kind" is of type')
    expect(summarizeFailure('ERROR:  invalid input syntax for type bigint: "한강점 12000"')).not.toMatch(/한강점|12000/)
  })

  it('시험 이름에 값이 섞이면 그 줄만 버리고, 남길 줄이 없으면 그렇다고 알린다', () => {
    expect(summarizeFailure(' FAIL  tests/api/a.test.ts > 가상서점 분류\n ❯ tests/api/a.test.ts:3:1')).toBe('tests/api/a.test.ts:3:1')
    expect(summarizeFailure('가상서점')).not.toContain('가상서점')
    expect(summarizeFailure('가상서점')).not.toBe('')
  })

  it('스크립트 자신의 오류 문구도 검사한다', () => {
    expect(safeMessage(new Error('DB를 초기화하지 못했습니다.'))).toBe('DB를 초기화하지 못했습니다.')
    for (const [, leak] of LEAKS) expect(safeMessage(new Error(`x ${leak}`))).not.toContain(leak)
  })
})
