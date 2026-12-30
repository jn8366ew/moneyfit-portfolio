'use client'

// 방문 통계 동의 안내와 화면 이동 측정. 루트 레이아웃에 한 번 둔다.
import { usePathname } from 'next/navigation'
import { useEffect, useSyncExternalStore } from 'react'
import { type ConsentStatus, consentStatus, setConsent, trackPage, watchConsent } from './analytics'

const BUTTON = 'lf-btn lf-btn--tertiary lf-btn--sm'

export function ConsentView({ status, onChoose }: { status: ConsentStatus; onChoose: (next: 'granted' | 'denied') => void }) {
  if (status === 'off') return null
  const undecided = status === 'undecided'
  const unsaved = status === 'unsaved'
  return (
    // 고르기 전에는 왼쪽의 로그인 버튼을 가리지 않게 오른쪽 아래에 작은 카드로 붙이고, 고른 뒤에는 문서 끝에 둔다.
    // 거부를 저장하지 못했다는 안내도 놓치지 않게 카드로 붙인다. mf-consent-card가 있으면 토스트가 비켜 준다(globals.css).
    <section
      className={`flex flex-wrap items-center gap-4 border-solid px-6 py-4 ${undecided || unsaved ? 'mf-consent-card sticky bottom-4 z-20 mx-4 my-4 max-w-[360px] justify-end rounded-[var(--rounded-xl)] border border-[var(--line)] bg-[var(--canvas-raised)] sm:ml-auto' : 'justify-between border-0 border-t border-[var(--line-subtle)]'}`}
      aria-label="방문 통계 수집"
    >
      <p className="body-sm m-0 min-w-0 flex-1 basis-[280px]" role={unsaved ? 'alert' : undefined}>
        {undecided
          ? '방문한 화면과 로그인 시작·파일 저장 횟수를 Google 애널리틱스로 집계해도 될까요? 금액과 거래 내용은 보내지 않아요.'
          : status === 'granted'
            ? '방문 통계 수집에 동의했어요.'
            : unsaved
              ? '거부를 이 브라우저에 저장하지 못했어요. 지금은 수집을 멈췄지만, 새로고침하거나 다시 방문하면 이전 동의로 다시 수집될 수 있어요. 막으려면 브라우저 설정에서 이 사이트 데이터를 지워 주세요.'
              : '방문 통계를 수집하지 않아요.'}
      </p>
      <div className="flex gap-2">
        {status === 'denied' ? null : (
          <button className={BUTTON} type="button" onClick={() => onChoose('denied')}>
            {undecided ? '거부' : unsaved ? '거부 다시 저장' : '동의 철회'}
          </button>
        )}
        {status === 'granted' ? null : (
          <button className={BUTTON} type="button" onClick={() => onChoose('granted')}>
            {undecided ? '동의' : '동의하기'}
          </button>
        )}
      </div>
    </section>
  )
}

export function AnalyticsConsent({ id }: { id: string }) {
  // 쿼리와 해시는 읽지 않는다. 필터나 안내 값이 바뀌어도 화면 이동으로 세지 않는다.
  const pathname = usePathname()
  const status = useSyncExternalStore(watchConsent, consentStatus, () => 'off' as const)
  useEffect(() => {
    // 동의가 없으면 보내지 않고 화면을 옮겼는지만 기억한다. 동의하면 status가 바뀌어 다시 부른다.
    trackPage(id, pathname)
  }, [id, pathname, status])
  return <ConsentView status={status} onChoose={setConsent} />
}
