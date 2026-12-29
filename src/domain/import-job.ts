// 가져오기 작업 입력(미리보기와 저장의 공통 계약). 브라우저의 파서가 만든 정규화 행을 서버가 다시 검증한다.
// 작업 구조(작업·배치 ID, 배치 목록, 배치 ID 중복, 같은 금융수단의 두 번째 파일, 알 수 없는 최상위 키)가 잘못되면
// 작업 전체를 거절하고, 파일 내용이 잘못되면 그 배치만 오류로 둔다. 알 수 없는 열은 거절한다. 원본 파일에만 있는
// 값(잔액, 입금액, 금융사 거래 ID 등)이 서버에 남지 않게 한다.
//
// 행 형식은 금융기관마다 하나다(ADR-012). 배치에는 기관 필드가 없고 행 모양으로만 두 형식을 구분한다.
// 두 형식은 시각 길이부터 겹치지 않으므로 배치 안의 모든 행이 한 형식이어야 한다. 실제 금융수단의 기관과
// 행 형식이 맞는지는 DB 함수(private.import_batch_error)가 본인 소유 instruments.institution으로 확인한다.
// 클라이언트가 말하는 기관을 믿지 않기 위해서다. API를 직접 부를 수 있어 DB가 모든 검사를 다시 한다.
import { z } from 'zod'

const BIGINT_MAX = 9223372036854775807n

// UUID는 소문자로 맞춘다. 같은 ID를 대소문자만 바꿔 보내도 같은 배치·수단으로 본다.
const id = z.guid().transform((value) => value.toLowerCase())
// 날짜는 DB(PostgreSQL date)와 같은 0001~9999년이다. 0000년은 DB가 date로 바꾸지 못해 서버에서도 거절한다.
const day = z.iso.date().refine((value) => !value.startsWith('0000-'))
// 공백이 아닌 글자가 하나라도 있는지. 공백 집합은 JS 정규식 \s와 같고(U+FEFF 포함) DB(private.import_batch_error)가 같은
// 목록을 명시해 쓴다. 원문은 바꾸지 않는다(앞뒤 공백을 지우면 중복 판정의 대응 키가 달라진다).
const visible = /[^\t\n\v\f\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]/
// 원화는 양의 정수 문자열이다. JS number로 바꾸지 않아 큰 값도 그대로 보존한다.
// Zod는 형식 검사가 실패해도 다음 검사를 실행하므로 한 검사 안에서 형식을 먼저 본다.
const krw = z.string().refine((value) => /^[1-9][0-9]*$/.test(value) && BigInt(value) <= BIGINT_MAX)
const rowNo = z.number().int().positive().max(2147483647)

/** 현대카드 국내 이용내역. 시각은 분까지, 할부는 구매일에 총액 한 번이다. */
export const hyundaiCardRowSchema = z.strictObject({
  rowNo,
  day,
  timeKey: z.string().regex(/^([01][0-9]|2[0-3]):[0-5][0-9]$/),
  merchant: z.string().regex(visible),
  kind: z.literal('purchase'),
  status: z.literal('confirmed'),
  amountKrw: krw,
  originalAmount: z.null(),
  originalCurrency: z.null(),
  bankOutflow: z.literal(false),
  // 앞자리 0을 보존한다. 대응 키와 순번 정렬에 쓰지 않는다.
  approvalNo: z.string().regex(/^[0-9]+$/).nullable(),
})

