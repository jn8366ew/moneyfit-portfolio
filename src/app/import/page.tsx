import { reportAsNull } from '../../server/alert/report'
import { loadImportSetup } from '../../server/import-setup'
import { signOut } from '../actions'
import { loadGate } from '../gate'
import { AccessUnavailable } from '../home/home-view'
import { compareWithLedger, findSavedImport, registerInstitution, saveToLedger } from '../import-actions'
import { SessionGuard } from '../session-guard'
import { ImportPreview } from './import-preview'

// 직접 접근해도 서버에서 로그인과 원장 발급을 확인한 뒤에만 미리보기를 제공한다.
// 비로그인은 랜딩, 승인 대기는 홈(대기 화면), 조회 장애는 다시 시도 화면이다.
// 열린 뒤 다른 탭에서 로그아웃·계정 전환이 일어나면 SessionGuard가 미리보기(브라우저 메모리)를 버리고 다시 확인한다.
export default async function ImportPage() {
  const gate = await loadGate('import')
  if (gate.view !== 'approved') return <AccessUnavailable retryHref="/import" signOut={signOut} />
  // 수단 조회가 실패하면 ‘등록한 수단 없음’으로 보이지 않게 화면을 열지 않는다.
  const setup = await loadImportSetup(gate.ledger).catch(reportAsNull('가져오기 화면 조회'))
  if (!setup) return <AccessUnavailable retryHref="/import" signOut={signOut} />
  return (
    <SessionGuard marker={gate.marker} generation={gate.ledger.generation}>
      <ImportPreview
        signOut={signOut}
        {...setup}
        register={registerInstitution}
        compare={compareWithLedger}
        save={saveToLedger}
        findSaved={findSavedImport}
      />
    </SessionGuard>
  )
}
