// 거래를 바꾼 뒤 뒤로 가기로 연 화면은 바꾸기 전 자료일 수 있다.
import { expect, it, vi } from 'vitest'

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: () => {} }) }))
const { isLedgerChanged, markLedgerChanged } = await import('../ledger-changed')

it('거래를 저장하려 한 적이 있을 때만 화면을 새로 읽는다', () => {
  expect(isLedgerChanged()).toBe(false)
  markLedgerChanged()
  expect(isLedgerChanged()).toBe(true)
})
