'use client'

// 뒤로·앞으로 가기는 브라우저가 기억한 화면을 다시 쓴다. 거래를 바꾼 뒤에는 서버에서 새로 읽어 옛 분류나 건수가 남지 않게 한다.
import { useRouter } from 'next/navigation'
import { useEffect } from 'react'

let changed = false

/** 저장을 시작할 때 부른다. 응답을 잃어도 저장됐을 수 있어 성공을 기다리지 않는다. */
export function markLedgerChanged() {
  changed = true
}

export const isLedgerChanged = () => changed

/** 이 탭에서 거래를 바꾼 적이 있으면 화면을 열 때 자료를 새로 읽는다. */
export function RefreshAfterChange() {
  const router = useRouter()
  useEffect(() => {
    if (isLedgerChanged()) router.refresh()
  }, [router])
  return null
}
