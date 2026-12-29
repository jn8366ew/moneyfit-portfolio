import { defineConfig, devices } from '@playwright/test'

// npm run test:e2e(scripts/test-db.mjs --e2e)로만 실행한다. 접속 정보는 그 스크립트가 초기화한 전용 로컬 스택의 것이다.
const PORT = 55330
const read = (name: string) => {
  const value = process.env[name]
  if (!value) throw new Error(`${name}이(가) 없습니다. npm run test:e2e로 실행하세요.`)
  return value
}

export default defineConfig({
  testDir: 'tests/e2e',
  outputDir: 'test-results',
  // 거래 내용과 세션 쿠키가 산출물에 남지 않게 기록을 만들지 않는다.
  preserveOutput: 'never',
  reporter: 'list',
  retries: 0,
  workers: 1,
  timeout: 90_000,
  expect: { timeout: 15_000 },
  use: { ...devices['Desktop Chrome'], baseURL: `http://localhost:${PORT}`, trace: 'off', screenshot: 'off', video: 'off' },
  webServer: {
    command: `node node_modules/next/dist/bin/next dev -H localhost -p ${PORT}`,
    url: `http://localhost:${PORT}`,
    // 이미 켜진 서버는 다른 DB에 연결됐을 수 있어 쓰지 않는다.
    reuseExistingServer: false,
    // 서버 로그에 토큰이나 거래가 남는지 test-db.mjs가 확인한다.
    stdout: 'pipe',
    // 실행 환경의 값이 .env.local보다 우선한다. 로컬 스택에만 연결한다.
    env: {
      NEXT_PUBLIC_SUPABASE_URL: read('MONEYFIT_TEST_API_URL'),
      NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: read('MONEYFIT_TEST_PUBLISHABLE_KEY'),
      NEXT_TELEMETRY_DISABLED: '1',
    },
  },
})
