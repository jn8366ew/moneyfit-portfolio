import { expect, it, vi } from 'vitest'
import { toLedgerError } from '../errors'

// Next.js는 서버 쪽에서 빈 모듈로 바꾼다. Vitest에는 그 조건이 없어 같은 일을 한다.
vi.mock('server-only', () => ({}))

it('57014는 원인과 내부 문구를 전달하지 않고 처리 취소로만 구분한다', () => {
  const raw = { code: '57014', message: 'internal statement timeout', details: 'private detail', hint: 'private hint' }
  const error = toLedgerError(raw)
  expect(error.code).toBe('QUERY_CANCELED')
  expect(error.message).toBe('QUERY_CANCELED')
  expect(JSON.stringify(error)).not.toMatch(/internal|private|57014/)
  expect(toLedgerError({ ...raw, code: '' }).code).toBe('UNAVAILABLE')
})

it('DB 오류 코드를 LedgerError 코드로 바꾼다', () => {
  const cases: [string | undefined, string][] = [
    ['42501', 'NOT_ALLOWED'],
    ['MF006', 'NO_LEDGER'],
    ['MF001', 'INVALID_INPUT'],
    ['MF002', 'CONFLICT'],
    ['MF003', 'STALE_LEDGER'],
    ['MF004', 'NOT_FOUND'],
    ['MF005', 'NOT_ALLOWED'],
    ['22P02', 'INVALID_INPUT'],
    ['23503', 'INVALID_INPUT'],
    ['23505', 'CONFLICT'],
    ['PGRST301', 'UNAUTHENTICATED'],
    ['PGRST303', 'UNAUTHENTICATED'],
    ['XX000', 'UNAVAILABLE'],
    ['constructor', 'UNAVAILABLE'],
    [undefined, 'UNAVAILABLE'],
  ]
  for (const [sqlstate, code] of cases) {
    expect(toLedgerError({ code: sqlstate }).code, sqlstate).toBe(code)
  }
})

it('같은 NOT_ALLOWED라도 DB 권한 장애와 업무 규칙의 거절을 구분한다', () => {
  expect(toLedgerError({ code: '42501' })).toMatchObject({ code: 'NOT_ALLOWED', reason: 'PERMISSION_DENIED' })
  expect(toLedgerError({ code: 'MF005' }).reason).toBeUndefined()
})

it('오류 위치는 변환 함수가 아니라 변환을 부른 곳이다', () => {
  function detectVirtual() {
    return toLedgerError({ code: '57014' })
  }
  expect(detectVirtual().stack!.split('\n')[1]).toContain('detectVirtual')
})
