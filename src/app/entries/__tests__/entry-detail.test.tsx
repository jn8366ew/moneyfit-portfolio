// 거래 상세(D7). 원본 근거와 지금 값을 나눠 보이고 수정하지 않는다.
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import type { EntryView } from '../../../domain/entry-list'
import type { EntryEvidence } from '../../../server/entry-list'
import { DetailBody } from '../entry-detail'

const entry: EntryView = {
  id: 'a', day: '2026-12-10', timeKey: '09:30:00', merchant: '김가상', amountKrw: '30000', kind: 'own_transfer', confirmed: true, bankOutflow: true, instrumentId: 'bank',
  source: '하나은행 계좌', categoryId: null, categorySource: null, kindSource: 'user', note: '생활비',
}
const evidence: EntryEvidence = {
  key: 'x/2', source: '하나은행 계좌', day: '2026-12-10', timeKey: '09:30:00', merchant: '김가상', kind: 'unresolved', amountKrw: '30000', rowNo: 2,
  period: { start: '2026-12-01', end: '2026-12-31' }, importedAt: '2026-12-20T00:00:00+00:00',
}
const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ')
const body = (state: Parameters<typeof DetailBody>[0]['state']) => renderToStaticMarkup(<DetailBody entry={entry} category={null} state={state} onRetry={() => {}} />)

it('원본 유형과 지금 유형을 나란히 두고 근거의 파일을 알린다', () => {
  const shown = text(body({ status: 'ready', evidence: [evidence] }))
  for (const part of ['30,000원', '원본', '지금', '용도 미확인', '본인 이체', '생활비', '2026.12.01 ~ 2026.12.31', '2번째 거래', '2026.12.20 09:00']) expect(shown).toContain(part)
})

it('근거가 여러 파일에 있어도 한 번만 계산한다고 알린다', () => {
  const shown = text(body({ status: 'ready', evidence: [evidence, { ...evidence, key: 'y/1', rowNo: 1 }] }))
  expect(shown).toContain('파일 2개')
  expect(shown).toContain('한 번만')
})

it('불러오지 못하면 근거가 없다고 단정하지 않고 다시 시도하게 한다', () => {
  expect(text(body({ status: 'loading' }))).toContain('불러오고 있어요')
  const failed = text(body({ status: 'failed', error: 'unavailable' }))
  expect(failed).toContain('불러오지 못했어요')
  expect(failed).toContain('다시 시도')
})

it('저장한 뒤 유형을 확인하지 못했으면 지금 유형을 짐작하지 않는다', () => {
  const unverified = { ...entry, kind: 'unresolved' as const, categoryId: 'food', kindUnverified: true }
  const html = renderToStaticMarkup(<DetailBody entry={unverified} category="식비" state={{ status: 'ready', evidence: [evidence] }} onRetry={() => {}} />)
  expect(html).toMatch(/<dt>유형<\/dt><dd>용도 미확인<\/dd><dd[^>]*>유형 확인 전<\/dd>/)
})

it('자동으로 정해진 값은 출처를 알리고 직접 고친 값처럼 강조하지 않는다', () => {
  const auto = { ...entry, kindSource: 'memory', categoryId: 'food', categorySource: 'rule', note: null } as const
  const html = renderToStaticMarkup(<DetailBody entry={auto} category="식비" state={{ status: 'ready', evidence: [evidence] }} onRetry={() => {}} />)
  expect(text(html)).toContain('본인 이체 (거래처 기억)')
  expect(text(html)).toContain('식비 (자동 규칙)')
  expect(html).not.toContain('is-edited')
})
