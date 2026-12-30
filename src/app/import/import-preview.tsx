'use client'

// 파일 미리보기, 원장 대조와 저장. 선택한 CSV는 브라우저 메모리에서만 읽고 원본 파일은 보내지 않는다.
// 사용자가 ‘원장과 비교하기’를 누르면 고른 정상 파일의 정규화 행만 서버로 보내 신규·기존을 판정받는다. 원장에 쓰지 않는다.
// ‘저장’을 누르면 비교한 작업을 그대로 한 번 보낸다. 저장 중이거나 결과를 모르는 동안에는 입력을 잠근다.
// 새로고침하면 목록이 사라진다. 로그인과 원장 승인은 page.tsx와 서버 동작이 각각 확인한다.
import Link from 'next/link'
import { useMemo, useReducer, useRef, useState } from 'react'
import { MAX_JOB_ROWS } from '../../domain/import-job'
import type { ImportInstrument } from '../../server/import-setup'
import { trackImportSaved } from '../analytics'
import { AppNav } from '../home/home-view'
import type { CompareResult, FindSavedResult, ImportActionError, RegisterRequest, RegisterResult, SaveRequest, SaveResult } from '../import-actions'
import { type ImportJob, compareBlocker, importReducer, initialImportState, planFiles, plannedRows, runCompare, saveLocked } from './import-state'
import { CompareError, FileComparison, INSTITUTION_NAME, InstrumentField, JobComparison } from './ledger-view'
import { type LoadedFile, addSelectedFiles } from './load-files'
import { runSave, runSaveCheck, saveBlocker } from './save-state'
import { ReviewNotice, SaveAction, SaveNotice, SaveResultView } from './save-view'
import { StatementView } from './statement-view'

type Institution = ImportInstrument['institution']

type Props = {
  signOut: () => Promise<void>
  /** 화면을 연 시점의 원장 세대 */
  generation: number
  instruments: ImportInstrument[]
  /** 저장한 가져오기가 없으면 전체 내역 확인을 받는다. */
  firstImport: boolean
  register: (request: RegisterRequest) => Promise<RegisterResult>
  compare: (job: ImportJob) => Promise<CompareResult>
  save: (request: SaveRequest) => Promise<SaveResult>
  /** 응답을 잃은 저장이 처리됐는지 작업 ID로 확인한다. */
  findSaved: (jobId: string) => Promise<FindSavedResult>
}

const count = (value: number) => value.toLocaleString('en-US')

