-- db-security: 오너 결정 A12의 권한 구조를 최소 스키마로 만든다.
-- 로그인 역할은 원장 표에 직접 쓰지 못한다. 보호된 쓰기는 RLS를 우회하지 않는 ledger_writer가 소유한
-- private의 security definer 함수가 맡고, 그 함수 안에서도 강제 RLS가 적용된다.

-- 1. 기본 권한 회수: 앞으로 만들 표·함수가 기본으로 열리지 않게 한다.
-- 함수는 만들면 PUBLIC이 실행할 수 있는 것이 PostgreSQL의 기본값이다. 스키마를 지정하지 않아야 이 기본값이 회수된다.
alter default privileges revoke execute on functions from public;
-- Supabase가 public 스키마에 걸어 둔 API 역할의 기본 권한도 회수한다. 필요한 권한은 객체마다 따로 준다.
alter default privileges in schema public revoke all on tables from anon, authenticated;
alter default privileges in schema public revoke all on sequences from anon, authenticated;
alter default privileges in schema public revoke all on functions from anon, authenticated;

-- 2. 비공개 스키마와 보호된 쓰기 함수의 소유자 역할
create schema private;
revoke all on schema private from public;

do $$
begin
  if not exists (select from pg_catalog.pg_roles where rolname = 'ledger_writer') then
    create role ledger_writer nologin nobypassrls noinherit;
  end if;
  -- 역할은 DB를 재설정해도 남을 수 있다. 남은 역할의 속성이 다르면 고치지 않고 멈춘다.
  if exists (
    select from pg_catalog.pg_roles
    where rolname = 'ledger_writer'
      and (rolcanlogin or rolbypassrls or rolsuper or rolinherit or rolcreaterole or rolcreatedb or rolreplication)
  ) then
    raise exception 'ledger_writer 역할의 속성이 다릅니다. 역할을 지우고 마이그레이션을 다시 적용하세요.';
  end if;
end $$;

-- 마이그레이션을 실행하는 역할이 함수의 소유자를 ledger_writer로 바꾸고 이후 단계에서 그 함수를 다시 정의할 수 있게 한다.
-- ledger_writer가 얻는 권한은 없다.
grant ledger_writer to current_user with inherit true, set true;
-- 소유자를 바꾸려면 새 소유자에게 스키마의 CREATE 권한이 있어야 한다. 이 파일 끝에서 회수한다.
grant create on schema private to ledger_writer;

grant usage on schema private to authenticated, ledger_writer;
grant usage on schema public to ledger_writer;

-- 신원은 검증된 JWT에서만 온다(auth.uid()).
-- Supabase의 제약: auth 스키마는 플랫폼 소유라 마이그레이션 역할이 ledger_writer에게 USAGE를 줄 수 없다
-- (grant는 경고만 내고, 함수 안에서 auth.uid()를 쓰면 "permission denied for schema auth"로 실패한다).
-- 그래서 본문을 만들 때 해석해 저장하는 SQL 표준 함수(begin atomic)로 감싼다. 실행할 때는 스키마 이름을
-- 다시 찾지 않으므로 auth의 USAGE가 필요 없다. RLS 정책의 auth.uid()도 같은 이유로 ledger_writer에게 동작한다.
create function private.jwt_owner_id() returns uuid
language sql stable
set search_path = ''
begin atomic
  select auth.uid();
end;
revoke all on function private.jwt_owner_id() from public, anon, authenticated;
grant execute on function private.jwt_owner_id() to ledger_writer;

-- 3. 원장. 관리자가 발급한다. 로그인만으로는 생기지 않는다(A5).
create table public.ledgers (
  owner_id uuid primary key references auth.users (id) on delete restrict,
  generation integer not null default 1 check (generation > 0),
  created_at timestamptz not null default now()
);
alter table public.ledgers enable row level security;
alter table public.ledgers force row level security;
revoke all on table public.ledgers from public, anon, authenticated;
grant select on table public.ledgers to authenticated, ledger_writer;
-- for update 잠금에 필요하다. 발급(insert)과 삭제 권한은 누구에게도 주지 않는다.
grant update (generation) on table public.ledgers to ledger_writer;

create policy ledgers_select_own on public.ledgers
  for select to authenticated, ledger_writer
  using (owner_id = (select auth.uid()));
create policy ledgers_update_own on public.ledgers
  for update to ledger_writer
  using (owner_id = (select auth.uid()))
  with check (owner_id = (select auth.uid()));

