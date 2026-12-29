-- 구조 검사: 모든 단계의 표·함수·뷰에 계속 적용한다.
-- 새 객체가 규칙을 어기면 이 파일을 고치지 않아도 걸린다(아래에서 일부러 어긴 객체로 확인한다).
begin;
select plan(5);

-- 이 프로젝트가 만든 public·private 함수(확장이 만든 것은 뺀다)
create temp view project_functions as
select p.oid, n.nspname, p.oid::regprocedure::text as name, p.prosecdef, p.proconfig, p.proowner, p.proacl,
  pg_get_userbyid(p.proowner) as owner
from pg_proc p
join pg_namespace n on n.oid = p.pronamespace
where n.nspname in ('public', 'private')
  and not exists (select from pg_depend d where d.classid = 'pg_proc'::regclass and d.objid = p.oid and d.deptype = 'e');

create temp view violations as
select 'RLS를 켜고 강제하지 않은 표' as rule, c.relname::text as name
from pg_class c
where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'p')
  and not (c.relrowsecurity and c.relforcerowsecurity)
union all
select 'search_path를 고정하지 않은 함수', name
from project_functions
where not coalesce('search_path=""' = any (proconfig), false)
union all
select 'public이나 anon이 실행할 수 있는 함수', name
from project_functions
where has_function_privilege('anon', oid, 'execute')
  or exists (select from aclexplode(coalesce(proacl, acldefault('f', proowner))) a where a.grantee = 0)
union all
select 'private 밖에 있거나 소유자가 ledger_writer가 아닌 security definer 함수', name
from project_functions
where prosecdef and not (nspname = 'private' and owner = 'ledger_writer')
union all
select 'security_invoker가 아닌 뷰', c.relname::text
from pg_class c
where c.relnamespace = 'public'::regnamespace and c.relkind = 'v'
  and not coalesce('security_invoker=true' = any (c.reloptions), false)
union all
select 'ledger_writer가 소유한 표·뷰·시퀀스', c.oid::regclass::text
from pg_class c
where pg_get_userbyid(c.relowner) = 'ledger_writer'
union all
select 'ledger_writer가 객체를 만들 수 있는 스키마', n.nspname::text
from pg_namespace n
where n.nspname !~ '^pg_(toast_)?temp_' and has_schema_privilege('ledger_writer', n.oid, 'create');

select results_eq(
  $$select rolcanlogin, rolbypassrls, rolsuper, rolinherit, rolcreaterole, rolcreatedb, rolreplication
    from pg_roles where rolname = 'ledger_writer'$$,
  $$values (false, false, false, false, false, false, false)$$,
  'ledger_writer는 로그인할 수 없고 BYPASSRLS와 슈퍼유저 권한이 없으며 권한을 상속하지 않는다'
);
select ok(
  (select count(*) from pg_class where relnamespace = 'public'::regnamespace and relkind = 'r') >= 2
    and (select count(*) from project_functions) >= 3,
  '검사 대상에 이 프로젝트의 표와 함수가 들어 있다'
);
select is_empty('select * from violations', '표·함수·뷰가 권한 구조 규칙을 모두 지킨다');

-- 규칙을 어긴 객체를 만들면 고치지 않은 같은 검사에 걸린다.
create table public.structure_probe_table (id integer);
alter table public.structure_probe_table enable row level security;
create function public.structure_probe_open() returns integer language sql as 'select 1';
grant execute on function public.structure_probe_open() to public;
create function public.structure_probe_definer() returns integer
language sql security definer set search_path = '' as 'select 1';
revoke execute on function public.structure_probe_definer() from public, anon;
create view public.structure_probe_view as select 1 as one;
-- 권한을 따로 주지도 회수하지도 않은 함수. 기본 권한이 열려 있으면 아래 검사에 걸린다.
create function public.structure_probe_default() returns integer
language sql set search_path = '' as 'select 1';

select ok(
  not has_table_privilege('anon', 'public.structure_probe_table', 'select, insert, update, delete')
    and not has_table_privilege('authenticated', 'public.structure_probe_table', 'select, insert, update, delete')
    and not has_function_privilege('anon', 'public.structure_probe_default()', 'execute')
    and not has_function_privilege('authenticated', 'public.structure_probe_default()', 'execute'),
  '새로 만든 표와 함수는 권한을 주기 전에는 anon과 authenticated에게 열리지 않는다'
);

select set_eq(
  'select rule, name from violations',
  $$values
    ('RLS를 켜고 강제하지 않은 표', 'structure_probe_table'),
    ('search_path를 고정하지 않은 함수', 'structure_probe_open()'),
    ('public이나 anon이 실행할 수 있는 함수', 'structure_probe_open()'),
    ('private 밖에 있거나 소유자가 ledger_writer가 아닌 security definer 함수', 'structure_probe_definer()'),
    ('security_invoker가 아닌 뷰', 'structure_probe_view')$$,
  '나중에 추가한 표·함수·뷰가 규칙을 어기면 걸린다'
);

select * from finish();
rollback;
