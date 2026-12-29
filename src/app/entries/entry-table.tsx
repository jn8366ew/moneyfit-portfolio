'use client'

// 거래 목록(D4-9·D6). 홈의 월별 목록과 전체 거래(/entries)가 함께 쓴다. 거래를 찾고 분류·메모·소비 유형을 고친다.
// 행에서 고친 값은 바로 저장하고, 여러 거래는 고른 뒤 ‘적용’을 누를 때만 저장한다.
import Link from 'next/link'
import { type ReactNode, type RefObject, useEffect, useEffectEvent, useId, useReducer, useRef, useState } from 'react'
import {
  DEFAULT_CONDITIONS,
  type EntryConditions,
  type EntrySort,
  type InstrumentOption,
  UNSET,
  amountRange,
  countAdvanced,
  hasExtraConditions,
  instrumentOptions,
  isDefault,
  nextSort,
} from '../../domain/entry-conditions'
import {
  type CategoryGroup,
  type EntryChange,
  type EntryFilter,
  type EntryView,
  MAX_NOTE_LENGTH,
  applyChange,
  categoryLabel,
  countEntries,
  hasChange,
  isEdited,
  reviewType,
} from '../../domain/entry-list'
import type { RuleView } from '../../domain/merchant-memory'
import { formatWonText } from '../../domain/financial-files/common'
import { formatTableDay } from '../../domain/financial-files/display'
import type { EntryList } from '../../server/entry-list'
import type { EvidenceResult, ForgetRuleRequest, MatchResult, SaveEntryRequest, SaveEntryResult } from '../entry-actions'
import type { LedgerActionError, LedgerActionFailure } from '../ledger-action'
import { markLedgerChanged } from '../ledger-changed'
import { Toasts, useToasts } from '../toast'
import {
  BULK,
  type BulkChange,
  type BulkDraft,
  type EntrySave,
  type ForgetState,
  type ListView,
  type MemoryStatus,
  PAGE_SIZE,
  bulkSelection,
  changesKind,
  entriesReducer,
  initEntries,
  isForgetPending,
  isLocked,
  isMemoryPending,
  isOpen,
  listRows,
  memoryStatus,
  refreshTotals,
  reloadFresh,
  runCheck,
  runForget,
  runReload,
  runSave,
  saveKey,
  wantsMemory,
} from './entries-state'
import { EntryDetail } from './entry-detail'
import { CategoryOptions, ChangeOptions, KIND_NAME, KindOptions, MEMORY_BLOCKED, Menu, RememberPreview, canToggleMemory, kindLabel, previewMemory, valueLabel } from './entry-menu'
import { MemoryDialog } from './memory-dialog'

type Field = EntryChange['field']

const FILTER_NAME: Record<EntryFilter, string> = { all: '전체', review: '확인 필요', uncategorized: '미분류', unresolved: '용도 미확인' }
const FILTERS = Object.keys(FILTER_NAME) as EntryFilter[]
const nameOf = (entry: EntryView) => entry.merchant || '(적요 없음)'

const ERROR_TEXT: Record<LedgerActionError, string> = {
  signed_out: '로그인이 만료됐어요. 화면을 새로고침해 다시 로그인해 주세요.',
  not_approved: '이 계정으로는 원장을 쓸 수 없어요.',
  too_large: '한 번에 바꿀 수 있는 양을 넘었어요. 나눠서 적용해 주세요.',
  invalid: '이 거래에는 적용할 수 없는 값이에요.',
  changed: '그사이 거래가 바뀌었거나 취소됐어요. 목록을 다시 불러와 주세요.',
  conflict: '원장에서 다른 작업이 진행 중이에요. 잠시 후 다시 시도해 주세요.',
  unavailable: '잠시 연결이 원활하지 않아요. 잠시 후 다시 시도해 주세요.',
}

/** 저장이 끝나지 않은 자리에 보이는 안내와 다음 행동. onRetry가 없으면 다시 시도를 따로 두지 않는다. */
function SaveNotice({ save, onRetry, onDismiss, onCheck, onReload }: {
  save: EntrySave
  onRetry?: () => void
  onDismiss: () => void
  onCheck: () => void
  onReload: () => void
}) {
  if (save.status === 'saving' || save.status === 'checking') {
    return (
      <p className="lf-inline" role="status">
        {save.status === 'saving' ? '저장하는 중…' : '저장됐는지 확인하는 중…'}
      </p>
    )
  }
  const uncertain = save.status === 'uncertain'
  const text = uncertain
    ? `저장됐는지 알 수 없어요. ${save.error ? ERROR_TEXT[save.error] : '저장 여부를 먼저 확인해 주세요.'}`
    : save.status === 'not_saved'
      ? save.error === 'changed'
        ? '함께 바뀔 유형이나 기억이 예상과 달라 저장됐는지 단정할 수 없어요. 지금 유형과 분류를 확인해 주세요. 기억은 ‘기억 관리’에서 볼 수 있어요.'
        : '확인해 보니 저장되지 않았어요.'
      : `저장하지 못했어요. ${ERROR_TEXT[save.error ?? 'unavailable']}`
  return (
    <div className="grid justify-items-start gap-2">
      <p className="lf-inline lf-inline--error" role="alert">
        <span className="lf-inline__icon" aria-hidden="true">
          !
        </span>
        <span>{text}</span>
      </p>
      <span className="flex flex-wrap gap-3">
        {uncertain ? (
          <button className="lf-link" type="button" onClick={onCheck}>
            저장 여부 확인
          </button>
        ) : (
          <>
            {save.error === 'changed' && save.status === 'not_saved' ? null : save.error === 'changed' ? (
              <button className="lf-link" type="button" onClick={onReload}>
                목록 다시 불러오기
              </button>
            ) : onRetry ? (
              <button className="lf-link" type="button" onClick={onRetry}>
                다시 시도
              </button>
            ) : null}
            <button className="lf-link" type="button" onClick={onDismiss}>
              되돌리기
            </button>
          </>
        )}
      </span>
    </div>
  )
}

/** 목록을 다시 읽지 못해 유형이나 기억을 확인하지 못했다. 다시 시도해도 저장이나 해제 요청은 보내지 않는다. */
export function StaleListNotice({ memory = false, onRetry }: {
  /** 최신 기억을 확인하지 못해 기억을 쓰는 저장과 해제를 막았다. */
  memory?: boolean
  onRetry: () => void
}) {
  return (
    <div className="lf-inline lf-inline--error" role="alert">
      <span className="lf-inline__icon" aria-hidden="true">
        !
      </span>
      <span>
        {memory
          ? '최신 기억을 확인하지 못했어요. 저장한 변경은 그대로예요. 다시 확인할 때까지 기억을 저장하거나 해제할 수 없어요. 값만 바꾸는 저장은 할 수 있어요.'
          : '목록을 새로 읽지 못해 일부 거래의 유형을 확인하지 못했어요. 저장한 변경은 그대로예요.'}
      </span>
      <button className="lf-link" type="button" onClick={onRetry}>
        다시 시도
      </button>
    </div>
  )
}

