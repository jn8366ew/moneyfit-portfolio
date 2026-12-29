-- ledger-reset: 데이터 초기화(PRD 7장 Q20·F8, 구현 순서 10-A).
--   · entries(거래 내역 초기화)는 취소분을 포함한 근거·거래·파일·작업 이력을 지운다. 등록 수단, 사용 기간, 거래처 기억,
--     사용자 세부 항목은 남긴다. all(전체 초기화)은 이 설정도 지운다. 둘 다 원장, 기본 카테고리, 로그인 계정은 남긴다.
--   · 확정은 원장 잠금(세대 확인) 안에서 대상을 다시 계산해 사용자가 본 비교값과 같을 때만 지운다. 다르면 아무것도 쓰지 않고
--     needs_review와 두 범위의 최신 미리보기를 돌려준다. 삭제, 세대 증가와 완료 기록은 한 트랜잭션이다.
--   · 거래의 모든 수정이 원장 잠금을 거치게 한다. 테이블 API의 메모 수정도 초기화와 순서대로 실행된다.
--   · 세대가 오르므로 같은 요청의 재전송과 초기화 전 화면의 쓰기는 MF003이다.
-- 적용한 마이그레이션은 고치지 않는다.

grant create on schema private to ledger_writer;

-- 0. 마지막으로 끝난 초기화의 요청 ID와 범위. 응답을 잃은 화면이 자신의 요청이 끝났는지 확인하는 유일한 근거다.
-- 요청 ID는 브라우저가 만든 무작위 값이다. 조회는 기존 본인 행 정책을 따르고 쓰기는 초기화 함수만 한다.
alter table public.ledgers
  add column reset_request_id uuid,
  add column reset_scope text check (reset_scope in ('entries', 'all')),
  add constraint ledgers_reset_pair check ((reset_request_id is null) = (reset_scope is null));
grant update (reset_request_id, reset_scope) on table public.ledgers to ledger_writer;

-- 거래 수정과 원장 잠금(private.lock_ledger)의 순서를 정한다. 수정이 먼저면 초기화가 그 커밋을 기다렸다가 최신 내용을 비교하고,
-- 초기화가 먼저면 수정이 기다렸다가 0건이 된다. 행을 잠그기 전에 원장을 잡도록 문장 단위로 실행한다(행 단위면 교착될 수 있다).
create function private.share_ledger_lock() returns trigger
language plpgsql security definer
set search_path = ''
as $$
begin
  perform from public.ledgers l where l.owner_id = private.jwt_owner_id() for share;
  return null;
end $$;
revoke all on function private.share_ledger_lock() from public, anon, authenticated;
alter function private.share_ledger_lock() owner to ledger_writer;
create trigger entries_share_ledger_lock before update on public.entries
  for each statement execute function private.share_ledger_lock();

-- 1. 삭제 권한은 초기화 함수를 실행하는 ledger_writer에만 준다. 로그인 역할에는 주지 않는다. 본인 행만 지울 수 있다.
-- 표 단위 delete는 열을 고를 수 없다. 카테고리는 정책으로 기본 항목을 뺀다.
-- 비교값을 만드는 열의 조회도 함께 준다.
grant select (note, is_fixed, hold_reason) on table public.entries to ledger_writer;
grant select (is_default, name) on table public.categories to ledger_writer;
grant select (alias) on table public.instruments to ledger_writer;
grant delete on table public.evidence, public.entries, public.batches, public.import_jobs, public.instruments, public.categories
  to ledger_writer;
create policy evidence_delete_own on public.evidence
  for delete to ledger_writer using (owner_id = (select auth.uid()));
create policy entries_delete_own on public.entries
  for delete to ledger_writer using (owner_id = (select auth.uid()));
create policy batches_delete_own on public.batches
  for delete to ledger_writer using (owner_id = (select auth.uid()));
create policy import_jobs_delete_own on public.import_jobs
  for delete to ledger_writer using (owner_id = (select auth.uid()));
create policy instruments_delete_own on public.instruments
  for delete to ledger_writer using (owner_id = (select auth.uid()));
create policy categories_delete_own on public.categories
  for delete to ledger_writer using (owner_id = (select auth.uid()) and not is_default);

