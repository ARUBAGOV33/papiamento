// The move from Supabase to Cloudflare, tried out with awkward data: an old
// database in a throwaway Postgres, move-from-supabase.sql, and our new one.
// Every row must arrive as it was, and people must find their work back.
//
//   node tools/contribute/cloudflare/tests/move.mjs
//
// Postgres: the server that PGHOST and PGUSER point to, or PGlite when PGLITE is the
// path to its dist/index.js. Never point it at the real project.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { startTool } from "./tool.mjs";

const file = (name) => readFileSync(new URL(name, import.meta.url), "utf8");
const pass = (what) => console.log("PASS: " + what);

async function postgres(name) {              // run statements; the value of the last one comes back
  if (process.env.PGLITE) {
    const { PGlite } = await import(process.env.PGLITE);
    const pg = new PGlite();
    return async (sql) => { const row = (await pg.exec(sql)).at(-1).rows[0]; return row && Object.values(row)[0]; };
  }
  const psql = (db, args, input) => {
    const r = spawnSync("psql", ["-qXtA", "-v", "ON_ERROR_STOP=1", "-d", db, ...args], { input, encoding: "utf8" });
    if (r.status) throw new Error(r.stderr || String(r.error));
    return r.stdout.replace(/\n$/, "");
  };
  psql("postgres", ["-c", `drop database if exists ${name}`, "-c", `create database ${name}`]);
  return async (sql) => psql(name, [], sql);
}

