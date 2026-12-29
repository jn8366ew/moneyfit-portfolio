import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import { PendingPanel, approvalFeedback, copyFeedback } from '../pending-panel'

const action = async () => {}
const check = async () => ({ status: 'pending' as const })
const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ')
const USER_ID = '33333333-3333-4333-8333-333333333333'

it('승인 대기는 본인 ID를 직접 선택할 수 있게 보여 주고 ID 복사·승인 상태 확인·로그아웃을 제공한다', () => {
  const html = renderToStaticMarkup(<PendingPanel userId={USER_ID} checkApproval={check} signOut={action} />)
  expect(html).toContain('lf-gate')
  expect(html).toMatch(new RegExp(`<span class="lf-idbox__value"[^>]*>${USER_ID}</span>`))
  for (const label of ['ID 복사', '승인 상태 확인', '로그아웃']) expect(text(html)).toContain(label)
  // 승인 대기에는 원장으로 가는 길이 없다.
  expect(html).not.toContain('href="/import"')
  expect(text(html)).not.toContain('파일 가져오기')
})

it('승인 상태 확인 결과마다 토스트·인라인 오류·이동을 정한다', () => {
  expect(approvalFeedback({ status: 'pending' })).toEqual({ toast: '아직 승인 대기 중이에요' })
  // 승인되면 재로그인 없이 같은 세션으로 홈을 다시 연다(서버가 다시 확인한다).
  expect(approvalFeedback({ status: 'approved' })).toEqual({ navigate: '/home' })
  expect(approvalFeedback({ status: 'unauthenticated' })).toEqual({ navigate: '/home' })
  const unavailable = approvalFeedback({ status: 'unavailable' })
  expect(unavailable).toEqual({ error: expect.stringContaining('승인 상태를 확인하지 못했어요') })
})

it('ID 복사 성공은 토스트, 실패는 직접 선택 안내다', () => {
  expect(copyFeedback(true)).toEqual({ toast: 'ID를 복사했어요' })
  expect(copyFeedback(false)).toEqual({ error: expect.stringContaining('직접 복사') })
})
