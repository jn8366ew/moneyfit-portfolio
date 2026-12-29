// 테스트 전용: 브라우저 파서(src/domain/financial-files)의 출력에서 저장 계약(src/domain/import-job.ts)에
// 허용된 필드만 뽑아 배치 입력을 만든다. 화면(/import)과 서버는 아직 연결하지 않는다(6단계 재작업 요청서 3장 A).
// 파일·화면의 조회 종료일은 포함이므로 저장 입력의 끝(제외)은 다음 날로 한 번만 바꾼다.
import { readFileSync } from 'node:fs'
import { nextDay, type Period } from '../../src/domain/financial-files/common'
import type { HanaBankStatement } from '../../src/domain/financial-files/hana-bank'
import type { HyundaiCardStatement } from '../../src/domain/financial-files/hyundai-card'
import { type FinancialStatement, readFinancialFile } from '../../src/domain/financial-files/read'
import type { HanaBankImportRow, HyundaiCardImportRow } from '../../src/domain/import-job'

export const TEST_PARSER_VERSION = 'csv-test-1'

/** 저장소의 가상 CSV(tests/fixtures/financial-files)를 실제 파서로 읽는다. */
export function readFixture(name: string): FinancialStatement {
  const bytes = new Uint8Array(readFileSync(new URL(`../fixtures/financial-files/${name}`, import.meta.url)))
  const result = readFinancialFile(bytes)
  if (!result.ok) throw new Error(`가상 파일을 읽지 못했습니다: ${name}`)
  if (result.statement.issues.length > 0) throw new Error(`가상 파일에 오류가 있습니다: ${name}`)
  return result.statement
}

export function readCardFixture(name: string): HyundaiCardStatement {
  const statement = readFixture(name)
  if (statement.institution !== 'hyundai_card') throw new Error(`현대카드 파일이 아닙니다: ${name}`)
  return statement
}

export function readBankFixture(name: string): HanaBankStatement {
  const statement = readFixture(name)
  if (statement.institution !== 'hana_bank') throw new Error(`하나은행 파일이 아닙니다: ${name}`)
  return statement
}

type Ids = { batchId: string; instrumentId: string }

/** 저장 입력의 배치. Zod를 거치기 전의 값이다. */
export type ImportBatchInput = Ids & {
  rangeStart: string
  rangeEnd: string
  fullRange: true
  parserVersion: string
  rows: HyundaiCardImportRow[] | HanaBankImportRow[]
}

function range(period: Period): { rangeStart: string; rangeEnd: string } {
  return { rangeStart: period.start, rangeEnd: nextDay(period.end) }
}

/** 현대카드 파일에는 조회 기간이 없어 사용자가 입력한 기간(양끝 포함)을 받는다. */
export function cardBatch(statement: HyundaiCardStatement, ids: Ids, period: Period): ImportBatchInput {
  return {
    ...ids,
    ...range(period),
    fullRange: true,
    parserVersion: TEST_PARSER_VERSION,
    rows: statement.rows.map((row) => ({
      rowNo: row.rowNo,
      day: row.day,
      timeKey: row.timeKey,
      merchant: row.merchant,
      kind: row.kind,
      status: row.status,
      amountKrw: row.amountKrw,
      originalAmount: null,
      originalCurrency: null,
      bankOutflow: row.bankOutflow,
      approvalNo: row.approvalNo,
    })),
  }
}

/** 하나은행 파일은 파일에서 읽은 조회 기간(양끝 포함)을 쓴다. 입금·잔액은 보내지 않는다. */
export function bankBatch(statement: HanaBankStatement, ids: Ids): ImportBatchInput {
  if (!statement.range) throw new Error('하나은행 파일에 조회 기간이 없습니다.')
  return {
    ...ids,
    ...range(statement.range),
    fullRange: true,
    parserVersion: TEST_PARSER_VERSION,
    rows: statement.rows.map((row) => ({
      rowNo: row.rowNo,
      day: row.day,
      timeKey: row.timeKey,
      merchant: row.merchant,
      kind: row.kind,
      status: row.status,
      amountKrw: row.amountKrw,
      originalAmount: null,
      originalCurrency: null,
      bankOutflow: row.bankOutflow,
      approvalNo: null,
    })),
  }
}
