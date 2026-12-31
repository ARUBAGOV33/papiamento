// What people may read and save in the contribution tool. These are the project's
// rules (GOVERNANCE.md, tools/contribute/DESIGN.md §4), and the only place where
// they are enforced: the website merely shows them.
//
// * Blind: a contributor reads only their own answers, sentences and ratings.
//   Sentences to rate come without their author.
// * A word needs two answers that say something. "I don't know this word" does not
//   count, but after five answers of any kind the word goes to the board.
// * Nobody rates their own sentence, rates one twice, or rates after a decision.
// * The board decides, never on something they took part in or that is not ready.
//   A maintainer decides only while the board has fewer than two members, or when
//   every member took part in the item.
// * Limits per person per day, and an account can be switched off.
//
// How a rule is kept: one SQL expression, WHY, gives the reason to refuse, or null.
// The insert itself only happens "where (WHY) is null". A database statement runs
// alone, so of two people saving at the same moment only one can be second.

import { mailKeyMark, mailProblem } from "./mail.mjs";
import { Refusal } from "./refusal.mjs";

const PER_DAY = { answers: 400, translations: 200, ratings: 400 };
const PAGE = 100;                            // rows of each kind per request; more would cost too much computing at once
const LANGS = ["en", "nl", "es"];

const dayAgo = (now) => new Date(Date.parse(now) - 86400000).toISOString();
const active = (id) => `exists (select 1 from profiles where id = ${id} and disabled = 0)`;
const board = "select id from profiles where role = 'board' and disabled = 0";

// ---------------------------------------------------------------- what people send
// Only the fields we know, each of the kind it should be. Anything else is refused
// or left out, so no surprise reaches the board, the sync or the data.

const bad = () => new Refusal(400, "not_accepted");
const oneOf = (v, list) => { if (!list.includes(v)) throw bad(); return v; };
const id = (v) => { if (!Number.isSafeInteger(v) || v < 1) throw bad(); return v; };
const matching = (v, pattern) => { if (typeof v !== "string" || !pattern.test(v)) throw bad(); return v; };
function text(v, longest, shortest = 0) {
  if (v === undefined || v === null) v = "";
  // Half an emoji or a control character cannot be typed, and would stop the weekly sync later.
  if (typeof v !== "string" || !v.isWellFormed() || /[\0-\x08\x0b\x0c\x0e-\x1f]/.test(v)) throw bad();
  v = v.trim();
  if ([...v].length > longest || [...v].length < shortest) throw bad();
  return v;
}
const record = (v) => v && typeof v === "object" && !Array.isArray(v) ? v : {};
const word = (v) => matching(v, /^pap-[0-9]{6}$/), prompt = (v) => matching(v, /^prm-[0-9]{6}$/);

function flags(list) {
  if (list === undefined || list === null) return "[]";
  if (!Array.isArray(list) || list.length > 40) throw bad();
  const out = JSON.stringify(list.map(record).map((f) => ({ id: text(f.id, 80), text: text(f.text, 400),
    fixes: (Array.isArray(f.fixes) ? f.fixes : []).slice(0, 10).map((x) => text(x, 200)) })));
  if (out.length > 4000) throw bad();
  return out;
}

// {body, says}: does the answer say anything?
function answerBody(kind, sent) {
  const b = record(sent), out = {};
  let says = false;
  if (kind === "review") {
    out.verdicts = {};
    for (const l of LANGS) {
      const v = record(record(b.verdicts)[l]);
      out.verdicts[l] = { verdict: oneOf(v.verdict ?? "unsure", ["correct", "wrong", "unsure"]), fix: text(v.fix, 400) };
      says ||= out.verdicts[l].verdict !== "unsure";
    }
  } else {
    out.unknown = b.unknown === true;
    out.values = {};
    for (const l of LANGS) out.values[l] = text(record(b.values)[l], 400);
    says = !out.unknown && LANGS.some((l) => out.values[l]);
  }
  return { body: JSON.stringify(out), says: says ? 1 : 0 };
}

// What the board chose, and whose it was: "machine", "board", a person or several.
function decisionValue(kind, sent) {
  if (sent === undefined || sent === null) return null;
  const b = record(sent), out = {};
  const person = (v) => matching(v, /^[0-9a-f-]{36}$/);
  if (kind === "sentence") {
    out.text = text(b.text, 400, 1);
    out.from = b.from === "board" ? "board" : person(b.from);
    out.translation_id = b.translation_id ? id(b.translation_id) : null;
    out.flags = JSON.parse(flags(b.flags));
  } else {
    for (const l of LANGS) {
      if (b[l] === undefined) continue;
      const v = record(b[l]);
      out[l] = { value: text(v.value, 400), from: ["machine", "board"].includes(v.from) ? v.from
        : (Array.isArray(v.from) ? v.from : [v.from]).slice(0, 5).map(person) };
    }
  }
  const s = JSON.stringify(out);
  if (s.length > 6000) throw bad();
  return s;
}

