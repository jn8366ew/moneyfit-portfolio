'use client'

import { type ReactNode, useEffect } from 'react'
import { useFormStatus } from 'react-dom'
import { trackLoginStart } from './analytics'

/** 응답을 기다리는 로그인 요청이 있다. 화면이 갱신되기 전의 두 번째 클릭도 막도록 상태가 아닌 값으로 둔다. */
let submitting = false

/** 요청이 끝나거나, 로그인 화면에서 뒤로 가기로 이 화면이 되살아나면 다시 제출할 수 있게 한다. */
export function watchSubmit(pending: boolean, win: EventTarget): (() => void) | undefined {
  if (!pending) {
    submitting = false
    return
  }
  const onShow = (event: Event) => {
    if ((event as PageTransitionEvent).persisted) submitting = false
  }
  win.addEventListener('pageshow', onShow)
  return () => win.removeEventListener('pageshow', onShow)
}

/** 폼 상태는 폼 안쪽에서만 읽을 수 있다. */
function SubmitWatch() {
  const { pending } = useFormStatus()
  useEffect(() => watchSubmit(pending, window), [pending])
  return null
}

/** 랜딩의 로그인 폼. 제출은 서버 동작이 그대로 처리하고, 통계는 기다리지 않는다. */
export function SignInForm({ signIn, children }: { signIn: () => Promise<void>; children: ReactNode }) {
  return (
    <form
      className="lf-hero__cta"
      action={signIn}
      onSubmit={(event) => {
        if (submitting) return event.preventDefault()
        submitting = true
        trackLoginStart()
      }}
    >
      {children}
      <SubmitWatch />
    </form>
  )
}