// ── 행 ──

export function EntryRow({ entry, categories, rules, memory, showYear, selected, selectable, locked: pending, frozen, saves, draft, onSelect, onChange, onDraft, onDismiss, onCheck, onReload, onDetail }: {
  entry: EntryView
  categories: readonly CategoryGroup[]
  rules: readonly RuleView[]
  memory: MemoryStatus
  showYear: boolean
  selected: boolean
  /** 다른 일괄 저장이 끝나지 않았으면 고를 수 없다. 개별 수정은 할 수 있다. */
  selectable: boolean
  /** 저장 중이거나 저장 여부를 모른다. */
  locked: boolean
  /** 최신 근거인지 확인할 수 없어 고치지 못한다. 쓰던 메모는 계속 쓸 수 있고, 저장만 막는다. */
  frozen: boolean
  /** 이 거래에서 끝나지 않은 저장 */
  saves: Partial<Record<Field, EntrySave>>
  /** 쓰고 있는 메모. 편집하지 않으면 undefined다. */
  draft: string | undefined
  onSelect: () => void
  onChange: (change: EntryChange) => void
  onDraft: (note: string | null) => void
  onDismiss: (field: Field) => void
  onCheck: (field: Field) => void
  onReload: () => void
  onDetail: () => void
}) {
  const locked = pending || frozen
  // 저장하지 못한 값도 고른 그대로 보인다. 저장된 값은 되돌리기나 성공 뒤에 보인다.
  // 카테고리와 함께 소비로 바뀔 유형은 사용자가 고른 값이 아니므로 저장에 성공한 뒤에만 보인다.
  const shown: EntryView = {
    ...(saves.kind ? applyChange(entry, saves.kind.change) : entry),
    categoryId: saves.category?.change.field === 'category' ? saves.category.change.value : entry.categoryId,
  }
  const name = nameOf(entry)
  const category = categoryLabel(categories, shown.categoryId)
  const kindBadge = shown.kind === 'unresolved' && !shown.kindUnverified ? 'lf-badge--warning' : 'lf-badge--neutral'
  const kind = <span className={`lf-badge lf-badge--sm ${kindBadge}`}>{kindLabel(shown)}</span>

  const choose = (change: EntryChange, close: () => void) => {
    close()
    if (!locked) onChange(change)
  }
  const saveNote = () => {
    if (locked || draft === undefined) return
    const value = draft.trim() || null
    if (value === entry.note) onDraft(null)
    else onChange({ field: 'note', value })
  }
  const notice = (field: Field) => {
    const save = saves[field]
    if (!save) return null
    return (
      <SaveNotice
        save={save}
        // 이 거래의 다른 저장이 끝나지 않았으면 먼저 그 결과를 기다린다. 기억과 함께 보낸 저장은 최신 기억을 확인한 뒤에 다시 보낸다.
        onRetry={locked || (memory !== 'ready' && wantsMemory(save.change)) ? undefined : () => (field === 'note' ? saveNote() : onChange(save.change))}
        onDismiss={() => onDismiss(field)}
        onCheck={() => onCheck(field)}
        onReload={onReload}
      />
    )
  }

  return (
    <tr data-entry={entry.id} className={entry.kind === 'refund' ? 'lf-table__refund' : undefined}>
      <td>
        <label className="lf-check">
          <input type="checkbox" aria-label={`${name} 선택`} checked={selected} disabled={locked || !selectable} onChange={onSelect} />
        </label>
      </td>
      <td className="lf-table__date">
        {formatTableDay(entry.day)}
        {showYear ? <span className="lf-table__sub">{entry.day.slice(0, 4)}년</span> : null}
      </td>
      <td className="mf-entries__merchant">
        <button className="mf-entries__name" type="button" onClick={onDetail}>
          {name}
        </button>
        {draft === undefined ? (
          <button
            className="mf-entries__note"
            type="button"
            aria-label={entry.note ? `${name} 메모 고치기: ${entry.note}` : `${name} 메모 추가`}
            aria-disabled={locked}
            data-focus={saveKey(entry.id, 'note')}
            onClick={() => (locked ? undefined : onDraft(entry.note ?? ''))}
          >
            {entry.note ?? '메모 추가'}
          </button>
        ) : (
          <span className="grid gap-1">
            <input
              className="lf-input mf-entries__input"
              aria-label={`${name} 메모`}
              aria-describedby={`note-${entry.id}`}
              value={draft}
              maxLength={MAX_NOTE_LENGTH}
              readOnly={pending}
              autoFocus
              onChange={(event) => onDraft(event.target.value)}
              onKeyDown={(event) => {
                // 한글을 조합하는 중의 Enter는 글자를 확정할 뿐이다.
                if (event.nativeEvent.isComposing || pending) return
                if (event.key === 'Enter') {
                  event.preventDefault()
                  saveNote()
                } else if (event.key === 'Escape') {
                  event.preventDefault()
                  if (saves.note) onDismiss('note')
                  else onDraft(null)
                }
              }}
            />
            <span className="lf-table__sub" id={`note-${entry.id}`}>
              Enter로 저장, Esc로 취소
            </span>
          </span>
        )}
        {notice('note')}
      </td>
      <td className="is-num">
        <span className="lf-table__amt">{entry.amountKrw === null ? '원화 확인 전' : formatWonText(entry.amountKrw)}</span>
      </td>
      <td>
        {entry.bankOutflow ? (
          <Menu label={`${name} 유형 바꾸기: ${kindLabel(shown)}`} locked={locked} focusKey={saveKey(entry.id, 'kind')} trigger={kind}>
            {(close) => (
              <ChangeOptions field="kind" entry={entry} categories={categories} rules={rules} memory={memory} current={shown.kindUnverified ? undefined : shown.kind} onChoose={(change) => choose(change, close)} />
            )}
          </Menu>
        ) : (
          kind
        )}
        {notice('kind')}
      </td>
      <td>
        <Menu
          label={`${name} 분류 바꾸기: ${category ?? '분류 없음'}`}
          locked={locked}
          focusKey={saveKey(entry.id, 'category')}
          trigger={
            category ??
            (reviewType(shown) === 'uncategorized' ? <span className="lf-badge lf-badge--sm lf-badge--warning">미분류</span> : <span className="lf-muted">분류 없음</span>)
          }
        >
          {(close) => <ChangeOptions field="category" entry={entry} categories={categories} rules={rules} memory={memory} current={shown.categoryId} onChoose={(change) => choose(change, close)} />}
        </Menu>
        {notice('category')}
      </td>
      <td>
        {entry.source}
        {isEdited(entry) ? (
          <span className="block">
            <span className="lf-table__edited">수정됨</span>
          </span>
        ) : null}
      </td>
    </tr>
  )
}

