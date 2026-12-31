// Signing in with a 6-digit code by email. No passwords.
//
// A code works once, for an hour, with five tries, and only in the browser that
// asked for it: a stranger who knows somebody's address can neither guess that
// person's code nor use up its tries. What the database keeps of codes, addresses
// that asked for one, networks and sign-ins is a hash.

import { sendCode } from "./mail.mjs";
import { Refusal } from "./refusal.mjs";

const CODE_MINUTES = 60, TRIES = 5;
const SESSION_DAYS = 90;                     // counted from the last day somebody used the tool
const SESSION = "__Host-contribute", ASKED = "__Host-contribute-ask";
// How many codes go out.
// * own: for one address from one network. Somebody else, elsewhere, who asks codes
//   for that address does not use these up.
// * address: for one address from everywhere, so nobody's mailbox fills up.
// * network: a whole school can share one, so this is wide.
// * newcomers and everyone: the mail service sends 300 a day; above that it keeps
//   emails back, and codes arrive too late. A flood of made-up addresses leaves a
//   part for people who have signed in before.
const LIMITS = { own: { minute: 1, hour: 5, day: 10 }, address: { day: 30 }, network: { hour: 60, day: 150 }, newcomers: { day: 150 }, everyone: { day: 250 } };

const encode = (s) => new TextEncoder().encode(s);
const hex = (b) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");
const sha256 = async (s) => hex(await crypto.subtle.digest("SHA-256", encode(s)));

// A keyed hash: with the database alone nobody can try out all six-digit codes.
// The key comes from the mail service's key, so there is no extra one to manage.
async function keyed(env, purpose, value) {
  const key = await crypto.subtle.importKey("raw", encode("contribute:" + env.BREVO_API_KEY), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return hex(await crypto.subtle.sign("HMAC", key, encode(purpose + ":" + value)));
}

function same(a, b) {                        // takes equally long wherever they differ
  let d = a.length ^ b.length;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i % b.length);
  return d === 0;
}