// ---------------------------------------------------------------- saving

// Run WHY and the inserts together. The last insert returns the saved row.
async function save(db, why, inserts, args) {
  // D1 wants every value used in every statement, hence the last one.
  const all = await db.batch([db.prepare(`select (${why}) as why, ?${args.length} as last`).bind(...args), ...inserts.map((sql) => db.prepare(sql).bind(...args))]);
  const row = all[all.length - 1].results[0];
  if (row) return { row };
  return { why: all[0].results[0].why || "not_accepted" };
}

// "Too late" can also mean that my own answer arrived the first time and only the
// reply got lost. Then it is there, and that is what the person hears. If it is
// another answer than the one they sent now, they hear that the first one stays.
async function mine(db, result, same, sql, ...args) {
  if (result.row) return { row: result.row };
  if (["already", "full", "decided"].includes(result.why)) {
    const row = await db.prepare(sql).bind(...args).first();
    if (row) return { row, saved_before: true, same: same(row) };
    throw new Refusal(409, result.why);
  }
  throw new Refusal({ not_allowed: 403, daily_limit: 429 }[result.why] || 400, result.why);
}

export async function answer({ db, me, now, body }) {
  const kind = oneOf(body.kind, ["review", "translate"]), ref = word(body.ref);
  const { body: content, says } = answerBody(kind, body.body);
  // ?1 person, ?2 kind, ?3 word, ?4 content, ?5 says, ?6 comment, ?7 now, ?8 a day ago
  const why = `case
    when not ${active("?1")} then 'not_allowed'
    when exists (select 1 from answers where kind = ?2 and ref = ?3 and person_id = ?1) then 'already'
    when exists (select 1 from decisions where kind = ?2 and word_ref = ?3) then 'decided'
    when (select count(*) >= 5 or coalesce(sum(says), 0) >= 2 from answers where kind = ?2 and ref = ?3) then 'full'
    when (select count(*) from answers where person_id = ?1 and created_at > ?8) >= ${PER_DAY.answers} then 'daily_limit' end`;
  const comment = text(body.comment, 1000);
  const args = [me.id, kind, ref, content, says, comment, now, dayAgo(now)];
  const result = await save(db, why, [`insert into answers (person_id, kind, ref, body, says, comment, created_at)
    select ?1, ?2, ?3, ?4, ?5, ?6, ?7 where (${why}) is null returning *`], args);
  return mine(db, result, (r) => r.body === content && r.comment === comment, "select * from answers where person_id = ? and kind = ? and ref = ?", me.id, kind, ref);
}

export async function translate({ db, me, now, body }) {
  const ref = prompt(body.prompt_ref), sentence = text(body.text, 400, 1);
  // ?1 person, ?2 prompt, ?3 sentence, ?4 warnings kept, ?5 now, ?6 a day ago
  const why = `case
    when not ${active("?1")} then 'not_allowed'
    when exists (select 1 from translations where person_id = ?1 and prompt_ref = ?2 and text = ?3) then 'already'
    when (select count(*) from translations where person_id = ?1 and created_at > ?6 and fix_of is null) >= ${PER_DAY.translations} then 'daily_limit' end`;
  const result = await save(db, why, [`insert into translations (person_id, prompt_ref, text, flags_kept, created_at)
    select ?1, ?2, ?3, ?4, ?5 where (${why}) is null returning *`], [me.id, ref, sentence, flags(body.flags_kept), now, dayAgo(now)]);
  return mine(db, result, () => true, "select * from translations where person_id = ? and prompt_ref = ? and text = ?", me.id, ref, sentence);
}

