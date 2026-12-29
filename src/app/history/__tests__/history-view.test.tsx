import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import type { HistoryJob, HistoryView as History } from '../../../domain/import-history'

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: () => {} }) }))
const { HistoryView } = await import('../history-view')

const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ')
const file = (batchId: string, institution: 'hyundai_card' | 'hana_bank', cancelled = false) => ({
  batchId,
  institution,
  alias: institution === 'hyundai_card' ? '현대카드' : '하나은행 계좌',
  period: { start: '2026-03-01', end: '2026-03-31' },
  cancelled,
  saved: { rowCount: 4, amountKrw: '13500', newCount: 3, existingCount: 1 },
})
const JOB: HistoryJob = {
  jobId: 'j1',
  savedAt: '2026-03-20T15:30:00+00:00',
  status: 'active',
  error: null,
  result: { newEntries: 5, reusedEntries: 1, existingRows: 2, spendingKrw: '9000', outflowKrw: '30000' },
  files: [file('f1', 'hyundai_card'), file('f2', 'hana_bank')],
}
const render = (history: Partial<History>) =>
  renderToStaticMarkup(
    <HistoryView
      signOut={async () => {}}
      history={{ jobs: [], coverage: [], ...history }}
      preview={async () => ({ ok: false, error: 'unavailable' })}
      cancel={async () => ({ ok: false, error: 'unavailable' })}
    />,
  )

describe('가져오기 이력', () => {
  it('작업마다 한국 시각, 파일 수, 건수와 금액을 보여 주고 펼치면 파일 내역이 있다', () => {
    const html = render({ jobs: [JOB] })
    const t = text(html)
    for (const part of ['2026.03.21 00:30', '파일 2개', '새로 반영 6건', '이미 있던 거래 2건', '소비 +9,000원', '출금 +30,000원', '현대카드', '하나은행 계좌', '2026.03.01 ~ 2026.03.31', '4건', '13,500원']) {
      expect(t).toContain(part)
    }
    expect(html).toMatch(/<details[\s\S]*<summary/)
    expect(html.match(/이 파일만 취소/g)).toHaveLength(2)
    expect(html.match(/작업 전체 취소/g)).toHaveLength(1)
    // 취소는 확인창을 거친다. 처음부터 열려 있지 않다.
    expect(html).not.toContain('<dialog')
  })

  it('일부 취소와 전체 취소를 구분하고 취소한 파일에는 취소 버튼을 두지 않으며 저장 당시 결과를 남긴다', () => {
    const partial = render({ jobs: [{ ...JOB, status: 'partially_cancelled', files: [file('f1', 'hyundai_card', true), file('f2', 'hana_bank')] }] })
    expect(text(partial)).toContain('일부 취소')
    expect(partial.match(/이 파일만 취소/g)).toHaveLength(1)
    expect(text(partial)).toMatch(/저장 당시/)
    const all = render({ jobs: [{ ...JOB, status: 'cancelled', files: [file('f1', 'hyundai_card', true)] }] })
    expect(text(all)).toContain('취소됨')
    expect(text(all)).toContain('소비 +9,000원')
    expect(all).not.toMatch(/이 파일만 취소|작업 전체 취소/)
  })

  it('읽을 수 없는 작업만 오류로 표시하고 금액을 만들지 않으며 취소는 할 수 있다', () => {
    const broken: HistoryJob = { ...JOB, jobId: 'j2', error: 'invalid_result', result: null, files: [{ ...file('f3', 'hyundai_card'), saved: null }] }
    const t = text(render({ jobs: [broken] }))
    expect(t).toContain('저장 당시 결과를 읽을 수 없어요')
    expect(t).not.toMatch(/\d원|invalid_result/)
    expect(t).toContain('이 파일만 취소')
    expect(text(render({ jobs: [broken, JOB] }))).toContain('소비 +9,000원')
  })

  it('모르는 소비와 해당 없는 출금을 0원으로 쓰지 않는다', () => {
    const t = text(render({ jobs: [{ ...JOB, result: { ...JOB.result!, spendingKrw: null, outflowKrw: null } }] }))
    expect(t).toContain('소비 확인 전')
    expect(t).not.toMatch(/[^\d,]0원/)
  })

  it('금융수단별 자료 범위와 마지막 가져온 시각을 보여 주고 자료가 없으면 없다고 쓴다', () => {
    const coverage: History['coverage'] = [
      { instrumentId: 'c', institution: 'hyundai_card', alias: '현대카드', periods: [{ start: '2026-02-01', end: '2026-02-28' }, { start: '2026-04-01', end: '2026-04-30' }], lastImportedAt: '2026-05-01T01:00:00+00:00' },
      { instrumentId: 'b', institution: 'hana_bank', alias: '하나은행 계좌', periods: [], lastImportedAt: null },
    ]
    const t = text(render({ coverage }))
    for (const part of ['2026.02.01 ~ 2026.02.28', '2026.04.01 ~ 2026.04.30', '2026.05.01 10:00', '반영된 자료 없음']) expect(t).toContain(part)
  })

  it('이력이 없으면 가져오기를 안내한다', () => {
    const html = render({})
    expect(text(html)).toContain('아직 가져온 파일이 없어요')
    expect(html).toContain('href="/import"')
  })
})
