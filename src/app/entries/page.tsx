import { parseFilter } from '../../domain/entry-list'
import { reportAsNull } from '../../server/alert/report'
import { loadEntryPage } from '../../server/entry-list'
import { signOut } from '../actions'
import { forgetRule, loadEvidence, matchMerchants, reloadEntries, saveEntryChange } from '../entry-actions'
import { loadGate } from '../gate'
import { AccessUnavailable } from '../home/home-view'
import { SessionGuard } from '../session-guard'
import { EntriesView } from './entries-view'

// 직접 접근해도 서버에서 로그인과 원장 발급을 확인한 뒤 본인 거래만 보여 준다.
export default async function EntriesPage({ searchParams }: { searchParams: Promise<{ filter?: string | string[] }> }) {
  const filter = parseFilter((await searchParams).filter)
  const gate = await loadGate(filter === 'review' ? 'entries_review' : 'entries')
  if (gate.view !== 'approved') return <AccessUnavailable retryHref="/entries" signOut={signOut} />
  // 조회가 실패하면 ‘거래 없음’으로 보이지 않게 화면을 열지 않는다.
  const page = await loadEntryPage(gate.ledger).catch(reportAsNull('거래 화면 조회'))
  if (!page) return <AccessUnavailable retryHref="/entries" signOut={signOut} />
  const { categories, ...list } = page
  return (
    <SessionGuard marker={gate.marker} generation={gate.ledger.generation}>
      <EntriesView signOut={signOut} list={list} categories={categories} filter={filter} save={saveEntryChange} reload={reloadEntries} loadEvidence={loadEvidence} forget={forgetRule} match={matchMerchants} />
    </SessionGuard>
  )
}
