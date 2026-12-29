import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it, vi } from 'vitest'
import { ResetToast, showCompletedReset } from '../reset-toast'

const storageOf = (value: string | null) => {
  let saved = value
  return { getItem: () => saved, setItem: () => {}, removeItem: () => void (saved = null) }
}

it('서버가 끝났다고 확인한 요청만 서버가 알려 준 범위로 한 번 알린다', async () => {
  const [storage, push] = [storageOf('request-1'), vi.fn()]
  const confirm = vi.fn(async () => 'all' as const)
  // 개발 모드에서는 화면이 열릴 때 두 번 실행된다.
  await Promise.all([showCompletedReset(storage, confirm, push), showCompletedReset(storage, confirm, push)])
  await showCompletedReset(storage, confirm, push)
  expect(confirm).toHaveBeenCalledExactlyOnceWith('request-1')
  expect(push).toHaveBeenCalledExactlyOnceWith('done', '전체 초기화를 마쳤어요')
})

it('보낸 요청이 없으면 묻지 않고, 확인되지 않거나 확인에 실패하면 알리지 않는다', async () => {
  const push = vi.fn()
  const confirm = vi.fn(async (): Promise<null> => null)
  await showCompletedReset(storageOf(null), confirm, push)
  expect(confirm).not.toHaveBeenCalled()
  await showCompletedReset(storageOf('다른 계정의 요청'), confirm, push)
  await showCompletedReset(storageOf('request-1'), async () => Promise.reject(new Error('x')), push)
  expect(push).not.toHaveBeenCalled()
})

it('처음에는 아무 문구도 보이지 않는다', () => {
  expect(renderToStaticMarkup(<ResetToast confirm={async () => 'all'} />)).not.toContain('마쳤어요')
})
