import { describe, expect, it } from 'vitest'
import { NO_EMPHASIS, emphasized, nextEmphasis, type EmphasisInput } from '../example-emphasis'

const [FOOD, SHOPPING, TRANSPORT, CULTURE] = [1, 2, 3, 4]

// 브라우저가 보내는 순서대로 입력을 만든다.
const enter = (index: number): EmphasisInput => ({ type: 'enter', index })
const move = (index: number): EmphasisInput => ({ type: 'move', index })
const leave: EmphasisInput = { type: 'leave' }
const focus = (index: number): EmphasisInput => ({ type: 'focus', index })
const blur: EmphasisInput = { type: 'blur' }
const point = (index: number) => [enter(index), move(index)]

/** 입력을 차례로 넣고 마지막에 강조한 항목을 돌려준다. null이면 기본 주거다. */
const after = (...inputs: EmphasisInput[]) => emphasized(inputs.reduce(nextEmphasis, NO_EMPHASIS))

describe('한 가지 입력만 쓸 때', () => {
  it('입력이 없으면 강조가 없다', () => {
    expect(after()).toBeNull()
  })

  it('마우스로 가리킨 항목을 강조하고 벗어나면 해제한다', () => {
    expect(after(...point(FOOD))).toBe(FOOD)
    expect(after(...point(FOOD), leave, ...point(TRANSPORT))).toBe(TRANSPORT)
    expect(after(...point(FOOD), leave)).toBeNull()
  })

  it('키보드 초점이 있는 항목을 강조하고 벗어나면 해제한다', () => {
    expect(after(focus(CULTURE))).toBe(CULTURE)
    expect(after(focus(CULTURE), blur, focus(TRANSPORT))).toBe(TRANSPORT)
    expect(after(focus(CULTURE), blur)).toBeNull()
  })
})

describe('마우스와 키보드를 섞어 쓸 때', () => {
  const mixed = [focus(CULTURE), ...point(FOOD)]

  it('키보드 초점이 있어도 마우스로 가리킨 항목을 강조한다', () => {
    expect(after(...mixed)).toBe(FOOD)
  })

  it('마우스가 멈춰 있어도 키보드로 옮긴 초점을 강조한다', () => {
    expect(after(...mixed, blur, focus(TRANSPORT))).toBe(TRANSPORT)
    expect(after(...mixed, blur, focus(TRANSPORT), blur, focus(SHOPPING))).toBe(SHOPPING)
  })

  it('키보드로 옮긴 뒤 마우스를 움직이면 다시 마우스를 따른다', () => {
    const keyed = [...mixed, blur, focus(TRANSPORT)]
    expect(after(...keyed, leave, ...point(SHOPPING))).toBe(SHOPPING)
    expect(after(...keyed, move(FOOD))).toBe(FOOD)
  })

  it('초점 이동으로 화면이 스크롤되어 멈춘 마우스 아래 항목이 바뀌어도 키보드를 따른다', () => {
    // 이때 브라우저는 mousemove 없이 진입만 알린다.
    expect(after(...point(FOOD), focus(CULTURE), leave, enter(TRANSPORT))).toBe(CULTURE)
  })

  it('한쪽을 해제하면 남은 쪽을, 양쪽을 해제하면 기본 주거를 강조한다', () => {
    expect(after(...mixed, leave)).toBe(CULTURE)
    expect(after(...mixed, blur, focus(TRANSPORT), blur)).toBe(FOOD)
    expect(after(...mixed, leave, blur)).toBeNull()
    expect(after(...mixed, blur, focus(TRANSPORT), blur, leave)).toBeNull()
  })
})

it('같은 항목 안에서 마우스를 움직이는 동안 상태를 새로 만들지 않는다', () => {
  const state = point(FOOD).reduce(nextEmphasis, NO_EMPHASIS)
  expect(nextEmphasis(state, move(FOOD))).toBe(state)
})
