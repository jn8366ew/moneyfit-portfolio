import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import type { ResetPreviews } from '../../../domain/ledger-reset'
import { SettingsView } from '../settings-view'

const RECORDS = { entries: 128, evidence: 130, files: 4, jobs: 4, classified: 37, notes: 9 }
const SETTINGS = { instruments: 2, periods: 0, categories: 0, categoryRules: 14, kindRules: 5 }
const previewsOf = (records: typeof RECORDS, settings: typeof SETTINGS): ResetPreviews => ({
  entries: { scope: 'entries', generation: 1, comparison: 'a'.repeat(64), deleted: records, kept: { ...settings, defaultCategories: 51 } },
  all: { scope: 'all', generation: 1, comparison: 'b'.repeat(64), deleted: { ...records, ...settings }, kept: { defaultCategories: 51 } },
})
const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ')
const never = async () => ({ ok: false, error: 'unavailable' }) as const
const render = (previews: ResetPreviews) =>
  renderToStaticMarkup(<SettingsView signOut={async () => {}} previews={previews} reset={never} load={never} closeOtherTabs={async () => {}} />)

it('두 범위의 지워지는 것과 남는 것을 나란히 보여 주고 확인창은 닫혀 있다', () => {
  const html = render(previewsOf(RECORDS, SETTINGS))
  expect(html).toMatch(/<h1[^>]*>데이터 초기화<\/h1>/)
  const [, entries, all] = html.split('<section')
  for (const part of ['거래 128건', '개별 분류 37건', '남는 것', '등록한 카드·계좌 2개', '거래처 분류 기억 14곳']) expect(text(entries)).toContain(part)
  const allText = text(all)
  expect(allText.indexOf('등록한 카드·계좌')).toBeLessThan(allText.indexOf('남는 것'))
  expect(html).not.toContain('<dialog')
  // 카드에서는 위험 색을 쓰지 않는다. 비교값은 화면에 보이지 않는다.
  expect(html).not.toMatch(/lf-btn--danger|a{64}/)
  expect(html.match(/초기화…<\/button>/g)).toHaveLength(2)
  for (const href of ['/home', '/history']) expect(html).toContain(`href="${href}"`)
})

it('MVP 1에 없는 항목을 만들지 않는다', () => {
  expect(text(render(previewsOf(RECORDS, SETTINGS)))).not.toMatch(/고정비|환불|주간 요약/)
})

it('지울 것이 없는 범위는 실행할 수 없다', () => {
  const none = { entries: 0, evidence: 0, files: 0, jobs: 0, classified: 0, notes: 0 }
  const html = render(previewsOf(none, SETTINGS))
  const buttons = html.match(/<button[^>]*>(거래 내역|전체) 초기화…<\/button>/g) ?? []
  expect(buttons.map((button) => button.includes('disabled'))).toEqual([true, false])
  expect(text(html)).toContain('지울 내용이 없어요')
})
