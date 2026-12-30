import { expect, it, vi } from 'vitest'
import { slackText } from '../slack'

vi.mock('server-only', () => ({}))
const INFO = { at: new Date('2026-12-28T15:00:00Z'), feature: '홈 조회', code: 'UNAVAILABLE', description: '설명', trace: [], commit: null }
const frame = (line: number) => ({ file: 'src/a.ts', name: `f${line}`, line })

it('감지 위치와 호출 경로를 최대 3줄만 쓴다', () => {
  const text = slackText({ ...INFO, trace: [1, 2, 3, 4, 5].map(frame), commit: 'a'.repeat(40) }, null)
  expect(text).toContain(`blob/${'a'.repeat(40)}/src/a.ts#L1`)
  expect(text).toContain('f4()')
  expect(text).not.toContain('f5()')
  expect(text).toContain('2026-12-29 00:00:00 KST')
})

it('원본 위치를 모르면 줄 번호를 쓰지 않는다', () => {
  const text = slackText(INFO, null)
  expect(text).toContain('감지 위치: 원본 위치 확인 불가')
  expect(text).not.toMatch(/\.[jt]sx?:\d|호출 경로/)
})

it('함수명을 모르면 그렇게 쓰고 Slack 문법은 막는다', () => {
  expect(slackText({ ...INFO, trace: [{ ...frame(1), name: null }] }, null)).toContain('함수명 확인 불가')
  expect(slackText({ ...INFO, feature: '<!channel>' }, null)).not.toContain('<!channel>')
})
