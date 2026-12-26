-- What migration 002 must have done to the rows of before-002.sql.
do $$ begin
  if (select handle from public.profiles where id = '10000000-0000-4000-8000-000000000002') <> 'contributor-1'
     or (select handle from public.profiles where id = '10000000-0000-4000-8000-000000000003') <> 'contributor-2' then
    raise exception 'FAIL: handles were not made neutral, first come first served';
  end if;
  if (select handle from public.profiles where role = 'maintainer') <> 'victorgomesrt-rgb' then raise exception 'FAIL: the maintainer was renamed'; end if;
  if (select credit_name from public.profiles where handle = 'contributor-1') <> 'John Roe' then raise exception 'FAIL: a credit name was lost'; end if;
  if (select count(*) from public.answers) <> 1 or (select count(*) from public.translations) <> 2 then raise exception 'FAIL: rows were lost'; end if;
  raise notice 'PASS: migration 002 kept every row and made the handles neutral';
end $$;
