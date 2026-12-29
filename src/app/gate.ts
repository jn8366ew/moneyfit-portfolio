import 'server-only'
import { cookies } from 'next/headers'
import { redirect } from 'next/navigation'
import { type Access, type ProtectedPage, checkAccess, routeFor } from '../server/auth/access'
import { SESSION_COOKIES, sessionMarker } from '../server/auth/cookies'
import type { LedgerDb } from '../server/db/ledger'
import { isExpired } from '../server/auth/session'

/** marker는 이 화면을 연 세션의 표식이다. 화면의 SessionGuard가 다른 탭의 로그아웃·계정 전환을 알아채는 데 쓴다. */
export type Gate =
  | { view: 'approved'; ledger: LedgerDb; marker: string }
  | { view: 'pending'; userId: string; marker: string }
  | { view: 'unavailable'; marker: string | null }

/**
 * 한 번 갱신을 시도할 수 있는지. Auth가 거절했고, 갱신 토큰이 있고, 접근 토큰의 exp가 지났을 때만 참이다.
 * 만료 전인데 거절된 토큰(로그아웃·폐기)은 갱신하지 않는다. 보호 화면과 랜딩이 같은 기준을 쓴다.
 */
export function canRefresh(access: Access, accessToken: string | undefined, hasRefreshToken: boolean): boolean {
  return access.status === 'unauthenticated' && hasRefreshToken && isExpired(accessToken ?? '', Math.floor(Date.now() / 1000))
}

/**
 * 보호 화면(/home, /import)의 첫 줄. 요청마다 쿠키의 토큰을 Auth로 확인하고 본인 원장을 조회한다.
 * 화면으로 보낼 수 없는 상태는 고정된 내부 경로로 이동한다(redirect는 예외로 렌더링을 끝낸다).
 */
export async function loadGate(page: ProtectedPage): Promise<Gate> {
  const store = await cookies()
  const accessToken = store.get(SESSION_COOKIES.access)?.value
  const access = await checkAccess(accessToken)
  const route = routeFor(access, page, { canRefresh: canRefresh(access, accessToken, store.get(SESSION_COOKIES.refresh) !== undefined) })
  if ('redirect' in route) redirect(route.redirect)
  const marker = sessionMarker(store.get(SESSION_COOKIES.marker)?.value)
  if (route.view === 'unavailable') return { view: 'unavailable', marker }
  // 표식이 없는 세션(표식 도입 전 로그인 등)은 사용자 자료를 그리기 전에 한 번 갱신해 표식을 받는다.
  // 갱신이 실패하면 오류 안내가 있는 랜딩으로 가고, 그곳은 표식 없는 세션을 자동으로 다시 보내지 않아 반복되지 않는다.
  if (!marker) redirect(`/auth/refresh?next=${page}`)
  if (route.view === 'approved' && access.status === 'approved') return { view: 'approved', ledger: access.ledger, marker }
  if (route.view === 'pending') return { ...route, marker }
  return { view: 'unavailable', marker }
}
