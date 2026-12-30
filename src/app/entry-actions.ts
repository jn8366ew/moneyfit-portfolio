'use server'

// 거래 정리(/entries)의 서버 동작. 세션·승인 확인과 오류 변환은 withLedger가 한다.
// 한 요청은 고른 거래에 한 항목의 값을 지정한다. 카테고리를 지정한 용도 미확인 은행 출금은 DB 함수가 소비로 함께 저장한다.
import { z } from 'zod'
import { MAX_NOTE_LENGTH } from '../domain/entry-list'
import { reportError } from '../server/alert/report'
import { updateEntriesCategory, updateEntriesKind, updateEntryNote } from '../server/db/entries'
import { LedgerError } from '../server/db/errors'
import type { LedgerDb } from '../server/db/ledger'
import { forgetMerchantRule } from '../server/db/merchant-rules'
import { applyMerchantMatches, prepareMerchantMatches } from '../server/db/merchant-matches'
import { type EntryEvidence, type EntryList, loadEntryEvidence, loadEntryList } from '../server/entry-list'
import { type LedgerActionFailure, withLedger } from './ledger-action'

/** 거래처의 다음 거래에도 쓰도록 함께 기억한다. 생략하면 이번 거래만 바꾸고 기존 기억은 그대로다. */
const remember = z.literal(true).optional()

const requestSchema = z.strictObject({
  /** 거래를 조회한 시점의 값 */
  generation: z.number(),
  entryIds: z.array(z.string()).min(1),
  change: z.discriminatedUnion('field', [
    z.strictObject({ field: z.literal('category'), value: z.string().nullable(), remember }),
    z.strictObject({ field: z.literal('note'), value: z.string().max(MAX_NOTE_LENGTH).nullable() }),
    z.strictObject({ field: z.literal('kind'), value: z.enum(['purchase', 'own_transfer', 'card_payment']).nullable(), remember }),
  ]),
})
export type SaveEntryRequest = z.infer<typeof requestSchema>
export type SaveEntryResult = { ok: true } | LedgerActionFailure
export type ReloadResult = ({ ok: true } & EntryList) | LedgerActionFailure
export type EvidenceResult = { ok: true; evidence: EntryEvidence[] } | LedgerActionFailure

type MatchPreview = Omit<Awaited<ReturnType<typeof prepareMerchantMatches>>, 'rulesDigest'>
export type MatchResult = { ok: true; preview: MatchPreview | null } | LedgerActionFailure

/** null은 조회다. 적용 시 브라우저에서 계산한 거래나 금액을 받지 않는다. */
export async function matchMerchants(input: unknown): Promise<MatchResult> {
  return withLedger<MatchResult>('거래처 일괄 분류', async db => {
    if (input === null) {
      const { rows, spendingKrw, comparison } = await prepareMerchantMatches(db)
      return { ok: true, preview: { rows, spendingKrw, comparison } }
    }
    if (typeof input !== 'string' || !/^[a-f0-9]{64}$/.test(input)) return { ok: false, error: 'invalid' }
    await applyMerchantMatches(db, input)
    return { ok: true, preview: null }
  })
}

async function write(db: LedgerDb, { generation, entryIds, change }: SaveEntryRequest): Promise<void> {
  const single = entryIds.length === 1 ? entryIds[0] : null
  switch (change.field) {
    case 'note':
      // 메모는 한 건씩만 바꾼다.
      if (single === null) throw new LedgerError('INVALID_INPUT')
      await updateEntryNote(db, single, change.value?.trim() || null)
      return
    case 'category':
      await updateEntriesCategory(db, generation, entryIds, change.value, change.remember ?? false)
      return
    case 'kind':
      await updateEntriesKind(db, generation, entryIds, change.value, change.remember ?? false)
  }
}

/** 하나라도 유효하지 않으면 전체를 반영하지 않는다. unavailable은 반영 여부를 모르는 실패다. */
export async function saveEntryChange(input: unknown): Promise<SaveEntryResult> {
  const request = requestSchema.safeParse(input)
  return withLedger<SaveEntryResult>('거래 수정', async (db) => {
    if (!request.success) return { ok: false, error: 'invalid' }
    try {
      await write(db, request.data)
      return { ok: true }
    } catch (error) {
      // DB가 거절한 변경이다. 결과를 모르는 오류로 바꾸지 않는다.
      if (error instanceof LedgerError && error.code === 'NOT_ALLOWED') {
        // 이 중 DB 권한 장애만 알린다. 업무 규칙의 거절은 reportError가 거른다.
        void reportError(error, '거래 수정')
        return { ok: false, error: 'invalid' }
      }
      throw error
    }
  })
}

const forgetSchema = z.strictObject({ generation: z.number(), ruleId: z.string() })
export type ForgetRuleRequest = z.infer<typeof forgetSchema>

/** 거래처 기억 하나를 해제한다. 이미 저장한 거래의 값은 바꾸지 않는다. unavailable은 해제됐는지 모르는 실패다. */
export async function forgetRule(input: unknown): Promise<SaveEntryResult> {
  const request = forgetSchema.safeParse(input)
  return withLedger<SaveEntryResult>('거래처 기억 해제', async (db) => {
    if (!request.success) return { ok: false, error: 'invalid' }
    await forgetMerchantRule(db, request.data.generation, request.data.ruleId)
    return { ok: true }
  })
}

/** 목록을 다시 읽는다. 저장 여부를 확인할 때도 쓴다. */
export async function reloadEntries(): Promise<ReloadResult> {
  return withLedger<ReloadResult>('거래 목록 조회', async (db) => ({ ok: true, ...(await loadEntryList(db)) }))
}

export async function loadEvidence(input: unknown): Promise<EvidenceResult> {
  return withLedger<EvidenceResult>('거래 근거 조회', async (db) =>
    typeof input === 'string' ? { ok: true, evidence: await loadEntryEvidence(db, input) } : { ok: false, error: 'invalid' },
  )
}
