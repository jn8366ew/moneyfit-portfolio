'use client'

// 카테고리와 소비 유형을 고르는 메뉴. 고르는 버튼을 눌러야 값이 정해지고, 세부 항목을 펼치는 버튼은 값을 바꾸지 않는다.
// 네이티브 select는 닫힌 채 방향키를 눌러도 값이 바뀌어 바로 저장될 수 있어 쓰지 않는다.
import { type CSSProperties, type ReactNode, useId, useRef, useState } from 'react'
import { type CategoryGroup, type EntryView, categoryLabel } from '../../domain/entry-list'
import { type MemoryChange, type MemoryPlan, type MemoryTarget, type RuleView, isNameless, planMemory } from '../../domain/merchant-memory'
import type { SpendingKind } from '../../server/db/entries'
import type { MemoryStatus } from './entries-state'

export const KIND_NAME: Record<EntryView['kind'], string> = {
  purchase: '소비',
  refund: '환불',
  own_transfer: '본인 이체',
  card_payment: '카드대금',
  unresolved: '용도 미확인',
}

/** 거래의 지금 유형. 저장한 뒤 다시 읽지 못했으면 짐작하지 않는다. */
export const kindLabel = ({ kind, kindUnverified }: EntryView) => (kindUnverified ? '유형 확인 전' : KIND_NAME[kind])

const MENU_HEIGHT = 360
const GAP = 4

/** 누른 버튼 아래에 둔다. 아래가 좁고 위가 넓으면 위에 둔다. 문서와 함께 스크롤된다. */
function placeNear(trigger: DOMRect): CSSProperties {
  const below = window.innerHeight - trigger.bottom
  const left = Math.max(GAP, Math.min(trigger.left, document.documentElement.clientWidth - 260)) + window.scrollX
  const up = below < MENU_HEIGHT && trigger.top > below
  return up
    ? { left, top: 'auto', bottom: window.innerHeight - trigger.top - window.scrollY + GAP, maxHeight: Math.min(MENU_HEIGHT, trigger.top - GAP * 2) }
    : { left, top: trigger.bottom + window.scrollY + GAP, bottom: 'auto', maxHeight: Math.min(MENU_HEIGHT, below - GAP * 2) }
}

/** 버튼을 누르면 선택지를 연다. Esc나 바깥을 누르면 아무것도 바꾸지 않고 닫는다. */
export function Menu({ label, locked, focusKey, trigger, children }: {
  /** 스크린 리더가 읽을 버튼 이름 */
  label: string
  locked: boolean
  /** 저장한 뒤 초점을 되돌릴 자리 */
  focusKey?: string
  trigger: ReactNode
  children: (close: () => void) => ReactNode
}) {
  const id = useId()
  const button = useRef<HTMLButtonElement>(null)
  const [open, setOpen] = useState(false)
  const [style, setStyle] = useState<CSSProperties>()
  return (
    <>
      <button
        ref={button}
        className="mf-menu__trigger"
        type="button"
        aria-label={label}
        aria-haspopup="true"
        aria-expanded={open}
        aria-disabled={locked}
        data-focus={focusKey}
        popoverTarget={locked ? undefined : id}
      >
        {trigger}
        <span className="mf-menu__arrow" aria-hidden="true" />
      </button>
      <div
        id={id}
        className="mf-menu"
        popover="auto"
        style={style}
        onBeforeToggle={(event) => {
          if (event.newState !== 'open') return
          if (button.current) setStyle(placeNear(button.current.getBoundingClientRect()))
          setOpen(true)
        }}
        // 닫힌 뒤에 내용을 뗀다. 먼저 떼면 브라우저가 누른 버튼으로 초점을 돌려주지 못한다.
        onToggle={(event) => setOpen(event.newState === 'open')}
      >
        {open ? children(() => document.getElementById(id)?.hidePopover()) : null}
      </div>
    </>
  )
}

