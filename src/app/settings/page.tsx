import { reportAsNull } from '../../server/alert/report'
import { previewResets } from '../../server/db/reset'
import { signOut } from '../actions'
import { loadGate } from '../gate'
import { AccessUnavailable } from '../home/home-view'
import { ResetToast } from '../home/reset-toast'
import { closeOtherTabs, confirmReset, loadResetPreviews, resetData } from '../reset-actions'
import { SessionGuard } from '../session-guard'
import { SettingsView } from './settings-view'

// 직접 접근해도 서버에서 로그인과 원장 발급을 확인한 뒤 본인 자료의 건수만 보여 준다.
export default async function SettingsPage() {
  const gate = await loadGate('settings')
  if (gate.view !== 'approved') return <AccessUnavailable retryHref="/settings" signOut={signOut} />
  // 조회가 실패하면 지울 것이 0건인 화면으로 보이지 않게 열지 않는다.
  const previews = await previewResets(gate.ledger).catch(reportAsNull('설정 화면 조회'))
  if (!previews) return <AccessUnavailable retryHref="/settings" signOut={signOut} />
  return (
    <SessionGuard marker={gate.marker} generation={gate.ledger.generation}>
      <SettingsView signOut={signOut} previews={previews} reset={resetData} load={loadResetPreviews} closeOtherTabs={closeOtherTabs} />
      {/* 응답을 잃은 뒤 새로고침해도 끝난 초기화를 알 수 있다. */}
      <ResetToast confirm={confirmReset} />
    </SessionGuard>
  )
}
