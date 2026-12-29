-- ledger-undo-review: 가져오기 취소 직전 재확인(2026-12-21 오너 결정 B안, 7단계 후속).
--   · 미리보기가 DB가 계산한 비교값(comparison)을 함께 돌려준다. 사용자가 확인한 generation과 비교값을 취소 요청에 그대로 보낸다.
--   · 확정은 원장 잠금(세대 확인) 안에서 대상·권한을 확인하고 최신 영향을 계산해 비교한 뒤에만 배치를 비활성화한다.
--     영향이 달라졌으면 아무것도 쓰지 않고 needs_review와 최신 미리보기 전체(새 비교값 포함)를 돌려준다. 자동 재시도는 없다.
--   · 대상이 이미 전부 취소됐으면(비활성화할 배치가 없으면) 비교값과 상관없이 already_cancelled다. 작업의 일부 파일만 먼저
--     취소돼 대상 배치가 줄었으면 비교값이 달라 needs_review다. 남은 파일을 임의로 취소하지 않는다.
--   · 비교값을 받지 않는 이전 공개·비공개 취소 함수는 지운다. 비교값이 없거나 형식이 틀리면 MF001이다.
--   · 이력 뷰(import_history)는 바꾸지 않는다. 파일의 alias는 금융수단의 현재 별칭이라 이름을 바꾸면 과거 이력의 표시 이름도
--     바뀐다. 저장 당시 건수·금액·월별 값은 그대로다(과거 별칭은 저장하지 않는다).
-- 적용한 마이그레이션(20261222000000)은 고치지 않는다. 바뀌는 함수는 여기서 다시 정의한다.

grant create on schema private to ledger_writer;

-- 1. 비교값. 취소 대상의 종류와 ID, 비활성화할 배치 ID 집합, 사라질 거래의 ID와 표시값, 남지만 바뀔 거래의 ID와 전후 값으로
-- 만든다. 원장 전체 합계(totals)와 작업 상태(jobStatus)는 넣지 않는다. 무관한 파일 추가·메모 수정으로는 바뀌지 않는다.
-- 배열은 정렬해서 넣어 결과 순서만 달라져도 값이 같다. generation은 저장 비교값(A7)과 같이 넣는다.
create function private.cancel_comparison(p_batch_id uuid, p_job_id uuid, p_effect jsonb) returns text
language sql immutable
set search_path = ''
begin atomic
  select encode(sha256(convert_to(jsonb_build_object(
    'generation', p_effect -> 'generation',
    'target', case when p_batch_id is not null then jsonb_build_array('batch', p_batch_id)
      else jsonb_build_array('job', p_job_id) end,
    'batchIds', (
      select coalesce(jsonb_agg(x order by x), '[]') from jsonb_array_elements_text(p_effect -> 'batchIds') x
    ),
    'removed', (
      select coalesce(jsonb_agg(x order by x ->> 'entryId', x::text), '[]') from jsonb_array_elements(p_effect -> 'removed') x
    ),
    'changed', (
      select coalesce(jsonb_agg(x order by x ->> 'entryId', x::text), '[]') from jsonb_array_elements(p_effect -> 'changed') x
    )
  )::text, 'UTF8')), 'hex');
end;
revoke all on function private.cancel_comparison(uuid, uuid, jsonb) from public, anon;
grant execute on function private.cancel_comparison(uuid, uuid, jsonb) to authenticated, ledger_writer;

-- 2. 취소 효과와 비교값. 미리보기(호출자 권한)와 확정(ledger_writer, 잠금 안)이 같이 쓴다. 쓰기도 잠금도 하지 않는다.
-- plpgsql로 효과를 한 번만 계산한다(SQL 하위 질의로 쓰면 펼쳐져 cancel_effect가 두 번 실행된다).
create function private.cancel_review(p_batch_id uuid, p_job_id uuid) returns jsonb
language plpgsql stable
set search_path = ''
as $$
declare
  v_effect jsonb := private.cancel_effect(p_batch_id, p_job_id);
begin
  return v_effect || jsonb_build_object('comparison', private.cancel_comparison(p_batch_id, p_job_id, v_effect));
end $$;
revoke all on function private.cancel_review(uuid, uuid) from public, anon;
grant execute on function private.cancel_review(uuid, uuid) to authenticated, ledger_writer;

