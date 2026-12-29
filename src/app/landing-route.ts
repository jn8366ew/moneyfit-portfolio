import type { Access } from '../server/auth/access'
import type { LoginNotice } from './landing-view'

export type LandingRoute = { redirect: string } | { view: 'landing'; notice: LoginNotice | null; retry: boolean }

/**
 * 첫 화면(/)에서 할 일을 고른다. 보내는 곳은 고정된 내부 경로뿐이다.
 * - canRefresh: 갱신 토큰이 있고 접근 토큰의 exp가 지났다.
 * - notice: 주소의 login 값을 정해진 안내로 바꾼 것. returned: 주소에 login 값이 있었는지(정해지지 않은 값 포함).
 * - hasMarker: 유효한 세션 표식이 있는지. 표식이 없으면 홈이 표식을 받으러 갱신으로 보낸다.
 * 오류로 돌아온 주소(returned)에서는 갱신으로 이어지는 자동 이동을 하지 않는다. 갱신 실패 → 랜딩 → 갱신으로 반복되지 않게 하기 위해서다.
 * 만료된 세션은 직접 갱신으로, 표식 없는 유효한 세션은 홈을 거쳐 갱신으로 가므로 둘 다 막는다.
 * retry는 세션이 남아 있어 랜딩을 다시 열면 다시 확인할 수 있을 때만 참이다(사용자가 누를 때 한 번).
 */
export function landingRoute(
  access: Access,
  { canRefresh, hasMarker, notice, returned }: { canRefresh: boolean; hasMarker: boolean; notice: LoginNotice | null; returned: boolean },
): LandingRoute {
  switch (access.status) {
    case 'signed-out':
      return { view: 'landing', notice, retry: false }
    case 'approved':
    case 'pending':
      // 표식이 있으면 홈이 갱신 없이 열린다. 없으면 갱신에서 돌아온 주소일 수 있어 사용자가 누를 때만 다시 시도한다.
      if (hasMarker || !returned) return { redirect: '/home' }
      return { view: 'landing', notice: notice ?? 'unavailable', retry: true }
    case 'unauthenticated':
      if (canRefresh && !returned) return { redirect: '/auth/refresh?next=home' }
      return { view: 'landing', notice: notice ?? 'expired', retry: canRefresh }
    case 'unavailable':
      return { view: 'landing', notice: notice ?? 'unavailable', retry: true }
  }
}
