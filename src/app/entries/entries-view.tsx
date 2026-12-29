'use client'

// 전체 거래(D4-9). 모든 기간의 거래를 홈과 같은 목록으로 정리한다. 주소에는 빠른 필터만 남긴다.
import Link from 'next/link'
import { useRef, useState } from 'react'
import { DEFAULT_CONDITIONS, type EntryConditions } from '../../domain/entry-conditions'
import type { CategoryGroup, EntryFilter } from '../../domain/entry-list'
import type { EntryList } from '../../server/entry-list'
import type { EvidenceResult, ForgetRuleRequest, MatchResult, ReloadResult, SaveEntryRequest, SaveEntryResult } from '../entry-actions'
import { AppNav } from '../home/home-view'
import { RefreshAfterChange } from '../ledger-changed'
import { EntryTable } from './entry-table'

type Props = {
  signOut: () => Promise<void>
  list: EntryList
  categories: CategoryGroup[]
  filter: EntryFilter
  save: (request: SaveEntryRequest) => Promise<SaveEntryResult>
  reload: () => Promise<ReloadResult>
  loadEvidence: (entryId: string) => Promise<EvidenceResult>
  forget: (request: ForgetRuleRequest) => Promise<SaveEntryResult>
  match: (comparison: string | null) => Promise<MatchResult>
}

export function EntriesView({ signOut, list, categories, filter, save, reload, loadEvidence, forget, match }: Props) {
  const [conditions, setConditions] = useState<EntryConditions>({ ...DEFAULT_CONDITIONS, filter })
  const heading = useRef<HTMLHeadingElement>(null)

  const change = (next: EntryConditions) => {
    setConditions(next)
    if (next.filter !== conditions.filter) window.history.replaceState(null, '', next.filter === 'all' ? '/entries' : `/entries?filter=${next.filter}`)
  }

  return (
    <>
      <RefreshAfterChange />
      <AppNav signOut={signOut}>
        <Link className="lf-btn lf-btn--tertiary lf-btn--sm" href="/home">
          홈
        </Link>
        <Link className="lf-btn lf-btn--secondary lf-btn--sm" href="/import">
          파일 가져오기
        </Link>
        <Link className="lf-btn lf-btn--tertiary lf-btn--sm" href="/history">
          가져오기 이력
        </Link>
      </AppNav>
      <main className="mx-auto grid max-w-[1200px] gap-6 px-6 py-8">
        <header className="grid gap-2">
          <h1 className="display-sm m-0" tabIndex={-1} ref={heading}>
            전체 거래
          </h1>
          <p className="body-sm m-0">분류와 메모, 은행 출금의 유형은 고르면 바로 저장돼요. 여러 거래는 선택한 뒤 한 번에 바꿀 수 있어요.</p>
        </header>
        <EntryTable
          list={list}
          categories={categories}
          conditions={conditions}
          onConditions={change}
          heading={heading}
          place="entries"
          save={save}
          reload={reload}
          loadEvidence={loadEvidence}
          forget={forget}
          match={match}
        />
      </main>
    </>
  )
}
