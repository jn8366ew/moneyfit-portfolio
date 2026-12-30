import 'server-only'
import { reportError } from '../alert/report'
import { LedgerError } from '../db/errors'
import { type LedgerDb, getUserDb, openUserLedger } from '../db/ledger'

/**
 * 요청마다 서버에서 확인한 접근 상태. 브라우저가 보낸 ID·승인 여부는 받지 않는다.
 * - signed-out: 세션 쿠키가 없다.
 * - unauthenticated: Auth가 토큰을 거절했다(만료·로그아웃·변조). 재로그인 또는 갱신 대상이다.
 * - pending: 토큰은 유효하지만 본인 원장이 없다(NO_LEDGER). 승인 대기다.
 * - unavailable: Auth나 원장 조회가 실패했다. 미발급으로 단정하지 않는다.
 * - approved: 본인 원장을 확인했다.
 */
export type Access =
  | { status: 'signed-out' }
  | { status: 'unauthenticated' }
  | { status: 'pending'; userId: string }
  | { status: 'unavailable' }
  | { status: 'approved'; ledger: LedgerDb }

export async function checkAccess(accessToken: string | undefined): Promise<Access> {
  if (!accessToken) return { status: 'signed-out' }
  let userId: string | undefined
  try {
    const user = await getUserDb(accessToken)
    userId = user.userId
    return { status: 'approved', ledger: await openUserLedger(user) }
  } catch (error) {
    const code = error instanceof LedgerError ? error.code : 'UNAVAILABLE'
    if (code === 'UNAUTHENTICATED') return { status: 'unauthenticated' }
    if (code === 'NO_LEDGER' && userId) return { status: 'pending', userId }
    void reportError(error, '접근 확인')
    return { status: 'unavailable' }
  }
}

/** entries_review는 ‘확인 필요’ 필터로 연 거래 목록이다. 세션을 갱신해도 필터를 잃지 않게 따로 둔다. */
export type ProtectedPage = 'home' | 'import' | 'history' | 'entries' | 'entries_review' | 'settings'

export type Route =
  | { redirect: string }
  | { view: 'pending'; userId: string }
  | { view: 'unavailable' }
  | { view: 'approved' }

/**
 * 보호 화면이 할 일을 고른다. 보내는 곳은 모두 고정된 내부 경로다.
 * canRefresh는 갱신 토큰이 있고 액세스 토큰의 exp가 지났을 때만 참이다. 이때만 한 번 갱신을 시도해 반복 이동을 막는다.
 */
export function routeFor(access: Access, page: ProtectedPage, { canRefresh }: { canRefresh: boolean }): Route {
  switch (access.status) {
    case 'signed-out':
      return { redirect: '/?login=required' }
    case 'unauthenticated':
      return { redirect: canRefresh ? `/auth/refresh?next=${page}` : '/?login=expired' }
    case 'pending':
      return page === 'home' ? { view: 'pending', userId: access.userId } : { redirect: '/home' }
    case 'unavailable':
      return { view: 'unavailable' }
    case 'approved':
      return { view: 'approved' }
  }
}
