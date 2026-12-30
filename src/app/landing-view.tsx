import { LoginToast } from './login-toast'
import { MonthlyExample } from './monthly-example'
import { SignInForm } from './sign-in-form'

// D1 랜딩. 비로그인 사용자에게만 보인다. 기관명·승인 안내·가져오기는 넣지 않는다.
// 오른쪽 월간 예시는 고정된 가상 자료를 처음 보일 때 한 번 재생한다(monthly-example.tsx).

export type LoginNotice = 'failed' | 'expired' | 'required' | 'unavailable' | 'cancelled'

const NOTICES: readonly LoginNotice[] = ['failed', 'expired', 'required', 'unavailable', 'cancelled']

/** 주소의 login 값을 정해진 안내로만 바꾼다. 값을 화면에 그대로 옮기지 않는다. */
export function loginNotice(value: string | string[] | undefined): LoginNotice | null {
  return typeof value === 'string' && (NOTICES as readonly string[]).includes(value) ? (value as LoginNotice) : null
}

const BUTTON = 'Google로 시작하기'

function Inline({ notice, retry }: { notice: LoginNotice | null; retry: boolean }) {
  switch (notice) {
    case 'failed':
      return (
        <p className="lf-inline lf-inline--error" role="alert">
          <span className="lf-inline__icon" aria-hidden="true">
            !
          </span>
          <span>
            로그인하지 못했어요. <b>{BUTTON}</b>를 다시 눌러 주세요.
          </span>
        </p>
      )
    case 'unavailable':
      // 세션이 남아 있으면 랜딩을 다시 열어 한 번 더 확인한다. 주소에 오류 값을 싣지 않아 자동 갱신 대상이 된다.
      if (retry) {
        return (
          <>
            <p className="lf-inline lf-inline--error" role="alert">
              <span className="lf-inline__icon" aria-hidden="true">
                !
              </span>
              <span>
                로그인 상태를 확인하지 못했어요. 잠시 후 <b>다시 시도</b>를 눌러 주세요.
              </span>
            </p>
            {/* 전체 새로고침으로 서버가 세션을 처음부터 다시 확인하게 한다(필요하면 갱신 라우트로 이동). */}
            {/* eslint-disable-next-line @next/next/no-html-link-for-pages */}
            <a className="lf-btn lf-btn--secondary lf-btn--sm" href="/">
              다시 시도
            </a>
          </>
        )
      }
      return (
        <p className="lf-inline lf-inline--error" role="alert">
          <span className="lf-inline__icon" aria-hidden="true">
            !
          </span>
          <span>
            로그인 상태를 확인하지 못했어요. 잠시 후 <b>{BUTTON}</b>를 다시 눌러 주세요.
          </span>
        </p>
      )
    case 'expired':
      return (
        <p className="lf-inline" role="status">
          <span className="lf-inline__icon" aria-hidden="true">
            i
          </span>
          <span>
            로그인이 만료됐어요. <b>{BUTTON}</b>로 다시 로그인해 주세요.
          </span>
        </p>
      )
    case 'required':
      return (
        <p className="lf-inline" role="status">
          <span className="lf-inline__icon" aria-hidden="true">
            i
          </span>
          <span>
            로그인하면 이용할 수 있어요. <b>{BUTTON}</b>를 눌러 주세요.
          </span>
        </p>
      )
    default:
      return null
  }
}

export function LandingView({
  notice,
  retry = false,
  signIn,
}: {
  notice: LoginNotice | null
  /** 세션이 남아 있는 조회 실패에서만 ‘다시 시도’를 함께 보인다. */
  retry?: boolean
  signIn: () => Promise<void>
}) {
  return (
    <>
      <nav className="lf-nav" aria-label="주 메뉴">
        <span className="lf-nav__brand">
          Money<b>Fit</b>
        </span>
      </nav>
      <main>
        <section className="lf-hero lf-hero--landing">
          <div className="lf-hero__inner">
            <div>
              <h1 className="lf-hero__title">
                어디에
                <br />
                썼는지
                <br />
                보여요
              </h1>
              <p className="lf-hero__lead">카드·계좌 내역 파일에서 가장 많이 쓴 곳과 달라진 점을 찾고, 근거 거래까지 바로 열어요.</p>
              <SignInForm signIn={signIn}>
                <button className="lf-btn lf-btn--primary" type="submit">
                  {BUTTON}
                </button>
                <Inline notice={notice} retry={retry} />
              </SignInForm>
            </div>
            <MonthlyExample />
          </div>
        </section>
      </main>
      {notice === 'cancelled' ? <LoginToast text="로그인을 취소했어요" /> : null}
    </>
  )
}
