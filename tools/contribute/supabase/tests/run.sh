#!/usr/bin/env bash
# Run every migration and access-rule test in an empty, throwaway Postgres (PGHOST,
# PGUSER, ... say which). Never point this at the real project.
set -euo pipefail
cd "$(dirname "$0")/.."

fresh() {   # an empty database with the Supabase stand-in
  psql -qX -v ON_ERROR_STOP=1 -d postgres -c "drop database if exists $1" -c "create database $1"
  export PGDATABASE=$1
  # Roles belong to the whole server: make them once.
  if [ "$(psql -qXtA -c "select count(*) from pg_roles where rolname = 'anon'")" = 0 ]; then
    run tests/stand-in.sql
  else
    grep -v '^create role' tests/stand-in.sql | psql -qX -v ON_ERROR_STOP=1 -o /dev/null
  fi
}
run() { echo "== $1"; psql -qX -v ON_ERROR_STOP=1 -o /dev/null -f "$1"; }

fresh contribute_rules
run 001_contribute.sql
run tests/before-002.sql
run 002_pilot.sql
run tests/after-002.sql
run rls-test.sql

echo "== a second run of 002 is refused"
if psql -qX -v ON_ERROR_STOP=1 -f 002_pilot.sql 2>/tmp/again; then echo "FAIL: 002 ran twice"; exit 1; fi
grep -q 'already in this database' /tmp/again && echo "PASS: 002 does not run twice"

echo "== a database that is not what 001 made is left alone"
fresh contribute_other
run 001_contribute.sql
psql -qX -c 'drop policy "edit own profile" on public.profiles'
if psql -qX -v ON_ERROR_STOP=1 -f 002_pilot.sql 2>/tmp/other; then echo "FAIL: 002 ran on a changed database"; exit 1; fi
grep -q 'access rule "edit own profile" missing' /tmp/other && echo "PASS: 002 stops and says what is missing"

echo "== two people answer the same word at the same moment"
export PGDATABASE=contribute_rules
psql -qX -v ON_ERROR_STOP=1 -o /dev/null <<'SQL'
insert into auth.users (id) select ('20000000-0000-4000-8000-00000000000' || n)::uuid from generate_series(1, 3) n;
insert into public.profiles (id, handle, consent_version) select ('20000000-0000-4000-8000-00000000000' || n)::uuid, 'contributor-90' || n, 'tool-2026-12' from generate_series(1, 3) n;
SQL
answer() {   # person, seconds to wait before saving
  psql -qX -v ON_ERROR_STOP=1 -o /dev/null <<SQL
begin;
set local role authenticated;
set local request.jwt.claims = '{"sub": "20000000-0000-4000-8000-00000000000$1", "role": "authenticated"}';
insert into public.answers (kind, ref, body) values ('review', 'pap-000500', '{"verdicts": {"en": {"verdict": "correct"}}}');
select pg_sleep($2);
commit;
SQL
}
answer 1 0
answer 2 2 & first=$!
sleep 0.5
if answer 3 0 2>/tmp/late; then echo "FAIL: both became the second answer"; exit 1; fi
wait "$first"
grep -q 'already has its answers' /tmp/late && echo "PASS: only one of them becomes the second answer"
