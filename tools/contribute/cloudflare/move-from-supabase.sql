-- Move the contribution tool's data from Supabase to Cloudflare. This file runs in
-- SUPABASE (SQL Editor) and only reads. Its result is one cell of text: the
-- statements to paste into Cloudflare (D1 → papiamento → Console).
--
-- That text holds email addresses. Copy it from one dashboard to the other, and
-- keep it out of files, chats and GitHub.
--
-- * People keep their sign-in, name, role and work. Row numbers stay the same.
-- * Handles made from a name become contributor-<number>, as decided in December
--   2026, unless somebody has a GitHub name or something was already exported.
-- * Pasting the text twice does no harm: rows that are there are left alone.
-- * The last statement counts what arrived. Each column must say all of all: "4 of 4".

create function pg_temp.q(v text) returns text language sql immutable as $$
  select case when v is null then 'null' else '''' || replace(replace(replace(v, '''', ''''''), chr(13), ''), chr(10), ''' || char(10) || ''') || '''' end
$$;
create function pg_temp.at(v timestamptz) returns text language sql stable as $$
  select pg_temp.q(to_char(v at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
$$;
-- Does an answer say anything? ("says" in Cloudflare's table; src/tool.mjs, answerBody)
create function pg_temp.says(kind text, body jsonb) returns text language sql immutable as $$
  select case when kind = 'translate'
    then coalesce(body ->> 'unknown', 'false') <> 'true' and btrim(concat(body #>> '{values,en}', body #>> '{values,nl}', body #>> '{values,es}')) <> ''
    else coalesce(body #>> '{verdicts,en,verdict}' in ('correct', 'wrong'), false) or coalesce(body #>> '{verdicts,nl,verdict}' in ('correct', 'wrong'), false)
      or coalesce(body #>> '{verdicts,es,verdict}' in ('correct', 'wrong'), false) end::int::text
$$;

with people as (
  select u.id, lower(u.email) as email, u.created_at, p.handle, p.github,
         case when p.handle ~ '^contributor-[0-9]+$' then substring(p.handle from 13)::bigint end as own
  from auth.users u left join public.profiles p on p.id = u.id
  where u.email is not null),
numbered as (
  select *, coalesce(own, (select coalesce(max(own), 0) from people) + row_number() over (partition by own is null order by created_at, id)) as number
  from people),
statements as (
  select 1 as part, number as nr, format('insert into logins (number, id, email, created_at) select %s, %s, %s, %s where not exists (select 1 from logins where id = %2$s);',
    number, pg_temp.q(id::text), pg_temp.q(email), pg_temp.at(created_at)) as line
  from numbered
  union all
  select 2, n.number, format('insert into profiles (id, handle, credit_name, credit, role, github, occupation, school, consent_version, disabled, created_at) '
    'select %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s where not exists (select 1 from profiles where id = %1$s);',
    pg_temp.q(p.id::text),
    pg_temp.q(case when n.own is not null or p.github is not null or exists (select 1 from public.decisions where exported_in is not null) then p.handle else 'contributor-' || n.number end),
    pg_temp.q(p.credit_name), p.credit::int, pg_temp.q(p.role), pg_temp.q(p.github), pg_temp.q(p.occupation), pg_temp.q(p.school), pg_temp.q(p.consent_version),
    coalesce((to_jsonb(p) ->> 'disabled')::boolean, false)::int, pg_temp.at(p.created_at))
  from public.profiles p join numbered n on n.id = p.id
  union all
  select 3, id, format('insert into answers (id, kind, ref, person_id, body, says, comment, created_at) select %s, %s, %s, %s, %s, %s, %s, %s where not exists (select 1 from answers where id = %1$s);',
    id, pg_temp.q(kind), pg_temp.q(ref), pg_temp.q(person_id::text), pg_temp.q(body::text), pg_temp.says(kind, body), pg_temp.q(comment), pg_temp.at(created_at))
  from public.answers
  union all
  select 4, id, format('insert into translations (id, prompt_ref, person_id, text, flags_kept, fix_of, created_at) select %s, %s, %s, %s, %s, %s, %s where not exists (select 1 from translations where id = %1$s);',
    id, pg_temp.q(prompt_ref), pg_temp.q(person_id::text), pg_temp.q(btrim(text)), pg_temp.q(flags_kept::text), coalesce(fix_of::text, 'null'), pg_temp.at(created_at))
  from public.translations
  union all
  select 5, id, format('insert into ratings (id, translation_id, person_id, verdict, fix_translation_id, comment, created_at) select %s, %s, %s, %s, %s, %s, %s where not exists (select 1 from ratings where id = %1$s);',
    id, translation_id, pg_temp.q(person_id::text), pg_temp.q(verdict), coalesce(fix_translation_id::text, 'null'), pg_temp.q(comment), pg_temp.at(created_at))
  from public.ratings
  union all
  select 6, id, format('insert into decisions (id, kind, word_ref, translation_id, board_id, outcome, value, note, created_at, exported_in, exported_at) '
    'select %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s where not exists (select 1 from decisions where id = %1$s);',
    id, pg_temp.q(kind), pg_temp.q(word_ref), coalesce(translation_id::text, 'null'), pg_temp.q(board_id::text), pg_temp.q(outcome), pg_temp.q(value::text), pg_temp.q(note),
    pg_temp.at(created_at), pg_temp.q(exported_in), pg_temp.at(exported_at))
  from public.decisions
  union all
  select 7, 0, 'select ' || string_agg(format('(select count(*) from %s) || '' of %s'' as %1$s', name, n), ', ' order by part) || ';'
  from (values (1, 'logins', (select count(*) from numbered)), (2, 'profiles', (select count(*) from public.profiles)), (3, 'answers', (select count(*) from public.answers)),
               (4, 'translations', (select count(*) from public.translations)), (5, 'ratings', (select count(*) from public.ratings)), (6, 'decisions', (select count(*) from public.decisions))) as x(part, name, n))
select string_agg(line, chr(10) order by part, nr) as paste_this_into_cloudflare from statements;
