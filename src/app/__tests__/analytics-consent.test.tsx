import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it, vi } from 'vitest'
import { AnalyticsConsent, ConsentView } from '../analytics-consent'

vi.mock('next/navigation', () => ({ usePathname: () => '/' }))

const render = (status: Parameters<typeof ConsentView>[0]['status']) => renderToStaticMarkup(<ConsentView status={status} onChoose={() => {}} />)
const buttons = (html: string) => [...html.matchAll(/<button[^>]*>([^<]*)<\/button>/g)].map((match) => match[1])

it('서버 응답에는 동의 안내와 태그가 없다. 도메인과 선택은 브라우저에서 확인한다', () => {
  expect(renderToStaticMarkup(<AnalyticsConsent id="G-TEST000000" />)).toBe('')
  expect(render('off')).toBe('')
})

it('선택하기 전에는 보내는 것과 보내지 않는 것을 알리고 동의와 거부를 같은 모양으로 둔다', () => {
  const html = render('undecided')
  expect(buttons(html)).toEqual(['거부', '동의'])
  expect(html).toContain('Google 애널리틱스')
  expect(html).toContain('금액과 거래 내용은 보내지 않아요')
  expect(new Set(html.match(/<button class="[^"]*"/g)).size).toBe(1)
  // 화면의 주 동작은 하나다(UI 가이드 1장).
  expect(html).not.toContain('lf-btn--primary')
})

it('동의한 뒤에는 철회할 수 있고 거부한 뒤에는 다시 동의할 수 있다', () => {
  expect(buttons(render('granted'))).toEqual(['동의 철회'])
  expect(buttons(render('denied'))).toEqual(['동의하기'])
})

it('철회를 저장하지 못했으면 다시 수집할 수 있음을 알리고, 다시 저장하거나 동의할 수 있게 한다', () => {
  const html = render('unsaved')
  expect(html).toMatch(/role="alert"[^>]*>[^<]*저장하지 못했어요/)
  expect(html).toContain('이전 동의로 다시 수집될 수 있어요')
  expect(html).toContain('사이트 데이터를 지워 주세요')
  expect(buttons(html)).toEqual(['거부 다시 저장', '동의하기'])
})

it('떠 있는 카드만 표시를 두어 토스트가 자리를 비켜 준다', () => {
  // globals.css가 이 표시를 보고 토스트를 옮긴다.
  for (const status of ['undecided', 'unsaved'] as const) expect(render(status)).toContain('mf-consent-card')
  for (const status of ['granted', 'denied'] as const) expect(render(status)).not.toContain('mf-consent-card')
})
