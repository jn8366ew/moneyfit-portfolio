import Link from 'next/link'
import type { ReactNode } from 'react'
import { formatMonth } from '../../domain/financial-files/display'

// 승인된 사용자의 상단 바와 홈, 그리고 원장 조회 장애 화면.

/** 로그인한 화면의 상단 바. 로그아웃은 서버 동작 폼으로 보내 쿠키를 지우고 랜딩으로 간다. */
export function AppNav({ signOut, children }: { signOut: () => Promise<void>; children?: ReactNode }) {
  return (
    <nav className="lf-nav" aria-label="주 메뉴">
      <span className="lf-nav__brand">
        Money<b>Fit</b>
      </span>
      <div className="lf-nav__actions">
        {children}
        <form action={signOut}>
          <button className="lf-btn lf-btn--tertiary lf-btn--sm" type="submit">
            로그아웃
          </button>
        </form>
      </div>
    </nav>
  )
}

/** 반영된 자료가 하나도 없는 홈(D3). 가져온 적이 없는 첫 사용과 가져온 파일을 모두 취소한 원장을 구분한다. */
export function EmptyHome({ signOut, month, cancelled }: {
  signOut: () => Promise<void>
  /** 한국 시간의 이번 달(YYYY-MM) */
  month: string
  cancelled: boolean
}) {
  return (
    <>
      <AppNav signOut={signOut}>
        <Link className="lf-btn lf-btn--tertiary lf-btn--sm" href="/entries">
          전체 거래
        </Link>
        <Link className="lf-btn lf-btn--tertiary lf-btn--sm" href="/history">
          가져오기 이력
        </Link>
        <Link className="lf-btn lf-btn--tertiary lf-btn--sm" href="/settings">
          설정
        </Link>
      </AppNav>
      <main className="mx-auto grid max-w-[1200px] gap-6 px-6 py-8">
        <div className="lf-period">
          <h1 className="lf-period__label lf-num">{formatMonth(month)}</h1>
        </div>
        <div className="lf-empty">
          <span className="lf-empty__mark" aria-hidden="true" />
          <h2 className="lf-empty__title">{cancelled ? '지금 반영된 자료가 없어요' : '파일을 가져와 시작해요'}</h2>
          <p className="lf-empty__body">
            {cancelled
              ? '가져온 파일을 모두 취소했어요. 새 파일을 가져오면 월별 소비를 다시 볼 수 있어요.'
              : '카드·계좌 내역 CSV를 브라우저에서 읽어 합계를 검산하고 원장에 저장해요. 저장하면 월별 소비를 볼 수 있어요.'}
          </p>
          <div className="lf-empty__actions">
            <Link className="lf-btn lf-btn--primary" href="/import">
              파일 가져오기
            </Link>
            {cancelled ? (
              <Link className="lf-btn lf-btn--secondary" href="/history">
                가져오기 이력 보기
              </Link>
            ) : null}
          </div>
        </div>
      </main>
    </>
  )
}

/** 원장 조회 장애. 미발급으로 단정하지 않고 보호 화면을 열지 않은 채 다시 시도를 안내한다. */
export function AccessUnavailable({ retryHref, signOut }: { retryHref: '/home' | '/import' | '/history' | '/entries' | '/settings'; signOut: () => Promise<void> }) {
  return (
    <>
      <AppNav signOut={signOut} />
      <main className="px-6">
        <section className="lf-panel lf-gate" aria-labelledby="unavailable-title">
          <h1 className="lf-gate__title" id="unavailable-title">
            계정 상태를 확인하지 못했어요
          </h1>
          <p className="lf-inline lf-inline--error" role="alert">
            <span className="lf-inline__icon" aria-hidden="true">
              !
            </span>
            <span>
              잠시 연결이 원활하지 않아요. 잠시 후 <b>다시 시도</b>를 눌러 주세요.
            </span>
          </p>
          <div className="lf-gate__actions">
            {/* 전체 새로고침으로 서버가 처음부터 다시 확인하게 한다. */}
            <a className="lf-btn lf-btn--primary" href={retryHref}>
              다시 시도
            </a>
          </div>
        </section>
      </main>
    </>
  )
}