-- 2. 초기화 대상과 비교값. 미리보기(호출자 권한)와 확정(ledger_writer, 잠금 안)이 같이 쓴다. 쓰기도 잠금도 하지 않는다.
-- classified는 사용자가 유형이나 카테고리를 직접 정하거나 해제한 거래, notes는 메모가 있는 거래다. 거래를 지우면 함께 사라진다.
-- 비교값은 사용자, 범위, 세대와 지울 행의 ID·바뀔 수 있는 내용으로 만든다. 건수와 ID가 같아도 내용이 다르면 다르다.
-- 해시만 내보내므로 메모·거래처·이름의 원문은 나가지 않는다. 남는 설정은 넣지 않는다.
create function private.reset_review(p_scope text) returns jsonb
language plpgsql stable
set search_path = ''
as $$
declare
  v_owner uuid := private.jwt_owner_id();
  v_generation integer;
  v_all boolean := p_scope = 'all';
  v_records jsonb;
  v_settings jsonb;
  v_targets jsonb;
  v_defaults bigint;
begin
  if v_owner is null then
    raise exception '로그인이 필요합니다.' using errcode = '42501';
  end if;
  select l.generation into v_generation from public.ledgers l where l.owner_id = v_owner;
  if not found then
    raise exception '발급된 원장이 없습니다.' using errcode = 'MF006';
  end if;
  if p_scope is null or p_scope not in ('entries', 'all') then
    raise exception '입력이 잘못됐습니다.' using errcode = 'MF001';
  end if;

  select jsonb_build_object('entries', count(*), 'classified', count(*) filter (where x.classified), 'notes', count(*) filter (where x.noted)),
    jsonb_build_object('entries', coalesce(jsonb_agg(x.content order by x.id), '[]'))
  into v_records, v_targets
  from (
    select e.id, e.note is not null as noted,
      e.kind_override is not null or e.kind_cleared or e.category_cleared or coalesce(e.category_source = 'user', false) as classified,
      jsonb_build_array(e.id, e.kind_override, e.auto_kind, e.kind_cleared, e.category_id, e.category_source, e.category_cleared,
        e.note, e.is_fixed, e.hold_state, e.hold_reason) as content
    from public.entries e where e.owner_id = v_owner
  ) x;
  select v_records || jsonb_build_object('files', count(*)),
    v_targets || jsonb_build_object('files', coalesce(jsonb_agg(jsonb_build_array(b.id, b.active) order by b.id), '[]'))
  into v_records, v_targets
  from public.batches b where b.owner_id = v_owner;
  select v_records || jsonb_build_object('jobs', count(*)),
    v_targets || jsonb_build_object('jobs', coalesce(jsonb_agg(j.id order by j.id), '[]'))
  into v_records, v_targets
  from public.import_jobs j where j.owner_id = v_owner;
  -- 근거와 작업은 저장한 뒤 바꾸는 권한이 아무에게도 없다. 근거의 ID는 파일과 행 번호라 건수만 더한다.
  select v_records || jsonb_build_object('evidence', count(*)), v_targets || jsonb_build_object('evidence', count(*))
  into v_records, v_targets
  from public.evidence v where v.owner_id = v_owner;

  v_settings := jsonb_build_object(
    'instruments', (select count(*) from public.instruments i where i.owner_id = v_owner),
    'periods', (select count(*) from public.instrument_periods p where p.owner_id = v_owner),
    'categories', (select count(*) from public.categories c where c.owner_id = v_owner and not c.is_default),
    'categoryRules', (select count(*) from public.merchant_rules r where r.owner_id = v_owner and r.kind is null),
    'kindRules', (select count(*) from public.merchant_rules r where r.owner_id = v_owner and r.kind is not null)
  );
  if v_all then
    v_targets := v_targets || jsonb_build_object(
      'instruments', (select coalesce(jsonb_agg(jsonb_build_array(i.id, i.alias) order by i.id), '[]') from public.instruments i where i.owner_id = v_owner),
      'periods', (
        select coalesce(jsonb_agg(jsonb_build_array(p.instrument_id, p.starts_on, p.ends_on) order by p.instrument_id, p.starts_on), '[]')
        from public.instrument_periods p where p.owner_id = v_owner
      ),
      'categories', (
        select coalesce(jsonb_agg(jsonb_build_array(c.id, c.parent_id, c.code, c.name) order by c.id), '[]') from public.categories c where c.owner_id = v_owner and not c.is_default
      ),
      'rules', (
        select coalesce(jsonb_agg(jsonb_build_array(r.id, r.merchant, r.instrument_id, r.category_id, r.kind) order by r.id), '[]')
        from public.merchant_rules r where r.owner_id = v_owner
      )
    );
  end if;
  select count(*) into v_defaults from public.categories c where c.owner_id = v_owner and c.is_default;

  return jsonb_build_object(
    'scope', p_scope,
    'generation', v_generation,
    'deleted', case when v_all then v_records || v_settings else v_records end,
    'kept', jsonb_build_object('defaultCategories', v_defaults) || case when v_all then '{}' else v_settings end,
    'comparison', encode(sha256(convert_to(jsonb_build_object(
      'owner', v_owner, 'scope', p_scope, 'generation', v_generation, 'targets', v_targets)::text, 'UTF8')), 'hex')
  );