/** 분류 선택지. current가 undefined면 아직 고르지 않았다(일괄 분류). */
export function CategoryOptions({ categories, current, onChoose }: {
  categories: readonly CategoryGroup[]
  current: string | null | undefined
  onChoose: (categoryId: string | null) => void
}) {
  const [opened, setOpened] = useState(() => categories.find((group) => group.children.some((child) => child.id === current))?.id ?? null)
  return (
    <ul className="mf-menu__list" aria-label="카테고리">
      {categories.map((group) => (
        <li key={group.id}>
          <span className="flex items-center">
            <button className="mf-menu__item" type="button" aria-current={group.id === current || undefined} onClick={() => onChoose(group.id)}>
              {group.name}
            </button>
            {group.children.length > 0 ? (
              <button
                className="mf-menu__expand"
                type="button"
                aria-expanded={opened === group.id}
                aria-label={`${group.name} 세부 항목`}
                onClick={() => setOpened(opened === group.id ? null : group.id)}
              >
                <span className="mf-menu__arrow" aria-hidden="true" />
              </button>
            ) : null}
          </span>
          {opened === group.id ? (
            <ul className="mf-menu__list mf-menu__list--sub" aria-label={`${group.name} 세부 항목`}>
              {group.children.map((child) => (
                <li key={child.id}>
                  <button className="mf-menu__item" type="button" aria-current={child.id === current || undefined} onClick={() => onChoose(child.id)}>
                    {child.name}
                  </button>
                </li>
              ))}
            </ul>
          ) : null}
        </li>
      ))}
      <li className="mf-menu__reset">
        <button className="mf-menu__item" type="button" onClick={() => onChoose(null)}>
          분류 해제
        </button>
      </li>
    </ul>
  )
}

const KINDS: readonly SpendingKind[] = ['purchase', 'own_transfer', 'card_payment']

/** 은행 출금의 소비 유형. null은 지정 해제다. */
export function KindOptions({ current, onChoose }: { current: EntryView['kind'] | undefined; onChoose: (kind: SpendingKind | null) => void }) {
  return (
    <ul className="mf-menu__list" aria-label="소비 유형">
      {KINDS.map((kind) => (
        <li key={kind}>
          <button className="mf-menu__item" type="button" aria-current={kind === current || undefined} onClick={() => onChoose(kind)}>
            {KIND_NAME[kind]}
          </button>
        </li>
      ))}
      <li className="mf-menu__reset">
        <button className="mf-menu__item" type="button" onClick={() => onChoose(null)}>
          용도 미확인으로 되돌리기
        </button>
      </li>
    </ul>
  )
}

// ── 기억 ──

/** 고른 값의 이름 */
export const valueLabel = (categories: readonly CategoryGroup[], { field, value }: MemoryChange) =>
  field === 'category' ? (categoryLabel(categories, value) ?? '분류 해제') : KIND_NAME[value ?? 'unresolved']

/** 기억이 정하는 값의 이름 */
export const ruleLabel = (categories: readonly CategoryGroup[], rule: RuleView) =>
  rule.field === 'category' ? (categoryLabel(categories, rule.categoryId) ?? '알 수 없는 분류') : KIND_NAME[rule.kind]

/** 최신 기억을 확인하지 못해 기억을 쓸 수 없는 이유 */
export const MEMORY_BLOCKED: Record<Exclude<MemoryStatus, 'ready'>, string> = {
  pending: '끝나지 않은 기억 저장이나 해제가 있어 지금은 기억할 수 없어요.',
  checking: '최신 기억을 확인하는 중이라 지금은 기억할 수 없어요.',
  failed: '최신 기억을 확인하지 못해 지금은 기억할 수 없어요.',
}
/** 기억을 끄고 켤 수 있는지. 최신 기억을 확인하지 못했으면 새로 켜지 못하고 끌 수만 있다. */
export const canToggleMemory = (memory: MemoryStatus, on: boolean) => on || memory === 'ready'
/** 무엇을 기억할지 정한다. 최신 기억을 확인하지 못했으면 바뀔 기억을 알 수 없으므로 막는다. */
export const previewMemory = (memory: MemoryStatus, ...input: Parameters<typeof planMemory>): MemoryPlan =>
  memory === 'ready' ? planMemory(...input) : { targets: [], blocked: MEMORY_BLOCKED[memory] }

/** 접지 않고 보이는 거래처 수. 기존 기억이 바뀌는 곳은 이보다 많아도 모두 보인다. */
const SHOWN_TARGETS = 5

