// 월간 예시에서 어떤 항목을 강조할지 마우스와 키보드 입력으로 정한다. DB와 화면 없이 시험한다.
// 두 입력이 다른 항목을 가리키면 마지막으로 움직인 쪽을 따르고, 한쪽이 해제되면 남은 쪽을 따른다.

export type EmphasisInput =
  | { type: 'enter' | 'move' | 'focus'; index: number }
  | { type: 'leave' | 'blur' }

export type Emphasis = { hovered: number | null; focused: number | null; last: 'mouse' | 'key' }

export const NO_EMPHASIS: Emphasis = { hovered: null, focused: null, last: 'mouse' }

export function nextEmphasis(state: Emphasis, input: EmphasisInput): Emphasis {
  switch (input.type) {
    // 초점 이동으로 화면이 스크롤되면 멈춘 마우스에도 진입이 온다. 실제로 움직였을 때만 마우스를 우선한다.
    case 'enter':
      return { ...state, hovered: input.index }
    case 'move':
      if (state.hovered === input.index && state.last === 'mouse') return state
      return { ...state, hovered: input.index, last: 'mouse' }
    case 'leave':
      return { ...state, hovered: null }
    case 'focus':
      return { ...state, focused: input.index, last: 'key' }
    case 'blur':
      return { ...state, focused: null }
  }
}

export const emphasized = ({ hovered, focused, last }: Emphasis) =>
  last === 'key' ? (focused ?? hovered) : (hovered ?? focused)
