// 데이터 초기화의 범위와 안내. 건수는 DB가 계산한 미리보기를 그대로 쓴다.

export type ResetScope = 'entries' | 'all'

/** 확인창에 정확히 입력해야 하는 문구. DB도 같은 문구를 다시 확인한다. */
export const RESET_PHRASE = '초기화'
export const RESET_NAME: Record<ResetScope, string> = { entries: '거래 내역 초기화', all: '전체 초기화' }

/** 거래 기록의 건수. classified는 유형·카테고리를 직접 정한 거래, notes는 메모가 있는 거래다. */
export type RecordCounts = { entries: number; evidence: number; files: number; jobs: number; classified: number; notes: number }
export type SettingCounts = { instruments: number; periods: number; categories: number; categoryRules: number; kindRules: number }

/** generation과 comparison은 사용자가 본 대상의 확인값이다. 바꾸지 않고 실행 요청에 보낸다. */
export type ResetPreview = { generation: number; comparison: string } & (
  | { scope: 'entries'; deleted: RecordCounts; kept: SettingCounts & { defaultCategories: number } }
  | { scope: 'all'; deleted: RecordCounts & SettingCounts; kept: { defaultCategories: number } }
)
export type ResetPreviews = Record<ResetScope, ResetPreview>

/** 항목 이름과 건수. 건수를 세지 않는 항목은 빈 문자열이다. */
export type ResetItem = readonly [label: string, count: string]

const n = (value: number, unit: string) => `${value.toLocaleString('ko-KR')}${unit}`
const settingItems = (counts: SettingCounts): ResetItem[] => [
  ['등록한 카드·계좌', n(counts.instruments, '개')],
  ['카드·계좌 사용 기간', n(counts.periods, '개')],
  ['사용자 세부 카테고리', n(counts.categories, '개')],
  ['거래처 분류 기억', n(counts.categoryRules, '곳')],
  ['이체 유형 기억', n(counts.kindRules, '곳')],
]

/** 카드와 확인창이 함께 쓰는 항목. settings는 전체 초기화에서만 함께 사라지는 설정이다. */
export function resetItems(preview: ResetPreview): { records: ResetItem[]; settings: ResetItem[]; kept: ResetItem[] } {
  const { deleted } = preview
  const always: ResetItem[] = [['로그인 계정', ''], ['기본 카테고리', '']]
  return {
    records: [
      ['거래', n(deleted.entries, '건')],
      ['거래 근거', n(deleted.evidence, '건')],
      ['개별 분류', n(deleted.classified, '건')],
      ['메모', n(deleted.notes, '건')],
      ['가져온 파일', n(deleted.files, '개')],
      ['가져오기 이력', n(deleted.jobs, '회')],
    ],
    settings: preview.scope === 'all' ? settingItems(preview.deleted) : [],
    kept: preview.scope === 'all' ? always : [...always, ...settingItems(preview.kept)],
  }
}

export const canReset = (phrase: string) => phrase === RESET_PHRASE

export const isEmptyReset = ({ deleted }: ResetPreview) => Object.values(deleted).every((count) => count === 0)

/**
 * 응답을 잃은 초기화의 결과. completed는 그 요청의 완료 기록이 있을 때의 범위다. 기록이 있을 때만 끝났다고 한다.
 * 세대가 올랐거나 자료가 비었다는 사실만으로는 다른 초기화와 구분할 수 없다.
 */
export function resetOutcome(sentGeneration: number, latestGeneration: number, completed: ResetScope | null): 'done' | 'not_done' | 'unknown' {
  if (completed) return 'done'
  return latestGeneration === sentGeneration ? 'not_done' : 'unknown'
}