/** 저장하기 전에 무엇을 기억할지 보인다. 기존 기억이 바뀌는 곳을 먼저 두고, 나머지는 펼쳐서 모두 볼 수 있다. 기억할 수 없으면 이유와 계속하는 방법을 알린다. */
export function RememberPreview({ plan: { targets, blocked }, value, categories }: { plan: MemoryPlan; value: string; categories: readonly CategoryGroup[] }) {
  if (blocked !== null) {
    return (
      <p className="lf-inline lf-inline--error" role="alert">
        <span className="lf-inline__icon" aria-hidden="true">
          !
        </span>
        <span>{blocked} 기억을 끄면 이 값만 저장할 수 있어요.</span>
      </p>
    )
  }
  const changed = targets.filter(({ previous }) => previous !== null)
  const ordered = [...changed, ...targets.filter(({ previous }) => previous === null)]
  const open = Math.max(SHOWN_TARGETS, changed.length)
  const list = (items: readonly MemoryTarget[]) => (
    <ul>
      {items.map(({ merchant, source, previous }) => (
        <li key={`${source}/${merchant}`} className="wrap-anywhere">
          {merchant}
          {source ? ` (${source})` : ''} → {value}
          {previous ? <span className="lf-muted"> 지금 기억: {ruleLabel(categories, previous)}</span> : null}
        </li>
      ))}
    </ul>
  )
  return (
    <div className="mf-remember body-sm">
      <span className="lf-num" role="status">
        <b>기억할 거래처 {targets.length}곳</b>
        {changed.length > 0 ? ` · 기존 기억이 바뀌는 곳 ${changed.length}곳` : ''}
      </span>
      {list(ordered.slice(0, open))}
      {ordered.length > open ? (
        <details>
          <summary className="lf-num">나머지 {ordered.length - open}곳 보기</summary>
          {list(ordered.slice(open))}
        </details>
      ) : null}
      <span className="lf-muted">다음에 가져올 거래부터 적용해요.</span>
    </div>
  )
}

/** 한 거래의 값을 고른다. 기억을 켜면 고른 뒤 대상과 값을 확인하고 저장한다. 메뉴를 닫으면 고른 것을 버린다. */
export function ChangeOptions({ field, entry, categories, rules, memory, current, onChoose }: {
  field: MemoryChange['field']
  entry: EntryView
  categories: readonly CategoryGroup[]
  rules: readonly RuleView[]
  memory: MemoryStatus
  /** 지금 값. 유형을 확인하지 못했으면 undefined다. */
  current: string | null | undefined
  onChoose: (change: MemoryChange) => void
}) {
  const [remember, setRemember] = useState(false)
  const [picked, setPicked] = useState<MemoryChange | null>(null)
  const id = useId()
  const nameless = isNameless(entry)
  const choose = (change: MemoryChange) => (remember ? setPicked(change) : onChoose(change))
  const plan = picked && remember ? previewMemory(memory, [entry], picked, categories, rules) : null
  return (
    <div className="grid gap-2">
      <label className="lf-check mf-menu__remember">
        <input type="checkbox" checked={remember} disabled={nameless || !canToggleMemory(memory, remember)} aria-describedby={id} onChange={() => setRemember(!remember)} />
        <span>{field === 'category' ? '이 거래처의 카테고리 기억' : '이 거래처의 소비 유형 기억'}</span>
      </label>
      <p className="lf-muted body-sm m-0" id={id}>
        {nameless ? '거래처를 알 수 없어 기억할 수 없어요.' : memory !== 'ready' ? `${MEMORY_BLOCKED[memory]} 이 값만 저장할 수 있어요.` : field === 'category' ? '켜면 이 거래처의 다음 거래에도 적용해요.' : `켜면 ${entry.source}의 다음 출금에도 적용해요.`}
      </p>
      {picked ? (
        <div className="grid gap-2">
          {plan ? <RememberPreview plan={plan} value={valueLabel(categories, picked)} categories={categories} /> : <p className="body-sm m-0">이 거래만 → {valueLabel(categories, picked)}</p>}
          <button
            className="lf-btn lf-btn--secondary lf-btn--sm"
            type="button"
            autoFocus={!plan?.blocked}
            disabled={plan !== null && plan.blocked !== null}
            onClick={() => onChoose(remember ? { ...picked, remember: true } : picked)}
          >
            {remember ? '저장하고 기억' : '저장'}
          </button>
          <button className="lf-link" type="button" autoFocus={Boolean(plan?.blocked)} onClick={() => setPicked(null)}>
            값 다시 고르기
          </button>
        </div>
      ) : field === 'category' ? (
        <CategoryOptions categories={categories} current={current} onChoose={(value) => choose({ field, value })} />
      ) : (
        <KindOptions current={current as EntryView['kind'] | undefined} onChoose={(value) => choose({ field, value })} />
      )}
    </div>
  )
}
