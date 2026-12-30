// Every rule of the contribution tool, tried from outside as an attacker, a
// teacher, a board member and a maintainer would. Run it after npm ci:
//
//   node tools/contribute/cloudflare/tests/api.mjs

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { FROM, startTool } from "./tool.mjs";

const t = await startTool();
const pass = (what) => console.log("PASS: " + what);
let step = "", network = "198.51.100.1";
setTimeout(() => { console.error("FAIL while " + step + ": the run took more than two minutes"); process.exit(1); }, 120000).unref();

// One browser: it keeps its cookie and sends what a browser sends.
function browser(name) {
  const b = { name, cookie: "", asked: "", last: null, network: null };
  b.ask = async (method, address, body, headers = {}) => {
    const res = await t.fetch(t.url + address, { method, redirect: "manual",
      headers: { ...(method === "GET" ? {} : { origin: t.url, "content-type": "application/json" }), ...(b.cookie || b.asked ? { cookie: [b.cookie, b.asked].filter(Boolean).join("; ") } : {}), "cf-connecting-ip": b.network || network, ...headers },
      body: method === "GET" ? undefined : typeof body === "string" ? body : JSON.stringify(body ?? {}) });
    for (const set of res.headers.getSetCookie()) {
      const value = /Max-Age=0$/.test(set) ? "" : set.split(";")[0];
      if (set.startsWith("__Host-contribute-ask=")) b.asked = value; else { b.setCookie = set; b.cookie = value; }
    }
    const text = await res.text();
    b.last = { status: res.status, headers: res.headers, text, body: text.startsWith("{") ? JSON.parse(text) : null };
    if (b.watch) b.watch(b.last);
    return b.last;
  };
  b.ok = async (...a) => { const r = await b.ask(...a); assert.equal(r.status, 200, `${name} ${a[0]} ${a[1]}: ${r.status} ${r.text}`); return r.body; };
  b.no = async (status, code, ...a) => { const r = await b.ask(...a); assert.deepEqual([r.status, r.body?.error], [status, code], `${name} ${a[0]} ${a[1]} ${JSON.stringify(a[2])}: ${r.text}`); };
  return b;
}
const codeFor = (email) => t.mail.sent.filter((m) => m.to === email).at(-1).code;
async function signIn(name, email = name.toLowerCase() + "@example.org") {
  const b = browser(name);
  await b.ok("POST", "/api/code", { email });
  await b.ok("POST", "/api/session", { email, code: codeFor(email) });
  return b;
}
async function join(name, more = {}) {
  const b = await signIn(name);
  b.me = (await b.ok("POST", "/api/profile", { name: "Test Teacher " + name, credit: true, school: "Test school", occupation: "teacher", consent_version: "tool-2026-12", ...more })).me;
  return b;
}
const review = (v = "correct") => ({ verdicts: { en: { verdict: v, fix: "" }, nl: { verdict: "unsure", fix: "" }, es: { verdict: "unsure", fix: "" } } });
const values = (en) => ({ unknown: !en, values: { en, nl: "", es: "" } });
const pap = (n) => "pap-" + String(n).padStart(6, "0"), prm = (n) => "prm-" + String(n).padStart(6, "0");
const answer = (b, kind, n, body) => ["POST", "/api/answers", { kind, ref: pap(n), body }];
const wrongCode = (code) => String((Number(code) + 1) % 1000000).padStart(6, "0");