// ── 일괄 분류 ──

/** 고른 거래에 한 값을 적용한다. ‘적용’을 누르기 전에는 저장하지 않는다. */
export function BulkBar({ selected, categories, rules, memory, save, draft, locked, quiet, onApply, onClear, onDismiss, onRevise, onCheck, onReload }: {
  selected: readonly EntryView[]
  categories: readonly CategoryGroup[]
  rules: readonly RuleView[]
  memory: MemoryStatus
  save: EntrySave | undefined
  /** 적용하기 전에 고른 항목과 값 */
  draft: BulkDraft | null
  /** 끝나지 않은 일괄 저장이 있거나, 고른 거래 중 저장 중이거나 저장 여부를 모르는 것이 있거나, 최신 근거인지 확인할 수 없다. */
  locked: boolean
  /** 화면에 라임 버튼이 이미 있으면 ‘적용’을 보조 버튼으로 둔다. */
  quiet: boolean
  onApply: (change: EntryChange) => void
  onClear: () => void
  onDismiss: () => void
  /** 항목이나 값을 고른다. 실패한 뒤에도 고른 거래는 그대로 둔다. */
  onRevise: (draft: BulkDraft) => void
  onCheck: () => void
  onReload: () => void
}) {
  // 끝나지 않은 저장이 있으면 그때 보낸 항목과 값을 보인다. 값을 다시 고르기 시작하면 새로 고른 값을 보인다.
  const sent = save && save.status !== 'editing' && save.change.field !== 'note' ? save.change : null
  const change = sent ?? draft?.change ?? null
  const field = sent?.field ?? draft?.field ?? 'category'
  const others = selected.filter((entry) => !entry.bankOutflow).length
  const blocked = field === 'kind' && others > 0
  const remember = sent ? sent.remember === true : draft?.remember === true
  // 이미 보낸 저장의 결과를 기다리는 동안에는 그 안내만 보인다.
  const plan = remember && change && !(save && !isOpen(save)) ? previewMemory(memory, selected, change, categories, rules) : null
  const ready = change !== null && !blocked && !plan?.blocked && !locked && selected.length > 0
  const apply = ({ field, value }: BulkChange) => onApply({ field, value, ...(remember ? { remember: true } : {}) } as BulkChange)

  const pickField = (next: BulkChange['field']) => {
    if (next !== field && !locked) onRevise({ field: next, change: null })
  }
  const pick = (next: BulkChange, close: () => void) => {
    close()
    if (!locked) onRevise({ field: next.field, change: next, ...(remember ? { remember: true } : {}) })
  }
  const toggleRemember = () => {
    if (!locked) onRevise({ field, change: change && ({ field: change.field, value: change.value } as BulkChange), ...(remember ? {} : { remember: true }) })
  }
  const value = change === null ? '값 선택' : valueLabel(categories, change)

  return (
    <section className="mf-bulk" aria-label="일괄 분류">
      <div className="flex flex-wrap items-center gap-3">
        <b className="lf-num" role="status">
          {selected.length}건 선택
        </b>
        <span className="flex flex-wrap gap-2" role="group" aria-label="바꿀 항목">
          <button className="mf-chip" type="button" aria-pressed={field === 'category'} disabled={locked} onClick={() => pickField('category')}>
            카테고리
          </button>
          <button className="mf-chip" type="button" aria-pressed={field === 'kind'} disabled={locked || (others > 0 && field !== 'kind')} onClick={() => pickField('kind')}>
            소비 유형
          </button>
        </span>
        <Menu label={`바꿀 값: ${value}`} locked={locked} trigger={value}>
          {(close) =>
            field === 'category' ? (
              <CategoryOptions
                categories={categories}
                current={change?.field === 'category' ? change.value : undefined}
                onChoose={(next) => pick({ field: 'category', value: next }, close)}
              />
            ) : (
              <KindOptions
                current={change?.field === 'kind' ? (change.value ?? 'unresolved') : undefined}
                onChoose={(next) => pick({ field: 'kind', value: next }, close)}
              />
            )
          }
        </Menu>
        <label className="lf-check">
          <input type="checkbox" checked={remember} disabled={locked || !canToggleMemory(memory, remember)} onChange={toggleRemember} />
          <span className="body-sm">{field === 'category' ? '거래처의 카테고리 기억' : '거래처의 소비 유형 기억'}</span>
        </label>
        <button className={`lf-btn ${quiet ? 'lf-btn--secondary' : 'lf-btn--primary'} lf-btn--sm`} type="button" disabled={!ready} onClick={() => (ready ? apply(change) : undefined)}>
          적용
        </button>
        <button className="lf-btn lf-btn--tertiary lf-btn--sm" type="button" disabled={locked} onClick={onClear}>
          선택 해제
        </button>
      </div>
      {plan ? <RememberPreview plan={plan} value={value} categories={categories} /> : null}
      {!remember && memory !== 'ready' ? <p className="lf-muted body-sm m-0">{MEMORY_BLOCKED[memory]}</p> : null}
      {others > 0 ? (
        <p className="lf-muted body-sm m-0">은행 출금이 아닌 거래 {others}건이 있어 소비 유형은 바꿀 수 없어요.</p>
      ) : null}
      {change === null ? <p className="lf-muted body-sm m-0">값을 고르면 적용할 수 있어요. 이미 분류한 거래도 새 값으로 바뀌어요.</p> : null}
      {save && !isOpen(save) ? <p className="lf-muted body-sm m-0">이 저장이 끝나야 다른 거래를 선택할 수 있어요. 행에서 한 건씩 고칠 수는 있어요.</p> : null}
      {save && save.status !== 'editing' ? <SaveNotice save={save} onRetry={ready ? () => apply(change) : undefined} onDismiss={onDismiss} onCheck={onCheck} onReload={onReload} /> : null}
    </section>
  )
}

// ── 필터 ──

