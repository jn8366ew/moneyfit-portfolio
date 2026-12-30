import { afterEach, expect, it, vi } from 'vitest'
import { LedgerError, toLedgerError } from '../../db/errors'
import { deployCommit, describeError, isSystemError } from '../info'

vi.mock('server-only', () => ({}))
afterEach(() => vi.unstubAllEnvs())

it('오류를 코드와 고정 설명으로만 바꾼다', () => {
  expect(describeError(new LedgerError('QUERY_CANCELED'))).toEqual({ code: 'QUERY_CANCELED', description: expect.stringContaining('쿼리 취소') })
  expect(describeError(new TypeError('가상상점'))).toEqual({ code: 'UNEXPECTED(TypeError)', description: '예상하지 못한 서버 오류' })
  // 알려진 이름이 아니면 이름도 내보내지 않는다.
  expect(describeError(Object.assign(new Error('x'), { name: '가상상점' })).code).toBe('UNEXPECTED')
  expect(describeError('가상상점').code).toBe('UNEXPECTED')
})

it('DB 권한 장애만 알리고 업무 규칙의 거절은 권한 장애로 설명하지 않는다', () => {
  const denied = toLedgerError({ code: '42501' })
  expect(isSystemError(denied)).toBe(true)
  expect(describeError(denied)).toEqual({ code: 'PERMISSION_DENIED', description: expect.stringContaining('권한') })
  const refused = toLedgerError({ code: 'MF005' })
  expect(isSystemError(refused)).toBe(false)
  expect(describeError(refused).description).not.toContain('권한')
})

it('커밋 모양의 값만 배포 커밋으로 쓴다', () => {
  vi.stubEnv('MONEYFIT_COMMIT', undefined)
  vi.stubEnv('VERCEL_GIT_COMMIT_SHA', 'b'.repeat(40))
  expect(deployCommit()).toBe('b'.repeat(40))
  vi.stubEnv('MONEYFIT_COMMIT', 'a'.repeat(40))
  expect(deployCommit()).toBe('a'.repeat(40))
  vi.stubEnv('MONEYFIT_COMMIT', '<https://example.com|x>')
  expect(deployCommit()).toBeNull()
})

it('Next.js가 거절한 잘못된 요청은 시스템 오류가 아니다', () => {
  expect(isSystemError(new Error('Invalid Server Actions request.'))).toBe(false)
  expect(isSystemError(Object.assign(new Error('Body exceeded 1 MB limit.'), { statusCode: 413 }))).toBe(false)
  expect(isSystemError(Object.assign(new Error('x'), { statusCode: 500 }))).toBe(true)
  expect(isSystemError(new Error('x'))).toBe(true)
})