-- 3. 취소 미리보기. 결과에 comparison이 더해진다. 나머지는 20261222000000과 같다.
create or replace function public.preview_cancel(p_batch_id uuid, p_job_id uuid) returns jsonb
language sql stable
set search_path = ''
as $$
  select private.cancel_review(p_batch_id, p_job_id)
$$;

-- 4. 비교값 없이 실행할 수 있던 취소 경로를 지운다.
drop function public.cancel_batch(integer, uuid);
drop function public.cancel_import_job(integer, uuid);
drop function private.cancel_batch(integer, uuid);
drop function private.cancel_import_job(integer, uuid);
drop function private.cancel_targets(integer, uuid, uuid);

-- 5. 취소 확정. 잠금(MF006·MF001·MF003) → 대상과 권한(MF001·MF004·MF005) → 비교값 형식(MF001) → 이미 취소됨 → 비교 → 반영.
-- 결과는 최신 미리보기와 같은 값에 status(cancelled, already_cancelled, needs_review)를 더한 것이다.
create function private.cancel_targets(p_generation integer, p_batch_id uuid, p_job_id uuid, p_comparison text) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  v_owner uuid := private.lock_ledger(p_generation);
  v_review jsonb := private.cancel_review(p_batch_id, p_job_id);
begin
  if p_comparison is null or p_comparison !~ '^[0-9a-f]{64}$' then
    raise exception '입력이 잘못됐습니다.' using errcode = 'MF001';
  end if;
  -- 대상이 이미 전부 취소됐으면 재전송이다. 바꿀 것이 없다.
  if jsonb_array_length(v_review -> 'batchIds') = 0 then
    return v_review || jsonb_build_object('status', 'already_cancelled');
  end if;
  -- 사용자가 본 영향과 다르면 아무것도 쓰지 않고 최신 미리보기를 돌려준다.
  if v_review ->> 'comparison' <> p_comparison then
    return v_review || jsonb_build_object('status', 'needs_review');
  end if;
  update public.batches b set active = false
  where b.owner_id = v_owner and b.active
    and b.id in (select x::uuid from jsonb_array_elements_text(v_review -> 'batchIds') x);
  return v_review || jsonb_build_object('status', 'cancelled');
end $$;
revoke all on function private.cancel_targets(integer, uuid, uuid, text) from public, anon, authenticated;
grant execute on function private.cancel_targets(integer, uuid, uuid, text) to ledger_writer;

create function private.cancel_batch(p_generation integer, p_batch_id uuid, p_comparison text) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
begin
  return private.cancel_targets(p_generation, p_batch_id, null, p_comparison);
end $$;
revoke all on function private.cancel_batch(integer, uuid, text) from public, anon;
grant execute on function private.cancel_batch(integer, uuid, text) to authenticated;
alter function private.cancel_batch(integer, uuid, text) owner to ledger_writer;

create function private.cancel_import_job(p_generation integer, p_job_id uuid, p_comparison text) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
begin
  return private.cancel_targets(p_generation, null, p_job_id, p_comparison);
end $$;
revoke all on function private.cancel_import_job(integer, uuid, text) from public, anon;
grant execute on function private.cancel_import_job(integer, uuid, text) to authenticated;
alter function private.cancel_import_job(integer, uuid, text) owner to ledger_writer;

-- 공개 래퍼. 보안 경계가 아니며 비공개 함수를 부르기만 한다.
create function public.cancel_batch(p_generation integer, p_batch_id uuid, p_comparison text) returns jsonb
language sql
set search_path = ''
as $$
  select private.cancel_batch(p_generation, p_batch_id, p_comparison)
$$;
revoke all on function public.cancel_batch(integer, uuid, text) from public, anon;
grant execute on function public.cancel_batch(integer, uuid, text) to authenticated;

create function public.cancel_import_job(p_generation integer, p_job_id uuid, p_comparison text) returns jsonb
language sql
set search_path = ''
as $$
  select private.cancel_import_job(p_generation, p_job_id, p_comparison)
$$;
revoke all on function public.cancel_import_job(integer, uuid, text) from public, anon;
grant execute on function public.cancel_import_job(integer, uuid, text) to authenticated;

revoke create on schema private from ledger_writer;
