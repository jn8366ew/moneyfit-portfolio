import { expect, it } from 'vitest'
import { adminQuery, createTestUser } from '../support/local-stack'

it('새 테스트 사용자는 서로 다르고 각 토큰은 본인 정보를 돌려준다', async () => {
  const [first, second] = await Promise.all([createTestUser(), createTestUser()])
  expect(first.userId).not.toBe(second.userId)

  for (const user of [first, second]) {
    const byClient = await user.client.auth.getUser()
    expect(byClient.error).toBeNull()
    expect(byClient.data.user?.id).toBe(user.userId)

    const byToken = await first.client.auth.getUser(user.accessToken)
    expect(byToken.data.user?.id).toBe(user.userId)
  }
})

it('테스트 준비용 직접 연결은 인자를 넘겨 조회한다', async () => {
  const { userId } = await createTestUser()
  const { rows } = await adminQuery('select id from auth.users where id = $1', [userId])
  expect(rows).toEqual([{ id: userId }])
})
