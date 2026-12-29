import { readFileSync } from 'node:fs'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { NO_EMPHASIS, emphasized, nextEmphasis, type EmphasisInput } from '../example-emphasis'
import { DURATION_MS, exampleFrame } from '../example-playback'
import { ExampleCard, MonthlyExample } from '../monthly-example'

const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ')
/** 화면 낭독기가 읽는 내용. aria-hidden 요소는 빼고, 이름을 붙인 그림(role="img")은 안의 글자 대신 이름만 읽는다. */
function spoken(html: string) {
  let skip = 0
  let out = ''
  for (const [token, close, tag, attrs] of html.matchAll(/<(\/?)(\w+)([^>]*)>|[^<]+/g)) {
    if (!tag) {
      if (skip === 0) out += token
    } else if (close) {
      if (skip > 0) skip--
    } else if (skip > 0) {
      skip++
    } else {
      out += ` ${/aria-label="([^"]*)"/.exec(attrs)?.[1] ?? ''} `
      if (/aria-hidden="true"|role="img"/.test(attrs)) skip = 1
    }
  }
  return out.replace(/\s+/g, ' ')
}
const card = (elapsed: number | null, active: number | null = null) =>
  renderToStaticMarkup(<ExampleCard elapsed={elapsed} active={active} />)
const css = readFileSync(new URL('../globals.css', import.meta.url), 'utf8')
const tokens = readFileSync(new URL('../design/tokens.css', import.meta.url), 'utf8').split('[data-theme="light"]')[0]