// A rating, with an optional corrected sentence. Both are kept or neither. Somebody
// who corrects a sentence into one they wrote themselves points to that one.
export async function rate({ db, me, now, body }) {
  const about = id(body.translation_id), verdict = oneOf(body.verdict, ["good", "fix"]);
  const fix = verdict === "fix" ? text(body.fix_text, 400, 1) : null;
  // ?1 person, ?2 sentence, ?3 verdict, ?4 correction, ?5 warnings kept, ?6 comment, ?7 now, ?8 a day ago
  const why = `case
    when not ${active("?1")} then 'not_allowed'
    when not exists (select 1 from translations where id = ?2 and person_id <> ?1) then 'not_allowed'
    when exists (select 1 from ratings where translation_id = ?2 and person_id = ?1) then 'already'
    when exists (select 1 from decisions where translation_id = ?2) then 'decided'
    when (select count(*) from ratings where translation_id = ?2) >= 2 then 'full'
    when (select count(*) from ratings where person_id = ?1 and created_at > ?8) >= ${PER_DAY.ratings} then 'daily_limit' end`;
  const own = "select id from translations where person_id = ?1 and text = ?4 and prompt_ref = (select prompt_ref from translations where id = ?2) limit 1";
  const args = [me.id, about, verdict, fix, flags(body.fix_flags), text(body.comment, 1000), now, dayAgo(now)];
  const result = await save(db, why, [
    `insert into translations (person_id, prompt_ref, text, flags_kept, fix_of, created_at)
      select ?1, prompt_ref, ?4, ?5, ?2, ?7 from translations where id = ?2 and ?3 = 'fix' and (${why}) is null and not exists (${own})`,
    `insert into ratings (person_id, translation_id, verdict, fix_translation_id, comment, created_at)
      select ?1, ?2, ?3, case when ?3 = 'fix' then (${own}) end, ?6, ?7 where (${why}) is null returning *`], args);
  return mine(db, result, (r) => r.verdict === verdict && r.fix_text === fix,
    "select r.*, (select text from translations where id = r.fix_translation_id) as fix_text from ratings r where person_id = ? and translation_id = ?", me.id, about);
}

export async function decide({ db, me, now, body }) {
  const kind = oneOf(body.kind, ["review", "translate", "sentence"]), sentence = kind === "sentence";
  const item = sentence ? id(body.translation_id) : word(body.word_ref);
  const outcome = oneOf(body.outcome, ["reviewed", "disputed"]);
  const value = decisionValue(kind, body.value);
  if (outcome === "reviewed" && !value) throw bad();
  // ?1 person, ?2 kind, ?3 word or sentence, ?4 outcome, ?5 value, ?6 note, ?7 now
  const tookPart = (person) => sentence
    ? `(exists (select 1 from translations where id = ?3 and person_id = ${person}) or exists (select 1 from ratings where translation_id = ?3 and person_id = ${person}))`
    : `exists (select 1 from answers where kind = ?2 and ref = ?3 and person_id = ${person})`;
  const ready = sentence ? "exists (select 1 from ratings where translation_id = ?3)"
    : "(select count(*) >= 5 or coalesce(sum(says), 0) >= 2 from answers where kind = ?2 and ref = ?3)";
  const why = `case
    when not exists (select 1 from profiles where id = ?1 and disabled = 0 and (role = 'board' or (role = 'maintainer' and (
      (select count(*) from (${board})) < 2 or not exists (select 1 from (${board}) b where not ${tookPart("b.id")})))))
      then 'not_allowed'
    when ${tookPart("?1")} then 'not_allowed'
    when exists (select 1 from decisions where ${sentence ? "translation_id = ?3" : "kind = ?2 and word_ref = ?3"}) then 'decided'
    when not ${ready} then 'not_allowed' end`;
  const result = await save(db, why, [`insert into decisions (board_id, kind, ${sentence ? "translation_id" : "word_ref"}, outcome, value, note, created_at)
    select ?1, ?2, ?3, ?4, ?5, ?6, ?7 where (${why}) is null returning *`], [me.id, kind, item, outcome, value, text(body.note, 1000), now]);
  return mine(db, result, (r) => r.outcome === outcome && r.value === value, `select * from decisions where board_id = ? and kind = ? and ${sentence ? "translation_id" : "word_ref"} = ?`, me.id, kind, item);
}

// Only one's own decision, and only until the weekly sync has taken it along.
export async function undoDecision({ db, me, url }) {
  const row = await db.prepare(`delete from decisions where id = ?1 and board_id = ?2 and exported_in is null
    and exists (select 1 from profiles where id = ?2 and disabled = 0 and role in ('board', 'maintainer')) returning id`)
    .bind(id(Number(url.searchParams.get("id"))), me.id).first();
  if (!row) throw new Refusal(403, "not_allowed");
  return {};
}

// ---------------------------------------------------------------- profiles

