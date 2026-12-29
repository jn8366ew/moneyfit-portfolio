'use client'

// D2 승인 대기. 자동으로 다시 조회하지 않고 ‘승인 상태 확인’을 누를 때만 서버에 묻는다.
import { useState, useTransition } from 'react'
import type { ApprovalStatus } from '../actions'
import { Toasts, useToasts } from '../toast'

type Feedback = { toast: string } | { error: string } | { navigate: string }

/** 승인 상태 확인 결과에 따른 화면 반응. 승인됐으면 같은 세션으로 홈을 다시 연다(서버가 다시 확인한다). */
export function approvalFeedback({ status }: { status: ApprovalStatus }): Feedback {
  switch (status) {
    case 'pending':
      return { toast: '아직 승인 대기 중이에요' }
    case 'approved':
    case 'unauthenticated':
      // 로그인이 끝났으면 홈이 갱신 또는 재로그인 안내로 보낸다.
      return { navigate: '/home' }
    case 'unavailable':
      return { error: '승인 상태를 확인하지 못했어요. 잠시 후 승인 상태 확인을 다시 눌러 주세요.' }
  }
}

export function copyFeedback(ok: boolean): { toast: string } | { error: string } {
  return ok ? { toast: 'ID를 복사했어요' } : { error: '복사하지 못했어요. ID를 눌러 선택한 뒤 직접 복사해 주세요.' }
}

function InlineError({ text }: { text: string }) {
  return (
    <p className="lf-inline lf-inline--error" role="alert">
      <span className="lf-inline__icon" aria-hidden="true">
        !
      </span>
      <span>{text}</span>
    </p>
  )
}

export function PendingPanel({
  userId,
  checkApproval,
  signOut,
}: {
  userId: string
  checkApproval: () => Promise<{ status: ApprovalStatus }>
  signOut: () => Promise<void>
}) {
  const { items, push } = useToasts()
  const [copyError, setCopyError] = useState<string | null>(null)
  const [checkError, setCheckError] = useState<string | null>(null)
  const [checking, startChecking] = useTransition()

  const copy = async () => {
    let ok = false
    try {
      await navigator.clipboard.writeText(userId)
      ok = true
    } catch {
      ok = false
    }
    const feedback = copyFeedback(ok)
    if ('toast' in feedback) {
      setCopyError(null)
      push('done', feedback.toast)
    } else {
      setCopyError(feedback.error)
    }
  }

  const check = () =>
    startChecking(async () => {
      setCheckError(null)
      let feedback: Feedback
      try {
        feedback = approvalFeedback(await checkApproval())
      } catch {
        feedback = approvalFeedback({ status: 'unavailable' })
      }
      if ('navigate' in feedback) window.location.assign(feedback.navigate)
      else if ('toast' in feedback) push('info', feedback.toast)
      else setCheckError(feedback.error)
    })

  return (
    <>
      <nav className="lf-nav" aria-label="주 메뉴">
        <span className="lf-nav__brand">
          Money<b>Fit</b>
        </span>
      </nav>
      <main className="px-6">
        <section className="lf-panel lf-gate" aria-labelledby="gate-title">
          <h1 className="lf-gate__title" id="gate-title">
            승인을 기다리고 있어요
          </h1>
          <p className="lf-gate__body">
            관리자가 승인하면 홈이 열려요. 아래 ID를 관리자에게 전달하고, 승인 소식을 들으면 승인 상태를 확인해 주세요.
          </p>
          <div className="lf-idbox">
            <span className="lf-idbox__label">내 ID</span>
            <span className="lf-idbox__value">{userId}</span>
            <button className="lf-btn lf-btn--tertiary lf-btn--sm" type="button" onClick={copy}>
              ID 복사
            </button>
          </div>
          {copyError ? <InlineError text={copyError} /> : null}
          <div className="lf-gate__actions">
            <button className="lf-btn lf-btn--primary" type="button" onClick={check} disabled={checking} aria-busy={checking}>
              승인 상태 확인
            </button>
            <form action={signOut}>
              <button className="lf-btn lf-btn--tertiary" type="submit">
                로그아웃
              </button>
            </form>
          </div>
          {checkError ? <InlineError text={checkError} /> : null}
        </section>
      </main>
      <Toasts items={items} />
    </>
  )
}