end $$;
revoke all on function private.reset_review(text) from public, anon;
grant execute on function private.reset_review(text) to authenticated, ledger_writer;

-- 두 범위를 한 문장에서 계산한다. 같은 시점의 자료라 두 카드의 건수가 서로 어긋나지 않는다.
create function private.reset_previews() returns jsonb
language sql stable
set search_path = ''
as $$
  select jsonb_build_object('entries', private.reset_review('entries'), 'all', private.reset_review('all'))
$$;
revoke all on function private.reset_previews() from public, anon;
grant execute on function private.reset_previews() to authenticated, ledger_writer;

create function public.preview_reset() returns jsonb
language sql stable
set search_path = ''
as $$
  select private.reset_previews()
$$;
revoke all on function public.preview_reset() from public, anon;
grant execute on function public.preview_reset() to authenticated;

-- 3. 초기화 확정. 잠금(MF006·MF001·MF003) → 범위·확인 문구·비교값·요청 ID(MF001) → 비교 → 삭제 → 세대 증가와 완료 기록.
-- 잠금을 기다리는 동안 커밋된 변경까지 보도록 비교는 잠근 다음의 문장에서 계산한다.
-- 소유자는 받지 않는다. 외래 키가 모두 restrict라 참조하는 쪽부터 지운다. 도중에 실패하면 전부 되돌아간다.
create function private.reset_ledger(p_generation integer, p_scope text, p_confirmation text, p_comparison text, p_request_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_owner uuid := private.lock_ledger(p_generation);
  v_review jsonb;
begin
  v_review := private.reset_review(p_scope);
  if p_request_id is null or p_confirmation is distinct from '초기화' or p_comparison is null or p_comparison !~ '^[0-9a-f]{64}$' then
    raise exception '입력이 잘못됐습니다.' using errcode = 'MF001';
  end if;
  if v_review ->> 'comparison' <> p_comparison then
    return jsonb_build_object('status', 'needs_review', 'previews', private.reset_previews());
  end if;

  delete from public.evidence v where v.owner_id = v_owner;
  delete from public.entries e where e.owner_id = v_owner;
  delete from public.batches b where b.owner_id = v_owner;
  delete from public.import_jobs j where j.owner_id = v_owner;
  if p_scope = 'all' then
    delete from public.merchant_rules r where r.owner_id = v_owner;
    delete from public.instrument_periods p where p.owner_id = v_owner;
    delete from public.instruments i where i.owner_id = v_owner;
    delete from public.categories c where c.owner_id = v_owner and not c.is_default;
  end if;
  update public.ledgers l set generation = l.generation + 1, reset_request_id = p_request_id, reset_scope = p_scope
  where l.owner_id = v_owner;
  return v_review || jsonb_build_object('status', 'reset', 'generation', p_generation + 1);
end $$;
revoke all on function private.reset_ledger(integer, text, text, text, uuid) from public, anon;
grant execute on function private.reset_ledger(integer, text, text, text, uuid) to authenticated;
alter function private.reset_ledger(integer, text, text, text, uuid) owner to ledger_writer;

-- 공개 래퍼. 보안 경계가 아니며 비공개 함수를 부르기만 한다.
create function public.reset_ledger(p_generation integer, p_scope text, p_confirmation text, p_comparison text, p_request_id uuid)
returns jsonb
language sql
set search_path = ''
as $$
  select private.reset_ledger(p_generation, p_scope, p_confirmation, p_comparison, p_request_id)
$$;
revoke all on function public.reset_ledger(integer, text, text, text, uuid) from public, anon;
grant execute on function public.reset_ledger(integer, text, text, text, uuid) to authenticated;

revoke create on schema private from ledger_writer;
