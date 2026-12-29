import { expect, it } from 'vitest'
import { RESET_PHRASE, type ResetPreview, canReset, isEmptyReset, resetItems, resetOutcome } from '../ledger-reset'

const RECORDS = { entries: 3, evidence: 4, files: 3, jobs: 2, classified: 2, notes: 1 }
const SETTINGS = { instruments: 2, periods: 0, categories: 1, categoryRules: 5, kindRules: 1 }
const entries: ResetPreview = { scope: 'entries', generation: 1, comparison: 'a'.repeat(64), deleted: RECORDS, kept: { ...SETTINGS, defaultCategories: 51 } }
const all: ResetPreview = { scope: 'all', generation: 1, comparison: 'b'.repeat(64), deleted: { ...RECORDS, ...SETTINGS }, kept: { defaultCategories: 51 } }

const SETTING_ITEMS = [['등록한 카드·계좌', '2개'], ['카드·계좌 사용 기간', '0개'], ['사용자 세부 카테고리', '1개'], ['거래처 분류 기억', '5곳'], ['이체 유형 기억', '1곳']]

it('거래 내역 초기화는 기록만 지우고 설정은 남는 것으로 알린다', () => {
  const { records, settings, kept } = resetItems({ ...entries, deleted: { ...RECORDS, entries: 1200 } })
  expect(records).toEqual([['거래', '1,200건'], ['거래 근거', '4건'], ['개별 분류', '2건'], ['메모', '1건'], ['가져온 파일', '3개'], ['가져오기 이력', '2회']])
  expect(settings).toEqual([])
  expect(kept).toEqual([['로그인 계정', ''], ['기본 카테고리', ''], ...SETTING_ITEMS])
})

it('전체 초기화는 함께 사라지는 설정을 따로 알린다', () => {
  const { records, settings, kept } = resetItems(all)
  expect(records).toHaveLength(6)
  expect(settings).toEqual(SETTING_ITEMS)
  expect(kept).toEqual([['로그인 계정', ''], ['기본 카테고리', '']])
})

it('확인 문구는 앞뒤 공백까지 정확히 같아야 한다', () => {
  expect(RESET_PHRASE).toBe('초기화')
  expect(canReset('초기화')).toBe(true)
  for (const phrase of ['', '초기', '초기화 ', ' 초기화', '초기화하', 'reset']) expect(canReset(phrase)).toBe(false)
})

it('응답을 잃은 초기화는 그 요청의 완료 기록이 있을 때만 끝났다고 본다', () => {
  expect(resetOutcome(1, 2, 'entries')).toBe('done')
  // 뒤이어 세대가 더 올랐어도 기록이 내 요청이면 끝난 것이다.
  expect(resetOutcome(1, 1, 'entries')).toBe('done')
  expect(resetOutcome(1, 1, null)).toBe('not_done')
  // 세대가 올랐지만 내 요청의 기록이 없다. 자료가 비었어도 다른 초기화가 지웠을 수 있다.
  expect(resetOutcome(1, 2, null)).toBe('unknown')
})

it('지울 내용이 없는 범위를 구분한다', () => {
  expect(isEmptyReset(entries)).toBe(false)
  expect(isEmptyReset({ ...entries, deleted: { entries: 0, evidence: 0, files: 0, jobs: 0, classified: 0, notes: 0 } })).toBe(true)
})
