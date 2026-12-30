import { reportAsNull } from '../../server/alert/report'
import { loadImportHistory } from '../../server/import-setup'
import { signOut } from '../actions'
import { loadGate } from '../gate'
import { cancelImport, previewCancelImport } from '../history-actions'
import { AccessUnavailable } from '../home/home-view'
import { SessionGuard } from '../session-guard'
import { HistoryView } from './history-view'

// 직접 접근해도 서버에서 로그인과 원장 발급을 확인한 뒤 본인 이력만 보여 준다.
export default async function HistoryPage() {
  const gate = await loadGate('history')
  if (gate.view !== 'approved') return <AccessUnavailable retryHref="/history" signOut={signOut} />
  // 조회가 실패하면 ‘가져온 파일 없음’으로 보이지 않게 화면을 열지 않는다.
  const history = await loadImportHistory(gate.ledger).catch(reportAsNull('이력 화면 조회'))
  if (!history) return <AccessUnavailable retryHref="/history" signOut={signOut} />
  return (
    <SessionGuard marker={gate.marker} generation={gate.ledger.generation}>
      <HistoryView signOut={signOut} history={history} preview={previewCancelImport} cancel={cancelImport} />
    </SessionGuard>
  )
}
