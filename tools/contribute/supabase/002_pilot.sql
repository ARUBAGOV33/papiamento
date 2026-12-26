-- Contribution tool, database. Migration 002: ready for the teacher pilot.
--
-- Paste the whole file into the Supabase SQL Editor and press Run, after 001.
-- It runs in one transaction: on any error nothing changes. It first checks
-- that the database is what 001 made, and stops if it is not.
--
-- What changes:
--   * Handles are neutral (contributor-12), never made from a name. The name is
--     shown only through credit_name, so turning credit off really hides it.
--     Handles given out before are renamed, unless something was already
--     exported to the repository.
--   * "I don't know this word" and "Not sure" in all three languages no longer
--     use up one of a word's two answers. After five answers a word goes to the
--     board anyway.
--   * When every board member took part in an item, a maintainer may decide it.
--     Until now nobody could.
--   * The board can only decide an item that is ready: a word with its answers,
--     a sentence with a rating.
--   * Limits per person per day, and an account can be switched off.
--   * The same sentence cannot be saved twice by the same person.
--   * queue_state() also says which words already have one answer, so the site
--     can finish those first.
--   * Functions added later cannot be run by visitors unless we say so.

begin;

-- ---------------------------------------------------------------- is this the database 001 made?

do $$
declare
  v_missing text;
begin
  if exists (select 1 from information_schema.columns
             where table_schema = 'public' and table_name = 'profiles' and column_name = 'disabled') then
    raise exception 'Migration 002 is already in this database. Nothing changed.';
  end if;
  select string_agg(x.name, ', ' order by x.name) into v_missing
  from (values
    ('public.create_profile'), ('public.queue_state'), ('public.rate_queue'), ('public.rate_sentence'), ('public.credits'),
    ('contribute_private.is_board'), ('contribute_private.has_profile'), ('contribute_private.word_decided'),
    ('contribute_private.sentence_decided'), ('contribute_private.translation_owner'), ('contribute_private.translation_prompt'),
    ('contribute_private.involved_word'), ('contribute_private.involved_sentence'),
    ('contribute_private.check_answer'), ('contribute_private.check_rating')) as x(name)
  where not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
                    where n.nspname || '.' || p.proname = x.name);
  if v_missing is not null then
    raise exception 'This database is not what 001_contribute.sql made: % missing. Nothing changed; tell the maintainers.', v_missing;
  end if;
  select string_agg(x.name, ', ' order by x.name) into v_missing
  from (values
    ('read own profile, board reads all'), ('edit own profile'), ('write own answers'), ('read own answers, board reads all'),
    ('write own sentences'), ('read own sentences, board reads all'), ('rate other people''s sentences'),
    ('read own ratings, board reads all'), ('board decides items it did not take part in'), ('board reads decisions'),
    ('board undoes its own unexported decisions')) as x(name)
  where not exists (select 1 from pg_policies where schemaname = 'public' and policyname = x.name);
  if v_missing is not null then
    raise exception 'This database is not what 001_contribute.sql made: access rule "%" missing. Nothing changed; tell the maintainers.', v_missing;
  end if;
end $$;

-- ---------------------------------------------------------------- neutral handles

create sequence contribute_private.contributor_number;

create function contribute_private.new_handle() returns text
language plpgsql volatile security definer set search_path = public as $$
declare
  v_handle text;
begin
  loop
    v_handle := 'contributor-' || nextval('contribute_private.contributor_number');
    exit when not exists (select 1 from public.profiles where handle = v_handle)
          and not exists (select 1 from public.reserved_handles where handle = v_handle);
  end loop;
  return v_handle;
end $$;

do $$
declare
  v_person record;
begin
  if exists (select 1 from public.decisions where exported_in is not null) then
    raise notice 'Something was already exported, so existing handles stay as they are.';
    return;
  end if;
  for v_person in select id from public.profiles
                  where github is null and handle !~ '^contributor-[0-9]+$' order by created_at, id loop
    update public.profiles set handle = contribute_private.new_handle() where id = v_person.id;
  end loop;
end $$;

create or replace function public.create_profile(p_name text, p_credit boolean, p_school text, p_occupation text, p_consent_version text)
returns public.profiles
language plpgsql security definer set search_path = public as $$
declare
  v_uid uuid := auth.uid();
  v_row public.profiles;
begin
  if v_uid is null then
    raise exception 'Sign in first.' using errcode = '28000';
  end if;
  select * into v_row from public.profiles where id = v_uid;
  if found then
    return v_row;
  end if;
  if coalesce(btrim(p_name), '') = '' then
    raise exception 'A name is required.' using errcode = '22023';
  end if;
  insert into public.profiles (id, handle, credit_name, credit, school, occupation, consent_version)
  values (v_uid, contribute_private.new_handle(), left(btrim(p_name), 120), coalesce(p_credit, true),
          left(coalesce(btrim(p_school), ''), 160), coalesce(p_occupation, 'teacher'), p_consent_version)
  returning * into v_row;
  return v_row;
