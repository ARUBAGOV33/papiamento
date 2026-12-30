// The contribution tool's server: a Cloudflare Worker for everything under /api/.
// Cloudflare serves the website itself (wrangler.jsonc, "assets").
//
// Every address is in ROUTES, with who may use it. Who somebody is comes only
// from their sign-in cookie, never from what they send. There is no address that
// takes a table name or a filter, so nothing here can read more than its own
// queries (tool.mjs, signin.mjs) do.

import { askCode, checkCode, signOut, whoIs } from "./signin.mjs";
import * as tool from "./tool.mjs";
import { Refusal } from "./refusal.mjs";

const ANYONE = "anyone", SIGNED_IN = "signed in", CONTRIBUTOR = "contributor";

const ROUTES = {
  "GET /api/health": [ANYONE, tool.health],
  "POST /api/code": [ANYONE, askCode],
  "POST /api/session": [ANYONE, checkCode],
  "DELETE /api/session": [ANYONE, signOut],
  "GET /api/state": [SIGNED_IN, tool.state],
  "POST /api/profile": [SIGNED_IN, tool.createProfile],
  "PATCH /api/profile": [CONTRIBUTOR, tool.changeCredit],
  "GET /api/work": [CONTRIBUTOR, tool.work],
  "GET /api/credits": [CONTRIBUTOR, tool.credits],
  "POST /api/answers": [CONTRIBUTOR, tool.answer],
  "POST /api/translations": [CONTRIBUTOR, tool.translate],
  "POST /api/ratings": [CONTRIBUTOR, tool.rate],
  "POST /api/decisions": [CONTRIBUTOR, tool.decide],
  "DELETE /api/decisions": [CONTRIBUTOR, tool.undoDecision]
};
const LARGEST = 20000;   // characters in a request; the longest honest one is about 6,000

const HEADERS = { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" };

async function readBody(request, url) {
  if (request.method === "GET") return null;
  // Another website cannot send these on somebody's behalf: the cookie stays
  // behind (SameSite=Strict), and the browser says where a request comes from.
  if (request.headers.get("origin") !== url.origin) throw new Refusal(403, "other_site");
  if (!/^application\/json\b/.test(request.headers.get("content-type") || "")) throw new Refusal(415, "not_json");
  if (Number(request.headers.get("content-length")) > LARGEST) throw new Refusal(413, "too_large");
  const text = await request.text();
  if (text.length > LARGEST) throw new Refusal(413, "too_large");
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
  const [may, run] = route;
  const c = { env, db: env.DB, request, url, now: new Date().toISOString(), cookie: null };
  c.body = await readBody(request, url);
  if (may !== ANYONE) {
    c.me = await whoIs(c);
    if (!c.me) throw new Refusal(401, "signed_out");
    if (may === CONTRIBUTOR && !c.me.handle) throw new Refusal(403, "no_profile");
  }
  const out = await run(c);
  return new Response(JSON.stringify(out ?? {}), { headers: c.cookie ? { ...HEADERS, "set-cookie": c.cookie } : HEADERS });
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