const A = "10000000-0000-4000-8000-00000000000a", B = "10000000-0000-4000-8000-00000000000b", C = "10000000-0000-4000-8000-00000000000c", D = "10000000-0000-4000-8000-00000000000d";
const NASTY = `it's "quoted"; -- drop table logins; ?1 $$ \\n %s 'x' ñ é 🙂`;
const lit = (s) => "'" + s.replace(/'/g, "''") + "'";
const seed = `
insert into auth.users (id, email, created_at) values ('${A}', 'Victor@Example.org', '2026-10-19 10:00:00.123+00'), ('${B}', 'ben@example.org', '2026-10-20 08:00:00-04'),
  ('${C}', 'cleo@example.org', '2026-10-21 08:00:00+00'), ('${D}', 'only-signed-in@example.org', '2026-10-22 08:00:00+00');
insert into public.profiles (id, handle, credit_name, credit, role, github, occupation, school, consent_version, created_at) values
  ('${A}', 'victorgomesrt-rgb', 'Victor', true, 'maintainer', 'victorgomesrt-rgb', 'other', '', 'tool-2026-10', '2026-10-19 10:01:00+00'),
  ('${B}', 'ben-geheim', ${lit(NASTY)}, false, 'contributor', null, 'teacher', 'School; "x"', 'tool-2026-10', '2026-10-20 12:01:00+00'),
  ('${C}', 'cleo-maduro', 'Cleo', true, 'contributor', null, 'linguist', '', 'tool-2026-10', '2026-10-21 08:01:00+00');
insert into public.answers (kind, ref, person_id, body, comment) values
  ('review', 'pap-000001', '${B}', '{"verdicts": {"en": {"verdict": "correct", "fix": ""}, "nl": {"verdict": "unsure"}, "es": {"verdict": "wrong", "fix": "l''agua"}}}', E'two\\r\\nlines'),
  ('review', 'pap-000001', '${C}', '{"verdicts": {"en": {"verdict": "unsure"}, "nl": {"verdict": "unsure"}, "es": {"verdict": "unsure"}}}', ''),
  ('translate', 'pap-000002', '${B}', '{"unknown": true, "values": {"en": "", "nl": "", "es": ""}}', ''),
  ('translate', 'pap-000003', '${B}', ${lit(JSON.stringify({ unknown: false, values: { en: NASTY, nl: "", es: "" } }))}, '');
delete from public.answers where id = 3;
insert into public.answers (kind, ref, person_id, body) values ('translate', 'pap-000002', '${C}', '{"unknown": false, "values": {"en": "", "nl": " ", "es": "x"}}');
insert into public.translations (prompt_ref, person_id, text, flags_kept) values ('prm-000001', '${B}', ${lit(" " + NASTY)}, '[{"id": "bar-0001", "text": "a''b"}]');
insert into public.translations (prompt_ref, person_id, text, fix_of) values ('prm-000001', '${C}', 'better', 1);
insert into public.ratings (translation_id, person_id, verdict, fix_translation_id, comment) values (1, '${C}', 'fix', 2, 'c'), (2, '${B}', 'good', null, '');
insert into public.decisions (kind, word_ref, board_id, outcome, value) values ('review', 'pap-000001', '${A}', 'reviewed', '{"en": {"value": "x", "from": "machine"}}');
insert into public.decisions (kind, translation_id, board_id, outcome, note) values ('sentence', 1, '${A}', 'disputed', 'n');`;

const t = await startTool();
try {
  const old = await postgres("contribute_move");
  await old(file("old/stand-in.sql").replace(/^create role .*;$/gm, (line) => `do $$ begin ${line} exception when duplicate_object then null; end $$;`));
  await old(file("old/supabase-001.sql"));
  await old(seed);
  const before = await old("select md5(string_agg(x::text, '')) from (select * from public.profiles order by id) x");
  const text = await old(file("../move-from-supabase.sql"));
  assert.equal(await old("select md5(string_agg(x::text, '')) from (select * from public.profiles order by id) x"), before);
  const lines = text.split("\n");
  assert.equal(lines.length, 4 + 3 + 4 + 2 + 2 + 2 + 1);
  assert.ok(lines.every((l) => l.endsWith(";") && l.length < 100000));

  const paste = async () => { let last; for (const l of lines) last = await t.db.prepare(l).all(); return last.results; };
  for (let time = 1; time <= 2; time++) assert.deepEqual(await paste(), [{ logins: "4 of 4", profiles: "3 of 3", answers: "4 of 4", translations: "2 of 2", ratings: "2 of 2", decisions: "2 of 2" }]);
  pass("the numbers agree, also after pasting twice");

  // Row by row: what the old database has, in the new one's form.
  for (const [table, columns] of Object.entries({ answers: "id, kind, ref, person_id, body, comment, created_at", translations: "id, prompt_ref, person_id, btrim(text) as text, flags_kept, fix_of, created_at",
    ratings: "id, translation_id, person_id, verdict, fix_translation_id, comment, created_at", decisions: "id, kind, word_ref, translation_id, board_id, outcome, value, note, created_at, exported_in, exported_at",
    profiles: "id, credit_name, credit, role, github, occupation, school, consent_version, licence_words, licence_sentences, created_at" })) {
    const was = await old(`select coalesce(json_agg(x order by id), '[]')::text from (select ${columns} from public.${table}) x`);
    const same = (r) => { for (const k of ["body", "flags_kept", "value"]) if (typeof r[k] === "string") r[k] = JSON.parse(r[k]);
      if (r.created_at) r.created_at = Date.parse(r.created_at); if (typeof r.credit === "number") r.credit = r.credit === 1; if (r.comment) r.comment = r.comment.replace(/\r/g, ""); return r; };
    const is = await t.sql(`select ${columns.replace("btrim(text) as text", "text")} from ${table} order by id`);
    assert.deepEqual(is.map(same), JSON.parse(was).map(same), table);
    assert.ok(is.length);
  }
  pass("every row arrived as it was");
  assert.deepEqual(await t.sql("select handle from profiles order by created_at"), ["victorgomesrt-rgb", "contributor-2", "contributor-3"].map((handle) => ({ handle })));
  assert.deepEqual((await t.sql("select says from answers order by id")).map((r) => r.says), [1, 0, 1, 1]);
  pass("handles made from a name became numbers, and answers that say nothing are known as such");

  const ask = (method, path, body, cookie = "") => t.fetch(t.url + path, { method, headers: { origin: t.url, "content-type": "application/json", cookie }, body: body && JSON.stringify(body) });
  const signIn = async (email) => {
    const asked = (await ask("POST", "/api/code", { email })).headers.get("set-cookie").split(";")[0];
    const res = await ask("POST", "/api/session", { email, code: t.mail.sent.at(-1).code }, asked);
    return res.headers.getSetCookie()[0].split(";")[0];
  };
  const ben = await signIn("ben@example.org");
  const work = await (await ask("GET", "/api/work", undefined, ben)).json();
  assert.deepEqual([work.people[0].id, work.answers.length, work.translations[0].text], [B, 2, NASTY]);
  const saved = await (await ask("POST", "/api/answers", { kind: "review", ref: "pap-000009", body: {} }, ben)).json();
  assert.equal(saved.row.id, 6);
  const victor = await signIn("victor@example.org");
  assert.equal((await (await ask("GET", "/api/state", undefined, victor)).json()).board, true);
  const made = await (await ask("POST", "/api/profile", { name: "New", consent_version: "tool-2026-12" }, await signIn("new@example.org"))).json();
  assert.equal(made.me.handle, "contributor-5");
  pass("people sign in with the same address and find their work; new rows and people get new numbers");

  // A database where migration 002 had run: its numbers stay.
  await old(`alter table public.profiles add column disabled boolean not null default false;
    update public.profiles set handle = 'contributor-7', disabled = true where id = '${C}'; update public.profiles set handle = 'contributor-1' where id = '${B}'`);
  const again = (await old(file("../move-from-supabase.sql").replace(/^create function/gm, "create or replace function"))).split("\n");
  assert.deepEqual(again.slice(0, 4).map((l) => l.match(/select (\d+), '[0-9-]+(\w)'/).slice(1).join("")).sort(), ["1b", "7c", "8a", "9d"]);
  assert.ok(again.some((l) => /'contributor-7'.*, 1, '2026/.test(l)));
  pass("numbers given out before are kept");
} catch (e) { console.error("FAIL: " + e.stack); process.exitCode = 1; } finally { await t.close(); }
process.exit();
