import 'server-only'
import { type HistoryView, toHistoryView } from '../domain/import-history'
import { hasImportHistory, listImportHistory } from './db/imports'
import { type Institution, type InstrumentStatus, listInstruments, registerInstrument } from './db/instruments'
import { LedgerError } from './db/errors'
import type { LedgerDb } from './db/ledger'

// 가져오기 화면이 여는 데 필요한 자료와 금융수단 등록. 현재는 기관마다 수단 하나를 쓴다(PRD 0장 2026-12-23).

/** 화면으로 보내는 수단. 사용 기간은 보내지 않는다. */
export type ImportInstrument = Pick<InstrumentStatus, 'instrument_id' | 'institution' | 'alias'>

/**
 * 기관마다 고정한 등록 요청 ID와 이름. DB는 소유자와 요청 ID가 같은 등록을 한 건으로 처리한다.
 * 그래서 버튼을 여러 번 누르거나 두 탭에서 동시에 등록해도 기관마다 한 건이다. 이 값을 바꾸면 그 보장이 깨진다.
 * 카드번호·계좌번호는 받지 않는다.
 */
const REGISTRATION: Record<Institution, { requestId: string; alias: string }> = {
  hyundai_card: { requestId: '6d1f0a52-3c1e-4b57-9a0e-5f2c7d8b1a01', alias: '현대카드' },
  hana_bank: { requestId: '6d1f0a52-3c1e-4b57-9a0e-5f2c7d8b1a02', alias: '하나은행 계좌' },
}

/** 한국 기준 오늘(YYYY-MM-DD) */
export function koreanToday(now = new Date()): string {
  return new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Seoul' }).format(now)
}

async function readInstruments(db: LedgerDb): Promise<ImportInstrument[]> {
  const all = await listInstruments(db, koreanToday())
  return all.map(({ instrument_id, institution, alias }) => ({ instrument_id, institution, alias }))
}

/** generation은 화면을 연 시점의 원장 세대다. 금융수단 등록 요청에 그대로 돌려보낸다. */
export async function loadImportSetup(db: LedgerDb): Promise<{ generation: number; instruments: ImportInstrument[]; firstImport: boolean }> {
  const [instruments, imported] = await Promise.all([readInstruments(db), hasImportHistory(db)])
  return { generation: db.generation, instruments, firstImport: !imported }
}

/** 본인의 가져오기 이력과 금융수단별 자료 범위. 조회가 실패하면 빈 이력으로 바꾸지 않고 던진다. */
export async function loadImportHistory(db: LedgerDb): Promise<HistoryView> {
  const [items, instruments] = await Promise.all([listImportHistory(db), readInstruments(db)])
  return toHistoryView(items, instruments)
}

/**
 * 그 기관의 수단이 없을 때만 등록하고 최신 목록을 돌려준다. generation은 화면을 연 시점의 값이다.
 * 그 뒤 초기화됐으면 최신 세대로 바꾸지 않고 STALE_LEDGER로 거절한다. 확인과 등록 사이의 초기화는 DB가 잠금 안에서 거절한다.
 */
export async function ensureInstrument(db: LedgerDb, generation: number, institution: Institution): Promise<ImportInstrument[]> {
  if (generation !== db.generation) throw new LedgerError('STALE_LEDGER')
  const current = await readInstruments(db)
  if (current.some((instrument) => instrument.institution === institution)) return current
  await registerInstrument(db, generation, { institution, ...REGISTRATION[institution] })
  return readInstruments(db)
}