end $$;

-- ---------------------------------------------------------------- switching an account off

-- A maintainer sets this in the SQL Editor (README.md, "Stopping someone"). It
-- is not in the columns people may change themselves.
alter table public.profiles add column disabled boolean not null default false;
comment on column public.profiles.disabled is 'True: this person can read their own work but save nothing.';

create or replace function contribute_private.has_profile() returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.profiles where id = auth.uid() and not disabled)
$$;

create or replace function contribute_private.is_board() returns boolean
language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from public.profiles
    where id = auth.uid() and not disabled
      and (role = 'board'
           or (role = 'maintainer' and (select count(*) from public.profiles where role = 'board' and not disabled) < 2)))
$$;

create function contribute_private.is_maintainer() returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.profiles where id = auth.uid() and role = 'maintainer' and not disabled)
$$;

-- ---------------------------------------------------------------- when is a word ready for the board?

-- Does an answer say anything? "I don't know this word", three empty boxes and
-- three times "Not sure" do not.
create function contribute_private.says_something(p_kind text, p_body jsonb) returns boolean
language sql immutable set search_path = public as $$
  select case
    when p_kind = 'translate' then
      coalesce(p_body ->> 'unknown', 'false') <> 'true'
      and exists (select 1 from jsonb_each_text(case when jsonb_typeof(p_body -> 'values') = 'object' then p_body -> 'values' else '{}'::jsonb end) v
                  where v.key in ('en', 'nl', 'es') and btrim(coalesce(v.value, '')) <> '')
    else
      exists (select 1 from jsonb_each(case when jsonb_typeof(p_body -> 'verdicts') = 'object' then p_body -> 'verdicts' else '{}'::jsonb end) v
              where v.key in ('en', 'nl', 'es') and v.value ->> 'verdict' in ('correct', 'wrong'))
  end
$$;

-- Two answers that say something, or five of any kind.
create function contribute_private.word_full(p_kind text, p_ref text) returns boolean
language sql stable security definer set search_path = public as $$
  select count(*) >= 5 or count(*) filter (where contribute_private.says_something(kind, body)) >= 2
  from public.answers where kind = p_kind and ref = p_ref
$$;

-- An item nobody on the board may decide, because every member took part in it.
create function contribute_private.stuck(p_kind text, p_ref text, p_translation bigint) returns boolean
language sql stable security definer set search_path = public as $$
  select not exists (
    select 1 from public.profiles b
    where b.role = 'board' and not b.disabled
      and case when p_kind = 'sentence' then not contribute_private.involved_sentence(p_translation, b.id)
               else not contribute_private.involved_word(p_kind, p_ref, b.id) end)
$$;

create function contribute_private.ready(p_kind text, p_ref text, p_translation bigint) returns boolean
language sql stable security definer set search_path = public as $$
  select case when p_kind = 'sentence' then exists (select 1 from public.ratings where translation_id = p_translation)
              else contribute_private.word_full(p_kind, p_ref) end
$$;

-- Ready items without a decision, for the board's list and counter.
create function contribute_private.open_items()
returns table (kind text, ref text, translation_id bigint)
language sql stable security definer set search_path = public as $$
  select a.kind, a.ref, null::bigint
  from (select distinct kind, ref from public.answers) a
  where contribute_private.word_full(a.kind, a.ref) and not contribute_private.word_decided(a.kind, a.ref)
  union all
  select 'sentence', null::text, t.id
  from public.translations t
  where exists (select 1 from public.ratings r where r.translation_id = t.id)
    and not contribute_private.sentence_decided(t.id)
$$;

-- Who sees the board screen: the board, and a maintainer while something is stuck.
create function contribute_private.sees_board() returns boolean
language sql stable security definer set search_path = public as $$
  select contribute_private.is_board()
      or (contribute_private.is_maintainer()
          and exists (select 1 from contribute_private.open_items() o where contribute_private.stuck(o.kind, o.ref, o.translation_id)))
$$;

create function contribute_private.may_decide(p_kind text, p_ref text, p_translation bigint) returns boolean
language sql stable security definer set search_path = public as $$
  select contribute_private.ready(p_kind, p_ref, p_translation)
     and case when p_kind = 'sentence' then not contribute_private.involved_sentence(p_translation, auth.uid())
              else not contribute_private.involved_word(p_kind, p_ref, auth.uid()) end
     and (contribute_private.is_board()
          or (contribute_private.is_maintainer() and contribute_private.stuck(p_kind, p_ref, p_translation)))
$$;

-- ---------------------------------------------------------------- limits

