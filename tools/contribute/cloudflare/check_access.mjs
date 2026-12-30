// Prove from outside that a visitor who is not signed in can read and save nothing
// in the contribution tool, and that other websites cannot use it on somebody's behalf.
//
//   CONTRIBUTE_URL=https://... node tools/contribute/cloudflare/check_access.mjs
//
// It takes the addresses from src/worker.mjs, so a new one is checked too. The
// workflow "Contribution security check" runs it weekly. It needs no key. Exit code
// 1 if anything is open, 2 if something did not answer: then the run proved nothing.

import { readFileSync } from "node:fs";

const url = (process.env.CONTRIBUTE_URL || "").replace(/\/+$/, "");
if (!url) {
  console.log("CONTRIBUTE_URL is not set; nothing to check.");
  process.exit(process.env.CI ? 1 : 0);
}
const origin = new URL(url).origin;
const failures = [], unanswered = [];
let checks = 0;

async function expect(label, method, path, good, headers = {}) {
  checks++;
  let res, text;
  try {
    res = await fetch(url + path, { method, redirect: "manual", signal: AbortSignal.timeout(30000), body: method === "GET" ? undefined : "{}",
      headers: { ...(method === "GET" ? {} : { origin, "content-type": "application/json" }), ...headers } });
    text = await res.text();
  } catch (err) { unanswered.push(`${label}: ${err.cause?.code || err.message}`); return; }
  // A server error, or a used-up limit, says nothing about access.
  if (res.status >= 500 || res.status === 429) { unanswered.push(`${label}: HTTP ${res.status}`); return; }
  let body = null;
  try { body = JSON.parse(text); } catch { /* not JSON */ }
  if (good(res, body)) console.log(`PASS  ${label} (${res.status})`);
  else failures.push(`${label}: HTTP ${res.status}, ${text.slice(0, 120)}`);
}

// First make sure this is the tool: another site would refuse everything and look like a pass.
const first = await fetch(url + "/api/health", { signal: AbortSignal.timeout(30000) }).then(async (r) => ({ status: r.status, body: await r.json().catch(() => null) }), (err) => ({ status: err.cause?.code || err.message }));
if (first.body?.database !== true) {
  const down = typeof first.status !== "number" || first.status >= 500 || first.status === 429;
  console.log(`FAIL  the tool does not answer at CONTRIBUTE_URL (${first.status}).${down ? " It may be down for a moment." : " Check the address."}`);
  process.exit(down ? 2 : 1);
}
console.log("ok    reached the tool");

const routes = [...readFileSync(new URL("src/worker.mjs", import.meta.url), "utf8").matchAll(/"(\w+) (\/api\/\w+)": \[(\w+)/g)].map((m) => m.slice(1));
const signedOut = (res, body) => res.status === 401 && body?.error === "signed_out" && Object.keys(body).length === 1;
for (const [method, path, who] of routes) {
  if (who === "ANYONE") continue;
  await expect(`${method} ${path} without signing in`, method, path, signedOut);
  await expect(`${method} ${path} with a made-up sign-in`, method, path, signedOut, { cookie: "__Host-contribute=" + "0".repeat(64) });
  if (method !== "GET") await expect(`${method} ${path} from another website`, method, path, (res, body) => res.status === 403 && body?.error === "other_site", { origin: "https://example.com" });
}
for (const path of ["/api/answers", "/api/profiles", "/api/logins", "/api/sessions", "/api/", "/src/worker.mjs", "/wrangler.jsonc", "/migrations/0001_contribute.sql", "/.dev.vars", "/_headers"])
  await expect(`nothing at ${path}`, "GET", path, (res) => res.status === 404);
await expect("the pages allow only their own scripts, and no frames", "GET", "/", (res) =>
  res.status === 200 && /script-src 'self'/.test(res.headers.get("content-security-policy") || "") && /frame-ancestors 'none'/.test(res.headers.get("content-security-policy") || "")
  && res.headers.get("x-content-type-options") === "nosniff");

if (unanswered.length) console.log("\nNO ANSWER\n" + unanswered.map((f) => "  " + f).join("\n"));
if (failures.length) {
  console.log("\nFAIL\n" + failures.map((f) => "  " + f).join("\n"));
  console.log(`\n${failures.length} of ${checks} checks failed: the tool is open where it must not be.`);
  process.exit(1);
}
if (unanswered.length) {
  console.log(`\n${unanswered.length} of ${checks} checks got no answer, so this run proves nothing about them. This is not a sign of a leak. Run it again in a few minutes.`);
  process.exit(2);
}
console.log(`\nAll ${checks} checks passed: without signing in, nothing can be read or saved.`);