/** 기본 필터와 접고 펴는 상세 필터(D4-9). 접어도 적용한 조건은 그대로다. */
export function Filters({ conditions, categories, instruments, kinds, open, onToggle, onChange }: {
  conditions: EntryConditions
  categories: readonly CategoryGroup[]
  instruments: readonly InstrumentOption[]
  /** 목록에 있는 거래 유형 */
  kinds: readonly EntryView['kind'][]
  /** 상세 필터를 펼쳤는지 */
  open: boolean
  onToggle: () => void
  onChange: (values: Partial<EntryConditions>) => void
}) {
  const id = useId()
  const { instrumentId, categoryId, subcategoryId, min, max, kind, edited } = conditions
  const { error } = amountRange(conditions)
  const advanced = countAdvanced(conditions)
  const amount = (name: 'min' | 'max', label: string, value: string) => (
    <input
      className="lf-input"
      type="text"
      inputMode="numeric"
      aria-label={label}
      placeholder={label}
      aria-invalid={error !== null}
      aria-describedby={error ? 'amount-error' : undefined}
      value={value}
      onChange={(event) => onChange({ [name]: event.target.value })}
    />
  )
  return (
    <>
      <div className="lf-filters" role="group" aria-label="기본 필터">
        <select className="lf-select" aria-label="금융수단" value={instrumentId} onChange={(event) => onChange({ instrumentId: event.target.value })}>
          <option value="">모든 금융수단</option>
          {instruments.map((item) => (
            <option key={item.id} value={item.id}>
              {item.name}
            </option>
          ))}
        </select>
        <select className="lf-select" aria-label="대분류" value={categoryId} onChange={(event) => onChange({ categoryId: event.target.value, subcategoryId: '' })}>
          <option value="">모든 대분류</option>
          {categories.map((item) => (
            <option key={item.id} value={item.id}>
              {item.name}
            </option>
          ))}
        </select>
        <select
          className="lf-select"
          aria-label="세부 카테고리"
          value={subcategoryId}
          disabled={categoryId === ''}
          onChange={(event) => onChange({ subcategoryId: event.target.value })}
        >
          <option value="">모든 세부</option>
          <option value={UNSET}>세부 미지정</option>
          {categories
            .find((item) => item.id === categoryId)
            ?.children.map((item) => (
              <option key={item.id} value={item.id}>
                {item.name}
              </option>
            ))}
        </select>
        <button className="lf-btn lf-btn--tertiary lf-btn--sm" type="button" aria-expanded={open} aria-controls={open ? id : undefined} onClick={onToggle}>
          상세 필터{advanced > 0 ? <span className="lf-num"> {advanced}개 적용</span> : null}
        </button>
        {isDefault(conditions) ? null : (
          <button className="lf-link" type="button" onClick={() => onChange(DEFAULT_CONDITIONS)}>
            초기화
          </button>
        )}
        {/* 상세 필터를 접어도 적용하지 못한 금액을 알린다. */}
        {error ? (
          <span className="lf-field__error" id="amount-error" role="alert">
            {error}
          </span>
        ) : null}
      </div>
      {open ? (
        <div className="lf-filters__adv" id={id} role="group" aria-label="상세 필터">
          <span className="lf-filters__group">
            {amount('min', '최소 금액', min)}
            <span aria-hidden="true">~</span>
            {amount('max', '최대 금액', max)}
          </span>
          <select className="lf-select" aria-label="거래 유형" value={kind} onChange={(event) => onChange({ kind: event.target.value as EntryConditions['kind'] })}>
            <option value="">모든 유형</option>
            {kinds.map((item) => (
              <option key={item} value={item}>
                {KIND_NAME[item]}
              </option>
            ))}
          </select>
          <select className="lf-select" aria-label="수정 여부" value={edited} onChange={(event) => onChange({ edited: event.target.value as EntryConditions['edited'] })}>
            <option value="">수정 여부 전체</option>
            <option value="yes">수정됨</option>
            <option value="no">수정 안 됨</option>
          </select>
        </div>
      ) : null}
    </>
  )
}

function SortHeader({ name, label, sort, onSort }: { name: EntrySort['key']; label: string; sort: EntrySort; onSort: (sort: EntrySort) => void }) {
  const active = sort.key === name
  return (
    <th scope="col" className={name === 'amount' ? 'is-num' : undefined} aria-sort={active ? (sort.descending ? 'descending' : 'ascending') : undefined}>
      <button className="lf-sort" type="button" onClick={() => onSort(nextSort(sort, name))}>
        {label}
        <span className="lf-sort__arrow" aria-hidden="true">
          {active ? (sort.descending ? '▼' : '▲') : '↕'}
        </span>
      </button>
    </th>
  )
}

// ── 빈 상태 ──

/** home: 선택한 달의 목록. entries: 전체 거래 */
type Place = 'home' | 'entries'

function Empty({ title, body, children }: { title: string; body: string; children?: ReactNode }) {
  return (
    <div className="lf-empty">
      <p className="lf-empty__title">{title}</p>
      <p className="lf-empty__body">{body}</p>
      {children ? <div className="lf-empty__actions">{children}</div> : null}
    </div>
  )
}

function EmptyList({ place, scoped, conditions, counts, onReset }: {
  place: Place
  /** 근거 거래만 보는 중이다. */
  scoped: boolean
  conditions: EntryConditions
  counts: Record<EntryFilter, number>
  onReset: () => void
}) {
  const { filter } = conditions
  if (counts.all === 0 && scoped) return <Empty title="남은 근거 거래가 없어요" body="수정한 거래는 바뀐 항목에서 볼 수 있어요." />
  if (counts.all === 0) {
    return place === 'home' ? (
      <Empty title="이 달의 거래가 없어요" body="다른 달을 고르거나 이 달의 카드·계좌 내역을 가져와 주세요." />
    ) : (
      <Empty title="아직 거래가 없어요" body="카드·계좌 내역 CSV를 가져와 저장하면 여기에서 정리할 수 있어요.">
        <Link className="lf-btn lf-btn--primary" href="/import">
          파일 가져오기
        </Link>
      </Empty>
    )
  }
  const reset = (
    <button className="lf-btn lf-btn--secondary" type="button" onClick={onReset}>
      {hasExtraConditions(conditions) ? '조건 초기화' : '모두 보기'}
    </button>
  )
  if (hasExtraConditions(conditions) || filter === 'all') {
    return (
      <Empty title="조건에 맞는 거래가 없어요" body="검색어나 필터를 바꿔 보세요.">
        {reset}
      </Empty>
    )
  }
  if (counts.review === 0) {
    return (
      <Empty title="확인할 거래를 모두 정리했어요" body="새 파일을 가져오면 확인할 거래가 다시 생길 수 있어요.">
        {place === 'home' ? null : (
          <Link className="lf-btn lf-btn--secondary" href="/home">
            홈으로
          </Link>
        )}
        {reset}
      </Empty>
    )
  }
  return (
    <Empty title={`${FILTER_NAME[filter]} 거래가 없어요`} body={`다른 확인 필요 거래가 ${counts.review}건 남아 있어요.`}>
      {reset}
    </Empty>
  )
}

