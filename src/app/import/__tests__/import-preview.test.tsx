import { readFileSync } from 'node:fs'
import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { readFinancialFile } from '../../../domain/financial-files/read'
import type { LedgerComparison } from '../../../domain/import-comparison'
import type { FindSavedResult, SaveResult } from '../../import-actions'
import { ImportPreview } from '../import-preview'
import { type ImportAction, type ImportState, importReducer, runCompare } from '../import-state'
import { runSave, runSaveCheck } from '../save-state'

/** 정적 렌더로는 화면을 누를 수 없다. 실제 상태 규칙으로 만든 상태에서 화면을 시작한다. */
const start = vi.hoisted(() => ({ state: null as unknown }))
vi.mock('../import-state', async (load) => {
  const actual = await load<typeof import('../import-state')>()
  return { ...actual, initialImportState: (setup: Parameters<typeof actual.initialImportState>[0]) => start.state ?? actual.initialImportState(setup) }
})
beforeEach(() => {
  start.state = null
})

const signOut = async () => {}
const setup = {
  generation: 1,
  instruments: [],
  firstImport: true,
  register: async () => ({ ok: false as const, error: 'unavailable' as const }),
  compare: async () => ({ ok: false as const, error: 'unavailable' as const }),
  save: async () => ({ ok: false as const, error: 'unavailable' as const }),
  findSaved: async () => ({ ok: false as const, error: 'unavailable' as const }),
}
const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ')

it('승인된 사용자의 파일 미리보기는 상단 로그아웃과 홈 링크를 두고 파일을 브라우저에서만 읽는다고 안내한다', () => {
  const html = renderToStaticMarkup(<ImportPreview signOut={signOut} {...setup} />)
  expect(html).toMatch(/<nav[^>]*>[\s\S]*href="\/home"[\s\S]*로그아웃[\s\S]*<\/nav>/)
  expect(text(html)).toContain('원본 파일은 서버로 보내지 않아요')
  expect(html).toContain('type="file"')
  // 랜딩으로 돌아가는 링크는 없다. 로그인한 사용자는 홈으로 간다.
  expect(html).not.toContain('href="/"')
})

const COMPARISON: LedgerComparison = {
  generation: 1,
  comparison: 'a'.repeat(64),
  files: [],
  links: [],
  counts: { new: 0, existing: 0, error: 0 },
  changed: 0,
  spendingDeltaKrw: '0',
  outflowDeltaKrw: '0',
  unresolved: { count: 0, amountKrw: '0' },
  restore: { required: false, rowCount: 0, groups: [] },
}

/** 두 파일을 비교한 화면. 저장과 확인을 실제 규칙으로 진행하고 그 상태를 그린다. */
async function screen(comparison: (batchIds: string[]) => LedgerComparison = () => COMPARISON) {
  const file = (name: string, period = { start: '', end: '' }) => ({
    id: name,
    name,
    period,
    result: readFinancialFile(new Uint8Array(readFileSync(new URL(`../../../../tests/fixtures/financial-files/${name}`, import.meta.url)))),
  })
  const box: { state: ImportState } = {
    state: {
      files: [file('hyundai-card-a.csv', { start: '2026-02-21', end: '2026-03-16' }), file('hana-bank-a.csv')],
      excluded: [],
      instruments: [
        { instrument_id: '00000000-0000-4000-8000-00000000c001', institution: 'hyundai_card', alias: '현대카드' },
        { instrument_id: '00000000-0000-4000-8000-00000000c002', institution: 'hana_bank', alias: '하나은행 계좌' },
      ],
      firstImport: false,
      fullRange: false,
      comparison: null,
      restoreConfirmed: false,
      review: null,
      save: null,
    },
  }
  const dispatch = (action: ImportAction) => void (box.state = importReducer(box.state, action))
  const lock = { current: false }
  let seq = 0
  await runCompare(box.state, {
    compare: async (job) => ({ ok: true, comparison: comparison(job.batches.map((batch) => batch.batchId)) }),
    dispatch,
    newId: () => `00000000-0000-4000-8000-${String((seq += 1)).padStart(12, '0')}`,
  })
  const view = () => {
    start.state = box.state
    return text(renderToStaticMarkup(<ImportPreview signOut={signOut} {...setup} />))
  }
  return {
    dispatch,
    view,
    save: (send: () => Promise<SaveResult>) => runSave(box.state, { save: send, dispatch, lock, onSaved: () => {} }),
    check: (find: () => Promise<FindSavedResult>) => runSaveCheck(box.state, { find, dispatch, lock, onSaved: () => {} }),
  }
}

describe('재확인 뒤 다시 저장한 화면', () => {
  const UNSAVED = /저장하지 않았어요|달라져 저장하지|확인한 뒤 다시 저장해/
  const restore = { required: true, rowCount: 1, groups: [{ batchId: 'b', rowNos: [1], cause: 'approval_conflict' }] }

  it.each([
    ['needs_review', COMPARISON],
    ['needs_confirmation', { ...COMPARISON, restore }],
  ] as const)('%s 뒤 응답을 잃으면 저장하지 않았다는 안내를 어느 단계에서도 보이지 않는다', async (status, latest) => {
    const page = await screen()
    await page.save(async () => ({ ok: true, status, comparison: latest }))
    expect(page.view()).toMatch(UNSAVED)
    page.dispatch({ type: 'restoreConfirmed', confirmed: true })

    const seen: string[] = []
    await page.save(async () => {
      seen.push(page.view())
      throw new Error('연결 끊김')
    })
    seen.push(page.view())
    expect(seen[1]).toContain('저장됐는지 확인하지 못했어요')
    await page.check(async () => {
      seen.push(page.view())
      return { ok: true, status: 'unreadable' }
    })
    seen.push(page.view())
    expect(seen[3]).toContain('저장은 끝났지만 결과를 읽을 수 없어요')
    for (const step of seen) expect(step).not.toMatch(UNSAVED)
  })
})

it('복구 확인 전에 화면이 가진 파일 이름으로 대상 파일과 건수를 알린다', async () => {
  const page = await screen(([card, bank]) => ({
    ...COMPARISON,
    restore: {
      required: true,
      rowCount: 3,
      groups: [
        { batchId: card, rowNos: [1, 2], cause: 'repeated_rows' },
        { batchId: bank, rowNos: [1], cause: 'multiple_candidates' },
      ],
    },
  }))
  const t = page.view()
  expect(t).toMatch(/hyundai-card-a\.csv 2건/)
  expect(t).toMatch(/hana-bank-a\.csv 1건/)
})
