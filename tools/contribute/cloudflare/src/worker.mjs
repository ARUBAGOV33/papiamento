// The contribution tool's server: a Cloudflare Worker for everything under /api/.
// Cloudflare serves the website itself (wrangler.jsonc, "assets").
//
// Every address is in ROUTES, with who may use it. Who somebody is comes only
// from their sign-in cookie, never from what they send. There is no address that
// takes a table name or a filter, so nothing here can read more than its own
// queries (tool.mjs, signin.mjs) do.

import { askCode, checkCode, network, signOut, whoIs } from "./signin.mjs";
import * as tool from "./tool.mjs";
import { Refusal } from "./refusal.mjs";

const ANYONE = "anyone", SIGNED_IN = "signed in", CONTRIBUTOR = "contributor";

// Who may use it, what it does, and how often a minute: for one person, or for one
// network when nobody is signed in (a whole school can start at the same time).
const ROUTES = {
  "GET /api/health": [ANYONE, tool.health, 60],
  "POST /api/code": [ANYONE, askCode, 120],
  "POST /api/session": [ANYONE, checkCode, 240],
  "DELETE /api/session": [ANYONE, signOut, 120],
  "GET /api/state": [SIGNED_IN, tool.state, 30],
  "POST /api/profile": [SIGNED_IN, tool.createProfile, 30],
  "PATCH /api/profile": [CONTRIBUTOR, tool.changeCredit, 30],
  "GET /api/work": [CONTRIBUTOR, tool.work, 240],
  "GET /api/credits": [CONTRIBUTOR, tool.credits, 15],
  "POST /api/answers": [CONTRIBUTOR, tool.answer, 120],
  "POST /api/translations": [CONTRIBUTOR, tool.translate, 120],
  "POST /api/ratings": [CONTRIBUTOR, tool.rate, 120],
  "POST /api/decisions": [CONTRIBUTOR, tool.decide, 120],
  "DELETE /api/decisions": [CONTRIBUTOR, tool.undoDecision, 120]
};

// Without a brake, one page gone wild or a simple bot uses up the day's free limit
// within seconds. Each of Cloudflare's machines counts for itself, so this is a
// brake and not a wall. The rules that matter are kept in the database.
const counts = new Map();
let minute = 0;
function brake(who, address, most) {
  const now = Math.floor(Date.now() / 60000);
  if (now !== minute || counts.size > 20000) { counts.clear(); minute = now; }
  const key = address + " " + who, n = (counts.get(key) || 0) + 1;
  counts.set(key, n);
  if (n > most) throw new Refusal(429, "slow_down");
}
const LARGEST = 20000;   // bytes in a request; the longest honest one is about 8,000

const HEADERS = { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" };

async function readBody(request, url) {
  if (request.method === "GET") return null;
  // Another website cannot send these on somebody's behalf: the cookie stays
  // behind (SameSite=Strict), and the browser says where a request comes from.
  if (request.headers.get("origin") !== url.origin) throw new Refusal(403, "other_site");
  if (!/^application\/json\b/.test(request.headers.get("content-type") || "")) throw new Refusal(415, "not_json");
  let text = "", bytes = 0;
  const decoder = new TextDecoder();
  for await (const part of request.body || []) {         // stop reading as soon as it is too much
    bytes += part.byteLength;
    if (bytes > LARGEST) throw new Refusal(413, "too_large");
    text += decoder.decode(part, { stream: true });
  }
  try {
    const body = JSON.parse(text || "{}");
    if (body && typeof body === "object" && !Array.isArray(body)) return body;
  } catch { /* refused below */ }
  throw new Refusal(400, "not_json");
}

async function answer(request, env) {
  const url = new URL(request.url);
  const route = ROUTES[request.method + " " + url.pathname];
  if (!route) throw new Refusal(404, "no_such_address");
  const [may, run, perMinute] = route;
  const c = { env, db: env.DB, request, url, now: new Date().toISOString(), cookies: [] };
  c.body = await readBody(request, url);
  if (may === ANYONE) brake(network(request), url.pathname, perMinute);
  else {
    c.me = await whoIs(c);
    if (!c.me) throw new Refusal(401, "signed_out");
    if (may === CONTRIBUTOR && !c.me.handle) throw new Refusal(403, "no_profile");
    brake(c.me.id, url.pathname, perMinute);
  }
  const out = await run(c);
  const headers = new Headers(HEADERS);
  for (const cookie of c.cookies) headers.append("set-cookie", cookie);
  return new Response(JSON.stringify(out ?? {}), { headers });
}

export default {
  async fetch(request, env) {
    try {
      return await answer(request, env);
    } catch (e) {
      // What people sent never goes into the log, only what went wrong and where.
      if (!(e instanceof Refusal)) console.error(request.method, new URL(request.url).pathname, String(e && e.message).slice(0, 300));
      const { status, code } = e instanceof Refusal ? e : { status: 503, code: "database" };
      return new Response(JSON.stringify({ error: code }), { status, headers: HEADERS });
    }
  }
};