-- 4. 금융수단. 사용 기간과 전환은 instruments 단계에서 더한다.
create table public.instruments (
  owner_id uuid not null references public.ledgers (owner_id) on delete restrict,
  id uuid not null default gen_random_uuid(),
  institution text not null check (institution in ('hyundai_card', 'hana_bank')),
  alias text not null check (alias !~ '^\s*$'),
  request_id uuid not null,
  request_digest text not null,
  created_at timestamptz not null default now(),
  primary key (owner_id, id),
  unique (owner_id, request_id)
);
alter table public.instruments enable row level security;
alter table public.instruments force row level security;
revoke all on table public.instruments from public, anon, authenticated;
grant select on table public.instruments to authenticated;
-- 등록 함수가 실제로 쓰는 열만 준다.
grant select (owner_id, id, request_id, request_digest) on table public.instruments to ledger_writer;
grant insert (owner_id, institution, alias, request_id, request_digest) on table public.instruments to ledger_writer;

create policy instruments_select_own on public.instruments
  for select to authenticated, ledger_writer
  using (owner_id = (select auth.uid()));
create policy instruments_insert_own on public.instruments
  for insert to ledger_writer
  with check (owner_id = (select auth.uid()));

-- 5. 모든 보호된 쓰기의 첫 동작. 신원을 확인하고 본인 원장을 잠근 뒤 소유자 ID를 돌려준다.
-- security definer 함수 안에서 불리므로 ledger_writer로 실행된다. 실행 권한도 ledger_writer에게만 있다.
create function private.lock_ledger(p_generation integer) returns uuid
language plpgsql
set search_path = ''
as $$
declare
  v_owner_id uuid := private.jwt_owner_id();
  v_generation integer;
begin
  if v_owner_id is null then
    raise exception '로그인이 필요합니다.' using errcode = '42501';
  end if;
  select l.generation into v_generation from public.ledgers l where l.owner_id = v_owner_id for update;
  if not found then
    raise exception '발급된 원장이 없습니다.' using errcode = 'MF006';
  end if;
  if p_generation is null then
    raise exception 'generation이 필요합니다.' using errcode = 'MF001';
  end if;
  if p_generation <> v_generation then
    raise exception '원장이 초기화됐습니다. 다시 조회한 뒤 시도하세요.' using errcode = 'MF003';
  end if;
  return v_owner_id;
end $$;
revoke all on function private.lock_ledger(integer) from public, anon, authenticated;
grant execute on function private.lock_ledger(integer) to ledger_writer;

-- 6. 금융수단 등록. 소유자를 인자로 받지 않는다.
create function private.register_instrument(
  p_generation integer,
  p_request_id uuid,
  p_institution text,
  p_alias text
) returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_owner_id uuid := private.lock_ledger(p_generation);
  v_digest text;
  v_id uuid;
  v_stored_digest text;
begin
  if p_request_id is null
    or p_institution is null or p_institution not in ('hyundai_card', 'hana_bank')
    or p_alias is null or p_alias ~ '^\s*$'
  then
    raise exception '입력이 잘못됐습니다.' using errcode = 'MF001';
  end if;
  v_digest := encode(sha256(convert_to(jsonb_build_array(p_institution, p_alias)::text, 'UTF8')), 'hex');

  select i.id, i.request_digest into v_id, v_stored_digest
  from public.instruments i
  where i.owner_id = v_owner_id and i.request_id = p_request_id;
  if found then
    if v_stored_digest <> v_digest then
      raise exception '같은 요청 ID를 다른 내용으로 다시 보냈습니다.' using errcode = 'MF002';
    end if;
    return v_id;
  end if;

  insert into public.instruments (owner_id, institution, alias, request_id, request_digest)
  values (v_owner_id, p_institution, p_alias, p_request_id, v_digest)
  returning id into v_id;
  return v_id;
end $$;
revoke all on function private.register_instrument(integer, uuid, text, text) from public, anon;
grant execute on function private.register_instrument(integer, uuid, text, text) to authenticated;
-- 소유자는 슈퍼유저도 BYPASSRLS도 아닌 ledger_writer다. 함수 안의 모든 문장에 강제 RLS가 적용된다.
alter function private.register_instrument(integer, uuid, text, text) owner to ledger_writer;

-- 공개 래퍼. 보안 경계가 아니며 비공개 함수를 부르기만 한다.
create function public.register_instrument(
  p_generation integer,
  p_request_id uuid,
  p_institution text,
  p_alias text
) returns uuid
language sql
set search_path = ''
as $$
  select private.register_instrument(p_generation, p_request_id, p_institution, p_alias)
$$;
revoke all on function public.register_instrument(integer, uuid, text, text) from public, anon;
grant execute on function public.register_instrument(integer, uuid, text, text) to authenticated;

revoke create on schema private from ledger_writer;
