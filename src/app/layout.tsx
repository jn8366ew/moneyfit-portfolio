import type { Metadata } from 'next'
import { measurementId } from './analytics'
import { AnalyticsConsent } from './analytics-consent'
// 디자인 시스템(docs/design/, 버전 1797491427-7a9d)의 토큰과 참고 스타일을 그대로 복사해 쓴다. 고치지 않는다.
import './design/tokens.css'
import './design/components.css'
import './globals.css'

export const metadata: Metadata = {
  title: '머니피트 MoneyFit',
}

export default function RootLayout({ children }: { children: React.ReactNode }) {
  const analyticsId = measurementId()
  return (
    <html lang="ko" data-theme="dark">
      <body className="lf">
        {children}
        {analyticsId ? <AnalyticsConsent id={analyticsId} /> : null}
      </body>
    </html>
  )
}
