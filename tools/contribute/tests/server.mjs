// The whole contribution tool on this computer, for the browser test only: the
// website, our server and our database in Cloudflare's own engine
// (cloudflare/tests/tool.mjs). In front of it sits a small server that can play an
// outage or lose a reply, and that answers the weekly sync as Cloudflare's API does.

import http from "node:http";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startTool } from "../cloudflare/tests/tool.mjs";

const TOOL = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const REPO = path.resolve(TOOL, "../..");
export const ACCOUNT = "test-account", TOKEN = "test-token";

// The committed sample data, with real prompts and the interface text as it is now.
function buildSite() {
  const site = mkdtempSync(path.join(tmpdir(), "contribute-site-"));
  for (const f of ["index.html", "style.css", "theme.js", "app.js", "checker.js", "assets", "crops", "data"]) cpSync(path.join(TOOL, f), path.join(site, f), { recursive: true });
  const rows = (f) => {
    const [head, ...lines] = readFileSync(path.join(REPO, f), "utf8").trimEnd().split("\n").map((l) => l.split("\t"));
    return lines.map((l) => Object.fromEntries(head.map((h, i) => [h, l[i] ?? ""])));
  };
  const js = readFileSync(path.join(TOOL, "data/sample.js"), "utf8");
  const s = JSON.parse(js.slice(js.indexOf("{"), js.lastIndexOf("}") + 1));
  s.prompts = rows("corpus/parallel/prompts.tsv").slice(0, 6).map(({ id, lang, text, topic, origin }) => ({ id, lang, text, topic, origin }));
  const strings = { en: {}, pap: {}, pap_status: {} };
  for (const r of rows("tools/contribute/ui-strings.tsv")) { strings.en[r.key] = r.en; strings.pap[r.key] = r.pap; strings.pap_status[r.key] = r.pap_status; }
  mkdirSync(path.join(site, "data"), { recursive: true });
  writeFileSync(path.join(site, "data/sample.js"), "window.CONTRIB_SAMPLE = " + JSON.stringify(s));
  writeFileSync(path.join(site, "data/strings.js"), "window.CONTRIB_STRINGS = " + JSON.stringify(strings));
  writeFileSync(path.join(site, "config.js"), `window.CONTRIB_CONFIG = ${JSON.stringify({ mode: "live", repo: "https://example.invalid", contact: "contact@example.org", timeoutMs: 4000 })};`);
  // The real headers, so a page that breaks our own policy fails here too.
  writeFileSync(path.join(site, "_headers"), execFileSync("python3", ["-c", "import sys; sys.path.insert(0, 'tools/contribute'); import build_site; print(build_site.HEADERS)"], { cwd: REPO, encoding: "utf8" }));
  return { site, sample: s };
}

export async function startServer() {
  const { site, sample } = buildSite();
  const tool = await startTool({ site });
  const server = {
    prompts: sample.prompts, review: sample.review, translate: sample.translate,
    down: false,                     // true: nothing under /api/ answers, the website still loads; "database": the server does, with an error
    loseReply: false,                // the next save arrives, but its answer gets lost
    hold: null,                      // {at, until}: answers of this address wait for the promise, so they are old when they arrive
    requests: [],
    sql: tool.sql, one: tool.one, mail: tool.mail,
    codeFor: (email) => tool.mail.sent.filter((m) => m.to === email).at(-1)?.code,
    signOutEverywhere: (email) => tool.sql("delete from sessions where login_id = (select id from logins where email = ?)", email)
  };

  // As https://api.cloudflare.com/client/v4/accounts/<id>/d1/database...
  async function cloudflareApi(req, url, text) {
    if (req.headers.authorization !== "Bearer " + TOKEN) return [403, { success: false, errors: [{ message: "Authentication error" }] }];
    const at = `/client/v4/accounts/${ACCOUNT}/d1/database`;
    if (req.method === "GET" && url.pathname === at) return [200, { success: true, result: [{ uuid: "1234", name: "papiamento" }, { uuid: "5678", name: "papiamento-old" }] }];
    if (req.method === "POST" && url.pathname === at + "/1234/query") {
      const { sql, params } = JSON.parse(text);
      return [200, { success: true, errors: [], result: [{ success: true, results: await tool.sql(sql, ...params) }] }];
    }
    return [404, { success: false, errors: [{ message: "not found" }] }];
  }

  const front = http.createServer(async (req, res) => {
    const url = new URL(req.url, server.url);
    let text = "";
    for await (const d of req) text += d;
    try {
      if (url.pathname.startsWith("/client/v4/")) {
        const [status, out] = await cloudflareApi(req, url, text);
        res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(out));
        return;
      }
      const api = url.pathname.startsWith("/api/");
      if (api) {
        server.requests.push(req.method + " " + url.pathname);
        if (server.down === "database") { res.writeHead(503, { "content-type": "application/json" }).end('{"error":"database"}'); return; }
        if (server.down) { req.socket.destroy(); return; }
      }
      const headers = Object.fromEntries(Object.entries(req.headers).filter(([k]) => !["host", "connection", "content-length", "accept-encoding"].includes(k)));
      const answer = await tool.fetch(url.href, { method: req.method, headers, body: ["GET", "HEAD"].includes(req.method) ? undefined : text, redirect: "manual" });
      const body = Buffer.from(await answer.arrayBuffer());
      if (api && server.loseReply && req.method === "POST" && answer.ok) { server.loseReply = false; return; }   // the browser waits until its time limit
      if (url.pathname === server.hold?.at) await server.hold.until;
      const back = Object.fromEntries([...answer.headers].filter(([k]) => !["content-length", "content-encoding", "transfer-encoding", "set-cookie"].includes(k)));
      if (answer.headers.getSetCookie().length) back["set-cookie"] = answer.headers.getSetCookie();
      res.writeHead(answer.status, back);
      res.end(body);
    } catch (e) {
      console.error("test server:", req.method, req.url, e);
      if (!res.headersSent) res.writeHead(500);
      res.end();
    }
  });
  await new Promise((ok) => front.listen(0, "127.0.0.1", ok));
  server.url = "http://localhost:" + front.address().port;
  server.close = async () => { front.closeAllConnections(); front.close(); await tool.close(); rmSync(site, { recursive: true, force: true }); };
  return server;
}
