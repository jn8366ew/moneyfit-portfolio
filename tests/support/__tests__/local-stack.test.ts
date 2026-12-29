import { describe, expect, it } from 'vitest'
import { assertLocalUrl } from '../local-stack'

describe('assertLocalUrl', () => {
  it.each(['http://127.0.0.1:54321', 'http://localhost:54321', 'postgresql://postgres:pw@127.0.0.1:55322/postgres'])(
    '%s을 허용한다',
    (url) => {
      expect(() => assertLocalUrl(url)).not.toThrow()
    },
  )

  it.each([
    'https://abc.supabase.co',
    'http://127.0.0.1.evil.com',
    'http://localhost@evil.com',
    'postgresql://postgres:pw@db.abc.supabase.co:5432/postgres',
    '',
  ])('"%s"을 거절한다', (url) => {
    expect(() => assertLocalUrl(url)).toThrow()
  })

  it('예외 메시지에 주소의 비밀번호를 넣지 않는다', () => {
    expect(() => assertLocalUrl('postgresql://postgres:hidden-pw@evil.com/postgres')).toThrow(/^(?!.*hidden-pw)/)
  })
})
