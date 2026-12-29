import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import type { CancelEffect } from '../../../domain/import-cancel'
import { CancelDialog } from '../cancel-dialog'
import type { CancelDialogState } from '../cancel-state'

const EFFECT: CancelEffect = {
  generation: 1,
  comparison: 'a'.repeat(64),
  fileCount: 1,
  removed: { count: 2, spendingKrw: '9000', outflowKrw: '30000', unresolvedCount: 1, items: [{ day: '2026-03-02', merchant: '가상서점', amountKrw: '9000' }] },
  changed: { count: 1, items: [{ before: { day: '2026-03-03', merchant: '가상카페', amountKrw: '5000' }, after: { day: '2026-03-03', merchant: '가상카페', amountKrw: '4000' } }] },
  remaining: { entryCount: 7, spendingKrw: '4500', outflowKrw: null },
}
const FILE = { target: { batchId: 'f' }, name: '현대카드 2026.03.01 ~ 2026.03.31' }
const html = (dialog: CancelDialogState) => renderToStaticMarkup(<CancelDialog dialog={dialog} onClose={() => {}} onConfirm={() => {}} onReload={() => {}} />)
const text = (dialog: CancelDialogState) => html(dialog).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ')
const ready = { ...FILE, token: 1, status: 'ready', effect: EFFECT, changed: false } as const

it('사라지는 거래와 달라지는 거래의 건수·금액, 남는 기록을 보여 준다', () => {
  const t = text(ready)
  for (const part of ['되돌릴 수 없어요', '사라지는 거래 2건', '소비 9,000원', '출금 30,000원', '용도 확인 전 1건', '가상서점', '달라지는 거래 1건', '5,000원 → 4,000원', '남는 거래 7건', '다른 파일', '이력']) {
    expect(t).toContain(part)
  }
  expect(html(ready)).toMatch(/<dialog[^>]*aria-labelledby/)
})

it('실행 버튼은 작업 이름을 쓰고 파일과 작업 전체를 구분한다', () => {
  expect(html(ready)).toMatch(/lf-btn--danger[^>]*>이 파일만 취소/)
  expect(html({ ...ready, target: { jobId: 'j' } })).toMatch(/lf-btn--danger[^>]*>작업 전체 취소/)
})

it('모르는 금액을 0원으로 쓰지 않는다', () => {
  const effect = { ...EFFECT, removed: { ...EFFECT.removed, spendingKrw: null, outflowKrw: null }, remaining: { entryCount: 3, spendingKrw: '0', outflowKrw: '30000' } }
  expect(text({ ...ready, effect })).not.toMatch(/[^\d,]0원/)
  const empty = { ...EFFECT, remaining: { entryCount: 0, spendingKrw: null, outflowKrw: null } }
  expect(text({ ...ready, effect: empty })).toContain('자료 없음')
})

it('영향을 불러오는 중이거나 실패했거나 처리 중이면 확정할 수 없다', () => {
  expect(html({ ...FILE, token: 1, status: 'loading' })).not.toContain('lf-btn--danger')
  expect(html({ ...FILE, token: 1, status: 'load_failed', error: 'unavailable' })).not.toContain('lf-btn--danger')
  const busy = html({ ...FILE, token: 1, status: 'cancelling', effect: EFFECT })
  expect(busy).toContain('취소하는 중')
  expect(busy.match(/<button[^>]*disabled/g)).toHaveLength(2)
})

it('영향이 달라졌으면 취소하지 않았고 다시 확인하라고 알린다', () => {
  expect(text({ ...ready, changed: true })).toMatch(/달라졌어요[\s\S]*취소하지 않았어요/)
})

it('결과를 모르면 확정 대신 취소 여부 확인을 주고, 거절되면 취소되지 않았다고 알린다', () => {
  const uncertain: CancelDialogState = { ...FILE, token: 1, status: 'uncertain', effect: EFFECT }
  expect(html(uncertain)).toMatch(/<button[^>]*>취소 여부 확인/)
  expect(html(uncertain)).not.toContain('lf-btn--danger')
  expect(text({ ...FILE, token: 1, status: 'failed', effect: EFFECT, error: 'not_approved' })).toContain('취소하지 못했어요')
})
