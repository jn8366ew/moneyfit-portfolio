-- instruments: 금융수단 별칭 변경, 사용 안 함 기간, 사용 전환, 날짜 기준 상태 조회.
-- 같은 기관에 여러 수단을 등록할 수 있고 별칭이 같아도 별개 수단이다(Q13). 자동으로 합치지 않는다.

-- 같은 수단의 기간 겹침을 배제 제약으로 막는다. uuid 등호를 GiST에서 쓰려면 btree_gist가 필요하다.
create extension if not exists btree_gist with schema extensions;

grant create on schema private to ledger_writer;

-- 1. 사용 안 함 기간. 시작일 포함, 종료일 제외. 종료일이 null이면 계속 사용 안 함이다.
-- 행이 없는 날짜는 사용 중이다. 새로 등록한 수단은 행이 없다.
create table public.instrument_periods (
  owner_id uuid not null,
  instrument_id uuid not null,
  starts_on date not null,
  ends_on date check (ends_on > starts_on),
  primary key (owner_id, instrument_id, starts_on),
  foreign key (owner_id, instrument_id) references public.instruments (owner_id, id),
  constraint instrument_periods_no_overlap exclude using gist (
    owner_id with =, instrument_id with =, daterange(starts_on, ends_on) with &&
  )
);
alter table public.instrument_periods enable row level security;
alter table public.instrument_periods force row level security;
revoke all on table public.instrument_periods from public, anon, authenticated;
grant select on table public.instrument_periods to authenticated;
grant select, insert, delete on table public.instrument_periods to ledger_writer;
grant update (ends_on) on table public.instrument_periods to ledger_writer;

create policy instrument_periods_select_own on public.instrument_periods
  for select to authenticated, ledger_writer
  using (owner_id = (select auth.uid()));
create policy instrument_periods_insert_own on public.instrument_periods
  for insert to ledger_writer
  with check (owner_id = (select auth.uid()));
create policy instrument_periods_update_own on public.instrument_periods
  for update to ledger_writer
  using (owner_id = (select auth.uid()))
  with check (owner_id = (select auth.uid()));
create policy instrument_periods_delete_own on public.instrument_periods
  for delete to ledger_writer
  using (owner_id = (select auth.uid()));

-- 별칭 변경에 필요한 열만 준다.
grant update (alias) on table public.instruments to ledger_writer;
create policy instruments_update_own on public.instruments
  for update to ledger_writer
  using (owner_id = (select auth.uid()))
  with check (owner_id = (select auth.uid()));

-- 2. 별칭 변경. 등록 요청의 지문은 바꾸지 않는다(최초 요청 재전송이 처음 ID를 돌려받는다).
create function private.rename_instrument(p_generation integer, p_id uuid, p_alias text) returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_owner_id uuid := private.lock_ledger(p_generation);
begin
  if p_id is null or p_alias is null or p_alias ~ '^\s*$' then
    raise exception '입력이 잘못됐습니다.' using errcode = 'MF001';
  end if;
  update public.instruments i set alias = p_alias
  where i.owner_id = v_owner_id and i.id = p_id;
  if not found then
    raise exception '금융수단을 찾을 수 없습니다.' using errcode = 'MF004';
  end if;
end $$;
revoke all on function private.rename_instrument(integer, uuid, text) from public, anon;
grant execute on function private.rename_instrument(integer, uuid, text) to authenticated;
alter function private.rename_instrument(integer, uuid, text) owner to ledger_writer;

create function public.rename_instrument(p_generation integer, p_id uuid, p_alias text) returns void
language sql
set search_path = ''
as $$
  select private.rename_instrument(p_generation, p_id, p_alias)
$$;
revoke all on function public.rename_instrument(integer, uuid, text) from public, anon;
grant execute on function public.rename_instrument(integer, uuid, text) to authenticated;

-- 3. 사용 전환. p_effective부터 상태를 바꾼다. 과거와 미래 날짜를 모두 받는다.
-- 그 날짜에 이미 그 상태면 무변경이다. 바꿔야 하는데 마지막 전환일보다 앞선 날짜면 MF005다.
-- 중지한 날과 같은 날짜로 다시 사용하면 빈 기간을 남기지 않고 그 중지를 취소한다.
create function private.set_instrument_usage(
  p_generation integer,
  p_id uuid,
  p_in_use boolean,
  p_effective date
) returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_owner_id uuid := private.lock_ledger(p_generation);
  v_last public.instrument_periods;
