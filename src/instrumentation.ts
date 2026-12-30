import type { Instrumentation } from 'next'

// Next.js가 서버를 시작할 때와 처리되지 않은 서버 예외를 만났을 때 부른다.

export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME === 'nodejs') (await import('./server/alert/sentry')).startSentry()
}

const LABELS: Record<string, string> = { render: '화면 표시', action: '서버 동작', route: '요청 처리' }

/** 요청 주소(쿼리 포함)와 헤더는 읽지 않는다. routePath는 요청 값이 아니라 파일로 정해진 경로다. */
export const onRequestError: Instrumentation.onRequestError = async (error, _request, { routePath, routeType }) => {
  if (process.env.NEXT_RUNTIME !== 'nodejs') return
  const { reportError } = await import('./server/alert/report')
  const label = LABELS[routeType] ?? '서버 처리'
  await reportError(error, /^\/[\w/-]*$/.test(routePath) ? `${label} ${routePath}` : label)
}
