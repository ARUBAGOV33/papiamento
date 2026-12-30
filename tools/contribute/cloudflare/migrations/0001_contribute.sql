-- Contribution tool, database (Cloudflare D1, which is SQLite). Migration 1.
--
-- The workflow "Contribution site" runs new files in this folder once, in order,
-- before it publishes the site. Never change a file that has run: add another.
--
-- The database refuses broken rows. Who may read or save what is decided in
-- ../src/tool.mjs, the only code that reaches these tables from outside.
--
-- Two habits that keep Cloudflare's own tools out of trouble: no triggers (they
-- can fail to install on the real service), and line endings stay LF.

-- One row per person who has signed in. The only table with email addresses.
create table logins (
  number      integer primary key autoincrement,          -- never used twice, so neither is contributor-<number>
  id          text not null unique,
  email       text not null unique check (email = lower(email) and length(email) between 3 and 254),
  created_at  text not null
) strict;

-- What others may see of a person. No email address.
create table profiles (
  id                 text primary key references logins (id) on delete cascade,
  handle             text not null unique check (handle <> '' and handle not glob '*[^a-z0-9-]*'),
  credit_name        text not null default '' check (length(credit_name) <= 120),
  credit             integer not null default 1 check (credit in (0, 1)),        -- show credit_name in the credits
  role               text not null default 'contributor' check (role in ('contributor', 'board', 'maintainer')),
  github             text check (github is null or (github <> '' and github not glob '*[^A-Za-z0-9-]*')),
  occupation         text not null default 'teacher' check (occupation in ('teacher', 'linguist', 'other')),
  school             text not null default '' check (length(school) <= 160),
  consent_version    text not null check (consent_version glob 'tool-[0-9][0-9][0-9][0-9]-[0-9][0-9]'),
  licence_words      text not null default 'CC-BY-4.0' check (licence_words = 'CC-BY-4.0'),
  licence_sentences  text not null default 'CC0-1.0' check (licence_sentences = 'CC0-1.0'),
  disabled           integer not null default 0 check (disabled in (0, 1)),      -- may read their own work, saves nothing
  created_at         text not null
) strict;
create index profiles_role on profiles (role);

-- Answers on words: check a machine translation (review) or translate a word.
create table answers (
  id          integer primary key autoincrement,
  kind        text not null check (kind in ('review', 'translate')),
  ref         text not null check (ref glob 'pap-[0-9][0-9][0-9][0-9][0-9][0-9]'),
  person_id   text not null references profiles (id) on delete cascade,
  body        text not null check (json_valid(body) and length(body) <= 4000),
  says        integer not null check (says in (0, 1)),    -- 0: "I don't know this word", or only "Not sure"
  comment     text not null default '' check (length(comment) <= 1000),
  created_at  text not null,
  unique (kind, ref, person_id)
) strict;
create index answers_person on answers (person_id, created_at);

-- Aruban Papiamento sentences written for a prompt. Several per prompt.
create table translations (
  id          integer primary key autoincrement,
  prompt_ref  text not null check (prompt_ref glob 'prm-[0-9][0-9][0-9][0-9][0-9][0-9]'),
  person_id   text not null references profiles (id) on delete cascade,
  text        text not null check (length(text) between 1 and 400 and text = trim(text)),
  flags_kept  text not null default '[]' check (json_valid(flags_kept) and length(flags_kept) <= 4000),
  fix_of      integer references translations (id) on delete set null,
  created_at  text not null
) strict;
create index translations_person on translations (person_id, prompt_ref);
create index translations_fix on translations (fix_of) where fix_of is not null;

-- A second teacher's rating of someone else's sentence.
create table ratings (
  id                  integer primary key autoincrement,
  translation_id      integer not null references translations (id) on delete cascade,
  person_id           text not null references profiles (id) on delete cascade,
  verdict             text not null check (verdict in ('good', 'fix')),
  fix_translation_id  integer references translations (id) on delete set null,
  comment             text not null default '' check (length(comment) <= 1000),
  created_at          text not null,
  unique (translation_id, person_id)
) strict;
create index ratings_person on ratings (person_id, created_at);
create index ratings_fix on ratings (fix_translation_id) where fix_translation_id is not null;

-- A review-board decision on a word (review, translate) or a sentence.
create table decisions (
  id              integer primary key autoincrement,
  kind            text not null check (kind in ('review', 'translate', 'sentence')),
  word_ref        text check (word_ref is null or word_ref glob 'pap-[0-9][0-9][0-9][0-9][0-9][0-9]'),
  translation_id  integer references translations (id) on delete cascade,
  board_id        text not null references profiles (id),
  outcome         text not null check (outcome in ('reviewed', 'disputed')),
  value           text check (value is null or (json_valid(value) and length(value) <= 6000)),
  note            text not null default '' check (length(note) <= 1000),
  created_at      text not null,
  exported_in     text,                                   -- pull request URL, set by the weekly sync
  exported_at     text,
  check ((kind in ('review', 'translate') and word_ref is not null and translation_id is null)
      or (kind = 'sentence' and translation_id is not null and word_ref is null))
) strict;
create unique index decisions_one_per_word on decisions (kind, word_ref) where word_ref is not null;
create unique index decisions_one_per_sentence on decisions (translation_id) where translation_id is not null;
create index decisions_board on decisions (board_id);

-- ---------------------------------------------------------------- signing in
-- Hashes only: no code, no sign-in and no network address can be read back, and
-- an address that never finished signing in is not stored.

create table codes (                                      -- one row for each time somebody asked
  ask_hash    text primary key,                           -- the browser that asked; only that one can use the code
  code_hash   text not null,
  tries       integer not null default 0,
  expires_at  text not null
) strict;

create table sends (                                      -- to limit how many codes go out; kept for a day
  id           integer primary key,
  email_hash   text not null,
  network_hash text not null,
  newcomer     integer not null check (newcomer in (0, 1)), -- 1: an address that has never signed in
  at           text not null
) strict;
create index sends_email on sends (email_hash, at);
create index sends_network on sends (network_hash, at);
create index sends_at on sends (at, newcomer);

create table sessions (                                   -- one row per browser that is signed in
  token_hash  text primary key,
  login_id    text not null references logins (id) on delete cascade,
  seen_at     text not null,
  expires_at  text not null
) strict;
create index sessions_login on sessions (login_id);

create table notes (                                      -- what the server remembers for itself: the last mail check
  name   text primary key,
  value  text not null,
  at     text not null
) strict;