// ── 목록 ──

const NO_OTHERS = { pending: false, revision: 0 }

/** 정렬 말고 거래를 고르는 조건이 같은지 */
const sameFilters = (a: EntryConditions, b: EntryConditions) => JSON.stringify({ ...a, sort: null }) === JSON.stringify({ ...b, sort: null })

function MerchantDialog({ result, applying, categories, onApply, onClose }: {
  result: MatchResult | null
  applying: boolean
  categories: readonly CategoryGroup[]
  onApply: (comparison: string) => void
  onClose: () => void
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const node = dialog.current
    node?.showModal()
    return () => node?.close()
  }, [])
  const preview = result?.ok ? result.preview : null
  return (
    <dialog ref={dialog} aria-labelledby="match-title"
      className="lf-dialog m-auto max-h-[calc(100dvh-48px)] overflow-auto border-0 backdrop:bg-[rgba(8,9,7,.72)]"
      onCancel={event => { event.preventDefault(); if (!applying) onClose() }}>
      <h2 className="lf-dialog__title" id="match-title">상호로 자동 분류</h2>
      {!result ? <p role="status">전체 기간의 거래를 확인하고 있어요.</p> : !result.ok ? (
        <p role="alert">{result.error === 'unavailable'
          ? '응답을 받지 못했어요. 적용을 눌렀다면 저장 여부를 목록에서 확인해 주세요.'
          : ERROR_TEXT[result.error]}</p>
      ) : preview && preview.rows.length > 0 ? (
        <>
          <p className="lf-dialog__body">전체 기간에서 {preview.rows.length}건을 찾았어요. 적용하면 확인된 소비가 {formatWonText(preview.spendingKrw)} 늘어요. 계좌 총출금은 그대로예요.</p>
          <ul className="mf-memory body-sm max-h-[40dvh] overflow-auto">
            {preview.rows.map(row => (
              <li key={row.id}>
                <span className="min-w-0 break-all">{row.merchant}<br /><span className="lf-muted">{row.day} · {formatWonText(row.amountKrw)}</span></span>
                <span className="shrink-0 text-right">{row.kind === 'card_payment' ? '카드대금' : row.kind === 'purchase' ? '계좌 직접 소비' : '카드 소비'}
                  <br />{categoryLabel(categories, row.categoryId)}</span>
              </li>
            ))}
          </ul>
          <p className="lf-muted body-sm m-0">화면의 검색·필터와 관계없이 위 거래만 바꿔요. 직접 지정하거나 해제한 거래는 제외했어요.</p>
        </>
      ) : <p role="status">새로 분류할 거래가 없어요.</p>}
      <div className="lf-dialog__actions">
        <button type="button" className="lf-btn lf-btn--tertiary" disabled={applying} onClick={onClose}>닫기</button>
        {preview?.rows.length ? (
          <button type="button" className="lf-btn lf-btn--primary" disabled={applying} onClick={() => onApply(preview.comparison)}>
            {applying ? '적용 중…' : `${preview.rows.length}건 적용`}
          </button>
        ) : null}
      </div>
    </dialog>
  )
}