function address(value) {
  const email = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (email.length > 254 || !/^[^@\s"<>(),;:\\]+@[^@\s"<>(),;:\\]+\.[^@\s"<>(),;:\\]+$/.test(email)) throw new Refusal(400, "bad_address");
  return email;
}

function sixDigits() {
  const n = new Uint32Array(1);
  do crypto.getRandomValues(n); while (n[0] >= 4294000000);   // so that every code is equally likely
  return String(n[0] % 1000000).padStart(6, "0");
}

// Where a request comes from. An IPv6 connection has many addresses, so count its
// network, the first four of the eight groups. "::" stands for the groups that are 0.
export function network(request) {
  const ip = request.headers.get("cf-connecting-ip") || "unknown";
  if (!ip.includes(":")) return ip;
  const [front, back] = ip.split("::").map((part) => part ? part.split(":") : []);
  const groups = back ? [...front, ...Array(Math.max(0, 8 - front.length - back.length)).fill("0"), ...back] : front;
  return groups.slice(0, 4).map((g) => g.replace(/^0+(?=.)/, "")).join(":");
}

const before = (now, minutes) => new Date(Date.parse(now) - minutes * 60000).toISOString();
const cookie = (name, value, seconds) => `${name}=${value}; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=${seconds}`;
const random = () => hex(crypto.getRandomValues(new Uint8Array(32)));

function cookieValue(request, wanted) {
  for (const part of (request.headers.get("cookie") || "").split(";")) {
    const [name, value] = part.trim().split("=");
    if (name === wanted && /^[0-9a-f]{64}$/.test(value || "")) return value;
  }
  return null;
}

export async function askCode(c) {
  const { db, env, now } = c;
  if (!env.BREVO_API_KEY || !env.MAIL_FROM) throw new Refusal(503, "mail");
  const email = address(c.body.email);
  const emailHash = await keyed(env, "address", email), networkHash = await keyed(env, "network", network(c.request));

  const sent = (where, since) => `(select count(*) from sends where ${where} and at > ${since})`;
  const own = "email_hash = ?1 and network_hash = ?2", minute = "?4", hour = "?5", day = "?6";
  const newcomer = "not exists (select 1 from logins where email = ?3)";
  const refusal = `case
    when ${sent(own, minute)} >= ${LIMITS.own.minute} then 'code_wait'
    when ${sent(own, day)} >= ${LIMITS.own.day} or ${sent("email_hash = ?1", day)} >= ${LIMITS.address.day}
      or ${sent("network_hash = ?2", day)} >= ${LIMITS.network.day} then 'code_day'
    when ${sent(own, hour)} >= ${LIMITS.own.hour} or ${sent("network_hash = ?2", hour)} >= ${LIMITS.network.hour} then 'code_limit'
    when ${sent("1", day)} >= ${LIMITS.everyone.day} or (${newcomer} and ${sent("newcomer = 1", day)} >= ${LIMITS.newcomers.day}) then 'code_day' end`;
  const values = [emailHash, networkHash, email, before(now, 1), before(now, 60), before(now, 24 * 60)];
  const why = (await db.prepare(`select ${refusal} as why`).bind(...values).first()).why;
  // Looked at once more by the insert itself, so asking twice at once does not get around a limit.
  const row = why ? null : await db.prepare(`insert into sends (email_hash, network_hash, newcomer, at) select ?1, ?2, ${newcomer}, ?7 where (${refusal}) is null returning id`)
    .bind(...values, now).first();
  if (!row) throw new Refusal(429, why || "code_wait");

  const code = sixDigits(), ask = random(), askHash = await sha256(ask);
  await db.batch([
    db.prepare("insert into codes (ask_hash, code_hash, expires_at) values (?, ?, ?)")
      .bind(askHash, await keyed(env, "code", askHash + ":" + emailHash + ":" + code), before(now, -CODE_MINUTES)),
    db.prepare("delete from codes where expires_at < ?").bind(now),
    db.prepare("delete from sends where at < ?").bind(before(now, 24 * 60)),
    db.prepare("delete from sessions where expires_at < ?").bind(now)
  ]);
  const problem = await sendCode(env, email, code);
  if (problem) {                             // nothing went out, so it does not count
    await db.prepare("delete from sends where id = ?").bind(row.id).run();
    throw problem;
  }
  c.cookies.push(cookie(ASKED, ask, 86400));  // longer than the code, to tell "too late" from "no cookies"
  return {};
}

export async function checkCode(c) {
  const { db, env, now } = c;
  const email = address(c.body.email), code = c.body.code, ask = cookieValue(c.request, ASKED);
  if (!ask) throw new Refusal(400, "no_cookie");         // this browser does not keep cookies
  const askHash = await sha256(ask), emailHash = await keyed(env, "address", email);
  // Every try counts before it is judged, also when many arrive at once.
  const row = typeof code === "string" && /^[0-9]{6}$/.test(code) && await db.prepare(
    `update codes set tries = tries + 1 where ask_hash = ? and tries < ${TRIES} and expires_at > ? returning code_hash`).bind(askHash, now).first();
  if (!row || !same(row.code_hash, await keyed(env, "code", askHash + ":" + emailHash + ":" + code))) throw new Refusal(400, "code_wrong");
  const used = await db.prepare("delete from codes where ask_hash = ? returning tries").bind(askHash).first();
  if (!used) throw new Refusal(400, "code_wrong");      // used a moment ago

  const token = random();
  await db.batch([
    // Not "on conflict do nothing": that uses up a contributor number each time.
    db.prepare("insert into logins (id, email, created_at) select ?1, ?2, ?3 where not exists (select 1 from logins where email = ?2)").bind(crypto.randomUUID(), email, now),
    db.prepare("insert into sessions (token_hash, login_id, seen_at, expires_at) select ?1, id, ?2, ?3 from logins where email = ?4")
      .bind(await sha256(token), now, before(now, -SESSION_DAYS * 24 * 60), email)
  ]);
  c.cookies.push(cookie(SESSION, token, SESSION_DAYS * 86400), cookie(ASKED, "", 0));
  return {};
}

// The signed-in person with their profile (without a handle: no profile yet), or null.
// A page says who it thinks it is for. In another tab somebody else can have signed
// in since; then this page must not save in that person's name.
export async function whoIs(c) {
  const token = cookieValue(c.request, SESSION);
  if (!token) return null;
  const hash = await sha256(token);
  const row = await c.db.prepare("select s.login_id, s.seen_at, p.* from sessions s left join profiles p on p.id = s.login_id " +
    "where s.token_hash = ? and s.expires_at > ?").bind(hash, c.now).first();
  const page = c.request.headers.get("x-person");
  if (!row || (page && page !== row.login_id)) return null;
  if (row.seen_at < before(c.now, 24 * 60)) {            // used today: stay signed in for longer
    await c.db.prepare("update sessions set seen_at = ?, expires_at = ? where token_hash = ?").bind(c.now, before(c.now, -SESSION_DAYS * 24 * 60), hash).run();
    c.cookies.push(cookie(SESSION, token, SESSION_DAYS * 86400));
  }
  const { login_id, seen_at, ...profile } = row;
  return { ...profile, id: login_id };
}

export async function signOut(c) {
  if (!await whoIs(c)) return {};            // nobody, or somebody else by now
  await c.db.prepare("delete from sessions where token_hash = ?").bind(await sha256(cookieValue(c.request, SESSION))).run();
  c.cookies = [cookie(SESSION, "", 0)];
  return {};
}
