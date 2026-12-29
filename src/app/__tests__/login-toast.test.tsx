import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import { LoginToast } from '../login-toast'

it('로그인 취소 토스트는 안내 아이콘과 문구 하나로 처음부터 보인다', () => {
  const html = renderToStaticMarkup(<LoginToast text="로그인을 취소했어요" />)
  expect(html).toContain('lf-toast__icon--info')
  expect(html.match(/lf-toast__text">로그인을 취소했어요</g)).toHaveLength(1)
})
