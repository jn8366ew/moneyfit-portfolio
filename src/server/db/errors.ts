import 'server-only'

export type LedgerErrorCode =
  | 'UNAUTHENTICATED'
  | 'NO_LEDGER'
  | 'INVALID_INPUT'
  | 'TOO_LARGE'
  | 'CONFLICT'
  | 'STALE_LEDGER'
  | 'NOT_FOUND'
  | 'NOT_ALLOWED'
  | 'QUERY_CANCELED'
  | 'UNAVAILABLE'

/**
 * 데이터 접근 모듈의 유일한 오류. 코드만 가진다.
 * 원래 오류의 메시지·상세·힌트에는 거래처·금액·메모가 들어 있을 수 있어 담지도 출력하지도 않는다.
 */
export class LedgerError extends Error {
  readonly code: LedgerErrorCode

  constructor(code: LedgerErrorCode) {
    super(code)
    this.name = 'LedgerError'
    this.code = code
  }
}

// SQLSTATE는 phases/0-ledger/README.md 3장, PGRST30x는 PostgREST의 토큰 오류다.
const CODES = new Map<string, LedgerErrorCode>([
  ['PGRST301', 'UNAUTHENTICATED'],
  ['PGRST302', 'UNAUTHENTICATED'],
  ['PGRST303', 'UNAUTHENTICATED'],
  ['42501', 'NOT_ALLOWED'],
  // 처리 시간 제한 외의 이유로도 취소될 수 있다.
  ['57014', 'QUERY_CANCELED'],
  ['MF006', 'NO_LEDGER'],
  ['MF001', 'INVALID_INPUT'],
  ['MF002', 'CONFLICT'],
  ['MF003', 'STALE_LEDGER'],
  ['MF004', 'NOT_FOUND'],
  ['MF005', 'NOT_ALLOWED'],
  // 형식·제약 위반. 남의 카테고리를 지정하면 복합 외래 키가 23503으로 거절한다.
  ['22P02', 'INVALID_INPUT'],
  ['23502', 'INVALID_INPUT'],
  ['23503', 'INVALID_INPUT'],
  ['23514', 'INVALID_INPUT'],
  ['23505', 'CONFLICT'],
])

/** Supabase API 오류를 코드만 남긴 LedgerError로 바꾼다. 모르는 오류는 UNAVAILABLE이다. */
export function toLedgerError(error: { code?: string } | null | undefined): LedgerError {
  return new LedgerError(CODES.get(error?.code ?? '') ?? 'UNAVAILABLE')
}
