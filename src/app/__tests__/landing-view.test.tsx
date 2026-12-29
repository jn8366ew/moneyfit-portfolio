import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import { LandingView, loginNotice } from '../landing-view'

const signIn = async () => {}
const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ')

it('비로그인 랜딩은 D1 소개와 ‘Google로 시작하기’ 한 번, 가상 월간 예시를 보여 준다', () => {
  const html = renderToStaticMarkup(<LandingView notice={null} signIn={signIn} />)
  expect(text(html).match(/Google로 시작하기/g)).toHaveLength(1)
  expect(html).toContain('lf-hero--landing')
  expect(html).toContain('lf-mini')
  expect(text(html)).toContain('확인된 소비')
  expect(text(html)).toContain('고정비 제외 일평균')
  // 첫 응답은 스크립트 없이도 읽을 수 있는 최종값이다. 로그인 폼은 움직이는 예시 밖에 있다.
  expect(text(html)).toContain('예시 화면 · 가상 수치')
  expect(text(html)).toContain('2026년 6월')
  expect(text(html)).toContain('2,000,000원')
  expect(text(html)).toMatch(/주거 35 ?% 700,000원/)
  expect(text(html)).not.toContain('다시 보기')
  expect(html).not.toContain('lf-ph')
  expect(html.indexOf('</form>')).toBeLessThan(html.indexOf('lf-mini'))
})

it('랜딩에는 기관명·승인 안내·가져오기 링크가 없다', () => {
  for (const notice of [null, 'failed', 'expired', 'required', 'unavailable'] as const) {
    const html = renderToStaticMarkup(<LandingView notice={notice} signIn={signIn} />)
    for (const word of ['현대카드', '하나은행', '승인', '관리자', '가져오기', '미리보기']) {
      expect(text(html), `${notice} ${word}`).not.toContain(word)
    }
    expect(html).not.toContain('href="/import"')
    expect(html).not.toContain('href="/home"')
  }
})

it('로그인 실패·조회 실패는 버튼 아래 오류로, 만료·로그인 필요는 안내로 표시하고 재시도할 버튼 이름을 알린다', () => {
  const failed = renderToStaticMarkup(<LandingView notice="failed" signIn={signIn} />)
  expect(failed).toContain('lf-inline lf-inline--error')
  expect(failed).toContain('role="alert"')
  expect(failed).toContain('<b>Google로 시작하기</b>')

  const unavailable = renderToStaticMarkup(<LandingView notice="unavailable" signIn={signIn} />)
  expect(unavailable).toContain('lf-inline--error')

  for (const notice of ['expired', 'required'] as const) {
    const html = renderToStaticMarkup(<LandingView notice={notice} signIn={signIn} />)
    expect(html).toContain('class="lf-inline"')
    expect(html).toContain('role="status"')
    expect(html).not.toContain('lf-inline--error')
  }

  const none = renderToStaticMarkup(<LandingView notice={null} signIn={signIn} />)
  expect(none).not.toContain('lf-inline')
})

it('주소의 login 값은 정해진 값만 읽고 나머지는 무시한다', () => {
  expect(loginNotice('failed')).toBe('failed')
  expect(loginNotice('expired')).toBe('expired')
  expect(loginNotice('required')).toBe('required')
  expect(loginNotice('unavailable')).toBe('unavailable')
  expect(loginNotice('cancelled')).toBe('cancelled')
  for (const value of [undefined, '', 'x', '<script>', ['failed', 'expired']]) {
    expect(loginNotice(value)).toBeNull()
  }
})

it('취소는 인라인이 아니라 토스트로만 알린다', () => {
  const html = renderToStaticMarkup(<LandingView notice="cancelled" signIn={signIn} />)
  expect(html).not.toContain('lf-inline')
  expect(text(html)).toContain('로그인을 취소했어요')
  expect(html).toContain('lf-toast')
})

it('세션이 남아 있는데 상태를 확인하지 못하면 랜딩을 다시 여는 ‘다시 시도’를 준다', () => {
  const html = renderToStaticMarkup(<LandingView notice="unavailable" retry signIn={signIn} />)
  expect(html).toContain('lf-inline--error')
  expect(html).toContain('href="/"')
  expect(text(html)).toContain('다시 시도')
  // 재시도 링크는 조회 실패에만 붙는다. 로그인 오류 값을 주소로 다시 싣지 않는다.
  expect(html).not.toContain('login=')
  for (const notice of [null, 'failed', 'expired', 'required', 'cancelled'] as const) {
    expect(renderToStaticMarkup(<LandingView notice={notice} retry signIn={signIn} />), String(notice)).not.toContain('href="/"')
  }
  expect(renderToStaticMarkup(<LandingView notice="unavailable" signIn={signIn} />)).not.toContain('href="/"')
})
