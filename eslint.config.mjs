import { defineConfig, globalIgnores } from 'eslint/config'
import nextVitals from 'eslint-config-next/core-web-vitals'
import nextTs from 'eslint-config-next/typescript'

export default defineConfig([
  ...nextVitals,
  ...nextTs,
  globalIgnores([
    '.next/**',
    '.claude/worktrees/*/.next/**',
    'out/**',
    'build/**',
    'next-env.d.ts',
    'docs/**',
    '.venv/**',
    // Node 테스트 러너용이다.
    'scripts/hooks/*.test.mjs',
    'scripts/architecture/**',
  ]),
])
