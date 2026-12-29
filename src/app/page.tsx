import { cookies } from 'next/headers'
import { redirect } from 'next/navigation'
import { type Access, checkAccess } from '../server/auth/access'
import { SESSION_COOKIES, sessionMarker } from '../server/auth/cookies'
import { signIn } from './actions'
import { canRefresh } from './gate'
import { landingRoute } from './landing-route'
import { LandingView, loginNotice } from './landing-view'
import { SessionBeacon } from './session-guard'

// D1 랜딩. 유효한 세션(승인 여부와 무관)은 홈으로 보내 서버가 승인 상태를 확인하게 한다.
// 만료된 세션은 보호 화면과 같이 한 번 갱신하고, 오류로 돌아온 주소에서는 갱신으로 이어지는 자동 이동을 하지 않는다.
export default async function Landing({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const store = await cookies()
  const token = store.get(SESSION_COOKIES.access)?.value
  const login = (await searchParams).login
  const notice = loginNotice(login)
  const access: Access = token ? await checkAccess(token) : { status: 'signed-out' }
  const route = landingRoute(access, {
    canRefresh: canRefresh(access, token, store.get(SESSION_COOKIES.refresh) !== undefined),
    hasMarker: sessionMarker(store.get(SESSION_COOKIES.marker)?.value) !== null,
    notice,
    returned: login !== undefined,
  })
  if ('redirect' in route) redirect(route.redirect)
  return (
    <>
      {/* 로그아웃·만료 뒤 이 화면이 열리면 다른 탭에 남은 보호 화면이 스스로 확인하게 알린다. */}
      <SessionBeacon />
      <LandingView notice={route.notice} retry={route.retry} signIn={signIn} />
    </>
  )
}
