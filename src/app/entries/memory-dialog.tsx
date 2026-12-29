'use client'

// 기억 관리. 지금 거래처 기억을 보고 하나씩 해제한다. 해제해도 이미 저장한 거래의 값은 바뀌지 않는다.
import { useEffect, useRef } from 'react'
import type { CategoryGroup } from '../../domain/entry-list'
import type { RuleView } from '../../domain/merchant-memory'
import type { ForgetState, MemoryStatus } from './entries-state'
import { ruleLabel } from './entry-menu'

type Props = {
  rules: readonly RuleView[]
  categories: readonly CategoryGroup[]
  /** 최신 기억인지. 확인하지 못했으면 보이는 값과 다른 기억을 해제할 수 있어 막는다. */
  memory: MemoryStatus
  /** 끝나지 않은 해제. 한 번에 하나만 둔다. */
  forget: ForgetState | null
  onForget: (id: string) => void
  /** 해제됐는지 목록을 다시 읽어 확인한다. 해제 요청은 다시 보내지 않는다. */
  onCheck: () => void
  onReload: () => void
}

function ForgetNotice({ forget, onCheck, onReload }: Pick<Props, 'onCheck' | 'onReload'> & { forget: ForgetState }) {
  if (forget.status === 'sending' || forget.status === 'checking') {
    return (
      <p className="lf-inline" role="status">
        {forget.status === 'sending' ? '해제하는 중…' : '해제됐는지 확인하는 중…'}
      </p>
    )
  }
  const uncertain = forget.status === 'uncertain'
  const text = uncertain
    ? '해제됐는지 알 수 없어요. 해제 여부를 먼저 확인해 주세요.'
    : forget.error === 'changed'
      ? '이미 해제됐거나 원장이 바뀌었어요. 목록을 다시 불러와 주세요.'
      : forget.error === 'signed_out'
        ? '해제하지 못했어요. 로그인이 만료됐어요. 화면을 새로고침해 다시 로그인해 주세요.'
        : '기억이 해제되지 않았어요. 잠시 후 다시 해제해 주세요.'
  return (
    <div className="grid justify-items-start gap-2">
      <p className="lf-inline lf-inline--error" role="alert">
        <span className="lf-inline__icon" aria-hidden="true">
          !
        </span>
        <span>{text}</span>
      </p>
      {uncertain ? (
        <button className="lf-link" type="button" onClick={onCheck}>
          해제 여부 확인
        </button>
      ) : forget.error === 'changed' ? (
        <button className="lf-link" type="button" onClick={onReload}>
          다시 불러오기
        </button>
      ) : null}
    </div>
  )
}

/** 최신 기억을 확인하지 못했다. 다시 불러와도 저장이나 해제 요청은 보내지 않는다. */
function MemoryNotice({ memory, onReload }: { memory: MemoryStatus; onReload: () => void }) {
  if (memory === 'ready') return null
  if (memory === 'checking') {
    return (
      <p className="lf-inline" role="status">
        최신 기억을 확인하는 중… 끝나면 해제할 수 있어요.
      </p>
    )
  }
  if (memory === 'pending') {
    return (
      <p className="lf-inline" role="status">
        끝나지 않은 기억 저장이나 해제가 있어요. 거래 목록에서 저장 여부를 먼저 확인해 주세요. 다른 달에서 바꿨으면 그 달로 돌아가야 해요.
      </p>
    )
  }
  return (
    <div className="lf-inline lf-inline--error" role="alert">
      <span className="lf-inline__icon" aria-hidden="true">
        !
      </span>
      <span>최신 기억을 확인하지 못했어요. 아래 값은 실제와 다를 수 있어요. 다시 확인할 때까지 해제할 수 없어요.</span>
      <button className="lf-link" type="button" onClick={onReload}>
        다시 불러오기
      </button>
    </div>
  )
}

export function MemoryBody({ rules, categories, memory, forget, onForget, onCheck, onReload }: Props) {
  return (
    <>
      <p className="body-sm m-0">기억은 다음에 가져올 거래에 자동으로 적용해요. 해제해도 이미 저장한 거래의 값은 그대로예요.</p>
      {/* 해제 안내가 이유와 다음 행동을 이미 알리면 겹쳐 보이지 않는다. */}
      {forget ? <ForgetNotice forget={forget} onCheck={onCheck} onReload={onReload} /> : null}
      {forget && (forget.status !== 'failed' || forget.error === 'changed') ? null : <MemoryNotice memory={memory} onReload={onReload} />}
      {rules.length === 0 ? memory !== 'ready' ? null : (
        <p className="lf-muted body-sm m-0">기억한 거래처가 없어요. 거래의 분류나 유형을 바꿀 때 기억을 켜면 여기에 나와요.</p>
      ) : (
        <ul className="mf-memory">
          {rules.map((rule) => (
            <li key={rule.id}>
              <span className="grid min-w-0">
                <b className="wrap-anywhere">{rule.merchant}</b>
                <span className="body-sm">
                  {rule.field === 'category' ? '카테고리' : '소비 유형'} → {ruleLabel(categories, rule)}
                </span>
                {rule.source ? <span className="lf-muted body-sm">{rule.source}</span> : null}
              </span>
              <button
                className="lf-btn lf-btn--tertiary lf-btn--sm"
                type="button"
                aria-label={`${rule.merchant} ${rule.field === 'category' ? '카테고리' : '소비 유형'} 기억 해제`}
                disabled={memory !== 'ready'}
                onClick={() => onForget(rule.id)}
              >
                해제
              </button>
            </li>
          ))}
        </ul>
      )}
    </>
  )
}

/** 창을 닫아도 끝나지 않은 해제는 목록 화면에 남아, 다시 열면 이어서 확인할 수 있다. */
export function MemoryDialog({ onClose, ...props }: Props & { onClose: () => void }) {
  const element = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const node = element.current
    const opener = document.activeElement
    node?.showModal()
    return () => {
      node?.close()
      if (opener instanceof HTMLElement) opener.focus()
    }
  }, [])
  return (
    <dialog
      ref={element}
      className="lf-dialog m-auto max-h-[calc(100dvh-48px)] overflow-auto border-0 backdrop:bg-[rgba(8,9,7,.72)]"
      aria-labelledby="memory-title"
      onCancel={(event) => {
        event.preventDefault()
        onClose()
      }}
    >
      <h2 className="lf-dialog__title" id="memory-title">
        기억 관리
      </h2>
      <MemoryBody {...props} />
      <div className="lf-dialog__actions">
        <button className="lf-btn lf-btn--tertiary" type="button" onClick={onClose}>
          닫기
        </button>
      </div>
    </dialog>
  )
}
