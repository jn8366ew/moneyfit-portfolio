import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import { Toasts } from '../toast'

it('토스트 영역은 비어 있어도 알림 영역으로 남아 있고 완료·안내 아이콘을 구분한다', () => {
  expect(renderToStaticMarkup(<Toasts items={[]} />)).toBe('<div class="lf-toasts" role="status" aria-live="polite"></div>')
  const html = renderToStaticMarkup(
    <Toasts
      items={[
        { id: 1, kind: 'done', text: 'ID를 복사했어요' },
        { id: 2, kind: 'info', text: '아직 승인 대기 중이에요' },
      ]}
    />,
  )
  expect(html).toContain('<span class="lf-toast__icon" aria-hidden="true">✓</span><span class="lf-toast__text">ID를 복사했어요</span>')
  expect(html).toContain(
    '<span class="lf-toast__icon lf-toast__icon--info" aria-hidden="true">i</span><span class="lf-toast__text">아직 승인 대기 중이에요</span>',
  )
})