create or replace function contribute_private.check_answer() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  perform pg_advisory_xact_lock(hashtext('answer:' || new.kind || ':' || new.ref));
  if contribute_private.word_decided(new.kind, new.ref) then
    raise exception 'The review board has already decided this word.' using errcode = 'P0001', hint = 'decided';
  end if;
  if contribute_private.word_full(new.kind, new.ref) then
    raise exception 'This word already has its answers.' using errcode = 'P0001', hint = 'full';
  end if;
  if (select count(*) from public.answers where person_id = new.person_id and created_at > now() - interval '1 day') >= 400 then
    raise exception 'That is a lot of answers for one day. Please go on tomorrow.' using errcode = 'P0001', hint = 'daily_limit';
  end if;
  return new;
end $$;

create or replace function contribute_private.check_rating() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  perform pg_advisory_xact_lock(hashtext('rating:' || new.translation_id));
  if (select count(*) from public.ratings where translation_id = new.translation_id) >= 2 then
    raise exception 'This sentence already has two ratings.' using errcode = 'P0001', hint = 'full';
  end if;
  if contribute_private.sentence_decided(new.translation_id) then
    raise exception 'The review board has already decided this sentence.' using errcode = 'P0001', hint = 'decided';
  end if;
  if (select count(*) from public.ratings where person_id = new.person_id and created_at > now() - interval '1 day') >= 400 then
    raise exception 'That is a lot of ratings for one day. Please go on tomorrow.' using errcode = 'P0001', hint = 'daily_limit';
  end if;
  return new;
end $$;

create function contribute_private.check_translation() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  perform pg_advisory_xact_lock(hashtext('sentence:' || new.person_id || ':' || new.prompt_ref));
  if exists (select 1 from public.translations
             where person_id = new.person_id and prompt_ref = new.prompt_ref and btrim(text) = btrim(new.text)) then
    raise exception 'You already saved this sentence.' using errcode = '23505', hint = 'saved';
  end if;
  if (select count(*) from public.translations where person_id = new.person_id and created_at > now() - interval '1 day') >= 200 then
    raise exception 'That is a lot of sentences for one day. Please go on tomorrow.' using errcode = 'P0001', hint = 'daily_limit';
  end if;
  return new;
end $$;
create trigger translations_limit before insert on public.translations for each row execute function contribute_private.check_translation();

-- ---------------------------------------------------------------- access rules
-- "(select f())" lets Postgres ask once per query instead of once per row.

drop policy "read own profile, board reads all" on public.profiles;
create policy "read own profile, board reads all" on public.profiles
  for select to authenticated using (id = auth.uid() or (select contribute_private.sees_board()));
drop policy "read own answers, board reads all" on public.answers;
create policy "read own answers, board reads all" on public.answers
  for select to authenticated using (person_id = auth.uid() or (select contribute_private.sees_board()));
drop policy "read own sentences, board reads all" on public.translations;
create policy "read own sentences, board reads all" on public.translations
  for select to authenticated using (person_id = auth.uid() or (select contribute_private.sees_board()));
drop policy "read own ratings, board reads all" on public.ratings;
create policy "read own ratings, board reads all" on public.ratings
  for select to authenticated using (person_id = auth.uid() or (select contribute_private.sees_board()));
drop policy "board reads decisions" on public.decisions;
create policy "board reads decisions" on public.decisions
  for select to authenticated using ((select contribute_private.sees_board()) or (board_id = auth.uid() and (select contribute_private.is_maintainer())));
drop policy "board decides items it did not take part in" on public.decisions;
create policy "board decides items it did not take part in" on public.decisions
  for insert to authenticated with check (
    board_id = auth.uid() and exported_in is null and exported_at is null
    and contribute_private.may_decide(kind, word_ref, translation_id));
drop policy "board undoes its own unexported decisions" on public.decisions;
create policy "board undoes its own unexported decisions" on public.decisions
  for delete to authenticated using (board_id = auth.uid() and exported_in is null
                                     and ((select contribute_private.is_board()) or (select contribute_private.is_maintainer())));

-- ---------------------------------------------------------------- functions the app calls