const shown = ({ id, handle, credit_name, credit, role, github, occupation, school, consent_version, disabled, created_at }) =>
  ({ id, handle, credit_name, credit: credit === 1, role, github, occupation, school, consent_version, disabled: disabled === 1, created_at });

export async function createProfile({ db, me, now, body }) {
  // The handle is a number, never made from the name: whoever turns credit off is
  // really not named. Somebody who has a profile keeps it.
  await db.prepare(`insert into profiles (id, handle, credit_name, credit, school, occupation, consent_version, created_at)
      select id, 'contributor-' || number, ?2, ?3, ?4, ?5, ?6, ?7 from logins where id = ?1 on conflict (id) do nothing`)
    .bind(me.id, text(body.name, 120, 1), body.credit === false ? 0 : 1, text(body.school, 160),
          oneOf(body.occupation ?? "teacher", ["teacher", "linguist", "other"]), matching(body.consent_version, /^tool-[0-9]{4}-[0-9]{2}$/), now).run();
  return { me: shown(await db.prepare("select * from profiles where id = ?").bind(me.id).first()) };
}

export async function changeCredit({ db, me, body }) {
  const name = body.credit_name === undefined ? null : text(body.credit_name, 120, 1);
  const credit = body.credit === undefined ? null : oneOf(body.credit, [true, false]) ? 1 : 0;
  // A switched-off account can still ask not to be named, and change nothing else.
  const row = await db.prepare("update profiles set credit_name = coalesce(?1, credit_name), credit = coalesce(?2, credit) " +
    "where id = ?3 and (disabled = 0 or (?1 is null and ?2 = 0)) returning *").bind(name, credit, me.id).first();
  if (!row) throw new Refusal(403, "not_allowed");
  return { me: shown(row) };
}

// ---------------------------------------------------------------- reading

// Everything open to the board: ready and not decided, with who took part.
// null when this person has no business there.
async function boardView(db, me) {
  if (me.disabled || !["board", "maintainer"].includes(me.role)) return null;
  const [members, words, sentences, ratings] = (await db.batch([
    db.prepare(board),
    db.prepare("select kind, ref, person_id, says from answers a where not exists (select 1 from decisions d where d.kind = a.kind and d.word_ref = a.ref)"),
    db.prepare("select id, person_id from translations t where not exists (select 1 from decisions d where d.translation_id = t.id)"),
    db.prepare("select translation_id, person_id from ratings")
  ])).map((r) => r.results);
  const isBoard = me.role === "board" || members.length < 2;
  const items = new Map();
  for (const a of words) {
    const key = a.kind + ":" + a.ref, x = items.get(key) || { kind: a.kind, item: a.ref, people: new Set(), n: 0, says: 0 };
    x.people.add(a.person_id); x.n++; x.says += a.says; x.ready = x.n >= 5 || x.says >= 2;
    items.set(key, x);
  }
  for (const t of sentences) items.set("sentence:" + t.id, { kind: "sentence", item: String(t.id), people: new Set([t.person_id]), ready: false });
  for (const r of ratings) {
    const x = items.get("sentence:" + r.translation_id);
    if (x) { x.people.add(r.person_id); x.ready = true; }
  }
  const open = [];
  for (const x of items.values()) {
    if (!x.ready) continue;
    const stuck = members.every((b) => x.people.has(b.id));       // nobody on the board may decide it
    if (isBoard || stuck) open.push({ kind: x.kind, item: x.item, can: !x.people.has(me.id) });
  }
  return isBoard || open.length ? open : null;
}

