import { defineConfig } from 'vitest/config'

// DB 없이 단위·컴포넌트·통합 시험을 실행한다. 로컬 스택 테스트는 vitest.api.config.mts를 쓴다.
export default defineConfig({
  test: {
    include: ['src/**/*.test.{ts,tsx,mjs}', 'tests/**/*.test.{ts,tsx,mjs}'],
    exclude: [
      '**/node_modules/**',
      '**/.*/**',
      'docs/**',
      'out/**',
      'tests/api/**',
      'tests/e2e/**',
      // Node 테스트 러너용이다.
      'scripts/hooks/**',
      'scripts/architecture/**',
    ],
  },
})
