// What the tool costs in database rows, against Cloudflare's free plan: 5 million
// rows read and 100,000 written a day (developers.cloudflare.com/d1/platform/pricing).
// It fills a throwaway database as full as the first round will get, runs what one
// person does, and adds up what D1 itself counts.
//
//   node tools/contribute/cloudflare/tests/budget.mjs

import assert from "node:assert/strict";
import { startTool } from "./tool.mjs";
import * as tool from "../src/tool.mjs";

const WORDS = 200, PROMPTS = 300, PEOPLE = 20;
const t = await startTool();
let used = { read: 0, written: 0 };
const count = (r) => { for (const x of [].concat(r)) { used.read += x.meta.rows_read; used.written += x.meta.rows_written; } return r; };
const wrap = (s) => ({ s, bind: (...a) => wrap(s.bind(...a)), all: async () => count(await s.all()), run: async () => count(await s.run()), first: async () => count(await s.all()).results[0] ?? null });
const db = { prepare: (sql) => wrap(t.db.prepare(sql)), batch: async (list) => count(await t.db.batch(list.map((x) => x.s))) };

const day = (n) => new Date(Date.now() - n * 86400000).toISOString();
const id = (n) => "00000000-0000-4000-8000-" + String(n).padStart(12, "0"), pad = (p, n) => p + String(n).padStart(6, "0");
const put = [];
const add = (sql, ...a) => put.push(t.db.prepare(sql).bind(...a));
for (let p = 1; p <= PEOPLE; p++) {
  add("insert into logins (id, email, created_at) values (?, ?, ?)", id(p), `p${p}@example.org`, day(30));
  add("insert into profiles (id, handle, consent_version, role, created_at) values (?, ?, 'tool-2026-12', ?, ?)", id(p), "contributor-" + p, p <= 2 ? "board" : "contributor", day(30));
}
for (let w = 1; w <= WORDS; w++) for (let k = 0; k < (w % 10 ? 2 : 4); k++)
  add("insert into answers (kind, ref, person_id, body, says, created_at) values (?, ?, ?, '{}', ?, ?)", w <= 150 ? "review" : "translate", pad("pap-", w), id(3 + (w + k) % (PEOPLE - 2)), w % 10 && 1, day(10));
let tr = 0;
for (let p = 1; p <= PROMPTS; p++) for (let k = 0; k < 2; k++) {
  add("insert into translations (prompt_ref, person_id, text, created_at) values (?, ?, ?, ?)", pad("prm-", p), id(3 + (p + k) % (PEOPLE - 2)), "sentence " + p + " " + k, day(10)); tr++;
  if (p < PROMPTS - 20) for (let r = 1; r <= 2; r++) add("insert into ratings (translation_id, person_id, verdict, created_at) values (?, ?, 'good', ?)", tr, id(3 + (p + k + r * 3) % (PEOPLE - 2)), day(9));
}
for (let i = 0; i < put.length; i += 200) await t.db.batch(put.slice(i, i + 200));

const me = async (n) => (await t.sql("select * from profiles where id = ?", id(n)))[0];
const now = new Date().toISOString(), url = (q = "") => new URL("http://x/api/work" + q);
async function cost(what, run) { used = { read: 0, written: 0 }; const out = await run(); console.log(`${what.padEnd(34)} read ${String(used.read).padStart(6)}   written ${String(used.written).padStart(3)}   ${JSON.stringify(out).length} characters`); return { ...used }; }
const teacher = await me(5), member = await me(1);
const c = {
  state: await cost("start screen, a teacher", () => tool.state({ db, me: teacher })),
  work: await cost("own work, a teacher", () => tool.work({ db, me: teacher, url: url() })),
  answer: await cost("save an answer", () => tool.answer({ db, me: teacher, now, body: { kind: "review", ref: "pap-000900", body: { verdicts: { en: { verdict: "correct" } } } } })),
  sentence: await cost("save a sentence", () => tool.translate({ db, me: teacher, now, body: { prompt_ref: "prm-000300", text: "one more" } })),
  rating: await cost("save a rating", () => tool.rate({ db, me: teacher, now, body: { translation_id: tr, verdict: "fix", fix_text: "better" } })),
  board: await cost("start screen, a board member", () => tool.state({ db, me: member })),
  all: await cost("everyone's work, a board member", () => tool.work({ db, me: member, url: url() })),
  decide: await cost("save a decision", () => tool.decide({ db, me: member, now, body: { kind: "review", word_ref: "pap-000001", outcome: "reviewed", value: { en: { value: "x", from: "machine" } } } })),
  credits: await cost("credits", () => tool.credits({ db }))
};
// One busy hour: the website asks for the start screen at most once a minute,
// and people save 80 things. Every request also looks up the sign-in (2 rows).
const save = Math.max(c.answer.read, c.sentence.read, c.rating.read) + 2, wrote = Math.max(c.answer.written, c.sentence.written, c.rating.written);
const hour = { read: 60 * (c.state.read + 2) + c.work.read + 80 * save, written: 80 * wrote };
const hours = Math.floor(Math.min(5e6 / hour.read, 1e5 / hour.written, 1e5 / (60 + 80)));
console.log(`one person for one busy hour: ${hour.read} read, ${hour.written} written, 140 requests`);
console.log(`the free plan is enough for ${hours} such hours a day, with the first round finished`);
assert.ok(hours >= 20, "fewer than 20 teacher-hours a day fit in the free plan");
await t.close();
process.exit();
