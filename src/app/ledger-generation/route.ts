import { cookies } from 'next/headers'
import { reportError } from '../../server/alert/report'
import { checkAccess } from '../../server/auth/access'
import { SESSION_COOKIES } from '../../server/auth/cookies'

const HEADERS = { 'cache-control': 'no-store' }
const STATUS = { 'signed-out': 401, unauthenticated: 401, pending: 403, unavailable: 503 } as const

/**
 * 본인 원장의 현재 세대. 열린 화면이 초기화 전의 자료인지 확인할 때만 쓴다(reset-watch.ts).
 * 서버 동작이 아닌 GET이라 화면을 다시 그리거나 다른 동작의 순서를 기다리지 않는다.
 */
export async function GET(): Promise<Response> {
  try {
    const access = await checkAccess((await cookies()).get(SESSION_COOKIES.access)?.value)
    if (access.status === 'approved') return Response.json({ generation: access.ledger.generation }, { headers: HEADERS })
    return new Response(null, { status: STATUS[access.status], headers: HEADERS })
  } catch (error) {
    void reportError(error, '원장 세대 확인')
    return new Response(null, { status: 503, headers: HEADERS })
  }
}
