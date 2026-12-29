import type { NextRequest } from 'next/server'
import { redirectAfter } from '../../../server/auth/redirect'
import { completeSignIn } from '../../../server/auth/session'

// Supabase Auth가 Google 로그인 뒤 돌려보내는 곳. 쿼리의 next·redirect_to 같은 이동 대상은 읽지 않는다.
// 성공하면 /home에서 서버가 원장 발급을 다시 확인한다.
const TARGET = { 'signed-in': '/home', cancelled: '/?login=cancelled', failed: '/?login=failed' } as const

export async function GET(request: NextRequest) {
  return redirectAfter(
    request,
    async (jar) => TARGET[await completeSignIn(jar, request.nextUrl.searchParams)],
    TARGET.failed,
  )
}