// What is open for the signed-in person, as ids and counts: never the content or
// the authors of other people's work, except sentences to rate, without author.
export async function state({ db, me }) {
  if (!me.handle) return { me: null };
  const [words, decided, sentences] = (await db.batch([
    db.prepare("select kind, ref, count(*) >= 5 or sum(says) >= 2 as closed, max(person_id = ?) as mine from answers group by kind, ref").bind(me.id),
    db.prepare("select kind, word_ref, translation_id, outcome from decisions"),
    db.prepare(`select t.id, t.prompt_ref, t.person_id = ?1 as mine, count(r.id) as n, coalesce(max(r.person_id = ?1), 0) as rated
      from translations t left join ratings r on r.translation_id = t.id group by t.id`).bind(me.id)
  ])).map((r) => r.results);

  const outcome = new Map(decided.map((d) => [d.kind === "sentence" ? d.translation_id : d.kind + ":" + d.word_ref, d.outcome]));
  const closed = { review: new Set(), translate: new Set() };
  for (const d of decided) if (d.word_ref) closed[d.kind].add(d.word_ref);
  let waiting = 0, confirmed = 0;
  for (const w of words) {
    const o = outcome.get(w.kind + ":" + w.ref);
    if (w.closed || w.mine) closed[w.kind].add(w.ref);
    if (w.mine && !w.closed && !o) waiting++;
    if (w.mine && o === "reviewed") confirmed++;
  }
  const prompts = {}, myPrompts = new Set(sentences.filter((s) => s.mine).map((s) => s.prompt_ref));
  const toRate = [];
  for (const s of sentences) {
    const o = outcome.get(s.id);
    prompts[s.prompt_ref] = (prompts[s.prompt_ref] || 0) + 1;
    if (s.mine && !s.n && !o) waiting++;
    if (s.mine && o === "reviewed") confirmed++;
    if (!s.mine && !s.rated && s.n < 2 && !o) toRate.push({ id: s.id, first: s.n * 2 + (myPrompts.has(s.prompt_ref) ? 0 : 1), chance: Math.random() });
  }
  // Sentences nobody has rated come first, then prompts this person translated
  // too. The rest is by chance: people side by side get different ones.
  toRate.sort((a, b) => a.first - b.first || a.chance - b.chance);
  const next = toRate.slice(0, 50).map((s) => s.id);
  const texts = new Map(next.length ? (await db.prepare("select id, prompt_ref, text, flags_kept from translations where id in (select value from json_each(?))")
    .bind(JSON.stringify(next)).all()).results.map((r) => [r.id, r]) : []);
  const board_items = await boardView(db, me);
  return {
    me: shown(me),
    review_closed: [...closed.review], translate_closed: [...closed.translate], prompts,
    rate_open: toRate.length, rate: next.map((i) => texts.get(i)).filter(Boolean),
    my_waiting: waiting, my_confirmed: confirmed, disabled: me.disabled === 1,
    board: !!board_items, board_items: board_items || []
  };
}

// The rows behind the screens, in pages: one's own, and for the board everyone's.
// Rows never change once saved, so a page asks only for what came after the last.
export async function work({ db, me, url }) {
  const everything = !me.disabled && (me.role === "board" || !!(await boardView(db, me)));
  const after = (name) => { const n = Number(url.searchParams.get(name) || 0); if (!Number.isSafeInteger(n) || n < 0) throw bad(); return n; };
  const whose = everything ? "?1 is not null" : "person_id = ?1";
  const rows = (await db.batch([
    ...["answers", "translations", "ratings"].map((table) =>
      db.prepare(`select * from ${table} where ${whose} and id > ?2 order by id limit ${PAGE}`).bind(me.id, after(table))),
    ...(everything ? [db.prepare(`select * from decisions where id > ? order by id limit ${PAGE}`).bind(after("decisions")),
                      db.prepare("select * from profiles order by handle")] : [])
  ])).map((r) => r.results);
  const [answers, translations, ratings, decisions = [], people = [me]] = rows;
  return { answers, translations, ratings, decisions, people: people.map(shown),
           more: [answers, translations, ratings, decisions].some((r) => r.length === PAGE) };
}

// Names of people who agreed to be named, handles for the others.
export async function credits({ db }) {
  const { results } = await db.prepare(`select case when credit = 1 and credit_name <> '' then credit_name else handle end as name, handle, role,
      (select count(*) from answers where person_id = p.id) + (select count(*) from translations where person_id = p.id)
    + (select count(*) from ratings where person_id = p.id) + (select count(*) from decisions where board_id = p.id) as contributions
    from profiles p order by 1`).all();
  return { credits: results };
}

// For the checks from outside: does the database answer, and can codes be sent?
// Asking the mail service again every six hours also keeps its key in use (it
// switches off one that is not used for 90 days), and shows it when the service has
// started to refuse Cloudflare's addresses. A new key, or trouble, is looked at sooner.
export async function health({ db, env, now }) {
  const last = await db.prepare("select value, at from notes where name = 'mail'").first();
  const key = await mailKeyMark(env);
  const fine = last?.value === key + " ok", minutes = fine ? 360 : 1;
  if (last?.value.startsWith(key) && last.at > new Date(Date.parse(now) - minutes * 60000).toISOString()) return { database: true, mail: fine };
  const problem = await mailProblem(env);
  await db.prepare("insert into notes (name, value, at) values ('mail', ?1, ?2) on conflict (name) do update set value = ?1, at = ?2")
    .bind(key + " " + (problem || "ok"), now).run();
  return { database: true, mail: !problem };
}
