import type { ReactElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, expect, it, vi } from 'vitest'
import { trackLoginStart } from '../analytics'
import { SignInForm, watchSubmit } from '../sign-in-form'

vi.mock('../analytics', () => ({ trackLoginStart: vi.fn() }))

const signIn = vi.fn(async () => {})

beforeEach(() => {
  vi.mocked(trackLoginStart).mockClear()
  watchSubmit(false, new EventTarget())
})

it('로그인 동작은 폼에 그대로 두고, 제출할 때만 이벤트를 한 번 보낸다', () => {
  const form = SignInForm({ signIn, children: <button type="submit">시작</button> }) as ReactElement<{
    action: unknown
    onSubmit: (event: { preventDefault: () => void }) => unknown
  }>
  renderToStaticMarkup(form)
  expect(trackLoginStart).not.toHaveBeenCalled()

  const preventDefault = vi.fn()
  // 기다릴 값을 돌려주지 않아 로그인을 지연시키지 않는다.
  expect(form.props.onSubmit({ preventDefault })).toBeUndefined()
  expect(trackLoginStart).toHaveBeenCalledTimes(1)
  expect(preventDefault).not.toHaveBeenCalled()
  expect(form.props.action).toBe(signIn)
  expect(signIn).not.toHaveBeenCalled()
})

/** 제출 한 번. 폼 동작까지 이어졌으면 true다. */
function submit() {
  const form = SignInForm({ signIn, children: null }) as ReactElement<{ onSubmit: (event: { preventDefault: () => void }) => void }>
  const preventDefault = vi.fn()
  form.props.onSubmit({ preventDefault })
  return preventDefault.mock.calls.length === 0
}

it('응답을 기다리는 동안 다시 제출하면 보내지도 세지도 않는다', () => {
  expect([submit(), submit()]).toEqual([true, false])
  const stop = watchSubmit(true, new EventTarget())
  expect(submit()).toBe(false)
  expect(trackLoginStart).toHaveBeenCalledTimes(1)
  stop?.()
})

it('요청이 끝나면 다시 시도할 수 있고, 그 시도도 한 번 센다', () => {
  submit()
  watchSubmit(true, new EventTarget())?.()
  watchSubmit(false, new EventTarget())
  expect([submit(), submit()]).toEqual([true, false])
  expect(trackLoginStart).toHaveBeenCalledTimes(2)
})

it('로그인 화면에서 뒤로 가기로 되살아나면 다시 제출할 수 있다', () => {
  const win = new EventTarget()
  submit()
  const stop = watchSubmit(true, win)
  win.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: false }))
  expect(submit()).toBe(false)
  win.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }))
  expect(submit()).toBe(true)
  stop?.()
})
