// The whole contribution tool, from sign-in to the weekly pull request, as
// three teachers and a board member would use it. Our real server and database in
// Cloudflare's own engine, a real browser, and on the way the things that go wrong
// in a classroom: a tool that is down, a lost connection, a lost reply, a sign-in
// that expired, two people on the same word, and somebody who does not want to be
// named.
//
//   (cd tools/contribute/cloudflare && npm ci --ignore-scripts)
//   node tools/contribute/tests/e2e.mjs
//
// browser.mjs says which browser it uses.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { launch } from "./browser.mjs";
import { ACCOUNT, TOKEN, startServer } from "./server.mjs";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const server = await startServer();
const browser = await launch();
const people = [];
let step = "";
setTimeout(async () => { console.error("FAIL while " + step + ": the run took more than two minutes"); await browser.close(); process.exit(1); }, 120000).unref();
const pass = (what) => console.log("PASS: " + what);
const count = (sql) => server.one(sql);

async function open(who, size, beside) {
  const p = await browser.person(who, server.url + "/index.html", size, beside);
  people.push(p);
  return p;
}

async function signIn(p, email) {
  await p.type("#onb-email", email);
  await p.click("Send me a code");
  await p.until("document.querySelectorAll('.code-box').length === 6", "the code boxes");
  await p.type(".code-box", server.codeFor(email));   // the phone's keyboard puts the whole code in the first box
}

async function join(p, email, name, { named = true } = {}) {
  await p.click("Get started");
  await signIn(p, email);
  await p.type("#onb-name", name);
  await p.click("Continue");
  await p.sees("cannot be taken back");
  await p.click("CC BY 4.0");
  await p.click("CC0 1.0");
  if (!named) await p.click("Show my name");
  await p.click("Start contributing");
  await p.sees("Welcome, " + name.split(" ")[0]);
}

const home = async (p) => { await p.js("location.hash = '#/home'"); await p.sees("Today's goal"); };
const task = async (p, name, field) => { await home(p); await p.js(`location.hash = '#/${name}'`); await p.until(`document.querySelector(${JSON.stringify(field)})`, "the task " + name); };
const fresh = async (p) => { await p.js("location.hash = '#/home'"); await p.reload(); await p.until("document.querySelector('.home') && document.querySelector('.home').innerText.includes('goal')", "the home screen"); };
// Skip until this word is on the screen: which one comes first is chance.
const findWord = async (p, id) => { for (let i = 0; i < 20 && await wordOnScreen(p) !== id; i++) await p.click("Skip"); assert.equal(await wordOnScreen(p), id); };
const goOn = async (p) => { await p.click("Continue", ".sheet"); await p.until("!document.querySelector('.sheet')", "the sheet to close"); };
const wordOnScreen = (p) => p.js("[...document.querySelectorAll('.word-card .chip')].map((c) => c.innerText).find((x) => /^pap-/.test(x))");
const promptOnScreen = (p) => p.js("document.querySelector('.prompt-text').innerText");
const answerReview = async (p, verdicts) => { for (const [lang, v] of Object.entries(verdicts)) await p.click(v, `.lang-block:nth-of-type(${["en", "nl", "es"].indexOf(lang) + 1})`); };