try {
  // -------------------------------------------------------------- a visitor
  step = "visiting without signing in";
  const routes = [...readFileSync(new URL("../src/worker.mjs", import.meta.url), "utf8").matchAll(/"(\w+) (\/api\/\w+)": \[(\w+)/g)].map((m) => m.slice(1));
  assert.equal(routes.length, 14);
  const visitor = browser("visitor");
  for (const [method, address, who] of routes.filter((r) => r[2] !== "ANYONE")) {
    await visitor.no(401, "signed_out", method, address, {});
    visitor.cookie = "__Host-contribute=" + "a".repeat(64);
    await visitor.no(401, "signed_out", method, address, {});
    visitor.cookie = "__Host-contribute=' or 1=1 --";
    await visitor.no(401, "signed_out", method, address, {});
    visitor.cookie = "";
  }
  assert.deepEqual(routes.filter((r) => r[2] === "ANYONE").map((r) => r[0] + r[1]), ["GET/api/health", "POST/api/code", "POST/api/session", "DELETE/api/session"]);
  pass("without signing in, or with a made-up sign-in, nothing can be read or saved: " + routes.length + " addresses");
  for (const [method, address] of [["GET", "/api/answers"], ["GET", "/api/profiles"], ["GET", "/api/logins"], ["PUT", "/api/answers"], ["PATCH", "/api/answers"], ["DELETE", "/api/answers"],
    ["GET", "/api/session"], ["GET", "/api/sessions"], ["GET", "/api/"], ["GET", "/api/../src/worker.mjs"], ["GET", "/api/state/"], ["GET", "/API/state"]]) {
    const r = await visitor.ask(method, address, {});
    assert.ok([403, 404, 405].includes(r.status) && !/logins|email|select/i.test(r.text), method + address + r.status);
  }
  pass("there is no address that lists people, sign-ins or tables");

  // -------------------------------------------------------------- codes
  step = "asking for codes";
  for (const email of ["", "x", "a@b", "a b@example.org", "a@example.org,b@example.org", "<a@example.org>", "a@example.org\r\nBcc: b@example.org", "a".repeat(250) + "@example.org", null, 5, { a: 1 }, ["a@example.org"].concat("b@example.org")])
    await visitor.no(400, "bad_address", "POST", "/api/code", { email });
  assert.equal(t.mail.sent.length, 0);
  const eva = browser("Eva");
  await eva.ok("POST", "/api/code", { email: "  Eva@Example.org " });
  const first = t.mail.sent[0];
  assert.deepEqual([first.to, first.from], ["eva@example.org", FROM]);
  assert.ok(first.html.includes(first.code) && /one hour/.test(first.text));
  await eva.no(429, "code_wait", "POST", "/api/code", { email: "eva@example.org" });
  assert.match(eva.asked, /^__Host-contribute-ask=[0-9a-f]{64}$/);
  assert.equal(await t.one("select count(*) from logins"), 0);
  const kept = JSON.stringify([await t.sql("select * from codes"), await t.sql("select * from sends")]);
  assert.ok(!kept.includes(first.code) && !/eva|198\.51/i.test(kept));
  pass("a code goes only to one well-formed address, and until it is used neither the code nor the address is in the database");
  await eva.no(400, "code_wrong", "POST", "/api/session", { email: "eva@example.org", code: wrongCode(first.code) });
  await eva.no(400, "code_wrong", "POST", "/api/session", { email: "other@example.org", code: first.code });
  for (const code of ["", "12345", "1234567", null, "abcdef", { a: 1 }, "' or '1'='1"]) await eva.no(400, "code_wrong", "POST", "/api/session", { email: "eva@example.org", code });
  assert.equal(eva.cookie, "");
  await eva.ok("POST", "/api/session", { email: "EVA@example.org", code: first.code });
  assert.match(eva.setCookie, /^__Host-contribute=[0-9a-f]{64}; Path=\/; Secure; HttpOnly; SameSite=Strict; Max-Age=7776000$/);
  assert.ok(!JSON.stringify(await t.sql("select * from sessions")).includes(eva.cookie.split("=")[1]));
  assert.equal(eva.asked, "");
  pass("the right code signs in once; the cookie is closed to scripts and other websites, and the database keeps only its hash");

  step = "guessing codes";
  const guess = browser("guesser");
  await guess.ok("POST", "/api/code", { email: "victim@example.org" });
  const right = codeFor("victim@example.org");
  await Promise.all(Array.from({ length: 12 }, () => guess.ask("POST", "/api/session", { email: "victim@example.org", code: wrongCode(right) })));
  await guess.no(400, "code_wrong", "POST", "/api/session", { email: "victim@example.org", code: right });
  assert.equal(await t.one("select tries from codes"), 5);
  pass("after five wrong tries, also when they arrive at once, even the right code no longer works");
  // Somebody who knows a teacher's address, elsewhere, cannot keep that teacher out.
  await t.sql("delete from sends");
  const teacher = browser("teacher"), stranger = browser("stranger");
  stranger.network = "203.0.113.9";
  await teacher.ok("POST", "/api/code", { email: "victim@example.org" });
  const theirs = codeFor("victim@example.org");
  for (let i = 0; i < 10; i++) { await t.sql("update sends set at = ? where id > 1", new Date(Date.now() - 7200000).toISOString()); await stranger.ok("POST", "/api/code", { email: "victim@example.org" }); }
  await t.sql("update sends set at = ? where id > 1", new Date(Date.now() - 7200000).toISOString());
  await stranger.no(429, "code_day", "POST", "/api/code", { email: "victim@example.org" });
  for (let i = 0; i < 6; i++) await stranger.no(400, "code_wrong", "POST", "/api/session", { email: "victim@example.org", code: wrongCode(codeFor("victim@example.org")) });
  await stranger.no(400, "code_wrong", "POST", "/api/session", { email: "victim@example.org", code: theirs });
  await browser("no cookies").no(400, "no_cookie", "POST", "/api/session", { email: "victim@example.org", code: theirs });
  await teacher.ok("POST", "/api/session", { email: "victim@example.org", code: theirs });
  await t.sql("update sends set at = ?", new Date(Date.now() - 7200000).toISOString());
  await teacher.ok("POST", "/api/code", { email: "victim@example.org" });
  pass("a code works only in the browser that asked for it, and a stranger who asks codes for somebody's address does not lock them out");
  await t.sql("update sends set at = '2026-01-01T00:00:00.000Z'");
  await guess.ok("POST", "/api/code", { email: "victim@example.org" });
  await t.sql("update codes set expires_at = ?", new Date(Date.now() - 1000).toISOString());
  await guess.no(400, "code_wrong", "POST", "/api/session", { email: "victim@example.org", code: codeFor("victim@example.org") });
  pass("a code stops working after an hour");
  await t.sql("update sends set at = '2026-01-01T00:00:00.000Z'");
  await guess.ok("POST", "/api/code", { email: "twice@example.org" });
  const both = await Promise.all([guess, guess].map((b) => b.ask("POST", "/api/session", { email: "twice@example.org", code: codeFor("twice@example.org") })));
  assert.deepEqual(both.map((r) => r.status).sort(), [200, 400]);
  pass("one code used twice at the same moment signs in once");

  step = "limits on codes";
  const ago = (minutes) => new Date(Date.now() - minutes * 60000).toISOString();
  const pretend = async (n, minutes, column, sample) => {
    const row = (await t.sql("select * from sends order by id desc limit 1"))[0];
    await t.sql("delete from sends");
    await t.db.batch(Array.from({ length: n }, (_, i) => t.db.prepare("insert into sends (email_hash, network_hash, newcomer, at) values (?, ?, ?, ?)")
      .bind(["own", "address"].includes(column) ? row.email_hash : "e" + i, ["own", "network"].includes(column) ? row.network_hash : "n" + i, column === "known" ? 0 : 1, ago(minutes))));
  };
  const nag = browser("nag");
  const askAgain = () => nag.ask("POST", "/api/code", { email: "nag@example.org" });
  nag.network = "192.0.2.7";
  // [how many codes went out, how long ago, for whom, what the next request hears]
  for (const [n, minutes, whose, hears] of [[4, 30, "own"], [5, 30, "own", "code_limit"], [9, 600, "own"], [10, 600, "own", "code_day"], [29, 600, "address"], [30, 600, "address", "code_day"],
    [59, 30, "network"], [60, 30, "network", "code_limit"], [149, 600, "network"], [150, 600, "network", "code_day"], [149, 600, "newcomers"], [150, 600, "newcomers", "code_day"], [249, 600, "known"], [250, 600, "known", "code_day"]]) {
    await t.sql("delete from sends"); assert.equal((await askAgain()).status, 200);
    await pretend(n, minutes, whose);
    assert.equal((await askAgain()).body.error, hears, n + " codes, " + whose);
  }
  // A flood of made-up addresses leaves room for who has signed in before.
  await t.sql("delete from sends"); await askAgain();
  await pretend(150, 600, "newcomers");
  await browser("Eva again").ok("POST", "/api/code", { email: "eva@example.org" });
  // One IPv6 connection has many addresses, however they are written.
  await t.sql("delete from sends");
  const home = (address) => { const b = browser(address); b.network = address; return b.ok("POST", "/api/code", { email: "x" + address.replace(/\W/g, "") + "@example.org" }); };
  for (const a of ["2001:db8::1", "2001:db8::2:3", "2001:db8:0:0:9:8:7:6", "2001:0db8:0000:0000::5"]) await home(a);
  assert.equal(await t.one("select count(distinct network_hash) from sends"), 1);
  await home("2001:db8:0:1::1");
  assert.equal(await t.one("select count(distinct network_hash) from sends"), 2);
  await t.sql("delete from sends");
  const sentBefore = t.mail.sent.length;
  const rush = await Promise.all(Array.from({ length: 10 }, askAgain));
  assert.equal(rush.filter((r) => r.status === 200).length, 1);
  assert.ok(rush.every((r) => r.status === 200 || r.body.error === "code_wait"));
  assert.equal(t.mail.sent.length, sentBefore + 1);
  pass("codes per address, per network and for everyone together are limited, also when asked for at once");

  step = "a mail service that refuses";
  await t.sql("delete from sends");
  t.mail.refuse = [401, { code: "unauthorized", message: "unrecognised IP address, nag@example.org" }];
  await nag.no(503, "mail", "POST", "/api/code", { email: "nag@example.org" });
  t.mail.refuse = [400, { code: "invalid_parameter", message: "email is not valid in to" }];
  await nag.no(400, "bad_address", "POST", "/api/code", { email: "nag@example.org" });
  t.mail.refuse = null;
  assert.equal(await t.one("select count(*) from sends"), 0);
  assert.equal((await askAgain()).status, 200);
  assert.ok(!JSON.stringify(t.logs()).includes("nag@example.org"));
  pass("when the mail service refuses, the person hears so, may try again at once, and no address goes into the log");

  // -------------------------------------------------------------- other websites, odd requests
  step = "requests from elsewhere";
  await t.sql("delete from sends");
  const ana = await join("Ana");
  for (const headers of [{ origin: "https://evil.example" }, { origin: "null" }, { origin: "" }]) await ana.no(403, "other_site", "POST", "/api/translations", { prompt_ref: prm(1), text: "x" }, headers);
  await ana.no(415, "not_json", "POST", "/api/translations", "text=x", { "content-type": "text/plain" });
  await ana.no(413, "too_large", "POST", "/api/translations", { prompt_ref: prm(1), text: "x".repeat(30000) });
  let parts = 0;                             // without saying how long it is
  const long = await t.fetch(t.url + "/api/translations", { method: "POST", duplex: "half", headers: { origin: t.url, "content-type": "application/json", cookie: ana.cookie },
    body: new ReadableStream({ pull(q) { if (parts++ < 100) q.enqueue(new Uint8Array(10000).fill(32)); else q.close(); } }) });
  assert.equal(long.status, 413);
  await ana.no(400, "not_json", "POST", "/api/translations", "{");
  await ana.no(400, "not_json", "POST", "/api/translations", "[1]");
  const seen = await ana.ask("GET", "/api/state");
  assert.deepEqual([seen.headers.get("cache-control"), seen.headers.get("access-control-allow-origin")], ["no-store", null]);
  pass("another website cannot save or read anything on somebody's behalf");
  for (const body of [{}, { kind: "review" }, { kind: "x", ref: pap(1), body: {} }, { kind: "review", ref: "pap-1", body: {} }, { kind: "review", ref: pap(1) + "'", body: {} }, { kind: "review", ref: [pap(1)], body: {} },
    { kind: "review", ref: pap(1), body: { verdicts: { en: { verdict: "maybe" } } } }, { kind: "review", ref: pap(1), body: review(), comment: "x".repeat(1001) }, { kind: "translate", ref: pap(1), body: { values: { en: "x".repeat(401) } } }])
    await ana.no(400, "not_accepted", "POST", "/api/answers", body);
  for (const body of [{ prompt_ref: prm(1), text: "" }, { prompt_ref: prm(1), text: "   " }, { prompt_ref: prm(1), text: "x".repeat(401) }, { prompt_ref: "1", text: "x" }, { prompt_ref: prm(1), text: { a: 1 } }, { prompt_ref: prm(1), text: { toString: 1 } }, { prompt_ref: prm(1), text: "half \ud83d emoji" }, { prompt_ref: prm(1), text: "a\u0000b" },
    { prompt_ref: prm(1), text: "a\u0001b" }, { prompt_ref: prm(1), text: "x", flags_kept: [{ id: "a", text: "\ud800" }] }, { prompt_ref: prm(1), text: "x", flags_kept: [{ fixes: [{ toString: 1 }] }] }, { prompt_ref: prm(1), text: "x", flags_kept: "y" }])
    await ana.no(400, "not_accepted", "POST", "/api/translations", body);
  assert.equal(await t.one("select (select count(*) from answers) + (select count(*) from translations)"), 0);
  pass("answers of the wrong form are refused");

  // -------------------------------------------------------------- person A
  step = "person A";
  assert.match(ana.me.handle, /^contributor-[0-9]+$/);
  await ana.ok(...answer(ana, "review", 1, { ...review(), role: "maintainer", junk: "<script>" }));
  assert.ok(!(await t.one("select body from answers")).includes("junk"));
  const trA = (await ana.ok("POST", "/api/translations", { prompt_ref: prm(1), text: "test sentence a" })).row.id;
  pass("A has a profile with a number for a handle, an answer and a sentence");
  assert.equal((await ana.ok("POST", "/api/translations", { prompt_ref: prm(1), text: " test sentence a " })).saved_before, true);
  assert.equal(await t.one("select count(*) from translations"), 1);
  pass("the same sentence is not saved twice");
  assert.equal((await ana.ok(...answer(ana, "review", 1, review()))).same, true);
  const again = await ana.ok(...answer(ana, "review", 1, review("wrong")));
  assert.equal(again.same, false);
  assert.deepEqual([again.saved_before, await t.one("select count(*) from answers"), JSON.parse(await t.one("select body from answers")).verdicts.en.verdict], [true, 1, "correct"]);
  pass("A cannot answer the same word twice, and the first answer stays as it was");
  await ana.ok("PATCH", "/api/profile", { credit_name: "Ana C.", role: "maintainer", handle: "victorgomesrt-rgb", github: "x", disabled: false, id: "z", consent_version: "tool-2000-01" });
  await ana.ok("POST", "/api/profile", { name: "Other", role: "board", handle: "sneaky", consent_version: "tool-2026-12" });
  assert.deepEqual(await t.sql("select handle, role, github, credit_name, consent_version from profiles"), [{ handle: ana.me.handle, role: "contributor", github: null, credit_name: "Ana C.", consent_version: "tool-2026-12" }]);
  pass("A can change their name, but not their role, handle, GitHub name or agreement");
  await eva.no(403, "no_profile", "POST", "/api/translations", { prompt_ref: prm(1), text: "x" });
  await eva.no(403, "no_profile", "GET", "/api/work");
  assert.deepEqual(await eva.ok("GET", "/api/state"), { me: null });
  pass("without a profile and its agreement, nobody can save or read");

  // -------------------------------------------------------------- person B
  step = "person B";
  const ben = await join("Ben", { credit: false, occupation: "linguist" });
  const everythingBenSees = [];
  ben.watch = (r) => everythingBenSees.push(r.text);
  const credits = (await ben.ok("GET", "/api/credits")).credits;
  assert.ok(credits.some((c) => c.name === "Ana C." && c.contributions === 2) && credits.some((c) => c.name === ben.me.handle));
  assert.ok(!JSON.stringify(credits).includes("Teacher Ben"));
  pass("the credits name only people who agreed");
  const own = await ben.ok("GET", "/api/work");
  assert.deepEqual([own.answers, own.translations, own.ratings, own.decisions, own.people.map((p) => p.id)], [[], [], [], [], [ben.me.id]]);
  pass("B cannot see A's answers, sentences or profile");
  let state = await ben.ok("GET", "/api/state");
  assert.deepEqual([state.review_closed, state.prompts, state.rate_open], [[], { [prm(1)]: 1 }, 1]);
  assert.deepEqual(Object.keys(state.rate[0]).sort(), ["flags_kept", "id", "prompt_ref", "text"]);
  assert.ok(!everythingBenSees.join().includes(ana.me.id));
  pass("A's sentence is offered to B for rating, without its author");
  const forged = await ben.ok("POST", "/api/answers", { kind: "review", ref: pap(1), body: review(), person_id: ana.me.id, id: 1, says: 0 });
  assert.equal(forged.row.person_id, ben.me.id);
  pass("B gives the second answer, and cannot do so in A's name");
  await ben.ok("POST", "/api/ratings", { translation_id: trA, verdict: "good", person_id: ana.me.id });
  assert.equal((await ben.ok("POST", "/api/ratings", { translation_id: trA, verdict: "good" })).same, true);
  assert.equal((await ben.ok("POST", "/api/ratings", { translation_id: trA, verdict: "fix", fix_text: "other" })).same, false);
  assert.deepEqual(await t.sql("select person_id, verdict from ratings"), [{ person_id: ben.me.id, verdict: "good" }]);
  pass("B rates A's sentence, once");
  const trB = (await ben.ok("POST", "/api/translations", { prompt_ref: prm(2), text: "test sentence b" })).row.id;
  await ben.no(403, "not_allowed", "POST", "/api/ratings", { translation_id: trB, verdict: "good" });
  await ben.no(403, "not_allowed", "POST", "/api/ratings", { translation_id: 999, verdict: "good" });
  pass("B cannot rate their own sentence, or one that is not there");
  await ben.no(403, "not_allowed", "POST", "/api/decisions", { kind: "review", word_ref: pap(1), outcome: "disputed" });
  await ben.no(403, "not_allowed", "DELETE", "/api/decisions?id=1");
  state = await ben.ok("GET", "/api/state");
  assert.deepEqual([state.board, state.board_items], [false, []]);
  pass("a contributor cannot decide, and sees nothing of the board");

  step = "a correction";
  await ana.ok("POST", "/api/ratings", { translation_id: trB, verdict: "fix", fix_text: "test correction a", fix_flags: [{ id: "x", text: "y", fixes: ["z"] }] });
  assert.equal(await t.one("select count(*) from ratings r join translations f on f.id = r.fix_translation_id where f.fix_of = ? and f.text = 'test correction a' and f.prompt_ref = ?", trB, prm(2)), 1);
  assert.equal((await ana.ok("POST", "/api/ratings", { translation_id: trB, verdict: "fix", fix_text: "test correction a" })).same, true);
  assert.equal((await ana.ok("POST", "/api/ratings", { translation_id: trB, verdict: "fix", fix_text: "test correction a2" })).same, false);
  await ana.no(400, "not_accepted", "POST", "/api/ratings", { translation_id: trB, verdict: "fix", fix_text: " " });
  assert.equal(await t.one("select count(*) from translations where fix_of = ?", trB), 1);
  pass("a correction is saved together with its rating, and a refused rating keeps none");

  // -------------------------------------------------------------- person C
  step = "person C";
  const cleo = await join("Cleo");
  assert.deepEqual((await cleo.ok("GET", "/api/state")).review_closed, [pap(1)]);
  await cleo.no(409, "full", ...answer(cleo, "review", 1, review()));
  pass("a third answer on the same word is refused");
  await cleo.ok(...answer(cleo, "translate", 5, values(""))); await ben.ok(...answer(ben, "translate", 5, values("")));
  await cleo.ok(...answer(cleo, "review", 6, review("unsure"))); await ben.ok(...answer(ben, "review", 6, review("unsure")));
  state = await ana.ok("GET", "/api/state");
  assert.ok(!state.translate_closed.includes(pap(5)) && !state.review_closed.includes(pap(6)));
  await ana.ok(...answer(ana, "translate", 5, values("x")));
  pass("after two people who did not know a word, a third can still answer it");
  step = "five people who do not know a word";
  const five = await Promise.all(["Kai", "Lia", "Max", "Nia", "Oda", "Pim"].map((n) => join(n)));
  for (const b of five.slice(0, 5)) await b.ok(...answer(b, "translate", 8, values("")));
  await five[5].no(409, "full", ...answer(five[5], "translate", 8, values("x")));
  assert.ok((await five[5].ok("GET", "/api/state")).translate_closed.includes(pap(8)));
  await t.sql("update profiles set role = 'maintainer' where id = ?", five[5].me.id);
  assert.deepEqual((await five[5].ok("GET", "/api/state")).board_items.filter((x) => x.item === pap(8)), [{ kind: "translate", item: pap(8), can: true }]);
  await t.sql("delete from logins where id in (select value from json_each(?))", JSON.stringify(five.map((b) => b.me.id)));
  pass("after five answers of any kind a word is closed and goes to the board");

  step = "two people at the same moment";
  const crowd = await Promise.all(["Fae", "Gio", "Hana", "Ivo", "Jo"].map((n) => join(n)));
  for (let n = 100; n < 106; n++) {
    await crowd[0].ok(...answer(crowd[0], "review", n, review()));
    const r = await Promise.all(crowd.slice(1).map((b) => b.ask(...answer(b, "review", n, review()))));
    assert.deepEqual(r.map((x) => x.status).sort(), [200, 409, 409, 409]);
    assert.equal(await t.one("select count(*) from answers where ref = ?", pap(n)), 2);
  }
  const shared = (await crowd[0].ok("POST", "/api/translations", { prompt_ref: prm(50), text: "crowd" })).row.id;
  const rated = await Promise.all(crowd.slice(1).map((b, i) => b.ask("POST", "/api/ratings", { translation_id: shared, verdict: "fix", fix_text: "crowd " + i })));
  assert.deepEqual(rated.map((x) => x.status).sort(), [200, 200, 409, 409]);
  assert.deepEqual([await t.one("select count(*) from ratings where translation_id = ?", shared), await t.one("select count(*) from translations where fix_of = ?", shared)], [2, 2]);
  const double = await Promise.all(Array.from({ length: 6 }, () => crowd[0].ask("POST", "/api/translations", { prompt_ref: prm(51), text: "double click" })));
  assert.ok(double.every((r) => r.status === 200));
  assert.equal(await t.one("select count(*) from translations where text = 'double click'"), 1);
  pass("when several save at the same moment, only one becomes the second, and a double click saves once");
  await t.sql("delete from profiles where id in (select value from json_each(?))", JSON.stringify(crowd.map((b) => b.me.id)));
  assert.equal(await t.one("select (select count(*) from answers where ref >= 'pap-000100') + (select count(*) from translations where prompt_ref >= 'prm-000050')"), 0);
  pass("removing people removes their answers, sentences and ratings");

  // -------------------------------------------------------------- the board
  step = "a maintainer while the board is small";
  const role = (b, r, github = null) => t.sql("update profiles set role = ?, github = ? where id = ?", r, github, b.me.id);
  await role(ana, "maintainer", "test-a");
  state = await ana.ok("GET", "/api/state");
  assert.equal(state.board, true);
  assert.equal((await ana.ok("GET", "/api/work")).answers.filter((a) => a.ref === pap(1)).length, 2);
  pass("while the board has fewer than two members, a maintainer does its work");

  step = "the board";
  await role(cleo, "board", "test-c"); await role(ben, "board");
  const canFor = async (b) => Object.fromEntries((await b.ok("GET", "/api/state")).board_items.map((x) => [x.kind + ":" + x.item, x.can]));
  assert.deepEqual(await canFor(cleo), { ["review:" + pap(1)]: true, ["sentence:" + trA]: true, ["sentence:" + trB]: true });
  assert.deepEqual(await canFor(ben), { ["review:" + pap(1)]: false, ["sentence:" + trA]: false, ["sentence:" + trB]: false });
  const all = await cleo.ok("GET", "/api/work");
  assert.equal(all.answers.filter((a) => a.ref === pap(1)).length, 2);
  assert.ok(all.people.length >= 3 && !/@/.test(cleo.last.text));
  pass("a board member sees every answer and the open items, and no email addresses");
  const machine = { en: { value: "x", from: "machine" } };
  await cleo.no(403, "not_allowed", "POST", "/api/decisions", { kind: "review", word_ref: pap(99), outcome: "reviewed", value: machine });
  await cleo.no(403, "not_allowed", "POST", "/api/decisions", { kind: "translate", word_ref: pap(5), outcome: "disputed" });
  pass("the board cannot decide a word that has no answers yet, or one the member took part in");
  for (const body of [{ kind: "review", word_ref: pap(1), outcome: "reviewed" }, { kind: "review", word_ref: pap(1), outcome: "maybe", value: machine }, { kind: "review", word_ref: pap(1), outcome: "reviewed", value: { en: { value: "x", from: "nobody" } } },
    { kind: "sentence", translation_id: "1", outcome: "disputed" }, { kind: "sentence", translation_id: trA, outcome: "reviewed", value: { text: "", from: "board" } }])
    await cleo.no(400, "not_accepted", "POST", "/api/decisions", body);
  const dec = (await cleo.ok("POST", "/api/decisions", { kind: "review", word_ref: pap(1), outcome: "reviewed", value: machine, exported_in: "https://example.invalid", board_id: ben.me.id })).row;
  assert.deepEqual([dec.exported_in, dec.board_id], [null, cleo.me.id]);
  await cleo.ok("POST", "/api/decisions", { kind: "sentence", translation_id: trA, outcome: "reviewed", value: { text: "test sentence a", from: ana.me.id, translation_id: trA, flags: [] } });
  pass("C decides a word and a sentence in their own name; only the sync marks decisions as exported");
  assert.equal((await cleo.ok("POST", "/api/decisions", { kind: "review", word_ref: pap(1), outcome: "reviewed", value: machine })).same, true);
  assert.equal((await cleo.ok("POST", "/api/decisions", { kind: "review", word_ref: pap(1), outcome: "disputed" })).same, false);
  const dora = await join("Dora");
  await dora.no(409, "decided", ...answer(dora, "review", 1, review()));
  await dora.no(409, "decided", "POST", "/api/ratings", { translation_id: trA, verdict: "good" });
  pass("after a decision nobody can answer or rate the item");

  step = "the maintainer after the board has two members";
  state = await ana.ok("GET", "/api/state");
  assert.deepEqual([state.board, state.board_items], [false, []]);
  assert.ok((await ana.ok("GET", "/api/work")).answers.every((a) => a.person_id === ana.me.id));
  await ana.no(403, "not_allowed", "POST", "/api/decisions", { kind: "translate", word_ref: pap(5), outcome: "disputed" });
  pass("once the board has two members, a maintainer reads and decides like a contributor");

  step = "an item every board member took part in";
  const trC = (await cleo.ok("POST", "/api/translations", { prompt_ref: prm(3), text: "test sentence c" })).row.id;
  await ben.ok("POST", "/api/ratings", { translation_id: trC, verdict: "good" });
  await ben.no(403, "not_allowed", "POST", "/api/decisions", { kind: "sentence", translation_id: trC, outcome: "disputed" });
  await cleo.no(403, "not_allowed", "POST", "/api/decisions", { kind: "sentence", translation_id: trC, outcome: "disputed" });
  assert.deepEqual(await canFor(ana), { ["sentence:" + trC]: true });
  assert.ok((await ana.ok("GET", "/api/work")).people.length > 1);
  await ana.no(403, "not_allowed", "POST", "/api/decisions", { kind: "sentence", translation_id: trB, outcome: "disputed" });
  const stuck = (await ana.ok("POST", "/api/decisions", { kind: "sentence", translation_id: trC, outcome: "reviewed", value: { text: "test sentence c", from: cleo.me.id, translation_id: trC } })).row;
  assert.equal((await ana.ok("GET", "/api/state")).board, false);
  await cleo.no(403, "not_allowed", "DELETE", "/api/decisions?id=" + stuck.id);
  await ana.ok("DELETE", "/api/decisions?id=" + stuck.id);
  assert.deepEqual(await canFor(ana), { ["sentence:" + trC]: true });
  pass("a maintainer decides, and can undo, only what nobody on the board may decide");
  await t.sql("update decisions set exported_in = 'https://github.com/ARUBAGOV33/papiamento/pull/1' where id = ?", dec.id);
  await cleo.no(403, "not_allowed", "DELETE", "/api/decisions?id=" + dec.id);
  await cleo.no(400, "not_accepted", "DELETE", "/api/decisions?id=1%20or%201=1");
  pass("a decision that is in a pull request cannot be undone in the tool");

  // -------------------------------------------------------------- limits
  step = "limits per day";
  const many = (n, make, at) => t.db.batch(Array.from({ length: n }, (_, i) => t.db.prepare(make).bind(dora.me.id, i, at)));
  const noon = new Date().toISOString();
  await many(200, "insert into translations (person_id, prompt_ref, text, created_at) values (?1, 'prm-000009', 'sentence ' || ?2, ?3)", noon);
  await dora.no(429, "daily_limit", "POST", "/api/translations", { prompt_ref: prm(9), text: "one more" });
  await many(400, "insert into answers (person_id, kind, ref, body, says, created_at) values (?1, 'review', 'pap-' || printf('%06d', 5000 + ?2), '{}', 1, ?3)", noon);
  await dora.no(429, "daily_limit", ...answer(dora, "review", 7, review()));
  await t.sql("update translations set created_at = ? where person_id = ?", ago(25 * 60), dora.me.id);
  await dora.ok("POST", "/api/translations", { prompt_ref: prm(9), text: "one more" });
  pass("there is a limit to what one person saves in a day, and the next day they can go on");
  let after = 0, n = 0, page;
  do { page = await dora.ok("GET", "/api/work?answers=" + after); n += page.answers.length; after = page.answers.at(-1)?.id; } while (page.answers.length === 100);
  assert.equal(n, 400);
  const boardPages = [];
  let from = { answers: 0, translations: 0 };
  do { page = await cleo.ok("GET", `/api/work?answers=${from.answers}&translations=${from.translations}`); boardPages.push(...page.answers.map((a) => a.id)); from = { answers: page.answers.at(-1)?.id ?? from.answers, translations: page.translations.at(-1)?.id ?? from.translations }; } while (page.more);
  assert.deepEqual([boardPages.length, new Set(boardPages).size], [await t.one("select count(*) from answers"), boardPages.length]);
  pass("long lists come in pages, each row once");

  // -------------------------------------------------------------- leaving
  step = "an account that is switched off";
  await t.sql("update profiles set disabled = 1 where id = ?", ben.me.id);
  await ben.no(403, "not_allowed", ...answer(ben, "review", 7, review()));
  await ben.no(403, "not_allowed", "POST", "/api/translations", { prompt_ref: prm(7), text: "x" });
  await ben.no(403, "not_allowed", "POST", "/api/ratings", { translation_id: trB, verdict: "good" });
  await ben.no(403, "not_allowed", "POST", "/api/decisions", { kind: "sentence", translation_id: trB, outcome: "disputed" });
  await ben.no(403, "not_allowed", "PATCH", "/api/profile", { credit_name: "Rude" });
  await ben.no(403, "not_allowed", "PATCH", "/api/profile", { credit: true });
  assert.equal((await ben.ok("PATCH", "/api/profile", { credit: false })).me.credit_name, "Test Teacher Ben");
  state = await ben.ok("GET", "/api/state");
  assert.deepEqual([state.disabled, state.board], [true, false]);
  assert.ok((await ben.ok("GET", "/api/work")).answers.every((a) => a.person_id === ben.me.id));
  pass("a switched-off account can save nothing and no longer sees the board; it can only ask not to be named");

  step = "two people in two tabs of one browser";
  const tab = { "x-person": cleo.me.id };                 // a page that was opened for Cleo, with Dora's cookie by now
  await dora.no(401, "signed_out", "POST", "/api/translations", { prompt_ref: prm(20), text: "Cleo's" }, tab);
  await dora.no(401, "signed_out", "PATCH", "/api/profile", { credit_name: "Cleo" }, tab);
  await dora.no(401, "signed_out", "GET", "/api/state", undefined, tab);
  await dora.ok("DELETE", "/api/session", {}, tab);
  await dora.ok("GET", "/api/state", undefined, { "x-person": dora.me.id });
  assert.equal(await t.one("select count(*) from translations where text = 'Cleo''s'"), 0);
  pass("a page that was opened for somebody else saves nothing, changes nothing and signs nobody out");

  step = "a page gone wild";
  const wild = [];
  for (let i = 0; i < 40; i++) wild.push((await dora.ask("GET", "/api/state")).status);
  assert.ok(wild.includes(429) && wild.filter((s) => s === 200).length <= 60, "refused after a while");
  assert.equal(dora.last.body.error, "slow_down");
  await cleo.ok("GET", "/api/state");
  pass("one person who asks too often is slowed down, and the others are not");

  step = "signing out";
  const old = ana.cookie;
  await ana.ok("DELETE", "/api/session");
  assert.match(ana.setCookie, /^__Host-contribute=; .*Max-Age=0$/);
  assert.equal(ana.cookie, "");
  ana.cookie = old;
  await ana.no(401, "signed_out", "GET", "/api/state");
  await t.sql("update sessions set expires_at = ?", ago(1));
  await cleo.no(401, "signed_out", "GET", "/api/state");
  pass("after signing out, or after 90 days, the old cookie no longer works");
  await t.sql("delete from sends");
  const back = await signIn("Ana");
  assert.equal((await back.ok("GET", "/api/state")).me.id, ana.me.id);
  await t.sql("update sessions set seen_at = ?, expires_at = ?", ago(3 * 1440), ago(-60));
  back.setCookie = "";
  await back.ok("GET", "/api/state");
  assert.match(back.setCookie, /Max-Age=7776000/);
  assert.ok(await t.one("select min(expires_at) from sessions") > ago(-89 * 1440));
  pass("signing in again finds the same person, and using the tool keeps them signed in");
  const number = await t.one("select max(number) from logins");
  await t.sql("delete from logins where number = ?", number);
  await t.sql("delete from sends");
  assert.equal((await join("Zoe")).me.handle, "contributor-" + (number + 1));
  pass("a removed person's number is never given to somebody else");

  // -------------------------------------------------------------- health
  step = "the check from outside";
  const h = async () => (await visitor.ask("GET", "/api/health")).body;
  t.mail.refuse = [401, {}];
  assert.deepEqual(await h(), { database: true, mail: false });
  t.mail.refuse = null;
  assert.deepEqual(await h(), { database: true, mail: false });
  await t.sql("update notes set at = ?", ago(2));             // trouble is looked at again after a minute
  assert.deepEqual(await h(), { database: true, mail: true });
  for (let i = 0; i < 5; i++) await h();
  await t.sql("update notes set at = ?", ago(300));
  await h();
  assert.equal(t.mail.asked, 2);
  await t.sql("update notes set value = '0123456789ab ok'");    // what another key has left
  await h();
  assert.equal(t.mail.asked, 3);
  await t.sql("update notes set at = ?", ago(7 * 60));
  await h();
  assert.equal(t.mail.asked, 4);
  pass("the health check tells whether codes can be sent, and asks the mail service only now and then, or when the key is new");

  assert.deepEqual(t.logs().filter((l) => /@example\.org|test-mail-key/.test(JSON.stringify(l))), []);
  pass("the log holds no address and no key");
  console.log("All rules hold.");
} catch (e) {
  console.error(`FAIL while ${step}: ${e.stack}`);
  console.error(t.logs().slice(-5).map((l) => l.message ?? l));
  process.exitCode = 1;
} finally { await t.close(); }
process.exit();
