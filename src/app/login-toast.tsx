'use client'

import { useEffect } from 'react'
import { Toasts, useToasts } from './toast'

/** 랜딩에 한 번 띄우는 안내 토스트. 새로고침해도 반복되지 않게 주소의 login 값을 지운다. */
export function LoginToast({ text }: { text: string }) {
  const { items } = useToasts([{ id: 1, kind: 'info', text }])
  useEffect(() => {
    window.history.replaceState(null, '', '/')
  }, [])
  return <Toasts items={items} />
}
