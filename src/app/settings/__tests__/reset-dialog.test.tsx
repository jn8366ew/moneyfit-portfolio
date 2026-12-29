import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import type { ResetPreview } from '../../../domain/ledger-reset'
import { ResetDialog } from '../reset-dialog'
import type { ResetDialogState } from '../reset-state'

const RECORDS = { entries: 3, evidence: 4, files: 3, jobs: 2, classified: 2, notes: 1 }
const SETTINGS = { instruments: 2, periods: 0, categories: 0, categoryRules: 5, kindRules: 1 }
const all: ResetPreview = { scope: 'all', generation: 1, comparison: 'a'.repeat(64), deleted: { ...RECORDS, ...SETTINGS }, kept: { defaultCategories: 51 } }
const entries: ResetPreview = { scope: 'entries', generation: 1, comparison: 'a'.repeat(64), deleted: RECORDS, kept: { ...SETTINGS, defaultCategories: 51 } }
const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ')
const noop = () => {}
const render = (dialog: Partial<ResetDialogState> & Pick<ResetDialogState, 'status'>, preview: ResetPreview = all) =>
  renderToStaticMarkup(
    <ResetDialog dialog={{ scope: preview.scope, token: 1, phrase: '', notice: null, ...dialog } as ResetDialogState} preview={preview} onClose={noop} onType={noop} onConfirm={noop} onCheck={noop} />,
  )
const button = (html: string, label: string) => html.match(new RegExp(`<button[^>]*>${label}</button>`))?.[0] ?? ''

it('작업명, 삭제 항목과 건수, 유지 항목, 복원 불가를 보여 주고 전체 초기화에서만 사라지는 설정을 강조한다', () => {
  const html = render({ status: 'ready' })
  const t = text(html)
  for (const part of ['전체 초기화', '되돌릴 수 없어요. 앱 안에서 복원할 수 없고, 다시 쓰려면 파일을 다시 가져와야 해요.', '거래 3건', '메모 1건', '함께 사라지는 설정', '등록한 카드·계좌 2개', '거래처 분류 기억 5곳', '로그인 계정', '기본 카테고리']) expect(t).toContain(part)
  const partial = text(render({ status: 'ready' }, entries))
  expect(partial).not.toContain('함께 사라지는 설정')
  expect(partial).toContain('등록한 카드·계좌 2개')
})

it('문구가 정확할 때만 작업명 버튼을 켜고, 틀린 문구는 필드 오류로 알린다', () => {
  const empty = render({ status: 'ready' })
  expect(button(empty, '전체 초기화')).toContain('disabled')
  expect(empty).not.toContain('aria-invalid="true"')
  const wrong = render({ status: 'ready', phrase: '초기화하' })
  expect(wrong).toContain('aria-invalid="true"')
  expect(wrong).toContain('‘초기화’를 정확히 입력해 주세요.')
  expect(button(wrong, '전체 초기화')).toContain('disabled')
  const right = render({ status: 'ready', phrase: '초기화' })
  expect(button(right, '전체 초기화')).not.toContain('disabled')
  expect(button(right, '전체 초기화')).toContain('lf-btn--danger')
  expect(right).not.toContain('정확히 입력해')
})

it('처리 중에는 입력과 버튼을 모두 잠근다', () => {
  const html = render({ status: 'resetting', phrase: '초기화' })
  expect(html).toMatch(/<input[^>]*disabled/)
  expect(html.match(/<button/g)).toHaveLength(2)
  for (const label of ['취소', '전체 초기화하는 중…']) expect(button(html, label)).toContain('disabled')
})

it('결과를 모르면 실행 버튼 대신 확인 버튼만 두고 성공이라고 하지 않는다', () => {
  const html = render({ status: 'uncertain', phrase: '초기화', checkFailed: false })
  expect(html).not.toContain('lf-btn--danger')
  expect(html).not.toContain('<input')
  expect(button(html, '초기화 여부 확인')).not.toBe('')
  expect(text(html)).toContain('초기화됐는지 확인하지 못했어요')
  expect(text(html)).not.toContain('마쳤어요')
})

it('거절된 요청은 최신 내용을 다시 불러오게 하고, 로그인 만료는 다시 로그인을 안내한다', () => {
  const changed = render({ status: 'failed', error: 'changed' })
  expect(changed).not.toContain('lf-btn--danger')
  expect(button(changed, '최신 내용 불러오기')).not.toBe('')
  const signedOut = render({ status: 'failed', error: 'signed_out' })
  expect(text(signedOut)).toContain('로그인이 만료됐어요')
  expect(button(signedOut, '최신 내용 불러오기')).toBe('')
  for (const [notice, part] of [['changed', '아직 지우지 않았어요'], ['not_done', '아직 초기화되지 않았어요'], ['unknown', '끝났는지 확정할 수 없어요']] as const) {
    expect(text(render({ status: 'ready', notice }))).toContain(part)
  }
})
