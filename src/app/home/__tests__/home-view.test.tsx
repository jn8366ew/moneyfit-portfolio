import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import { AccessUnavailable, AppNav, EmptyHome } from '../home-view'

const action = async () => {}
const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ')

it('첫 사용 홈은 본문의 ‘파일 가져오기’를 유일한 라임 버튼으로 두고 0원을 만들지 않는다', () => {
  const html = renderToStaticMarkup(<EmptyHome signOut={action} month="2026-12" cancelled={false} />)
  expect(html).toMatch(/<h1[^>]*>2026년 12월<\/h1>/)
  expect(text(html)).toContain('파일을 가져와 시작해요')
  expect(html).toContain('href="/import"')
  expect(html).toContain('href="/settings"')
  expect(html).toMatch(/<nav[^>]*>[\s\S]*로그아웃[\s\S]*<\/nav>/)
  expect(html).not.toContain('lf-donut')
  expect(text(html)).not.toContain('0원')
  expect(html.match(/lf-btn--primary/g)).toHaveLength(1)
})

it('모두 취소한 원장은 첫 사용과 구분하고 이력을 연결한다', () => {
  const html = renderToStaticMarkup(<EmptyHome signOut={action} month="2026-12" cancelled />)
  expect(html).toMatch(/<h1[^>]*>2026년 12월<\/h1>/)
  expect(text(html)).not.toMatch(/(^|\s)0\s*원/)
  expect(text(html)).toContain('반영된 자료가 없어요')
  expect(text(html)).not.toContain('시작해요')
  expect(html).toContain('href="/history"')
})

it('원장 조회 장애는 미발급으로 단정하지 않고 다시 시도와 로그아웃을 제공한다', () => {
  for (const retryHref of ['/home', '/import', '/settings'] as const) {
    const html = renderToStaticMarkup(<AccessUnavailable retryHref={retryHref} signOut={action} />)
    expect(html).toContain('role="alert"')
    expect(html).toContain(`href="${retryHref}"`)
    expect(text(html)).toContain('다시 시도')
    expect(text(html)).toContain('로그아웃')
    expect(text(html)).not.toContain('승인을 기다리고')
    // 조회에 실패한 동안 보호 화면으로 가는 링크는 다시 시도 하나뿐이다.
    expect(html.match(/href="\/(home|import|settings)"/g)).toEqual([`href="${retryHref}"`])
  }
})

it('로그인한 화면의 상단 바는 로그아웃을 서버 동작 폼으로 제공한다', () => {
  const html = renderToStaticMarkup(<AppNav signOut={action} />)
  expect(html).toMatch(/<nav[^>]*aria-label="주 메뉴"/)
  expect(html).toMatch(/<form[^>]*>[\s\S]*<button[^>]*type="submit"[^>]*>로그아웃<\/button>[\s\S]*<\/form>/)
})