try {
  step = "signing in while the database is down";
  const ana = await open("Ana");
  await ana.sees("Get started");
  const askCode = async (goesWrong, hears) => {
    await ana.reload();
    await ana.click("Get started");
    await ana.type("#onb-email", "ana@example.org");
    await goesWrong();
    await ana.click("Send me a code");
    await ana.sees(hears);
  };
  await askCode(() => { server.down = true; }, "Your address is fine: the tool itself is down");
  server.down = false;
  await askCode(() => { server.mail.refuse = [401, { code: "unauthorized", message: "no" }]; }, "Your address is fine: the tool itself is down");
  server.mail.refuse = null;
  await askCode(async () => { for (let i = 0; i < 250; i++) await server.sql("insert into sends (email_hash, network_hash, newcomer, at) values (?, ?, 1, ?)", "e" + i, "n" + i, new Date(Date.now() - 7200000).toISOString()); },
    "try again tomorrow");
  await server.sql("delete from sends");
  await ana.reload();
  pass("a tool that is down, a mail service that refuses and a full day of emails are not blamed on the person's address");

  step = "three teachers and a board member join";
  const [ben, cleo, dina] = await Promise.all([open("Ben"), open("Cleo"), open("Dina", "laptop")]);
  await Promise.all([join(ana, "ana@example.org", "Ana Croes"), join(ben, "ben@example.org", "Ben Geheim", { named: false }),
                     join(cleo, "cleo@example.org", "Cleo Maduro"), join(dina, "dina@example.org", "Dina Board")]);
  await server.sql("update profiles set role = 'board', github = 'dina-gh' where credit_name = 'Dina Board'");
  assert.equal(await count("select count(*) from profiles where handle glob 'contributor-[0-9]'"), 4);
  assert.equal(await ana.js("document.cookie + JSON.stringify(localStorage) + JSON.stringify(sessionStorage)").then((x) => /[0-9a-f]{64}|example\.org/.test(x)), false);
  pass("a code filled in by the phone's keyboard signs people in, nobody's handle is their name, and the page itself cannot read the sign-in");

  step = "losing the connection while writing";
  await task(ana, "sentences", "#pap-text");
  const prompt = await promptOnScreen(ana);
  const sentence = "Con bo ta, mi amigo?";
  await ana.type("#pap-text", sentence);
  await ana.offline(true);
  await ana.sees("What you write is kept");
  assert.equal(await ana.js("document.querySelector('#pap-text').value"), sentence);
  await ana.offline(false);
  await ana.sees("You're back online");
  assert.equal(await ana.js("document.querySelector('#pap-text').value"), sentence);
  await ana.reload();
  await ana.until("document.querySelector('#pap-text')", "the sentence screen");
  assert.equal(await promptOnScreen(ana), prompt);
  assert.equal(await ana.js("document.querySelector('#pap-text').value"), sentence);
  pass("going offline, coming back and reloading keep the sentence and what was typed");

  step = "saving while the database is down, and a lost reply";
  server.down = true;
  await ana.click("Check", ".actionbar");
  await ana.sees("our database does not answer");
  assert.equal(await ana.js("document.activeElement.closest('.sheet') !== null && document.querySelector('#app').inert"), true);
  await ana.key("Escape");
  await ana.until("!document.querySelector('.sheet')", "the sheet to close");
  server.down = false;
  server.loseReply = true;
  await ana.click("Check", ".actionbar");
  await ana.sees("Couldn't save");
  await ana.click("Try again", ".sheet");
  await ana.sees("already saved the first time");
  assert.equal(await count("select count(*) from translations"), 1);
  await goOn(ana);
  pass("after a lost reply, trying again saves the sentence once and says so");

  step = "a sign-in that expires while writing";
  await task(ben, "sentences", "#pap-text");
  const benPrompt = await promptOnScreen(ben);
  await ben.type("#pap-text", "Mi ta bay cas");
  await server.signOutEverywhere("ben@example.org");
  await server.sql("delete from sends");                 // Ben's first code was less than a minute ago
  await ben.click("Check", ".actionbar");
  await ben.sees("Please sign in again");
  await ben.click("Sign in with your email", ".sheet");
  await ben.click("Get started");
  await signIn(ben, "ben@example.org");
  await ben.sees("What you wrote is still here");
  assert.equal(await promptOnScreen(ben), benPrompt);
  assert.equal(await ben.js("document.querySelector('#pap-text').value"), "Mi ta bay cas");
  await ben.click("Check", ".actionbar");
  await ben.sees("Saved. Thank you!");
  await ben.key("Escape");                 // goes on, instead of showing the old form again
  await ben.until("!document.querySelector('.sheet') && document.querySelector('#pap-text').value === ''", "the next sentence");
  pass("after signing in again, the same sentence is back with what was typed");

  step = "two people on the same word";
  await task(ana, "review", ".lang-block");
  const word = await wordOnScreen(ana);
  await answerReview(ana, { en: "Correct", nl: "Correct", es: "Wrong" });
  await ana.type(".lang-block:nth-of-type(3) .fix", "palabra corregida");
  await ana.click("Save", ".actionbar");
  await ana.sees("Saved. Thank you!");
  await goOn(ana);
  assert.notEqual(await wordOnScreen(ana), word);
  await Promise.all([fresh(ben), fresh(cleo)]);
  await Promise.all([task(ben, "review", ".lang-block"), task(cleo, "review", ".lang-block")]);
  await Promise.all([findWord(ben, word), findWord(cleo, word)]);
  for (const p of [ben, cleo]) { await answerReview(p, { en: "Correct", nl: "Correct", es: "Wrong" }); await p.type(".lang-block:nth-of-type(3) .fix", "palabra corregida"); }
  await cleo.click("Save", ".actionbar");
  await cleo.sees("Saved. Thank you!");
  await goOn(cleo);
  await ben.click("Save", ".actionbar");
  await ben.sees("Someone else was first");
  await goOn(ben);
  assert.notEqual(await wordOnScreen(ben), word);
  pass("the third person hears that the word already has its answers, and goes on");

  step = "I don't know this word";
  await task(ben, "translate", "#tr-en");
  const unknown = await wordOnScreen(ben);
  await ben.click("I don't know this word");
  await ben.click("Save", ".actionbar");
  await ben.sees("Saved. Thank you!");
  for (const [p, en] of [[ana, "to test"], [cleo, "to test"]]) {
    await fresh(p);
    await task(p, "translate", "#tr-en");
    await findWord(p, unknown);
    await p.type("#tr-en", en);
    await p.click("Save", ".actionbar");
    await p.sees("Saved. Thank you!");
    await goOn(p);
  }
  pass("“I don't know” does not use up an answer: two people still translate the word");

  step = "rating";
  for (const p of [ben, cleo]) {
    await fresh(p);
    await task(p, "rate", ".candidate");
    await p.until(`document.querySelector('.candidate')`, "a sentence to rate");
    if (await p.js("document.querySelector('.candidate').innerText") !== sentence) await p.click("Skip");
    await p.until(`document.querySelector('.candidate').innerText === ${JSON.stringify(sentence)}`, "Ana's sentence");
    await p.click("Good");
    await p.click("Save", ".actionbar");
    await p.sees("Saved. Thank you!");
    await goOn(p);
  }
  await fresh(ana);
  await task(ana, "rate", ".candidate");
  await ana.click("Needs a fix");
  await ana.type(".task-body textarea:not(.comment)", "Mi ta bay na cas");
  await ana.click("Save", ".actionbar");
  if (await ana.until("document.querySelector('.sheet')", "a sheet") && (await ana.text()).includes("Check these words")) await ana.click("Keep as written", ".sheet");
  await ana.sees("Saved. Thank you!");
  pass("sentences are rated, and one is corrected");

  step = "the review board decides";
  await dina.reload();
  await dina.sees("Review board");
  await dina.js("location.hash = '#/board'");
  const rows = await dina.until("document.querySelectorAll('.queue-row').length", "the board's list");
  const badge = await dina.js("Number(document.querySelector('.seg-tabs .count').innerText)");
  const counter = await dina.js("Number(document.querySelector('.sidebar a[href=\"#/board\"] .count').innerText)");
  assert.deepEqual([rows, badge, counter], [4, 4, 4]);
  pass("the board's counter and list agree");
  for (let left = rows; left; left--) {
    await dina.js("location.hash = document.querySelector('.queue-row').getAttribute('href')");
    await dina.until("document.querySelector('.detail-card .chooser')", "an item to decide");
    // Accept what is preset; where people differ, take the last suggestion.
    await dina.js(`document.querySelectorAll('.detail-card .chooser').forEach((c) => {
      if (c.querySelector('input[type=radio]:checked')) return;
      const all = c.querySelectorAll('.choice:not(.own) input[type=radio]');
      (all[all.length - 1] || c.querySelector('.own input[type=radio]')).click();
    })`);
    await dina.click((await dina.js("[...document.querySelectorAll('.decision-actions .btn.primary')].map((b) => b.innerText)[0]")), ".decision-actions");
    await dina.sees("goes into the next pull request");
    await dina.click("Continue", ".sheet");
    await dina.until(`(document.querySelectorAll('.queue-row').length || 0) === ${left - 1}`, "one item less");
  }
  assert.equal(await count("select count(*) from decisions"), 4);
  pass("the board member decides everything");

  step = "changing a name";
  await cleo.js("location.hash = '#/account'");
  await cleo.type("#acc-name", "Cleo Maduro-Geerman");
  await cleo.click("Save", ".inline-save");
  await cleo.until("document.querySelector('.profile h2').innerText === 'Cleo Maduro-Geerman'", "the new name");
  await cleo.sees("contact@example.org");
  assert.equal(await count("select count(*) from profiles where credit_name = 'Cleo Maduro-Geerman'"), 1);
  pass("people can correct their name, and find an address to write to");

  step = "two people on one computer";
  await task(ana, "translate", "#tr-en");
  const typedWord = await wordOnScreen(ana);
  await ana.type("#tr-en", "typed by Ana");
  const answers = await count("select count(*) from answers");
  const tab = await open("Ben in another tab", "laptop", ana);
  await tab.sees("Today's goal");                        // Ana's browser, so she is signed in here too
  await tab.js("location.hash = '#/account'");
  await tab.click("Sign out");
  await tab.click("Get started");
  await server.sql("delete from sends");
  await signIn(tab, "ben@example.org");
  await tab.sees("Today's goal");
  await ana.click("Save", ".actionbar");
  await ana.sees("Please sign in again");
  assert.equal(await count("select count(*) from answers"), answers);
  await server.sql("delete from sends");
  await ana.click("Sign in with your email", ".sheet");
  await ana.click("Get started");
  await signIn(ana, "ana@example.org");
  await ana.sees("What you wrote is still here");
  assert.deepEqual([await wordOnScreen(ana), await ana.js("document.querySelector('#tr-en').value")], [typedWord, "typed by Ana"]);
  await ana.type("#tr-en", "");
  await home(ana);
  pass("when somebody else signs in in another tab, the first tab saves nothing in their name, and nothing typed is lost");

  step = "a decision that a colleague takes back";
  await server.sql("update profiles set role = 'board' where credit_name = 'Ben Geheim'");
  await fresh(ben);
  await ben.js("location.hash = '#/board'");
  const toDecide = "document.querySelector('.seg-tabs .count') && document.querySelector('.seg-tabs .count').innerText";
  await ben.until(`${toDecide} === "0"`, "nothing to decide");
  const [back] = await server.sql("select * from decisions order by id desc limit 1");
  await server.sql("delete from decisions where id = ?", back.id);
  await ben.js("window.realNow = Date.now; Date.now = () => window.realNow() + 300000; location.hash = '#/account'");
  await ben.sees("Sign out");
  await ben.js("location.hash = '#/board'");
  await ben.until(`${toDecide} === "1"`, "the item to be open again");
  await ben.js("Date.now = window.realNow");
  await server.sql(`insert into decisions (${Object.keys(back)}) values (${Object.keys(back).map(() => "?")})`, ...Object.values(back));
  await server.sql("update profiles set role = 'contributor' where credit_name = 'Ben Geheim'");
  pass("a decision that a colleague takes back is open again on the other screens");

  step = "an account that is switched off";
  await server.sql("update profiles set disabled = 1 where credit_name = 'Cleo Maduro-Geerman'");
  await cleo.reload();
  await cleo.sees("This account is switched off");
  pass("somebody whose account is switched off is told so");

  step = "opening the site while the database is down";
  for (const how of [true, "database"]) {
    server.down = how;
    await ana.reload();
    await ana.sees("The tool is not working right now", 15000);
  }
  server.down = false;
  await ana.click("Try again");
  await ana.sees("Rate sentences");
  pass("the start screen says the tool is down, and Try again works once it is back");

  // Holds back the next answer of one address, which the page asks for by itself
  // after a minute: its clock is put ahead for a moment.
  const askedMeanwhile = async (p, at, go) => {
    let release;
    server.hold = { at, until: new Promise((ok) => { release = ok; }) };
    const asked = () => server.requests.filter((r) => r === "GET " + at).length, before = asked(), end = Date.now() + 8000;
    await p.js("window.realNow = Date.now; Date.now = () => window.realNow() + 300000");
    await go();
    while (asked() === before) { if (Date.now() > end) throw new Error("the page did not ask for " + at); await new Promise((ok) => setTimeout(ok, 20)); }
    await p.js("Date.now = window.realNow");
    return async () => { server.hold = null; release(); await new Promise((ok) => setTimeout(ok, 300)); };
  };
  step = "saving while the start screen looks again";
  await ana.js("location.hash = '#/account'");
  await ana.sees("Sign out");
  let arrive = await askedMeanwhile(ana, "/api/state", () => home(ana));
  await ana.js("location.hash = '#/translate'");
  const quick = await ana.until("[...document.querySelectorAll('.word-card .chip')].map((c) => c.innerText).find((x) => /^pap-/.test(x))", "a word");
  await ana.type("#tr-en", "quick");
  await ana.click("Save", ".actionbar");
  await ana.sees("Saved. Thank you!");
  await arrive();
  await goOn(ana);
  const offered = [];
  for (let w; (w = await wordOnScreen(ana)) && offered.length < 12; await ana.click("Skip")) offered.push(w);
  assert.ok(offered.length && !offered.includes(quick), "asked again: " + quick);
  pass("a word saved while the start screen looked again is not asked again");

  step = "signing out while the board looks again";
  await dina.js("location.hash = '#/account'");
  await dina.sees("Sign out");
  arrive = await askedMeanwhile(dina, "/api/work", () => dina.js("location.hash = '#/board'"));
  await dina.js("location.hash = '#/account'");
  await dina.click("Sign out");
  await dina.sees("Get started");
  await arrive();
  await dina.js("location.hash = '#/home'");
  await new Promise((ok) => setTimeout(ok, 200));
  await dina.sees("Get started");
  assert.ok(!/Dina|Review board/.test(await dina.text()));
  pass("what arrives after signing out is shown to nobody");

  step = "signing out";
  server.down = true;
  await ana.js("location.hash = '#/account'");
  await ana.click("Sign out");
  await ana.sees("our database does not answer");
  assert.ok(await ana.js("location.hash === '#/account'"));
  server.down = false;
  await ana.click("Sign out");
  await ana.sees("Get started");
  await ana.reload();
  await ana.sees("Get started");
  pass("signing out works, and says so when it could not");

  for (const p of people) assert.deepEqual(p.errors, [], p.who + " had errors in the browser");
  pass("no errors in any browser");

  step = "the weekly sync";
  const work = mkdtempSync(path.join(tmpdir(), "contribute-sync-"));
  try {
    const copy = path.join(work, "repo");
    mkdirSync(copy);
    cpSync(REPO, copy, { recursive: true, filter: (f) => ![".git", "node_modules", "_site", "crops", "dist"].includes(path.basename(f)) });
    const py = (...args) => execFileSync("python3", args, { cwd: copy, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] });
    // The server lives in this process, so a call that talks to it must not block it.
    const { execFile } = await import("node:child_process");
    const { promisify } = await import("node:util");
    const sync = async (...args) => (await promisify(execFile)("python3", ["tools/apply_contributions.py", ...args], { cwd: copy,
      env: { ...process.env, CLOUDFLARE_API_BASE_URL: server.url + "/client/v4", CLOUDFLARE_ACCOUNT_ID: ACCOUNT, CLOUDFLARE_API_TOKEN: TOKEN } })).stdout;
    await sync("fetch", "--out", "../snapshot.json");
    process.stdout.write(py("tools/apply_contributions.py", "apply", "--snapshot", "../snapshot.json", "--date", "2026-01-05", "--summary", "../pr.md", "--ids", "../ids.json"));
    py("tools/build_pages.py");
    const gauntlet = py("tools/validate.py");
    assert.match(gauntlet, /RESULT: PASS/);
    const read = (f) => readFileSync(path.join(work, f), "utf8");
    const pairs = read("repo/corpus/parallel/pairs.tsv"), credits = read("repo/_meta/contributors.tsv"), body = read("pr.md");
    assert.equal(JSON.parse(read("ids.json")).length, 4);
    assert.ok(pairs.includes("\t" + sentence + "\t"), "Ana's sentence, with its comma and question mark");
    assert.ok(credits.includes("Ana Croes") && !/geheim/i.test(credits + pairs + body), "Ana is named, Ben is not");
    const words = execFileSync("grep", ["-rh", "-E", `^(${word}|${unknown})\t`, path.join(copy, "lexicon/words")], { encoding: "utf8" });
    assert.ok(words.includes("palabra corregida") && words.includes("to test"));
    const pr = "https://github.com/ARUBAGOV33/papiamento/pull/999";
    assert.match(await sync("mark-exported", "--ids", "../ids.json", "--pr-url", pr), /marked 4 decision/);
    assert.equal(await count(`select count(*) from decisions where exported_in = '${pr}' and exported_at is not null`), 4);
    assert.match(await sync("fetch", "--out", "../again.json"), /fetched 0 unexported/);
    assert.ok(!/@example/.test(read("snapshot.json")), "no email address leaves the database");
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
  pass("the sync turns the four decisions into rows that pass the Gauntlet, and the person who asked not to be named is not");
  console.log("The whole run passed.");
} catch (e) {
  console.error(`FAIL while ${step}: ${e.message}`);
  if (process.env.SHOTS) for (const p of people) writeFileSync(path.join(process.env.SHOTS, p.who + ".png"), await p.screenshot().catch(() => ""));
  process.exitCode = 1;
} finally {
  await browser.close();
  await server.close();
}
process.exit();
