// 기억 관리 창. 지금 기억과 각각의 해제, 끝나지 않은 해제의 안내를 본다.
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import type { RuleView } from '../../../domain/merchant-memory'
import { MemoryBody } from '../memory-dialog'

const CATEGORIES = [{ id: 'food', name: '식비', children: [{ id: 'cafe', name: '카페' }] }]
const RULES: RuleView[] = [
  { id: 'r1', field: 'category', merchant: 'cafe a', categoryId: 'cafe', source: null },
  { id: 'r2', field: 'kind', merchant: '적금', instrumentId: 'b', kind: 'own_transfer', source: '하나은행 계좌' },
]
const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ')
const body = (forget: Parameters<typeof MemoryBody>[0]['forget'] = null, rules = RULES, memory: Parameters<typeof MemoryBody>[0]['memory'] = 'ready') =>
  renderToStaticMarkup(<MemoryBody rules={rules} categories={CATEGORIES} memory={memory} forget={forget} onForget={() => {}} onCheck={() => {}} onReload={() => {}} />)

it('거래처와 적용할 값을 보이고 하나씩 해제하게 한다', () => {
  const html = body()
  for (const part of ['cafe a', '식비 · 카페', '적금', '하나은행 계좌', '본인 이체']) expect(text(html)).toContain(part)
  expect(html).toContain('aria-label="cafe a 카테고리 기억 해제"')
  expect(html).toContain('aria-label="적금 소비 유형 기억 해제"')
  expect(text(html)).toContain('이미 저장한 거래의 값은 그대로')
})

it('기억이 없으면 만드는 방법을 알린다', () => {
  expect(text(body(null, []))).toContain('기억한 거래처가 없어요')
})

it('해제하는 동안 다른 해제를 막고, 결과를 모르면 다시 보내지 않고 확인하게 한다', () => {
  // 해제가 끝나지 않으면 memoryStatus가 pending을 준다.
  expect(body({ id: 'r1', status: 'sending', error: null }, RULES, 'pending').match(/disabled=""/g)).toHaveLength(2)
  const uncertain = body({ id: 'r1', status: 'uncertain', error: null }, RULES, 'pending')
  expect(text(uncertain)).toContain('해제 여부 확인')
  expect(uncertain.match(/disabled=""/g)).toHaveLength(2)
  expect(text(body({ id: 'r1', status: 'failed', error: 'changed' }, RULES, 'failed'))).toContain('다시 불러오기')
  expect(text(body({ id: 'r1', status: 'failed', error: null }))).toContain('해제되지 않았어요')
})

it('최신 기억을 확인하지 못하면 해제를 모두 막고, 다시 불러와 확인하게 한다', () => {
  const failed = body(null, RULES, 'failed')
  expect(failed.match(/disabled=""/g)).toHaveLength(2)
  for (const part of ['최신 기억을 확인하지 못했어요', '실제와 다를 수 있어요', '다시 불러오기']) expect(text(failed)).toContain(part)
  const checking = body(null, RULES, 'checking')
  expect(checking.match(/disabled=""/g)).toHaveLength(2)
  expect(text(checking)).toContain('최신 기억을 확인하는 중')
  const pending = body(null, RULES, 'pending')
  expect(pending.match(/disabled=""/g)).toHaveLength(2)
  expect(text(pending)).toContain('저장 여부를 먼저 확인')
  expect(body()).not.toContain('disabled=""')
  // 확인하지 못했으면 기억이 없다고 단정하지 않는다.
  expect(text(body(null, [], 'failed'))).not.toContain('기억한 거래처가 없어요')
})

it('해제가 거절돼 다시 불러와야 하면 같은 안내를 겹쳐 보이지 않는다', () => {
  const html = body({ id: 'r1', status: 'failed', error: 'changed' }, RULES, 'failed')
  expect(html.match(/disabled=""/g)).toHaveLength(2)
  expect(text(html).match(/다시 불러오기/g)).toHaveLength(1)
})
