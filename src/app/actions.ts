'use server'

// 로그인·로그아웃·승인 상태 확인 서버 동작. Next.js가 서버 동작 요청의 출처를 검사한다.
// 브라우저가 보내는 값(사용자 ID·승인 여부)은 받지 않는다. 세션은 httpOnly 쿠키에서만 읽는다.
import { cookies, headers } from 'next/headers'
import { redirect } from 'next/navigation'
import { reportError } from '../server/alert/report'
import { checkAccess } from '../server/auth/access'
import { type CookieJar, SESSION_COOKIES } from '../server/auth/cookies'
import { beginSignIn, endSession } from '../server/auth/session'

async function cookieJar(): Promise<CookieJar> {
  const store = await cookies()
  return {
    get: (name) => store.get(name)?.value,
    set: (name, value, options) => void store.set(name, value, options),
    delete: (name, path) => void store.set(name, '', { path, maxAge: 0, httpOnly: true, sameSite: 'lax' }),
  }
}

export async function signIn(): Promise<void> {
  const origin = (await headers()).get('origin')
  let target = '/?login=failed'
  if (origin) {
    try {
      target = await beginSignIn(await cookieJar(), origin)
    } catch (error) {
      // 설정 누락·Auth 오류는 원문 없이 실패 안내로 바꾼다.
      void reportError(error, '로그인')
    }
  }
  redirect(target)
}

export async function signOut(): Promise<void> {
  try {
    await endSession(await cookieJar())
  } catch (error) {
    // endSession은 쿠키를 먼저 지운다. 남은 실패는 서버 쪽 세션 폐기뿐이다.
    void reportError(error, '로그아웃')
  }
  redirect('/')
}

export type ApprovalStatus = 'approved' | 'pending' | 'unavailable' | 'unauthenticated'

/** ‘승인 상태 확인’. 누를 때만 서버에서 다시 조회한다. 상태 이름 외의 자료는 돌려주지 않는다. */
export async function checkApproval(): Promise<{ status: ApprovalStatus }> {
  try {
    const access = await checkAccess((await cookies()).get(SESSION_COOKIES.access)?.value)
    switch (access.status) {
      case 'approved':
      case 'pending':
      case 'unavailable':
      case 'unauthenticated':
        return { status: access.status }
      case 'signed-out':
        return { status: 'unauthenticated' }
    }
  } catch (error) {
    void reportError(error, '승인 상태 확인')
    return { status: 'unavailable' }
  }
}
