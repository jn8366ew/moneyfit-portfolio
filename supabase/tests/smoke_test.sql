begin;
select plan(3);

select has_function('auth', 'uid', array[]::text[], 'auth.uid() 함수가 있다');
select has_role('anon', 'anon 역할이 있다');
select has_role('authenticated', 'authenticated 역할이 있다');

select * from finish();
rollback;
