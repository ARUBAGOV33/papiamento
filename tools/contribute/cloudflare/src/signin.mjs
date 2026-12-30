// Signing in with a 6-digit code by email. No passwords.
//
// A code works once, for an hour, and allows five tries. What the database keeps
// of codes, addresses that asked for one, networks and sign-ins is a hash.

import { sendCode } from "./mail.mjs";
import { Refusal } from "./refusal.mjs";

const CODE_MINUTES = 60, TRIES = 5;
const SESSION_DAYS = 90;                     // counted from the last day somebody used the tool
const COOKIE = "__Host-contribute";
// How many codes go out. A whole school can share one network, so that limit is
// wide. The last one stays under what the mail service sends in a day: above
// that it keeps emails back, and codes would arrive too late.
const LIMITS = { address: { minute: 1, hour: 5, day: 10 }, network: { hour: 60, day: 150 }, everyone: { day: 250 } };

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
  const email = String(value ?? "").trim().toLowerCase();
  if (email.length > 254 || !/^[^@\s"<>(),;:\\]+@[^@\s"<>(),;:\\]+\.[^@\s"<>(),;:\\]+$/.test(email)) throw new Refusal(400, "bad_address");
  return email;
}

function sixDigits() {
  const n = new Uint32Array(1);
  do crypto.getRandomValues(n); while (n[0] >= 4294000000);   // so that every code is equally likely
  return String(n[0] % 1000000).padStart(6, "0");
}

// An IPv6 household has many addresses: count its network, not each of them.
function network(request) {
  const ip = request.headers.get("cf-connecting-ip") || "unknown";
  return ip.includes(":") ? ip.split(":").slice(0, 4).join(":") : ip;
}

const before = (now, minutes) => new Date(Date.parse(now) - minutes * 60000).toISOString();
const cookie = (value, days) => `${COOKIE}=${value}; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=${days * 86400}`;

export async function askCode(c) {
  const { db, env, now } = c;
  if (!env.BREVO_API_KEY || !env.MAIL_FROM) throw new Refusal(503, "mail");
  const email = address(c.body.email);
  const emailHash = await keyed(env, "address", email), networkHash = await keyed(env, "network", network(c.request));

  // Counting and noting it down is one statement, so asking twice at once does
  // not get around a limit.
  const refusal = `case
    when (select count(*) from sends where email_hash = ?1 and at > ?4) >= ${LIMITS.address.minute} then 'code_wait'
    when (select count(*) from sends where email_hash = ?1 and at > ?5) >= ${LIMITS.address.hour}
      or (select count(*) from sends where email_hash = ?1 and at > ?6) >= ${LIMITS.address.day}
      or (select count(*) from sends where network_hash = ?2 and at > ?5) >= ${LIMITS.network.hour}
      or (select count(*) from sends where network_hash = ?2 and at > ?6) >= ${LIMITS.network.day}
      or (select count(*) from sends where at > ?6) >= ${LIMITS.everyone.day} then 'code_limit' end`;
  const values = [emailHash, networkHash, now, before(now, 1), before(now, 60), before(now, 24 * 60)];
  const [why, sent] = await db.batch([
    db.prepare(`select ${refusal} as why, ?3 as now`).bind(...values),
    db.prepare(`insert into sends (email_hash, network_hash, at) select ?1, ?2, ?3 where (${refusal}) is null returning id`).bind(...values)
  ]);
  if (!sent.results.length) throw new Refusal(429, why.results[0].why);

  const code = sixDigits();
  const until = new Date(Date.parse(now) + CODE_MINUTES * 60000).toISOString();
  await db.batch([
    db.prepare("insert into codes (email_hash, code_hash, tries, expires_at) values (?1, ?2, 0, ?3) " +
      "on conflict (email_hash) do update set code_hash = excluded.code_hash, tries = 0, expires_at = excluded.expires_at")
      .bind(emailHash, await keyed(env, "code", emailHash + ":" + code), until),
    db.prepare("delete from codes where expires_at < ?").bind(now),
    db.prepare("delete from sends where at < ?").bind(before(now, 24 * 60)),
    db.prepare("delete from sessions where expires_at < ?").bind(now)
  ]);
  const problem = await sendCode(env, email, code);
  if (problem) {                             // nothing went out, so it does not count
    await db.prepare("delete from sends where id = ?").bind(sent.results[0].id).run();
    throw problem;
  }
  return {};
}

export async function checkCode(c) {
  const { db, env, now } = c;
  const email = address(c.body.email), code = String(c.body.code ?? "");
  const emailHash = await keyed(env, "address", email);
  // Every try counts before it is judged, also when many arrive at once.
  const row = /^[0-9]{6}$/.test(code) && await db.prepare(
    `update codes set tries = tries + 1 where email_hash = ? and tries < ${TRIES} and expires_at > ? returning code_hash`).bind(emailHash, now).first();
  if (!row || !same(row.code_hash, await keyed(env, "code", emailHash + ":" + code))) throw new Refusal(400, "code_wrong");
  const used = await db.prepare("delete from codes where email_hash = ? and code_hash = ? returning tries").bind(emailHash, row.code_hash).first();
  if (!used) throw new Refusal(400, "code_wrong");      // somebody used it a moment ago

  const token = hex(crypto.getRandomValues(new Uint8Array(32)));
  await db.batch([
    // Not "on conflict do nothing": that uses up a contributor number each time.
    db.prepare("insert into logins (id, email, created_at) select ?1, ?2, ?3 where not exists (select 1 from logins where email = ?2)").bind(crypto.randomUUID(), email, now),
    db.prepare("insert into sessions (token_hash, login_id, seen_at, expires_at) select ?1, id, ?2, ?3 from logins where email = ?4")
      .bind(await sha256(token), now, before(now, -SESSION_DAYS * 24 * 60), email)
  ]);
  c.cookie = cookie(token, SESSION_DAYS);
  return {};
}

function token(request) {
  for (const part of (request.headers.get("cookie") || "").split(";")) {
    const [name, value] = part.trim().split("=");
    if (name === COOKIE && /^[0-9a-f]{64}$/.test(value || "")) return value;
  }
  return null;
}

// The signed-in person with their profile (without a handle: no profile yet), or null.
export async function whoIs(c) {
  const t = token(c.request);
  if (!t) return null;
  const hash = await sha256(t);
  const me = await c.db.prepare("select s.login_id, s.seen_at, p.* from sessions s left join profiles p on p.id = s.login_id " +
    "where s.token_hash = ? and s.expires_at > ?").bind(hash, c.now).first();
  if (!me) return null;
  if (me.seen_at < before(c.now, 24 * 60)) {            // used today: stay signed in for longer
    await c.db.prepare("update sessions set seen_at = ?, expires_at = ? where token_hash = ?").bind(c.now, before(c.now, -SESSION_DAYS * 24 * 60), hash).run();
    c.cookie = cookie(t, SESSION_DAYS);
  }
  const { login_id, seen_at, ...profile } = me;
  return { ...profile, id: login_id };
}

export async function signOut(c) {
  const t = token(c.request);
  if (t) await c.db.prepare("delete from sessions where token_hash = ?").bind(await sha256(t)).run();
  c.cookie = cookie("", 0);
  return {};
}