/** 하나은행 출금. 시각은 초까지, 빈 적요는 빈 문자열 그대로다. 사용자 유형은 원본 kind와 따로 둔다. */
export const hanaBankRowSchema = z.strictObject({
  rowNo,
  day,
  timeKey: z.string().regex(/^([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9]$/),
  merchant: z.string(),
  kind: z.literal('unresolved'),
  status: z.literal('confirmed'),
  amountKrw: krw,
  originalAmount: z.null(),
  originalCurrency: z.null(),
  bankOutflow: z.literal(true),
  approvalNo: z.null(),
})

export const importBatchSchema = z
  .strictObject({
    batchId: id,
    instrumentId: id,
    // 시작 포함, 끝 제외. 파일·화면의 종료일(포함)은 다음 날로 한 번만 바꿔 보낸다.
    rangeStart: day,
    rangeEnd: day,
    // 지정 기간의 전체 내역 파일만 받는다.
    fullRange: z.literal(true),
    parserVersion: z.string().regex(visible),
    rows: z.union([z.array(hyundaiCardRowSchema), z.array(hanaBankRowSchema)]),
  })
  .refine((batch) => batch.rangeStart < batch.rangeEnd)
  .refine((batch) => new Set(batch.rows.map((row) => row.rowNo)).size === batch.rows.length)
  .refine((batch) => batch.rows.every((row) => batch.rangeStart <= row.day && row.day < batch.rangeEnd))

const importJobStructureSchema = z
  .strictObject({
    jobId: id,
    batches: z.array(z.looseObject({ batchId: id, instrumentId: id })).min(1),
  })
  .refine((job) => new Set(job.batches.map((batch) => batch.batchId)).size === job.batches.length)
  // 같은 금융수단의 파일은 한 작업에 하나만 받는다. 다른 파일은 별도 작업으로 가져온다.
  .refine((job) => new Set(job.batches.map((batch) => batch.instrumentId)).size === job.batches.length)

export type HyundaiCardImportRow = z.infer<typeof hyundaiCardRowSchema>
export type HanaBankImportRow = z.infer<typeof hanaBankRowSchema>
export type ImportRow = HyundaiCardImportRow | HanaBankImportRow
export type ImportBatch = z.infer<typeof importBatchSchema>
/** missing_range: 조회 기간 없음, partial_range: 부분 조회, invalid: 그 밖의 내용 오류 */
export type ImportBatchError = 'missing_range' | 'partial_range' | 'invalid'

/** 배치의 내용이 잘못됐으면 batch가 null이고 error에 이유가 있다. */
export type ParsedImportJob = {
  jobId: string
  batches: { batchId: string; instrumentId: string; batch: ImportBatch | null; error: ImportBatchError | null }[]
}

function batchError(raw: Record<string, unknown>): ImportBatchError | null {
  if (raw.rangeStart == null || raw.rangeEnd == null) return 'missing_range'
  if (raw.fullRange === false) return 'partial_range'
  return null
}

/** 작업 구조가 잘못되면 null이다. 실패 내용에 자료가 들어 있을 수 있어 이유를 돌려주지 않는다. */
export function parseImportJob(input: unknown): ParsedImportJob | null {
  const structure = importJobStructureSchema.safeParse(input)
  if (!structure.success) return null
  return {
    jobId: structure.data.jobId,
    batches: structure.data.batches.map((raw) => {
      const { batchId, instrumentId } = raw
      const early = batchError(raw)
      if (early) return { batchId, instrumentId, batch: null, error: early }
      const content = importBatchSchema.safeParse(raw)
      return content.success
        ? { batchId, instrumentId, batch: content.data, error: null }
        : { batchId, instrumentId, batch: null, error: 'invalid' }
    }),
  }
}

/**
 * 작업 전체(모든 파일의 합)의 행 수 상한. 전용 로컬 스택에서 가상 자료로 쟀다(2026-12-23, tests/api/import-preview-scale.test.ts).
 * 2,000행은 요청 약 0.5MB, 미리보기 약 0.6초, 저장 약 1.2초다. 3,000행은 저장이 약 3초로 늘고 4,000행은 요청이 Next.js 서버
 * 동작의 본문 한도(1MB)에 닿으며 6,000행은 저장이 DB 문장 제한(8초)을 넘는다. 운영 DB가 더 느릴 수 있어 여유를 둔다.
 */
export const MAX_JOB_ROWS = 2000

/** 검증 전 입력의 행 수. 상한을 넘는 입력은 행을 하나씩 검증하기 전에 거절한다. */
export function countJobRows(input: unknown): number {
  const batches = (input as { batches?: unknown } | null | undefined)?.batches
  if (!Array.isArray(batches)) return 0
  return batches.reduce<number>((sum, batch) => {
    const rows = (batch as { rows?: unknown } | null | undefined)?.rows
    return sum + (Array.isArray(rows) ? rows.length : 0)
  }, 0)
}
