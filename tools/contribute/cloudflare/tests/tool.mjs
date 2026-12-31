// The contribution tool on this computer, for tests only: our Worker, database and
// settings in Cloudflare's own engine (npm ci in this folder installs it), and a
// mail service that keeps the emails instead of sending them.

import http from "node:http";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createTestHarness } from "wrangler";

const HERE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const FROM = "tool@example.org", MAIL_KEY = "test-mail-key";

export async function startTool({ site = path.join(HERE, "tests/empty-site") } = {}) {
  const mail = { sent: [], refuse: null, asked: 0 };
  const post = http.createServer(async (req, res) => {
    let text = "";
    for await (const d of req) text += d;
    const say = (status, body) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
    if (req.url === "/account") { mail.asked++; return mail.refuse ? say(...mail.refuse) : say(200, { email: FROM }); }
    if (req.headers["api-key"] !== MAIL_KEY) return say(401, { code: "unauthorized", message: "Key not found" });
    if (mail.refuse) return say(...mail.refuse);
    const m = JSON.parse(text);
    mail.sent.push({ to: m.to[0].email, from: m.sender.email, subject: m.subject, text: m.textContent, html: m.htmlContent, code: m.textContent.match(/\b[0-9]{6}\b/)[0] });
    say(201, { messageId: "<test>" });
  });
  await new Promise((ok) => post.listen(0, "127.0.0.1", ok));

  const config = JSON.parse(readFileSync(path.join(HERE, "wrangler.jsonc"), "utf8").replace(/^\s*\/\/.*$/gm, ""));
  delete config.$schema;
  config.main = path.join(HERE, config.main);
  config.assets.directory = site;
  config.d1_databases[0].migrations_dir = path.join(HERE, "migrations");
  Object.assign(config.vars, { MAIL_URL: "http://127.0.0.1:" + post.address().port, BREVO_API_KEY: MAIL_KEY, MAIL_FROM: FROM });
  const harness = createTestHarness({ workers: [{ config }] });
  const { url } = await harness.listen();
  const worker = harness.getWorker();
  await worker.applyD1Migrations("DB");
  const { DB } = await worker.getEnv();

  return {
    mail, db: DB, url: url.href.replace(/\/$/, ""), logs: () => harness.getLogs(),
    fetch: (address, init) => harness.fetch(address, init),
    // For the tests' own questions and changes, as a maintainer in Cloudflare's console.
    sql: async (sql, ...args) => (await DB.prepare(sql).bind(...args).all()).results,
    one: async (sql, ...args) => { const r = await DB.prepare(sql).bind(...args).first(); return r && Object.values(r)[0]; },
    close: async () => { await harness.close(); post.closeAllConnections(); post.close(); }
  };
}
