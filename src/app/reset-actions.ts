'use server'

// 설정(/settings)의 데이터 초기화 동작. 세션·승인 확인과 오류 변환은 withLedger가 한다.
// 사용자가 본 미리보기의 세대와 비교값을 그대로 보낸다. 실행 직전에 새로 미리보고 바꿔 보내지 않는다.
import { cookies } from 'next/headers'
import { z } from 'zod'
import type { ResetPreviews, ResetScope } from '../domain/ledger-reset'
import { newSessionMarker, setMarker } from '../server/auth/cookies'
import { type ResetRequest, previewResets, readCompletedReset, resetLedger } from '../server/db/reset'
import { type LedgerActionFailure, withLedger } from './ledger-action'

/** completed: 물어본 요청이 끝났으면 그 범위. 묻지 않았거나 기록이 없으면 null이다. */
export type ResetPreviewsResult = { ok: true; previews: ResetPreviews; completed: ResetScope | null } | LedgerActionFailure
/** needs_review: 대상이 달라져 지우지 않았고 previews가 두 범위의 최신 내용이다. */
export type ResetActionResult = { ok: true; status: 'reset' } | { ok: true; status: 'needs_review'; previews: ResetPreviews } | LedgerActionFailure

const requestId = z.guid()
const requestSchema = z.strictObject({
  scope: z.enum(['entries', 'all']),
  generation: z.number(),
  confirmation: z.string(),
  comparison: z.string(),
  requestId,
})

/** 다른 탭에 남은 지운 거래를 닫게 한다. 세션 표식만 바꾸므로 로그인은 유지된다. 권한과는 관계없다. */
async function renewMarker(): Promise<void> {
  const store = await cookies()
  setMarker({ set: (name, value, options) => void store.set(name, value, options) }, newSessionMarker())
}

/** 두 범위의 최신 건수. sentId는 응답을 잃은 요청의 ID다. 원장을 바꾸지 않는다. */
export async function loadResetPreviews(sentId?: string): Promise<ResetPreviewsResult> {
  return withLedger<ResetPreviewsResult>('초기화 미리보기', async (db) => {
    const id = requestId.safeParse(sentId)
    // 기록을 나중에 읽는다. 먼저 읽으면 그 사이 끝난 초기화를 다른 초기화로 오인한다.
    const previews = await previewResets(db)
    return { ok: true, previews, completed: id.success ? await readCompletedReset(db, id.data) : null }
  })
}

/** 확인창에서 문구를 입력하고 실행했을 때만 부른다. */
export async function resetData(input: unknown): Promise<ResetActionResult> {
  const request = requestSchema.safeParse(input)
  return withLedger<ResetActionResult>('데이터 초기화', async (db) => {
    if (!request.success) return { ok: false, error: 'invalid' }
    const result = await resetLedger(db, request.data satisfies ResetRequest)
    if (result.status === 'needs_review') return { ok: true, status: 'needs_review', previews: result.previews }
    await renewMarker()
    return { ok: true, status: 'reset' }
  })
}

/** 완료 안내에 쓸 범위. 지금 로그인한 사용자의 마지막 초기화가 이 요청일 때만 돌려준다. */
export async function confirmReset(input: unknown): Promise<ResetScope | null> {
  const id = requestId.safeParse(input)
  if (!id.success) return null
  const scope = await withLedger('초기화 확인', async (db) => readCompletedReset(db, id.data))
  return typeof scope === 'string' ? scope : null
}

/** 응답을 잃은 초기화가 끝난 것을 조회로 확인한 뒤 부른다. 그 응답에 있던 새 표식을 받지 못했기 때문이다. */
export async function closeOtherTabs(): Promise<void> {
  await withLedger('다른 탭 닫기', renewMarker)
}