const segments = (html: string) => html.match(/<path class="mf-donut__seg[^>]*>/g) ?? []
const rows = (html: string) => html.match(/<div class="lf-donut__row[^>]*>/g) ?? []
const selected = (tags: string[]) => tags.map((tag) => tag.includes('is-selected'))
const center = (html: string) => text(/<div class="lf-donut__center[^>]*>.*?<\/div>/.exec(html)?.[0] ?? '').replace(/ %/, '%').trim()
/** 요소에 지정한 색 토큰을 다크 테마의 실제 색으로 바꾼다. */
const color = (tag: string) => {
  const token = /--mf-mark:var\((--[\w-]+)\)/.exec(tag)?.[1]
  return new RegExp(`${token}: (#[0-9a-f]{6});`).exec(tokens)?.[1].toUpperCase()
}

const TURN = 2 * Math.PI
/** 조각 path에서 둥글린 모서리 네 곳과 안·바깥 반지름, 시작·끝 각도(12시부터 시계 방향)를 읽는다. */
function shape(tag: string) {
  const d = / d="([^"]+)"/.exec(tag)?.[1] ?? ''
  const radii = [...d.matchAll(/A([\d.]+) /g)].map((m) => Number(m[1]))
  const corners = [...d.matchAll(/Q([\d.]+) ([\d.]+)/g)].map((m) => {
    const [x, y] = [Number(m[1]) - 108, 108 - Number(m[2])]
    return { radius: Math.hypot(x, y), angle: (Math.atan2(x, y) + TURN) % TURN }
  })
  const [end, , , start] = corners.map((c) => c.angle)
  return { outer: Math.max(...radii), inner: Math.min(...radii), corners, start, end, middle: (start + end) / 2, sweep: end - start }
}
const SHARES = [0.35, 0.25, 0.18, 0.12, 0.1]
const COLORS = ['#9FE870', '#38C8FF', '#FFC091', '#E24D8B', '#00A888']

describe('첫 응답(자바스크립트 비활성·동작 줄이기)', () => {
  const html = renderToStaticMarkup(<MonthlyExample />)

  it('자리 표시 없이 최종값을 모두 담는다', () => {
    expect(html).not.toContain('lf-ph')
    for (const value of ['예시 화면 · 가상 수치', '2026년 6월', '확인된 소비', '2,000,000', '800,000원', '40,000원']) {
      expect(text(html)).toContain(value)
    }
    for (const row of ['주거 700,000원 35%', '식비 500,000원 25%', '쇼핑 360,000원 18%', '교통 240,000원 12%', '문화·여가 200,000원 10%']) {
      expect(text(html)).toContain(row)
    }
    expect(text(html)).toContain('250,000원 감소 (−11.1%)')
    expect(text(html)).toContain('지난달 같은 기간 2,250,000원 대비')
    expect(html).toContain('lf-delta--down')
  })

  it('도넛은 12시부터 시계 방향으로 이어지는 다섯 조각이고 사이 여백이 일정하다', () => {
    const parts = segments(html).map(shape)
    expect(parts).toHaveLength(5)
    let before = 0
    const gaps = parts.map((part, i) => {
      expect(part.middle).toBeCloseTo(TURN * (before + SHARES[i] / 2), 2)
      before += SHARES[i]
      return (parts[(i + 1) % 5].start - part.end + TURN) % TURN
    })
    for (const gap of gaps) {
      expect(gap).toBeGreaterThan(0.02)
      expect(gap).toBeCloseTo(gaps[0], 2)
    }
  })

  it('각 조각은 안쪽과 바깥쪽 모서리 네 곳이 둥글다', () => {
    const parts = segments(html).map(shape)
    expect(parts).toHaveLength(5)
    for (const part of parts) {
      expect(part.corners).toHaveLength(4)
      expect(part.corners.filter((c) => Math.abs(c.radius - part.outer) < 0.05)).toHaveLength(2)
      expect(part.corners.filter((c) => Math.abs(c.radius - part.inner) < 0.05)).toHaveLength(2)
    }
  })

  it('조각과 해당 행의 색은 D1 표와 같다', () => {
    expect(segments(html).map(color)).toEqual(COLORS)
    expect(rows(html).map(color)).toEqual(COLORS)
    expect(css).toMatch(/\.mf-donut__seg \{[^}]*fill: var\(--mf-mark\)/)
    expect(css).toMatch(/\.lf-swatch \{[^}]*background: var\(--mf-mark\)/)
  })

  it('다시 보기 버튼과 거래 상세 이동이 없다', () => {
    expect(text(html)).not.toContain('다시 보기')
    expect(html).not.toMatch(/<(button|a|input|select)\b/)
  })
})

describe('재생 중 화면', () => {
  it('시작 전에는 0원과 빈 도넛이고 연·월과 예시 표시는 그대로다', () => {
    const html = card(0)
    expect(segments(html)).toHaveLength(0)
    expect(html).toMatch(/aria-hidden="true">0<small>원/)
    for (const elapsed of [0, 400, 800, DURATION_MS]) {
      expect(text(card(elapsed))).toContain('예시 화면 · 가상 수치')
      expect(text(card(elapsed))).toContain('2026년 6월')
    }
  })

  it('재생 중에도 다섯 조각이 모두 보이고, 각자 최종 위치의 가운데에서 같은 비율로 펼쳐진다', () => {
    const final = segments(card(DURATION_MS)).map(shape)
    for (const elapsed of [100, 400, 800, 1_200]) {
      const parts = segments(card(elapsed)).map(shape)
      expect(parts, String(elapsed)).toHaveLength(5)
      parts.forEach((part, i) => {
        expect(part.middle).toBeCloseTo(final[i].middle, 2)
        expect(part.sweep / final[i].sweep).toBeCloseTo(exampleFrame(elapsed).progress, 1)
        expect(part.sweep).toBeLessThan(final[i].sweep)
      })
    }
  })

  it('중앙의 금액과 비중도 함께 오르고, 재생 중 강조를 바꿔도 진행률은 그대로다', () => {
    const { rows: now } = exampleFrame(400)
    for (const active of [null, 0, 3]) {
      const row = now[active ?? 0]
      expect(center(card(400, active))).toBe(`${row.name} ${row.share}% ${row.amount.toLocaleString('ko-KR')}원`)
      expect(card(400, active)).toContain('data-play="playing"')
    }
    const sweeps = (html: string) => segments(html).map((s) => shape(s).sweep.toFixed(2))
    expect(sweeps(card(400, 3))).toEqual(sweeps(card(400)))
  })

  it('화면 낭독기가 읽는 내용은 어느 시점에도 최종값으로 같고 알림 영역이 없다', () => {
    const final = spoken(card(DURATION_MS))
    expect(final).toContain('2,000,000원')
    expect(final).toContain('주거 700,000원 35%')
    for (const elapsed of [null, 0, 300, 800, 1_500]) {
      expect(spoken(card(elapsed)), String(elapsed)).toBe(final)
    }
    expect(card(800)).not.toMatch(/aria-live|role="(status|alert|timer)"/)
  })

  it('증감 자리는 처음부터 차지하고 시작부터 서서히 드러난다', () => {
    const opacity = (elapsed: number) => Number(/lf-delta--down" style="opacity:([\d.]+)"/.exec(card(elapsed))?.[1])
    expect(opacity(100)).toBeGreaterThan(0)
    expect(opacity(800)).toBeCloseTo(exampleFrame(800).progress, 5)
    expect(card(0)).toMatch(/class="lf-delta lf-delta--down" style="opacity:0"/)
    expect(card(DURATION_MS)).toMatch(/class="lf-delta lf-delta--down" style="opacity:1"/)
  })
})

describe('항목 강조', () => {
  it('강조가 없으면 가장 많이 쓴 주거를 강조한다', () => {
    const html = card(DURATION_MS)
    expect(center(html)).toBe('주거 35% 700,000원')
    expect(selected(segments(html))).toEqual([true, false, false, false, false])
    expect(selected(rows(html))).toEqual([true, false, false, false, false])
    // 강조를 해제하면 active가 null로 돌아온다.
    expect(card(DURATION_MS, 0)).toBe(html)
  })

  it('다른 항목을 강조하면 조각과 행을 함께 강조하고 중앙의 분류명·비중·금액을 바꾼다', () => {
    const expected = ['주거 35% 700,000원', '식비 25% 500,000원', '쇼핑 18% 360,000원', '교통 12% 240,000원', '문화·여가 10% 200,000원']
    expected.forEach((label, i) => {
      const html = card(DURATION_MS, i)
      expect(center(html)).toBe(label)
      expect(selected(segments(html))).toEqual(expected.map((_, j) => j === i))
      expect(selected(rows(html))).toEqual(expected.map((_, j) => j === i))
    })
  })

  it('강조한 조각은 두껍고 커지며 다른 조각의 색은 그대로다', () => {
    const html = card(DURATION_MS, 2)
    const thick = segments(html).map(shape).map((s) => s.outer - s.inner)
    for (const i of [0, 1, 3, 4]) {
      expect(thick[i]).toBe(thick[0])
      expect(thick[2]).toBeGreaterThan(thick[i])
    }
    expect(Number(/\.mf-donut__seg\.is-selected \{[^}]*transform: scale\(([\d.]+)\)/.exec(css)?.[1])).toBeGreaterThan(1)
    expect(segments(html).map(color)).toEqual(COLORS)
    expect(html).not.toContain('is-dim')
    expect(segments(html).join()).not.toContain('opacity')
  })

  it('마우스 감지 영역은 강조와 재생에 따라 바뀌지 않고 조각 사이도 덮는다', () => {
    // 조각이 커지면서 포인터를 벗어나 강조가 깜박이는 일을 막는다.
    const hits = (html: string) => html.match(/<path class="mf-donut__hit[^>]*>/g) ?? []
    const base = hits(card(DURATION_MS))
    expect(base).toHaveLength(5)
    for (const html of [card(0), card(400, 1), card(DURATION_MS, 4)]) expect(hits(html)).toEqual(base)
    const parts = base.map(shape)
    parts.forEach((part, i) => expect(Math.cos(parts[(i + 1) % 5].start - part.end)).toBeCloseTo(1, 4))
  })

  it('행은 키보드로 초점을 받지만 누르거나 이동하는 동작은 없다', () => {
    const html = card(DURATION_MS)
    expect(html.match(/<div class="lf-donut__row[^"]*"[^>]* role="img" tabindex="0"/g)).toHaveLength(5)
    expect(html).not.toMatch(/<(button|a|input|select)\b/)
  })
})

describe('입력 전환', () => {
  type Handlers = Record<string, ((event: unknown) => void) | undefined>
  /** 화면이 실제로 연결한 이벤트 처리기를 요소 트리에서 찾는다. */
  function find(node: unknown, className: string): Handlers[] {
    if (Array.isArray(node)) return node.flatMap((child) => find(child, className))
    const props = (node as { props?: Handlers & { className?: string; children?: unknown } } | null)?.props
    if (!props) return []
    return [...(props.className?.split(' ').includes(className) ? [props as Handlers] : []), ...find(props.children, className)]
  }
  /** 처리기를 차례로 부르고, 그 입력으로 다시 그린 화면을 돌려준다. */
  function session(elapsed: number) {
    let state = NO_EMPHASIS
    const tree = ExampleCard({ elapsed, active: null, onInput: (input: EmphasisInput) => (state = nextEmphasis(state, input)) })
    const parts = { row: find(tree, 'lf-donut__row'), slice: find(tree, 'mf-donut__hit') }
    const target = (keyboard: boolean) => ({ currentTarget: { matches: () => keyboard } })
    return {
      point(kind: 'row' | 'slice', i: number) {
        parts[kind][i].onMouseEnter?.({})
        parts[kind][i].onMouseMove?.({})
      },
      leave: (kind: 'row' | 'slice', i: number) => parts[kind][i].onMouseLeave?.({}),
      focus: (i: number, keyboard = true) => parts.row[i].onFocus?.(target(keyboard)),
      blur: (i: number) => parts.row[i].onBlur?.({}),
      html: () => card(elapsed, emphasized(state)),
    }
  }
  /** 조각, 행, 중앙이 모두 같은 항목을 강조하는지 확인하고 그 이름을 돌려준다. */
  function shown(html: string) {
    const names = ['주거', '식비', '쇼핑', '교통', '문화·여가']
    const index = selected(rows(html)).indexOf(true)
    expect(selected(rows(html)).filter(Boolean)).toHaveLength(1)
    expect(selected(segments(html))).toEqual(selected(rows(html)))
    expect(center(html).split(' ')[0]).toBe(names[index])
    return names[index]
  }

  it.each(['row', 'slice'] as const)('마우스가 %s 위에 멈춰 있어도 키보드로 옮긴 행을 강조하고, 마우스를 움직이면 다시 따른다', (kind) => {
    const ui = session(DURATION_MS)
    ui.focus(4)
    ui.point(kind, 1)
    expect(shown(ui.html())).toBe('식비')
    ui.blur(4)
    ui.focus(3)
    expect(shown(ui.html())).toBe('교통')
    ui.blur(3)
    ui.focus(2)
    expect(shown(ui.html())).toBe('쇼핑')
    ui.leave(kind, 1)
    ui.point(kind, 4)
    expect(shown(ui.html())).toBe('문화·여가')
    ui.leave(kind, 4)
    expect(shown(ui.html())).toBe('쇼핑')
    ui.blur(2)
    expect(shown(ui.html())).toBe('주거')
  })

  it('마우스로 눌러 생긴 초점은 마우스가 벗어난 뒤 강조를 남기지 않는다', () => {
    const ui = session(DURATION_MS)
    ui.point('row', 1)
    ui.focus(1, false)
    expect(shown(ui.html())).toBe('식비')
    ui.leave('row', 1)
    expect(shown(ui.html())).toBe('주거')
  })

  it('재생 중 입력을 바꿔도 진행률은 그대로다', () => {
    const ui = session(400)
    ui.point('slice', 1)
    ui.focus(3)
    const html = ui.html()
    const { amount, share } = exampleFrame(400).rows[3]
    expect(center(html)).toBe(`교통 ${share}% ${amount.toLocaleString('ko-KR')}원`)
    expect(html).toContain('data-play="playing"')
  })
})

it('재생 전 값 숨김은 자바스크립트와 움직임을 모두 허용할 때만 적용하고, 스크립트가 실패하면 풀린다', () => {
  const block = /@media \(scripting: enabled\) and \(prefers-reduced-motion: no-preference\) \{([\s\S]*?)\n\}/.exec(css)?.[1]
  expect(block).toContain("[data-play='ready']")
  expect(block).toContain('opacity: 0')
  expect(block).toMatch(/animation: .*forwards/)
  expect(css.replace(block ?? '', '')).not.toContain("[data-play='ready']")
  expect(renderToStaticMarkup(<MonthlyExample />)).toContain('data-play="ready"')
  expect(card(0)).not.toContain('data-play="ready"')
})
