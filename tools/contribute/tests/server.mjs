// A small stand-in for the tool's Supabase project, for the browser test only.
//
// It serves the site from tools/contribute/ and answers the few API calls the
// tool and the weekly sync make, by running them in a real Postgres with our
// own migrations. So the access rules under test are the real ones. Sign-in
// codes are always 123456 and the tokens are not signed: never expose this.
//
// Postgres: the server that PGHOST/PGUSER point to (psql must be installed),
// or, without installing anything, PGlite when PGLITE is the path to its
// dist/index.js.

import http from "node:http";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const TOOL = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const REPO = path.resolve(TOOL, "../..");
const TYPES = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".png": "image/png", ".webp": "image/webp", ".woff2": "font/woff2", ".pdf": "application/pdf" };
export const CODE = "123456";
export const SECRET = "test-secret-key";

const lit = (v) => v === null || v === undefined ? "null" : "'" + String(typeof v === "object" ? JSON.stringify(v) : v).replace(/'/g, "''") + "'";
const name = (v) => { if (!/^[a-z_]+$/.test(v)) throw new Error("odd name " + v); return v; };

// ---------------------------------------------------------------- Postgres

async function openDatabase() {
  if (process.env.PGLITE) {
    const { PGlite } = await import(process.env.PGLITE);
    const db = new PGlite();
    let last = Promise.resolve();   // one connection: one statement at a time
    return (sql) => last = last.catch(() => {}).then(async () => {
      try {
        const results = await db.exec(sql);
        const row = results.map((r) => r.rows).filter((r) => r.length).pop();
        return row ? Object.values(row[0])[0] : null;
      } catch (e) {
        await db.exec("rollback");
        throw { code: e.code, message: e.message, details: e.detail || null, hint: e.hint || null };
      }
    });
  }
  const psql = (args, sql) => new Promise((resolve, reject) => {
    const p = spawn("psql", ["-qXtA", "-v", "ON_ERROR_STOP=1", "-v", "VERBOSITY=verbose", ...args], { stdio: ["pipe", "pipe", "pipe"] });
    let out = "", err = "";
    p.stdout.on("data", (d) => out += d); p.stderr.on("data", (d) => err += d);
    p.on("error", reject);
    p.on("close", (status) => {
      if (!status) return resolve(out.trim() || null);
      const m = err.match(/ERROR:\s+(\w{5}): (.*)/) || [null, "XX000", err];
      reject({ code: m[1], message: m[2], details: (err.match(/^DETAIL:\s+(.*)/m) || [])[1] || null, hint: (err.match(/^HINT:\s+(.*)/m) || [])[1] || null });
    });
    p.stdin.end(sql);
  });
  await psql(["-d", "postgres", "-c", "drop database if exists contribute_browser", "-c", "create database contribute_browser"], "");
  return (sql) => psql(["-d", "contribute_browser"], sql);
}

async function migrate(run) {
  const dir = path.join(TOOL, "supabase");
  let standIn = readFileSync(path.join(dir, "tests/stand-in.sql"), "utf8");
  // Roles belong to the whole Postgres server and may be there from another test.
  if (Number(await run("select count(*) from pg_roles where rolname = 'anon'"))) standIn = standIn.replace(/^create role .*$/gm, "");
  await run(standIn);
  for (const f of ["001_contribute.sql", "002_pilot.sql"]) await run(readFileSync(path.join(dir, f), "utf8"));
}

// ---------------------------------------------------------------- the site

// The committed sample data, with real prompts and the interface text as it is now.
function sample() {
  const rows = (f) => {
    const [head, ...lines] = readFileSync(path.join(REPO, f), "utf8").trimEnd().split("\n").map((l) => l.split("\t"));
    return lines.map((l) => Object.fromEntries(head.map((h, i) => [h, l[i] ?? ""])));
  };
  const js = readFileSync(path.join(TOOL, "data/sample.js"), "utf8");
  const s = JSON.parse(js.slice(js.indexOf("{"), js.lastIndexOf("}") + 1));
  s.prompts = rows("corpus/parallel/prompts.tsv").slice(0, 6).map(({ id, lang, text, topic, origin }) => ({ id, lang, text, topic, origin }));
  const strings = { en: {}, pap: {}, pap_status: {} };
  for (const r of rows("tools/contribute/ui-strings.tsv")) { strings.en[r.key] = r.en; strings.pap[r.key] = r.pap; strings.pap_status[r.key] = r.pap_status; }
  return { "data/sample.js": "window.CONTRIB_SAMPLE = " + JSON.stringify(s), "data/strings.js": "window.CONTRIB_STRINGS = " + JSON.stringify(strings), sample: s };
}

// ---------------------------------------------------------------- the API

// PostgREST's query string: ?id=eq.5&order=id.asc&limit=1
function where(params) {
  const out = [];
  for (const [k, v] of params) {
    if (["select", "order", "limit", "offset", "columns", "on_conflict"].includes(k)) continue;
    const m = v.match(/^(eq|in|is|not\.is)\.(.*)$/s);
    if (!m) throw new Error("filter not supported: " + k + "=" + v);
    if (m[1] === "eq") out.push(`${name(k)}::text = ${lit(m[2])}`);
    else if (m[1] === "in") out.push(`${name(k)}::text in (${m[2].slice(1, -1).split(",").map(lit)})`);
    else out.push(`${name(k)} is ${m[1] === "is" ? "" : "not "}null`);
  }
  return out.length ? " where " + out.join(" and ") : "";
}

function toSql(method, target, params, body) {
  if (target.startsWith("rpc/")) {
    const fn = name(target.slice(4));
    const args = Object.entries(body || {}).map(([k, v]) => `${name(k)} => ${lit(v)}`).join(", ");
    return ["rate_queue", "credits"].includes(fn)
      ? `select coalesce(json_agg(x), '[]')::text from public.${fn}(${args}) x`
      : `select to_json(public.${fn}(${args}))::text`;
  }
  const table = "public." + name(target);
  const all = (params.get("select") || "*") === "*" ? "*" : params.get("select").split(",").map(name).join(", ");
  const rows = "select coalesce(json_agg(r), '[]')::text from r";
  if (method === "GET") {
    const order = params.get("order"), limit = params.get("limit"), offset = params.get("offset");
    return `with r as (select ${all} from ${table}${where(params)}${order ? " order by " + name(order.split(".")[0]) : ""}` +
      `${limit ? " limit " + Number(limit) : ""}${offset ? " offset " + Number(offset) : ""}) ${rows}`;
  }
  const cols = Object.keys(body || {}).map(name);
  const input = `json_populate_record(null::${table}, ${lit(body)})`;
  if (method === "POST") return `with r as (insert into ${table} (${cols}) select ${cols.map((c) => "x." + c)} from ${input} x returning *) ${rows}`;
  if (method === "PATCH") return `with r as (update ${table} set ${cols.map((c) => `${c} = (${input}).${c}`)}${where(params)} returning *) ${rows}`;
  if (method === "DELETE") return `with r as (delete from ${table}${where(params)} returning *) ${rows}`;
  throw new Error(method);
}

const HTTP = { "23505": 409, "42501": 403, "23503": 409, "P0001": 400 };
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");

export async function startServer({ library }) {
  const run = await openDatabase();
  await migrate(run);
  const site = sample();
  const refresh = new Map();         // refresh token -> user id
  const server = {
    run, prompts: site.sample.prompts, review: site.sample.review, translate: site.sample.translate,
    down: false,                     // the project is paused: nothing answers, the website still loads
    loseReply: false,                // the next write arrives, but its answer gets lost
    signedOut: new Set(),            // users whose sign-in no longer works
    codeError: null,                 // the next request for a code fails like this
    requests: []
  };

  function session(id, email) {
    const exp = Math.floor(Date.now() / 1000) + 3600, token = randomUUID();
    refresh.set(token, id);
    return { access_token: [b64({ alg: "none" }), b64({ sub: id, role: "authenticated", exp }), "x"].join("."), token_type: "bearer",
             expires_in: 3600, expires_at: exp, refresh_token: token, user: { id, aud: "authenticated", role: "authenticated", email } };
  }

  async function auth(req, url, body) {
    if (url.pathname.endsWith("/otp")) {
      if (server.codeError) { const e = server.codeError; server.codeError = null; return e; }
      return [200, {}];
    }
    if (url.pathname.endsWith("/verify")) {
      if (body.token !== CODE) return [403, { code: "otp_expired", error_code: "otp_expired", msg: "Token has expired or is invalid" }];
      let id = await run(`select id from auth.users where email = ${lit(body.email)}`);
      if (!id) { id = randomUUID(); await run(`insert into auth.users (id, email) values (${lit(id)}, ${lit(body.email)})`); }
      server.signedOut.delete(id);
      return [200, session(id, body.email)];
    }
    if (url.pathname.endsWith("/token")) {
      const id = refresh.get(body.refresh_token);
      if (!id || server.signedOut.has(id)) return [400, { code: "refresh_token_not_found", error_code: "refresh_token_not_found", msg: "Invalid Refresh Token: Refresh Token Not Found" }];
      return [200, session(id, "")];
    }
    return [204, null];              // logout
  }

  async function rest(req, url, body) {
    const token = (req.headers.authorization || "").replace(/^Bearer /, "");
    let role = "anon", claims = {};
    if (req.headers.apikey === SECRET) role = "service_role";
    else if (token.split(".").length === 3) {
      claims = JSON.parse(Buffer.from(token.split(".")[1], "base64url"));
      if (server.signedOut.has(claims.sub)) return [401, { code: "PGRST303", message: "JWT expired", details: null, hint: null }];
      role = "authenticated";
    }
    const sql = toSql(req.method, url.pathname.slice("/rest/v1/".length), url.searchParams, body);
    let out;
    try {
      out = await run(`begin; set local role ${role}; set local request.jwt.claims = ${lit(claims)}; ${sql}; commit;`);
    } catch (e) {
      return [HTTP[e.code] || 400, e];
    }
    out = JSON.parse(out);
    if (/vnd\.pgrst\.object/.test(req.headers.accept || "")) out = Array.isArray(out) ? out[0] : out;
    return [req.method === "POST" && !url.pathname.includes("/rpc/") ? 201 : 200, out];
  }

  const http_ = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://localhost");
    try {
      if (/^\/(rest|auth)\/v1\//.test(url.pathname)) {
        server.requests.push(req.method + " " + url.pathname);
        if (server.down) { req.socket.destroy(); return; }
        let text = "";
        for await (const d of req) text += d;
        const body = text ? JSON.parse(text) : null;
        const [status, out] = await (url.pathname.startsWith("/auth") ? auth : rest)(req, url, body);
        if (server.loseReply && req.method === "POST" && status === 201) { server.loseReply = false; return; }   // the browser waits until its time limit
        res.writeHead(status, { "content-type": "application/json" });
        res.end(out === null ? "" : JSON.stringify(out));
        return;
      }
      const file = decodeURIComponent(url.pathname).replace(/^\//, "") || "index.html";
      const at = path.resolve(TOOL, file);
      let data;
      if (site[file]) data = site[file];
      else if (file === "config.js") data = `window.CONTRIB_CONFIG = ${JSON.stringify({ mode: "live", repo: "https://example.invalid", supabaseUrl: server.url, supabaseKey: "sb_publishable_test", supabaseJs: "vendor/supabase.js", contact: "contact@example.org", timeoutMs: 4000 })};`;
      else if (file === "vendor/supabase.js") data = await readFile(library);
      else if (at.startsWith(TOOL + path.sep) && existsSync(at)) data = await readFile(at);
      if (data === undefined) { res.writeHead(404).end(); return; }
      res.writeHead(200, { "content-type": TYPES[path.extname(file)] || "application/octet-stream", "cache-control": "no-store" });
      res.end(req.method === "HEAD" ? undefined : data);
    } catch (e) {
      console.error("stand-in server:", req.method, req.url, e);
      if (!res.headersSent) res.writeHead(500);
      res.end();
    }
  });
  await new Promise((ok) => http_.listen(0, "127.0.0.1", ok));
  server.url = "http://localhost:" + http_.address().port;
  server.close = () => { http_.closeAllConnections(); http_.close(); };
  return server;
}
