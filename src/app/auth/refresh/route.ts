import type { NextRequest } from 'next/server'
import { redirectAfter } from '../../../server/auth/redirect'
import { refreshSignIn } from '../../../server/auth/session'

// 보호 화면이 만료된 액세스 토큰을 만나면 한 번 이리로 보낸다. 서버 컴포넌트는 쿠키를 바꿀 수 없어서다.
// 돌아갈 곳은 아래에 정한 보호 화면 중에서만 고른다.
const NEXT = new Map([
  ['home', '/home'],
  ['import', '/import'],
  ['history', '/history'],
  ['entries', '/entries'],
  ['entries_review', '/entries?filter=review'],
  ['settings', '/settings'],
])

export async function GET(request: NextRequest) {
  const next = NEXT.get(request.nextUrl.searchParams.get('next') ?? '') ?? '/home'
  return redirectAfter(
    request,
    async (jar) => {
      const result = await refreshSignIn(jar)
      if (result === 'refreshed') return next
      return result === 'expired' ? '/?login=expired' : '/?login=unavailable'
    },
    '/?login=unavailable',
  )
}
