import type { NextConfig } from 'next'
import { addSourceMapsToTraces } from './src/server/alert/trace-maps'

const nextConfig: NextConfig = {
  // `next dev`가 AGENTS.md를 고치지 않게 한다. 이 저장소는 AGENTS.md를 직접 관리한다.
  agentRules: false,
  experimental: { agentUpgrade: false },
  // 개발 서버의 요청 기록에 OAuth 콜백 주소(일회용 인증 코드 포함)를 남기지 않는다.
  // 서버 동작의 인자(거래 행)도 남기지 않는다. 기본값은 함수 이름과 인자를 터미널에 기록한다.
  logging: { incomingRequests: { ignore: [/\/auth\/callback/] }, serverFunctions: false },
  // 같은 헤더는 뒤 항목이 앞 항목을 덮고, 여기 있는 값이 라우트 핸들러의 값보다 우선한다.
  // 그래서 인증 경로의 no-referrer(src/server/auth/redirect.ts)를 여기에도 둔다.
  // 화면은 no-referrer로 두지 않는다. 로그인 폼의 Origin이 null이 되어 로그인이 거절된다.
  async headers() {
    return [
      {
        source: '/:path*',
        headers: [
          { key: 'Content-Security-Policy', value: "frame-ancestors 'none'" },
          { key: 'X-Content-Type-Options', value: 'nosniff' },
          { key: 'Referrer-Policy', value: 'same-origin' },
        ],
      },
      { source: '/auth/:path*', headers: [{ key: 'Referrer-Policy', value: 'no-referrer' }] },
    ]
  },
  // 운영 오류의 원본 줄 번호를 서버 안에서 찾는 데 쓴다(src/server/alert/stack.ts). 외부에 공개하거나 올리지 않는다.
  compiler: { runAfterProductionCompile: async ({ distDir }) => addSourceMapsToTraces(distDir) },
  turbopack: {
    rules: {
      '*.css': { loaders: ['@tailwindcss/turbopack'] },
    },
  },
}

export default nextConfig