export function ImportPreview({ signOut, generation, instruments, firstImport, register, compare, save, findSaved }: Props) {
  const [state, dispatch] = useReducer(importReducer, { instruments, firstImport }, initialImportState)
  const [registering, setRegistering] = useState<Institution | null>(null)
  const [registerError, setRegisterError] = useState<{ institution: Institution; error: ImportActionError } | null>(null)
  const [over, setOver] = useState(false)
  const [reading, setReading] = useState(false)
  const input = useRef<HTMLInputElement>(null)
  const saveLock = useRef(false)

  const { files, comparison, excluded } = state
  const plans = useMemo(() => planFiles({ files, instruments: state.instruments, excluded }), [files, state.instruments, excluded])
  const locked = saveLocked(state)
  const ready = plans.filter((plan) => plan.state === 'ready').length
  const rowCount = plannedRows(plans)
  const blocker = compareBlocker(state, plans)
  const checking = comparison?.status === 'checking'
  const done = comparison?.status === 'done' ? comparison : null
  const repeated = plans.some((plan) => plan.state === 'blocked' && plan.reason === 'duplicate_institution')

  // 선택 칸을 비우기 전에 파일 목록을 복사한다. 읽기 실패는 파일별 결과로 남고 기존 목록·기간은 그대로다.
  const add = (list: FileList | null) =>
    addSelectedFiles(list ? [...list] : null, {
      setReading,
      append: (loaded) => dispatch({ type: 'filesAdded', files: loaded }),
      resetInput: () => {
        if (input.current) input.current.value = ''
      },
    })

  const registerFor = async (institution: Institution) => {
    setRegistering(institution)
    setRegisterError(null)
    const result = await register({ institution, generation }).catch((): RegisterResult => ({ ok: false, error: 'unavailable' }))
    setRegistering(null)
    if (result.ok) dispatch({ type: 'instrumentsLoaded', instruments: result.instruments })
    else setRegisterError({ institution, error: result.error })
  }

  const judgedFile = (fileId: string) => done?.result.files.find((judged) => done.batchFiles[judged.batchId] === fileId) ?? null
  const sourceRow = (batchId: string, rowNo: number) =>
    done?.job.batches.find((batch) => batch.batchId === batchId)?.rows.find((row) => row.rowNo === rowNo) ?? null

  /** 복구 확인에서 파일을 구분할 이름. 이름이 같은 파일이 있을 수 있어 기관을 함께 쓴다. 서버로 보내지 않는다. */
  const fileName = (batchId: string) => {
    const file = files.find((item) => item.id === done?.batchFiles[batchId])
    return file?.result.ok ? `${INSTITUTION_NAME[file.result.statement.institution]} · ${file.name}` : null
  }

  const batchInstitutions = () =>
    Object.fromEntries(
      Object.entries(done?.batchFiles ?? {}).flatMap(([batchId, fileId]) => {
        const result = files.find((file) => file.id === fileId)?.result
        return result?.ok ? [[batchId, result.statement.institution]] : []
      }),
    )

  /** 정상 파일은 처음부터 고른 상태다. 오류가 있거나 정보가 부족한 파일은 고를 수 없다. */
  const selectionOf = (fileId: string) => {
    const plan = plans.find((item) => item.fileId === fileId)
    const checked = plan?.state === 'ready' || plan?.reason === 'duplicate_institution'
    return {
      checked,
      disabled: !checked && plan?.reason !== 'not_selected',
      onChange: (selected: boolean) => dispatch({ type: 'selectionChanged', id: fileId, selected }),
    }
  }

  /** 저장 선택과 금융수단 칸, 대조 결과. 읽지 못한 파일에는 모두 없다. */
  const ledgerProps = (file: LoadedFile) => {
    if (!file.result.ok) return {}
    const { statement } = file.result
    const { institution } = statement
    const judged = judgedFile(file.id)
    return {
      selection: selectionOf(file.id),
      instrument: (
        <InstrumentField
          institution={institution}
          instruments={state.instruments}
          busy={registering !== null}
          error={registerError?.institution === institution ? registerError.error : null}
          onRegister={() => void registerFor(institution)}
        />
      ),
      outcomes: judged && judged.error === null ? new Map(judged.rows.map((row) => [row.rowNo, row.outcome])) : undefined,
      comparison: judged ? <FileComparison file={judged} rows={statement.rows} bank={institution === 'hana_bank'} /> : null,
    }
  }

  const nav = (
    <AppNav signOut={signOut}>
      <Link className="lf-btn lf-btn--tertiary lf-btn--sm" href="/history">
        가져오기 이력
      </Link>
      <Link className="lf-btn lf-btn--tertiary lf-btn--sm" href="/home">
        홈
      </Link>
    </AppNav>
  )
  const restart = () => dispatch({ type: 'restarted' })

  if (done && state.save?.status === 'saved') {
    return (
      <>
        {nav}
        <main className="mx-auto grid max-w-[1200px] gap-6 px-6 py-8">
          <h1 className="display-xs m-0">저장 결과</h1>
          <SaveResultView saved={state.save.saved} comparison={done.result} institutions={batchInstitutions()} onRestart={restart} />
        </main>
      </>
    )
  }

  return (
    <>
      {nav}
      <main className="mx-auto grid max-w-[1200px] gap-6 px-6 py-8">
        <header className="grid gap-2">
          <h1 className="display-xs m-0">파일 미리보기</h1>
          <p className="body-md m-0" style={{ color: 'var(--body)' }}>
            현대카드 국내 이용내역과 하나은행 거래내역 CSV를 읽어 하단 합계를 검산하고, 이미 가져온 거래와 새 거래를 구분해요.
            비교 결과를 확인한 뒤 저장을 누르면 원장에 반영해요.
          </p>
        </header>

        <div
          className={`lf-drop ${over ? 'is-over' : ''}`}
          onDragOver={(e) => {
            e.preventDefault()
            setOver(true)
          }}
          onDragLeave={() => setOver(false)}
          onDrop={(e) => {
            e.preventDefault()
            setOver(false)
            void add(e.dataTransfer.files)
          }}
        >
          <span className="lf-drop__icon" aria-hidden="true">
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
              <path d="M12 16V4m0 0-5 5m5-5 5 5M4 20h16" />
            </svg>
          </span>
          <p className="lf-drop__title">CSV 파일을 끌어다 놓거나 선택해 주세요</p>
          <p className="lf-drop__note">
            원본 파일은 서버로 보내지 않아요. 이 브라우저에서 읽고, 비교할 때 필요한 거래 정보만 보내요. 새로고침하면 목록이
            사라져요.
            <br />
            지원 양식: 현대카드 국내 이용내역 CSV · 하나은행 거래내역 CSV
          </p>
          <label className="lf-btn lf-btn--tertiary lf-btn--sm" aria-disabled={reading || locked}>
            {reading ? '읽는 중…' : '파일 선택'}
            <input
              ref={input}
              className="lf-sr"
              type="file"
              accept=".csv,text/csv"
              multiple
              disabled={reading || locked}
              onChange={(e) => void add(e.target.files)}
            />
          </label>
        </div>

        {repeated ? (
          <div className="lf-notice lf-notice--warning" role="status">
            <span className="lf-notice__icon" aria-hidden="true">
              !
            </span>
            <p className="lf-notice__title">같은 기관의 파일이 여러 개예요</p>
            <p className="lf-notice__body">
              한 번에 기관마다 파일 하나만 비교할 수 있어요. 하나만 저장할 파일로 고르고 나머지는 선택을 풀어 주세요. 나머지는 따로 가져올 수
              있어요.
            </p>
          </div>
        ) : null}

        <fieldset aria-label="읽은 파일" className="m-0 grid min-w-0 gap-4 border-0 p-0" disabled={locked}>
          {files.map((f) => (
            <StatementView
              key={f.id}
              id={f.id}
              fileName={f.name}
              result={f.result}
              period={f.period}
              onPeriodChange={(period) => dispatch({ type: 'periodChanged', id: f.id, period })}
              onRemove={() => dispatch({ type: 'fileRemoved', id: f.id })}
              {...ledgerProps(f)}
            />
          ))}
        </fieldset>

        {files.length > 0 ? (
          <section className="lf-panel" aria-label="원장과 비교">
            {state.firstImport ? (
              <label className="lf-check">
                <input
                  type="checkbox"
                  checked={state.fullRange}
                  disabled={locked}
                  onChange={(e) => dispatch({ type: 'fullRangeChanged', confirmed: e.target.checked })}
                />
                선택한 카드·계좌의 조회 기간 전체 내역을 준비했어요
              </label>
            ) : null}
            <p className="lf-muted body-sm m-0">검색하거나 일부 행을 지운 파일은 사용할 수 없어요. 조회 기간은 겹쳐도 돼요.</p>
            {blocker === 'too_large' ? (
              <p className="lf-inline lf-inline--error" role="alert">
                <span className="lf-inline__icon" aria-hidden="true">
                  !
                </span>
                <span>
                  한 번에 {count(MAX_JOB_ROWS)}건까지 비교할 수 있어요. 지금은 {count(rowCount)}건이에요. 파일을 하나씩 가져오거나 금융사에서
                  조회 기간을 나눠 다시 내려받아 주세요.
                </span>
              </p>
            ) : null}
            <div className="flex items-center justify-between gap-4">
              <span className="body-sm" role="status">
                {checking
                  ? '원장과 비교하고 있어요…'
                  : blocker === 'no_file'
                    ? '비교할 수 있는 파일이 없어요. 파일마다 금융수단과 조회 기간, 오류를 확인해 주세요.'
                    : blocker === 'confirm_full_range'
                      ? '전체 내역인지 확인하면 비교할 수 있어요.'
                      : `비교할 파일 ${ready}개 · 거래 ${count(rowCount)}건`}
              </span>
              <button
                className={`lf-btn ${done ? 'lf-btn--secondary' : 'lf-btn--primary'}`}
                type="button"
                // 등록이 끝나면 연결이 바뀌어 비교를 버린다. 그 전에 누르지 못하게 한다.
                disabled={checking || locked || registering !== null || blocker !== null}
                onClick={() => void runCompare(state, { compare, dispatch, newId: () => crypto.randomUUID() })}
              >
                {checking ? '비교하는 중…' : comparison ? '다시 비교하기' : '원장과 비교하기'}
              </button>
            </div>
          </section>
        ) : null}

        {comparison?.status === 'failed' ? <CompareError error={comparison.error} /> : null}
        {done ? (
          <>
            {state.save?.status === 'unreadable' ? null : (
              <JobComparison
                result={done.result}
                excluded={files.length - done.job.batches.length}
                rows={sourceRow}
                fileName={fileName}
                unsaved={!locked}
                confirm={{
                  checked: state.restoreConfirmed,
                  disabled: locked,
                  onChange: (confirmed) => dispatch({ type: 'restoreConfirmed', confirmed }),
                }}
              />
            )}
            {state.review ? <ReviewNotice review={state.review} rows={sourceRow} /> : null}
            {state.save ? <SaveNotice save={state.save} onCheck={() => void runSaveCheck(state, { find: findSaved, dispatch, lock: saveLock, onSaved: trackImportSaved })} /> : null}
            {state.save?.status === 'unreadable' ? (
              <button className="lf-btn lf-btn--tertiary justify-self-start" type="button" onClick={restart}>
                다른 파일 가져오기
              </button>
            ) : (
              <section className="lf-panel" aria-label="원장에 저장">
                <SaveAction
                  files={done.job.batches.length}
                  blocker={saveBlocker(state)}
                  save={state.save}
                  onSave={() => void runSave(state, { save, dispatch, lock: saveLock, onSaved: trackImportSaved })}
                />
              </section>
            )}
          </>
        ) : null}

        <p className="lf-muted body-sm m-0">원본 파일은 서버로 보내지 않아요 · 저장을 누르기 전에는 원장이 바뀌지 않아요</p>
      </main>
    </>
  )
}
