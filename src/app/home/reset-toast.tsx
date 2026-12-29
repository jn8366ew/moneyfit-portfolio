'use client'

import { useEffect, useEffectEvent } from 'react'
import { RESET_NAME, type ResetScope } from '../../domain/ledger-reset'
import { takeResetRequest } from '../reset-signal'
import { type ToastItem, Toasts, useToasts } from '../toast'

type Confirm = (requestId: string) => Promise<ResetScope | null>

/** 이 탭에서 보낸 초기화를 서버가 끝났다고 확인했을 때만 알린다. 꺼낸 요청은 지우므로 새로고침해도 반복되지 않는다. */
export async function showCompletedReset(
  storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>,
  confirm: Confirm,
  push: (kind: ToastItem['kind'], text: string) => void,
): Promise<void> {
  const requestId = takeResetRequest(storage)
  if (!requestId) return
  const scope = await confirm(requestId).catch(() => null)
  if (scope) push('done', `${RESET_NAME[scope]}를 마쳤어요`)
}

/** 초기화를 보낸 뒤 처음 여는 홈이나 설정에 완료 안내를 한 번 띄운다. */
export function ResetToast({ confirm }: { confirm: Confirm }) {
  const { items, push } = useToasts()
  const show = useEffectEvent(() => void showCompletedReset(window.sessionStorage, confirm, push))
  // 열릴 때만 확인한다. 초기화에 성공한 설정 화면이 다시 그려질 때 요청을 꺼내면 이동한 홈에서 알리지 못한다.
  useEffect(() => {
    show()
  }, [])
  return <Toasts items={items} />
}