begin
  if p_id is null or p_in_use is null or p_effective is null then
    raise exception '입력이 잘못됐습니다.' using errcode = 'MF001';
  end if;
  perform from public.instruments i where i.owner_id = v_owner_id and i.id = p_id;
  if not found then
    raise exception '금융수단을 찾을 수 없습니다.' using errcode = 'MF004';
  end if;

  -- 그 날짜의 상태가 이미 요청한 상태면 무변경
  if p_in_use = not exists (
    select from public.instrument_periods p
    where p.owner_id = v_owner_id and p.instrument_id = p_id
      and p.starts_on <= p_effective and (p.ends_on is null or p.ends_on > p_effective)
  ) then
    return;
  end if;

  -- 마지막 기간. 마지막 전환일은 그 기간의 종료일, 열린 기간이면 시작일이다.
  select p.* into v_last
  from public.instrument_periods p
  where p.owner_id = v_owner_id and p.instrument_id = p_id
  order by p.starts_on desc
  limit 1;
  if p_effective < coalesce(v_last.ends_on, v_last.starts_on) then
    raise exception '마지막 전환일보다 앞선 날짜로 바꿀 수 없습니다.' using errcode = 'MF005';
  end if;

  if p_in_use then
    -- 여기까지 오면 마지막 기간이 열려 있고 적용일이 그 시작일 이후다.
    -- 중지한 날과 같은 날짜로 다시 사용하면 빈 기간을 남기지 않고 중지를 취소한다.
    if p_effective = v_last.starts_on then
      delete from public.instrument_periods p
      where p.owner_id = v_owner_id and p.instrument_id = p_id and p.starts_on = v_last.starts_on;
    else
      update public.instrument_periods p set ends_on = p_effective
      where p.owner_id = v_owner_id and p.instrument_id = p_id and p.starts_on = v_last.starts_on;
    end if;
  else
    insert into public.instrument_periods (owner_id, instrument_id, starts_on)
    values (v_owner_id, p_id, p_effective);
  end if;
end $$;
revoke all on function private.set_instrument_usage(integer, uuid, boolean, date) from public, anon;
grant execute on function private.set_instrument_usage(integer, uuid, boolean, date) to authenticated;
alter function private.set_instrument_usage(integer, uuid, boolean, date) owner to ledger_writer;

create function public.set_instrument_usage(
  p_generation integer,
  p_id uuid,
  p_in_use boolean,
  p_effective date
) returns void
language sql
set search_path = ''
as $$
  select private.set_instrument_usage(p_generation, p_id, p_in_use, p_effective)
$$;
revoke all on function public.set_instrument_usage(integer, uuid, boolean, date) from public, anon;
grant execute on function public.set_instrument_usage(integer, uuid, boolean, date) to authenticated;

-- 4. 날짜 기준 상태. 한국 기준 오늘은 호출자가 넘긴다. 호출자 권한으로 실행되어 RLS가 본인 행만 보여 준다.
-- 사용 중인 날짜의 기간은 앞뒤 사용 안 함 기간 사이다. 앞이나 뒤에 기간이 없으면 그쪽은 null이다.
create function public.instrument_status(p_as_of date) returns table (
  instrument_id uuid,
  institution text,
  alias text,
  in_use boolean,
  period_start date,
  period_end date
)
language plpgsql
stable
set search_path = ''
as $$
begin
  if p_as_of is null then
    raise exception '입력이 잘못됐습니다.' using errcode = 'MF001';
  end if;
  return query
  select i.id, i.institution, i.alias, cur.starts_on is null,
    case when cur.starts_on is null then prev.ends_on else cur.starts_on end,
    case when cur.starts_on is null then next.starts_on else cur.ends_on end
  from public.instruments i
  left join lateral (
    select p.starts_on, p.ends_on from public.instrument_periods p
    where p.owner_id = i.owner_id and p.instrument_id = i.id
      and p.starts_on <= p_as_of and (p.ends_on is null or p.ends_on > p_as_of)
  ) cur on true
  left join lateral (
    select max(p.ends_on) as ends_on from public.instrument_periods p
    where p.owner_id = i.owner_id and p.instrument_id = i.id and p.ends_on <= p_as_of
  ) prev on true
  left join lateral (
    select min(p.starts_on) as starts_on from public.instrument_periods p
    where p.owner_id = i.owner_id and p.instrument_id = i.id and p.starts_on > p_as_of
  ) next on true
  where i.owner_id = (select auth.uid())
  order by i.created_at, i.id;
end $$;
revoke all on function public.instrument_status(date) from public, anon;
grant execute on function public.instrument_status(date) to authenticated;

revoke create on schema private from ledger_writer;