create or replace function public.queue_state()
returns jsonb
language sql stable security definer set search_path = public as $$
  with w as (
    select kind, ref,
           count(*) >= 5 or count(*) filter (where contribute_private.says_something(kind, body)) >= 2 as is_full,
           bool_or(person_id = auth.uid()) as mine
    from public.answers group by kind, ref),
  closed as (
    select kind, ref from w where is_full or mine
    union select kind, word_ref from public.decisions where word_ref is not null),
  started as (
    select kind, ref from w where not is_full and not mine
    except select kind, word_ref from public.decisions where word_ref is not null)
  select case when auth.uid() is null then null else jsonb_build_object(
    'review_closed',     coalesce((select jsonb_agg(ref order by ref) from closed where kind = 'review'), '[]'::jsonb),
    'translate_closed',  coalesce((select jsonb_agg(ref order by ref) from closed where kind = 'translate'), '[]'::jsonb),
    'review_started',    coalesce((select jsonb_agg(ref order by ref) from started where kind = 'review'), '[]'::jsonb),
    'translate_started', coalesce((select jsonb_agg(ref order by ref) from started where kind = 'translate'), '[]'::jsonb),
    'prompts', coalesce((
      select jsonb_agg(jsonb_build_object('ref', p.prompt_ref, 'n', p.n, 'mine', p.mine, 'rated', p.rated) order by p.prompt_ref)
      from (
        select t.prompt_ref,
               count(*) as n,
               count(*) filter (where t.person_id = auth.uid()) as mine,
               bool_or(exists (select 1 from public.ratings r where r.translation_id = t.id and r.person_id = auth.uid())) as rated
        from public.translations t
        group by t.prompt_ref) p), '[]'::jsonb),
    'rate_open', (
      select count(*) from public.translations t
      where t.person_id <> auth.uid()
        and (select count(*) from public.ratings r where r.translation_id = t.id) < 2
        and not exists (select 1 from public.ratings r where r.translation_id = t.id and r.person_id = auth.uid())
        and not exists (select 1 from public.decisions d where d.translation_id = t.id)),
    'my_waiting', (
      (select count(*) from w
       where w.mine and not w.is_full
         and not exists (select 1 from public.decisions d where d.kind = w.kind and d.word_ref = w.ref))
      + (select count(*) from public.translations t
         where t.person_id = auth.uid()
           and not exists (select 1 from public.ratings r where r.translation_id = t.id)
           and not exists (select 1 from public.decisions d where d.translation_id = t.id))),
    'my_confirmed', (
      (select count(*) from public.answers a
       where a.person_id = auth.uid()
         and exists (select 1 from public.decisions d where d.kind = a.kind and d.word_ref = a.ref and d.outcome = 'reviewed'))
      + (select count(*) from public.translations t
         where t.person_id = auth.uid()
           and exists (select 1 from public.decisions d where d.translation_id = t.id and d.outcome = 'reviewed'))),
    'disabled', coalesce((select disabled from public.profiles where id = auth.uid()), false),
    'board', contribute_private.sees_board(),
    -- Items this person may decide now, so the counter matches the list.
    'board_items', case when contribute_private.sees_board() then coalesce((
      select jsonb_agg(jsonb_build_object('kind', o.kind, 'item', coalesce(o.ref, o.translation_id::text),
                                          'can', contribute_private.may_decide(o.kind, o.ref, o.translation_id)))
      from contribute_private.open_items() o
      where contribute_private.is_board() or contribute_private.stuck(o.kind, o.ref, o.translation_id)), '[]'::jsonb) else '[]'::jsonb end,
    'board_open', case when contribute_private.sees_board() then (
      select count(*) from contribute_private.open_items() o
      where contribute_private.is_board() or contribute_private.stuck(o.kind, o.ref, o.translation_id)) else 0 end
  ) end
$$;

-- Sentences nobody has rated come first, so each gets its first rating soon.
-- The rest is in random order: people working side by side get different ones.
create or replace function public.rate_queue(p_limit int default 20)
returns table (id bigint, prompt_ref text, text text, flags_kept jsonb)
language sql volatile security definer set search_path = public as $$
  select t.id, t.prompt_ref, t.text, t.flags_kept
  from public.translations t
  where auth.uid() is not null
    and t.person_id <> auth.uid()
    and (select count(*) from public.ratings r where r.translation_id = t.id) < 2
    and not exists (select 1 from public.ratings r where r.translation_id = t.id and r.person_id = auth.uid())
    and not exists (select 1 from public.decisions d where d.translation_id = t.id)
  order by (select count(*) from public.ratings r where r.translation_id = t.id),
           exists (select 1 from public.translations m where m.prompt_ref = t.prompt_ref and m.person_id = auth.uid()) desc,
           random()
  limit greatest(1, least(coalesce(p_limit, 20), 100))
$$;

-- ---------------------------------------------------------------- privileges

-- People need to run only the helpers that the access rules and rate_sentence()
-- call as them. The rest run inside those, with the owner's rights.
revoke all on all functions in schema contribute_private from anon, authenticated, public;
grant execute on function contribute_private.has_profile(), contribute_private.is_board(), contribute_private.is_maintainer(),
  contribute_private.sees_board(), contribute_private.translation_owner(bigint), contribute_private.translation_prompt(bigint),
  contribute_private.may_decide(text, text, bigint) to authenticated;
revoke all on sequence contribute_private.contributor_number from anon, authenticated, public;

-- Postgres lets everyone run a new function unless this is taken back for all
-- schemas at once. 001 did it per schema, which has no effect on that default.
alter default privileges revoke execute on functions from public;

commit;
