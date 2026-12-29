import 'server-only'
import { z } from 'zod'
import { LedgerError, toLedgerError } from './errors'
import { parseResult, type LedgerDb } from './ledger'

const id = z.guid()
const day = z.iso.date()
const institution = z.enum(['hyundai_card', 'hana_bank'])
const alias = z.string().regex(/\S/)
const generation = z.number().int().positive()

export type Institution = z.infer<typeof institution>

const instrumentStatusSchema = z.object({
  instrument_id: id,
  institution,
  alias: z.string(),
  in_use: z.boolean(),
  period_start: day.nullable(),
  period_end: day.nullable(),
})
/** 날짜 기준 상태. 기간은 시작 포함, 끝 제외이고 열린 쪽은 null이다. */
export type InstrumentStatus = z.infer<typeof instrumentStatusSchema>

function parseInput<T>(schema: z.ZodType<T>, input: unknown): T {
  const result = schema.safeParse(input)
  if (!result.success) throw new LedgerError('INVALID_INPUT')
  return result.data
}

async function rpc(db: LedgerDb, name: string, args: Record<string, unknown>): Promise<unknown> {
  const { data, error } = await db.client.rpc(name, args)
  if (error) throw toLedgerError(error)
  return data
}

/** 등록. 같은 요청 ID와 같은 입력의 재전송은 처음 ID를 돌려준다. 별칭이 같아도 별개 수단이다. */
export async function registerInstrument(
  db: LedgerDb,
  ledgerGeneration: number,
  input: { requestId: string; institution: Institution; alias: string },
): Promise<string> {
  const valid = parseInput(
    z.object({ generation, requestId: id, institution, alias }),
    { generation: ledgerGeneration, ...input },
  )
  const data = await rpc(db, 'register_instrument', {
    p_generation: valid.generation,
    p_request_id: valid.requestId,
    p_institution: valid.institution,
    p_alias: valid.alias,
  })
  return parseResult(id, data)
}

/** 본인 수단 전체와 asOf(한국 기준 날짜) 기준 사용 여부 */
export async function listInstruments(db: LedgerDb, asOf: string): Promise<InstrumentStatus[]> {
  const valid = parseInput(day, asOf)
  const data = await rpc(db, 'instrument_status', { p_as_of: valid })
  return parseResult(z.array(instrumentStatusSchema), data)
}

export async function renameInstrument(
  db: LedgerDb,
  ledgerGeneration: number,
  instrumentId: string,
  newAlias: string,
): Promise<void> {
  const valid = parseInput(z.object({ generation, instrumentId: id, alias }), {
    generation: ledgerGeneration,
    instrumentId,
    alias: newAlias,
  })
  await rpc(db, 'rename_instrument', { p_generation: valid.generation, p_id: valid.instrumentId, p_alias: valid.alias })
}

const unusedPeriodSchema = z.object({ instrument_id: id, starts_on: day, ends_on: day.nullable() })
/** 사용 안 함 기간. 시작 포함, 끝 제외이고 끝이 null이면 계속 사용 안 함이다. */
export type UnusedPeriod = z.infer<typeof unusedPeriodSchema>

/** 선택한 기간(시작 포함, 끝 제외)과 겹치는 본인 수단의 사용 안 함 기간. 자르지 않은 원래 기간을 준다. */
export async function listUnusedPeriods(db: LedgerDb, from: string, until: string): Promise<UnusedPeriod[]> {
  // 날짜 형식을 확인한 값만 조건 문자열에 넣는다.
  const valid = parseInput(z.object({ from: day, until: day }).refine((period) => period.from < period.until), { from, until })
  const { data, error } = await db.client
    .from('instrument_periods')
    .select('instrument_id, starts_on, ends_on')
    .eq('owner_id', db.userId)
    .lt('starts_on', valid.until)
    .or(`ends_on.is.null,ends_on.gt.${valid.from}`)
  if (error) throw toLedgerError(error)
  return parseResult(z.array(unusedPeriodSchema), data)
}

/** effective(한국 기준 날짜)부터 사용 여부를 바꾼다. 마지막 전환일보다 앞선 날짜는 NOT_ALLOWED다. */
export async function setInstrumentUsage(
  db: LedgerDb,
  ledgerGeneration: number,
  instrumentId: string,
  inUse: boolean,
  effective: string,
): Promise<void> {
  const valid = parseInput(z.object({ generation, instrumentId: id, inUse: z.boolean(), effective: day }), {
    generation: ledgerGeneration,
    instrumentId,
    inUse,
    effective,
  })
  await rpc(db, 'set_instrument_usage', {
    p_generation: valid.generation,
    p_id: valid.instrumentId,
    p_in_use: valid.inUse,
    p_effective: valid.effective,
  })
}
