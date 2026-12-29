import { expect, it } from 'vitest'
import type { Access } from '../../server/auth/access'
import { landingRoute } from '../landing-route'

const approved = { status: 'approved', ledger: {} } as Access
const fresh = { canRefresh: false, hasMarker: true, notice: null, returned: false }

it('비로그인은 기존 랜딩 그대로다', () => {
  expect(landingRoute({ status: 'signed-out' }, fresh)).toEqual({ view: 'landing', notice: null, retry: false })
  expect(landingRoute({ status: 'signed-out' }, { ...fresh, notice: 'cancelled', returned: true })).toEqual({
    view: 'landing',
    notice: 'cancelled',
    retry: false,
  })
})

it('유효한 세션은 승인 여부와 무관하게 홈으로 보내 서버가 판정하게 한다', () => {
  expect(landingRoute(approved, fresh)).toEqual({ redirect: '/home' })
  expect(landingRoute({ status: 'pending', userId: 'u' }, fresh)).toEqual({ redirect: '/home' })
  expect(landingRoute(approved, { ...fresh, notice: 'cancelled', returned: true })).toEqual({ redirect: '/home' })
})

it('만료된 세션은 갱신할 수 있으면 한 번 갱신하러 보내고, 갱신 뒤 홈에서 승인 상태를 다시 확인한다', () => {
  expect(landingRoute({ status: 'unauthenticated' }, { ...fresh, canRefresh: true })).toEqual({ redirect: '/auth/refresh?next=home' })
})

it('갱신할 수 없는 거절된 세션은 재로그인을 안내한다', () => {
  expect(landingRoute({ status: 'unauthenticated' }, fresh)).toEqual({ view: 'landing', notice: 'expired', retry: false })
})

it('오류로 돌아온 주소에서는 자동 갱신을 반복하지 않고 그 안내를 보이며, 세션이 남아 있으면 다시 시도를 준다', () => {
  expect(landingRoute({ status: 'unauthenticated' }, { ...fresh, canRefresh: true, notice: 'unavailable', returned: true })).toEqual({
    view: 'landing',
    notice: 'unavailable',
    retry: true,
  })
  // 정해지지 않은 login 값이어도 돌아온 주소로 보고 갱신하지 않는다.
  expect(landingRoute({ status: 'unauthenticated' }, { ...fresh, canRefresh: true, notice: null, returned: true })).toEqual({
    view: 'landing',
    notice: 'expired',
    retry: true,
  })
})

it('Auth·원장 조회 장애는 로그인 실패로 단정하지 않고 다시 시도를 준다', () => {
  expect(landingRoute({ status: 'unavailable' }, fresh)).toEqual({ view: 'landing', notice: 'unavailable', retry: true })
  expect(landingRoute({ status: 'unavailable' }, { ...fresh, notice: 'failed', returned: true })).toEqual({
    view: 'landing',
    notice: 'failed',
    retry: true,
  })
})

it('표식 없는 유효한 세션이 오류로 돌아온 주소에 오면 홈으로 보내지 않고 장애 안내와 다시 시도에서 멈춘다', () => {
  // 홈은 표식을 받으러 다시 갱신으로 보낸다. 갱신 장애 → 랜딩 → 홈 → 갱신으로 반복되지 않게 한다(M3).
  const unmarked = { ...fresh, hasMarker: false }
  for (const access of [approved, { status: 'pending', userId: 'u' } as Access]) {
    expect(landingRoute(access, { ...unmarked, notice: 'unavailable', returned: true })).toEqual({ view: 'landing', notice: 'unavailable', retry: true })
    expect(landingRoute(access, { ...unmarked, notice: null, returned: true })).toEqual({ view: 'landing', notice: 'unavailable', retry: true })
    // 처음 들어온 주소(사용자가 누른 다시 시도 포함)는 한 번 홈으로 보내 갱신을 시도한다.
    expect(landingRoute(access, unmarked)).toEqual({ redirect: '/home' })
  }
})
