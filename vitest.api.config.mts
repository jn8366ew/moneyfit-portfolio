import { defineConfig } from 'vitest/config'

// 로컬 스택의 API 테스트. 접속 정보는 scripts/test-db.mjs가 환경 변수로 넘긴다.
export default defineConfig({
  test: {
    include: ['tests/api/**/*.test.ts'],
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
})
