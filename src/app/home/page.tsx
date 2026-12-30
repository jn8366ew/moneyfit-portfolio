import { lastRecordedPeriod } from '../../domain/monthly-analysis'
import { reportAsNull } from '../../server/alert/report'
import { loadMonthlyAnalysis } from '../../server/monthly-analysis'
import { checkApproval, signOut } from '../actions'
import { forgetRule, loadEvidence, saveEntryChange } from '../entry-actions'
import { loadGate } from '../gate'
import { RefreshAfterChange } from '../ledger-changed'
import { loadMonth } from '../month-actions'
import { confirmReset } from '../reset-actions'
import { SessionGuard } from '../session-guard'
import { AccessUnavailable, EmptyHome } from './home-view'
import { MonthlyHome } from './monthly-home'
import { PendingPanel } from './pending-panel'
import { ResetToast } from './reset-toast'

// 로그인 뒤 첫 화면. 요청마다 서버가 토큰과 본인 원장을 확인해 승인 대기·장애·홈 중 하나를 연다.
// 이번 달만 조회한다. 조회가 실패하면 첫 사용이나 0원으로 단정하지 않고 다시 시도 화면을 연다.
// SessionGuard는 다른 탭의 로그아웃·계정 전환이나 뒤로 가기 복원 때 화면(대기 화면의 사용자 ID 포함)을 닫고 다시 확인한다.
export default async function HomePage() {
  const gate = await loadGate('home')
  const data = gate.view === 'approved' ? await loadMonthlyAnalysis(gate.ledger).catch(reportAsNull('홈 화면 조회')) : null
  return (
    <SessionGuard marker={gate.marker} generation={gate.view === 'approved' ? gate.ledger.generation : undefined}>
      {gate.view === 'pending' ? (
        <PendingPanel userId={gate.userId} checkApproval={checkApproval} signOut={signOut} />
      ) : data ? (
        <>
          <RefreshAfterChange />
          <ResetToast confirm={confirmReset} />
          {lastRecordedPeriod(data.coverage) ? (
            <MonthlyHome initial={data} signOut={signOut} loadMonth={loadMonth} save={saveEntryChange} loadEvidence={loadEvidence} forget={forgetRule} />
          ) : (
            <EmptyHome signOut={signOut} month={data.month} cancelled={data.imported} />
          )}
        </>
      ) : (
        <AccessUnavailable retryHref="/home" signOut={signOut} />
      )}
    </SessionGuard>
  )
}
