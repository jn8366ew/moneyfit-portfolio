'use client'

import { useCallback, useEffect, useRef, useState } from 'react'

// 우측 하단의 짧은 알림(디자인 Toast). 오류와 재시도는 토스트가 아니라 해당 자리의 인라인 안내로 보인다.
export type ToastItem = { id: number; kind: 'done' | 'info'; text: string }

export function Toasts({ items }: { items: ToastItem[] }) {
  return (
    <div className="lf-toasts" role="status" aria-live="polite">
      {items.map((item) => (
        <div className="lf-toast" key={item.id}>
          {item.kind === 'done' ? (
            <span className="lf-toast__icon" aria-hidden="true">
              ✓
            </span>
          ) : (
            <span className="lf-toast__icon lf-toast__icon--info" aria-hidden="true">
              i
            </span>
          )}
          <span className="lf-toast__text">{item.text}</span>
        </div>
      ))}
    </div>
  )
}

const DURATION_MS = 4_000

/** 토스트 목록과 추가 함수. 각 토스트는 4초 뒤 사라진다. */
export function useToasts(initial: ToastItem[] = []) {
  const [items, setItems] = useState(initial)
  const seq = useRef(initial.length)
  const dismissLater = useCallback((id: number) => {
    setTimeout(() => setItems((current) => current.filter((item) => item.id !== id)), DURATION_MS)
  }, [])
  useEffect(() => {
    for (const item of initial) dismissLater(item.id)
    // 처음 받은 토스트만 한 번 예약한다.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  const push = useCallback(
    (kind: ToastItem['kind'], text: string) => {
      const id = ++seq.current
      setItems((current) => [...current, { id, kind, text }])
      dismissLater(id)
    },
    [dismissLater],
  )
  return { items, push }
}