export function EntryTable<T extends EntryList>({
  match,
  list, categories, instruments, conditions: requested, onConditions, within, scopeKey, frozen = false, heading, place, hidden = false, save, reload, loadEvidence, forget, onLoaded, onTotals, onUnfinished, others = NO_OTHERS, onMemory,
}: {
  list: EntryList
  categories: CategoryGroup[]
  /** 생략하면 목록에 있는 금융수단을 쓴다. */
  instruments?: readonly InstrumentOption[]
  conditions: EntryConditions
  onConditions: (conditions: EntryConditions) => void
  /** 근거 거래만 볼 때의 거래 ID */
  within?: ReadonlySet<string>
  /** 어느 근거를 보는지. 바뀌면 고른 거래를 지운다. */
  scopeKey?: string
  /** 최신 근거인지 확인할 수 없다. 확인할 때까지 고치거나 적용하지 못한다. */
  frozen?: boolean
  /** 고치던 행이 사라졌을 때 초점을 돌려줄 제목 */
  heading: RefObject<HTMLElement | null>
  place: Place
  /** 다른 달을 보는 중이다. 끝나지 않은 저장과 메모 초안만 보관하고 그리지 않는다. */
  hidden?: boolean
  save: (request: SaveEntryRequest) => Promise<SaveEntryResult>
  reload: () => Promise<({ ok: true } & T) | LedgerActionFailure>
  loadEvidence: (entryId: string) => Promise<EvidenceResult>
  forget: (request: ForgetRuleRequest) => Promise<SaveEntryResult>
  match?: (comparison: string | null) => Promise<MatchResult>
  /** 목록을 다시 읽을 때마다 받은 자료를 넘긴다. 주면 저장에 성공할 때마다 다시 읽는다. */
  onLoaded?: (data: T) => void
  /** 저장한 뒤 합계를 다시 읽기 시작했거나 읽지 못했다. */
  onTotals?: (status: 'refreshing' | 'failed') => void
  /** 끝나지 않은 저장이나 쓰던 메모가 생기거나 없어졌다. */
  onUnfinished?: (unfinished: boolean) => void
  /** 다른 달의 목록에서 바꾼 기억. pending이면 끝나지 않았고, revision이 늘면 여기서 읽은 기억이 오래됐을 수 있다. */
  others?: { pending: boolean; revision: number }
  /** 여기서 기억 저장이나 해제를 시작했거나 그 결과를 알았다. */
  onMemory?: (pending: boolean) => void
}) {
  const [state, dispatch] = useReducer(entriesReducer, list, initEntries)
  const [matching, setMatching] = useState<{ result: MatchResult | null; applying: boolean } | null>(null)
  const matchRequest = useRef(0)
  const [limit, setLimit] = useState(PAGE_SIZE)
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set())
  const [detailId, setDetailId] = useState<string | null>(null)
  const [reloadFailed, setReloadFailed] = useState(false)
  /** 저장한 뒤 목록을 다시 읽지 못해 유형이 오래됐을 수 있다. */
  const [staleList, setStaleList] = useState(false)
  const [managing, setManaging] = useState(false)
  const [forgetting, setForgetting] = useState<ForgetState | null>(null)
  /** 지금 기억을 읽을 때까지 다른 달에서 바꾼 횟수 */
  const [confirmedRevision, setConfirmedRevision] = useState(0)
  const [advancedOpen, setAdvancedOpen] = useState(false)
  const { items: toasts, push } = useToasts()
  const [locks] = useState(() => new Set<string>())
  /** 저장을 시작할 때와 끝날 때 하나씩 늘린다. */
  const writes = useRef(0)
  /** 저장했지만 합계에 아직 반영하지 않은 변경이 있다. */
  const dirty = useRef(false)
  /** 저장이 끝난 뒤 초점이 사라졌으면 돌려줄 자리 */
  const returnTo = useRef<string | null>(null)

  const { entries, saves, drafts } = state
  const options = instrumentOptions(
    instruments ??
      entries.flatMap(({ instrumentId, source }) => (instrumentId === null ? [] : [{ id: instrumentId, name: source }])).sort((a, b) => (a.id < b.id ? -1 : 1)),
  )
  // 목록에서 사라진 금융수단은 선택지에 없으므로 조건으로도 쓰지 않는다.
  const conditions = options.some(({ id }) => id === requested.instrumentId) ? requested : { ...requested, instrumentId: '' }

  // 조건이나 근거가 바뀌면 고른 거래를 지운다. 끝나지 않은 일괄 분류는 실패한 것도 그대로 두고, 되돌리거나 선택을 바꿀 때만 지운다.
  // 다른 달을 보는 동안에는 미뤄 두어, 같은 조건으로 돌아오면 고른 거래가 그대로 있다.
  const [seen, setSeen] = useState({ requested, scopeKey })
  if (!hidden && (seen.requested !== requested || seen.scopeKey !== scopeKey)) {
    setSeen({ requested, scopeKey })
    setLimit(PAGE_SIZE)
    if (seen.scopeKey !== scopeKey || !sameFilters(seen.requested, requested)) setPicked(new Set())
  }

  const inScope = within ? entries.filter(({ id }) => within.has(id)) : entries
  const counts = countEntries(inScope)
  const view: ListView = { ...conditions, categories, within, limit }
  const { shown, total, more, nextLimit, bulk, blocked, selected, outside, ...selection } = bulkSelection(state, view, picked)
  const showYear = new Set(entries.map((entry) => entry.day.slice(0, 4))).size > 1
  const kinds = (Object.keys(KIND_NAME) as EntryView['kind'][]).filter((kind) => kind === conditions.kind || entries.some((entry) => entry.kind === kind))
  const chosen = new Set(selected.map(({ id }) => id))
  const selectable = frozen ? [] : selection.selectable
  const allPicked = selectable.length > 0 && selectable.every((entry) => chosen.has(entry.id))
  const detail = entries.find((entry) => entry.id === detailId)
  const unfinished = Object.keys(saves).length > 0 || Object.keys(drafts).length > 0 || isForgetPending(forgetting)
  const outdated = others.revision !== confirmedRevision
  const memory = memoryStatus(state, { forget: forgetting, readFailed: staleList, others: { pending: others.pending, outdated } })
  const memoryPending = isMemoryPending(state) || isForgetPending(forgetting)

  const applied = useRef(list)
  const writesAtOpen = useRef(0)
  const revision = useRef(others.revision)
  useEffect(() => {
    revision.current = others.revision
  }, [others.revision])
  /** 지금까지의 저장이 모두 들어간 자료를 받았다. readAt은 읽기 시작할 때 다른 달에서 기억을 바꾼 횟수다. */
  const accept = (data: T, readAt: number) => {
    dirty.current = false
    setConfirmedRevision(readAt)
    writesAtOpen.current = writes.current
    setStaleList(false)
    // 다시 불러오라던 안내는 할 일을 마쳤다.
    setForgetting((current) => (current?.error === 'changed' ? null : current))
    onLoaded?.(data)
  }
  const deps = { dispatch, locks }
  const freshList = async () => {
    let readAt = revision.current
    const result = await reloadFresh(() => {
      readAt = revision.current
      return reload()
    }, writes)
    if (result.ok) accept(result, readAt)
    return result
  }
  /** 저장한 변경을 합계에 반영한다. 남은 저장이 있으면 그 저장이 끝난 뒤에 한다. */
  const syncTotals = async () => {
    if (!onLoaded || !dirty.current) return
    setStaleList(false)
    const readAt = revision.current
    const result = await refreshTotals({ reload, writes, locks, onStale: () => onTotals?.('refreshing') })
    if (result === null) return
    if (!result.ok) {
      setStaleList(true)
      onTotals?.('failed')
      return
    }
    dispatch({ type: 'loaded', generation: result.generation, entries: result.entries, rules: result.rules })
    accept(result, readAt)
  }

  /** 저장한 것이 들어간 목록과 유형, 기억을 다시 읽는다. 저장 요청은 보내지 않는다. 홈에서는 합계도 함께 새로 받는다. */
  const rereadList = async () => {
    setStaleList(false)
    if (await runReload({ ...deps, reload: freshList })) return
    setStaleList(true)
    // 여기서 저장한 것이 없으면 기억만 오래됐고 합계는 그대로다.
    if (writes.current !== writesAtOpen.current) onTotals?.('failed')
  }

  // 서버에서 화면을 새로 읽었다. 그사이 저장한 것이 있으면 옛 목록일 수 있어 다시 조회한다.
  const replaceList = useEffectEvent((next: EntryList) => {
    if (writes.current === writesAtOpen.current && !outdated) dispatch({ type: 'loaded', generation: next.generation, entries: next.entries, rules: next.rules })
    else void rereadList()
  })
  useEffect(() => {
    if (applied.current === list) return
    applied.current = list
    replaceList(list)
  }, [list])

  // 다른 달에서 기억을 바꾼 결과가 정해졌다. 이 달을 보고 있거나 다시 열면 최신 기억을 읽는다.
  // 먼저 보낸 조회가 늦게 와 옛 기억으로 돌아가도(confirmedRevision) 다시 읽는다.
  const readMemory = useEffectEvent(() => rereadList())
  useEffect(() => {
    if (hidden || others.pending || others.revision === confirmedRevision) return
    // 그리기를 마친 뒤에 읽기 시작한다.
    const timer = setTimeout(() => void readMemory())
    return () => clearTimeout(timer)
  }, [hidden, others.pending, others.revision, confirmedRevision])

  const reportMemory = useEffectEvent((value: boolean) => onMemory?.(value))
  useEffect(() => {
    reportMemory(memoryPending)
  }, [memoryPending])

  const reportUnfinished = useEffectEvent((value: boolean) => onUnfinished?.(value))
  useEffect(() => {
    reportUnfinished(unfinished)
  }, [unfinished])

  // 저장한 행이 필터에서 빠지거나 입력창이 닫혀 초점이 사라지면, 같은 자리나 제목으로 돌려준다.
  useEffect(() => {
    const key = returnTo.current
    if (key === null || hidden) return
    const status = state.saves[key]?.status
    if (status === 'saving' || status === 'checking') return
    returnTo.current = null
    if (document.activeElement && document.activeElement !== document.body) return
    const target = document.querySelector<HTMLElement>(`[data-focus="${key}"]`) ?? heading.current
    target?.focus()
  }, [state, hidden, heading])

  const submit = async (key: string, entryIds: string[], change: EntryChange) => {
    if (frozen || (wantsMemory(change) && memory !== 'ready')) return false
    markLedgerChanged()
    returnTo.current = key
    writes.current += 1
    const saved = await runSave({ key, generation: state.generation, entryIds, change }, { ...deps, getState: () => state, save })
    writes.current += 1
    if (saved) dirty.current = true
    if (onLoaded) void syncTotals()
    else if (saved && (wantsMemory(change) || changesKind(entries, entryIds, change))) void rereadList()
    return saved
  }
  const changeOne = (entry: EntryView, change: EntryChange) => {
    const key = saveKey(entry.id, change.field)
    // 이미 그 값이면 보내지 않는다. 실패한 입력이 남아 있으면 버린다. 용도 미확인 출금은 같은 카테고리도 다시 지정할 수 있다.
    if (hasChange(entry, change)) dispatch({ type: 'dismissed', key })
    else void submit(key, [entry.id], change)
  }
  const applyBulk = async (change: EntryChange) => {
    const ids = selected.map((entry) => entry.id)
    if (await submit(BULK, ids, change)) finishBulk(ids.length)
  }
  const finishBulk = (count: number) => {
    setPicked(new Set())
    push('done', `거래 ${count}건에 적용했어요.`)
  }
  const check = async (key: string) => {
    const count = saves[key]?.ids.length ?? 0
    returnTo.current = key
    const result = await runCheck(key, state, { ...deps, reload: freshList })
    if (result === 'saved') {
      if (key === BULK) finishBulk(count)
      else push('done', '저장된 것을 확인했어요.')
    } else if (result === 'gone') push('info', '대상 거래가 취소돼 목록에서 빠졌어요.')
  }
  // 해제는 거래 값을 바꾸지 않아 합계는 그대로다. 그사이 읽던 목록에는 해제한 기억이 남아 있을 수 있어 다시 읽게 한다.
  const forgetRule = async (id: string) => {
    if (memory !== 'ready') return
    markLedgerChanged()
    setForgetting({ id, status: 'sending', error: null })
    writes.current += 1
    const left = await runForget(id, { ...deps, getState: () => state, forget })
    writes.current += 1
    setForgetting(left)
    if (left === null) push('done', '기억을 해제했어요.')
    if (onLoaded) void syncTotals()
  }
  const checkForget = async () => {
    if (forgetting?.status !== 'uncertain') return
    setForgetting({ ...forgetting, status: 'checking' })
    const result = await freshList().catch((): LedgerActionFailure => ({ ok: false, error: 'unavailable' }))
    if (!result.ok) return setForgetting({ ...forgetting, error: result.error })
    dispatch({ type: 'loaded', generation: result.generation, entries: result.entries, rules: result.rules })
    if (result.rules.some(({ id }) => id === forgetting.id)) return setForgetting({ ...forgetting, status: 'failed', error: null })
    setForgetting(null)
    push('done', '해제된 것을 확인했어요.')
  }
  const reloadRules = async () => {
    if (!isForgetPending(forgetting)) setForgetting(null)
    await rereadList()
  }
  const refreshList = async () => {
    setReloadFailed(false)
    if (await runReload({ ...deps, reload: freshList })) push('done', '목록을 다시 불러왔어요.')
    else setReloadFailed(true)
  }
  const runMatch = async (comparison: string | null) => {
    if (!match || unfinished || matching?.applying) return
    const request = ++matchRequest.current
    if (comparison) markLedgerChanged()
    setMatching({ result: matching?.result ?? null, applying: comparison !== null })
    const result = await match(comparison).catch((): MatchResult => ({ ok: false, error: 'unavailable' }))
    if (request !== matchRequest.current) return
    if (!comparison) {
      setMatching(current => current && { result, applying: false })
      return
    }
    setReloadFailed(!await runReload({ ...deps, reload: freshList }))
    if (result.ok) {
      setMatching(null)
      push('done', '상호에 맞는 분류를 적용했어요.')
    } else {
      setMatching({ result, applying: false })
    }
  }
  const dismiss = (key: string) => {
    returnTo.current = key
    dispatch({ type: 'dismissed', key })
  }

  const clearPicked = () => {
    setPicked(new Set())
    dispatch({ type: 'dismissed', key: BULK })
  }
  const toggle = (ids: readonly string[], on: boolean) => {
    if (blocked || frozen) return
    // 새로 고르기 시작하면 앞서 고른 값을 이어 쓰지 않는다.
    if (selected.length === 0) dispatch({ type: 'revised', draft: null })
    // 기억할 대상도 달라진다. 켠 기억을 이어 쓰지 않는다.
    else if (state.bulkDraft?.remember) dispatch({ type: 'revised', draft: { field: state.bulkDraft.field, change: state.bulkDraft.change } })
    // 고른 거래가 달라지면 앞서 실패한 일괄 분류의 안내를 지운다. 그 안내 때문에만 보이던 거래는 선택에서 뺀다.
    const dismissal = { type: 'dismissed', key: BULK } as const
    dispatch(dismissal)
    const next = new Set(listRows(entriesReducer(state, dismissal), view).shown.flatMap((entry) => (chosen.has(entry.id) ? [entry.id] : [])))
    for (const id of ids) {
      if (on) next.add(id)
      else next.delete(id)
    }
    setPicked(next)
  }
  const change = (values: Partial<EntryConditions>) => onConditions({ ...conditions, ...values })

  if (hidden) return null
  return (
    <>
      {reloadFailed ? (
        <p className="lf-inline lf-inline--error" role="alert">
          <span className="lf-inline__icon" aria-hidden="true">
            !
          </span>
          <span>목록을 다시 불러오지 못했어요. 지금 목록과 입력은 그대로예요. 잠시 후 다시 시도해 주세요.</span>
        </p>
      ) : null}
      {/* 근거 거래를 확인하지 못한 동안에는 홈이 같은 안내와 다시 시도를 보인다. */}
      {!frozen && (memory === 'failed' || (staleList && entries.some((entry) => entry.kindUnverified))) ? (
        <StaleListNotice memory={memory === 'failed'} onRetry={() => void reloadRules()} />
      ) : null}
      {outside ? (
        <p className="lf-inline" role="status">
          이 근거 밖의 거래에 쓰던 메모나 끝나지 않은 저장이 있어요. ‘이전 목록으로’ 돌아가면 이어서 할 수 있어요.
          {blocked && !bulk ? ' 끝나지 않은 일괄 분류를 마쳐야 여기에서 여러 거래를 선택할 수 있어요.' : ''}
        </p>
      ) : null}
      <div className="lf-table-wrap mf-entries">
        {matching && <MerchantDialog {...matching} categories={categories} onApply={value => void runMatch(value)} onClose={() => setMatching(null)} />}
        <div className="lf-table-toolbar">
          <input
            className="lf-input"
            type="search"
            aria-label="거래처나 메모 검색"
            placeholder="거래처나 메모 검색"
            value={conditions.query}
            onChange={(event) => change({ query: event.target.value })}
          />
          <span className="lf-muted body-sm lf-num" role="status">
            {total}건
          </span>
          {match && entries.length > 0 && (
            <button type="button" className="lf-btn lf-btn--secondary lf-btn--sm" disabled={unfinished || picked.size > 0 || matching !== null} onClick={() => void runMatch(null)}>
              상호로 자동 분류
            </button>
          )}
          <button className="lf-btn lf-btn--tertiary lf-btn--sm" type="button" onClick={() => setManaging(true)}>
            기억 관리 <span className="lf-num">{state.rules.length}</span>
          </button>
        </div>
        <div className="lf-filters" role="group" aria-label="거래 필터">
          {FILTERS.map((item) => (
            <button key={item} className="mf-chip" type="button" aria-pressed={item === conditions.filter} onClick={() => change({ filter: item })}>
              {FILTER_NAME[item]} <span className="lf-num">{counts[item]}</span>
            </button>
          ))}
        </div>
        <Filters
          conditions={conditions}
          categories={categories}
          instruments={options}
          kinds={kinds}
          open={advancedOpen}
          onToggle={() => setAdvancedOpen(!advancedOpen)}
          onChange={change}
        />
        {bulk || selected.length > 0 ? (
          <BulkBar
            selected={selected}
            categories={categories}
            rules={state.rules}
            memory={memory}
            save={bulk}
            draft={state.bulkDraft}
            locked={blocked || frozen || selected.some((entry) => isLocked(state, entry.id))}
            quiet={place === 'home'}
            onApply={(value) => void applyBulk(value)}
            onClear={clearPicked}
            onDismiss={() => dispatch({ type: 'dismissed', key: BULK })}
            onRevise={(draft) => dispatch({ type: 'revised', draft })}
            onCheck={() => void check(BULK)}
            onReload={() => void refreshList()}
          />
        ) : null}
        {shown.length === 0 ? (
          <EmptyList place={place} scoped={within !== undefined} conditions={conditions} counts={counts} onReset={() => change(DEFAULT_CONDITIONS)} />
        ) : (
          <div className="overflow-x-auto">
            <table className="lf-table">
              <thead>
                <tr>
                  <th scope="col">
                    <label className="lf-check">
                      <input
                        type="checkbox"
                        aria-label={`보이는 거래 ${selectable.length}건 모두 선택`}
                        checked={allPicked}
                        disabled={selectable.length === 0}
                        onChange={() => toggle(selectable.map((entry) => entry.id), !allPicked)}
                      />
                    </label>
                  </th>
                  <SortHeader name="day" label="날짜" sort={conditions.sort} onSort={(sort) => change({ sort })} />
                  <th scope="col">거래처</th>
                  <SortHeader name="amount" label="금액" sort={conditions.sort} onSort={(sort) => change({ sort })} />
                  <th scope="col">유형</th>
                  <th scope="col">분류</th>
                  <th scope="col">출처</th>
                </tr>
              </thead>
              <tbody>
                {shown.map((entry) => (
                  <EntryRow
                    key={entry.id}
                    entry={entry}
                    categories={categories}
                    rules={state.rules}
                    memory={memory}
                    showYear={showYear}
                    selected={chosen.has(entry.id)}
                    selectable={!blocked}
                    locked={isLocked(state, entry.id)}
                    frozen={frozen}
                    saves={{ category: saves[saveKey(entry.id, 'category')], note: saves[saveKey(entry.id, 'note')], kind: saves[saveKey(entry.id, 'kind')] }}
                    draft={drafts[entry.id]}
                    onSelect={() => toggle([entry.id], !chosen.has(entry.id))}
                    onChange={(value) => changeOne(entry, value)}
                    onDraft={(note) => {
                      if (note === null) returnTo.current = saveKey(entry.id, 'note')
                      dispatch({ type: 'drafted', id: entry.id, note })
                    }}
                    onDismiss={(field) => dismiss(saveKey(entry.id, field))}
                    onCheck={(field) => void check(saveKey(entry.id, field))}
                    onReload={() => void refreshList()}
                    onDetail={() => setDetailId(entry.id)}
                  />
                ))}
              </tbody>
            </table>
          </div>
        )}
        {more > 0 ? (
          <div className="flex justify-center p-4">
            <button className="lf-btn lf-btn--secondary lf-btn--sm" type="button" onClick={() => setLimit(nextLimit)}>
              {more}건 더 보기
            </button>
          </div>
        ) : null}
      </div>
      {detail ? <EntryDetail key={detail.id} entry={detail} category={categoryLabel(categories, detail.categoryId)} load={loadEvidence} onClose={() => setDetailId(null)} /> : null}
      {managing ? (
        <MemoryDialog
          rules={state.rules}
          categories={categories}
          memory={memory}
          forget={forgetting}
          onForget={(id) => void forgetRule(id)}
          onCheck={() => void checkForget()}
          onReload={() => void reloadRules()}
          onClose={() => setManaging(false)}
        />
      ) : null}
      <Toasts items={toasts} />
    </>
  )
}
