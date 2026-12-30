import 'server-only'
import { type NextRequest, NextResponse } from 'next/server'
import { reportError } from '../alert/report'
import type { CookieJar, CookieOptions } from './cookies'

type Change = { name: string; value: string; options: CookieOptions } | { name: string; path: string }

/** 한 글자 이상, 슬래시 하나로 시작하는 이 앱의 경로만 허용한다(//host, /\host 같은 외부 이동 차단). */
function isInternalPath(target: string): boolean {
  return /^\/(?![/\\])/.test(target)
}

/**
 * 라우트 핸들러용. 요청 쿠키를 읽고 바꾸는 작업을 실행한 뒤 고른 내부 경로로 303 이동한다.
 * 작업이 실패하거나 내부 경로가 아닌 값을 고르면 fallback으로 보낸다. 오류 원문은 남기지 않는다.
 * Location은 상대 경로로 둬 Host 헤더에 의존하지 않는다.
 */
export async function redirectAfter(
  request: NextRequest,
  run: (jar: CookieJar) => Promise<string>,
  fallback: string,
): Promise<NextResponse> {
  const changes: Change[] = []
  const current = new Map(request.cookies.getAll().map((c) => [c.name, c.value]))
  const jar: CookieJar = {
    get: (name) => current.get(name),
    set: (name, value, options) => {
      current.set(name, value)
      changes.push({ name, value, options })
    },
    delete: (name, path) => {
      current.delete(name)
      changes.push({ name, path })
    },
  }
  let target = fallback
  try {
    const chosen = await run(jar)
    if (isInternalPath(chosen)) target = chosen
  } catch (error) {
    void reportError(error, '로그인·세션 이동')
    // 원인은 코드 안에서 이미 결과 이름으로 바뀐다. 예상하지 못한 예외도 원문 없이 대체 경로로 보낸다.
  }
  const response = new NextResponse(null, {
    status: 303,
    headers: { location: target, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' },
  })
  for (const change of changes) {
    if ('value' in change) response.cookies.set(change.name, change.value, change.options)
    else response.cookies.set(change.name, '', { path: change.path, maxAge: 0, httpOnly: true, sameSite: 'lax' })
  }
  return response
}
