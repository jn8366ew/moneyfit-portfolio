'use client'

// 설정 › 데이터 초기화(D8). 두 범위를 나란히 비교하고 실행은 작업별 확인창에서만 한다.
import Link from 'next/link'
import { useEffect, useLayoutEffect, useReducer, useRef } from 'react'
import { RESET_NAME, type ResetItem, type ResetPreview, type ResetPreviews, isEmptyReset, resetItems } from '../../domain/ledger-reset'
import { AppNav } from '../home/home-view'
import type { ResetPreviewsResult } from '../reset-actions'
import { releaseReset, sendReset } from '../reset-signal'
import { announceCheck } from '../session-guard'
import { ResetDialog } from './reset-dialog'
import { type SendReset, checkReset, initReset, resetReducer, runReset } from './reset-state'

const SUMMARY = {
  entries: '카드·계좌와 분류 설정은 두고 거래 기록만 지워요.',
  all: '거래 기록과 내가 만든 설정을 모두 지워요.',
}

function ScopeList({ title, items }: { title: string; items: ResetItem[] }) {
  return (
    <>
      <h3 className="lf-scope__head">{title}</h3>
      <ul className="lf-scope__list">
        {items.map(([label, count]) => (
          <li key={label}>
            <span>{label}</span> {count ? <b>{count}</b> : null}
          </li>
        ))}
      </ul>
    </>
  )
}

function ScopeCard({ preview, onOpen }: { preview: ResetPreview; onOpen: () => void }) {
  const { records, settings, kept } = resetItems(preview)
  const id = `reset-${preview.scope}`
  const empty = isEmptyReset(preview)
  return (
    <section className="lf-panel" aria-labelledby={id}>
      <h2 className="lf-panel__title" id={id}>
        {RESET_NAME[preview.scope]}
      </h2>
      <p className="lf-gate__body">{SUMMARY[preview.scope]}</p>
      <ScopeList title="지워지는 것" items={[...records, ...settings]} />
      <ScopeList title="남는 것" items={kept} />
      {empty ? <p className="lf-muted body-sm m-0">지금은 지울 내용이 없어요.</p> : null}
      <button className="lf-btn lf-btn--tertiary justify-self-start" type="button" disabled={empty} onClick={onOpen}>
        {`${RESET_NAME[preview.scope]}…`}
      </button>
    </section>
  )
}

type Props = {
  signOut: () => Promise<void>
  previews: ResetPreviews
  reset: SendReset
  load: (sentId?: string) => Promise<ResetPreviewsResult>
  closeOtherTabs: () => Promise<void>
}

export function SettingsView({ signOut, previews, reset, load, closeOtherTabs }: Props) {
  const [state, dispatch] = useReducer(resetReducer, previews, initReset)
  const lock = useRef(false)
  const token = useRef(0)
  const { dialog, done, sent, stale } = state
  const outdated = sent !== null || stale !== null
  // 결과를 안내하는 동안은 이 화면을 가리지 않는다. 안내가 끝났거나 화면을 떠나면 다른 화면처럼 확인한다.
  const settling = sent !== null || done !== null || dialog?.status === 'resetting'
  useEffect(() => {
    if (!settling) releaseReset()
  }, [settling])
  // 뒤이어 열리는 화면이 그리기 전에 확인할 수 있도록 먼저 푼다.
  useLayoutEffect(() => releaseReset, [])

  useEffect(() => {
    if (!done) return
    // 화면 전환이 아니라 새로 불러온다. 브라우저 메모리와 화면 캐시에 남은 지운 거래를 함께 버린다.
    // 뒤로 가기로 이 화면의 옛 건수가 다시 보이지 않게 기록도 바꿔 쓴다.
    const go = () => window.location.replace('/home')
    if (done === 'check') void closeOtherTabs().catch(() => {}).then(go)
    else go()
  }, [done, closeOtherTabs])

  const send: SendReset = (request) => sendReset(request, reset, { document, storage: window.sessionStorage, announce: announceCheck, now: Date.now })

  return (
    <>
      <AppNav signOut={signOut}>
        <Link className="lf-btn lf-btn--tertiary lf-btn--sm" href="/home">
          홈
        </Link>
        <Link className="lf-btn lf-btn--tertiary lf-btn--sm" href="/history">
          가져오기 이력
        </Link>
      </AppNav>
      <main className="mx-auto grid max-w-[1200px] gap-6 px-6 py-8">
        <header className="grid gap-2">
          <h1 className="display-xs m-0">데이터 초기화</h1>
          <p className="body-md m-0" style={{ color: 'var(--body)' }}>
            지울 범위를 골라요. 두 작업 모두 로그인 계정은 그대로 남아요.
          </p>
        </header>
        {done ? (
          <p className="lf-inline" role="status">
            초기화를 마쳤어요. 홈으로 이동하고 있어요…
          </p>
        ) : (
          <>
            {outdated ? (
              <p className="lf-inline lf-inline--error" role="alert">
                아래 건수는 최신이 아닐 수 있어요. 초기화 버튼을 눌러 먼저 확인해 주세요.
              </p>
            ) : null}
            <div className="lf-scopes">
              {(['entries', 'all'] as const).map((scope) => (
                <ScopeCard key={scope} preview={state.previews[scope]} onOpen={() => dispatch({ type: 'opened', scope, token: (token.current += 1) })} />
              ))}
            </div>
          </>
        )}
      </main>
      {dialog ? (
        <ResetDialog
          dialog={dialog}
          preview={state.previews[dialog.scope]}
          onClose={() => dispatch({ type: 'closed' })}
          onType={(phrase) => dispatch({ type: 'typed', phrase })}
          onConfirm={() => void runReset(state, { reset: send, dispatch, lock, newId: () => crypto.randomUUID() })}
          onCheck={() => void checkReset(state, { load, dispatch })}
        />
      ) : null}
    </>
  )
}
