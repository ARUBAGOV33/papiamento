// Is the contribution tool working? The site loads, the server and the database
// answer, and sign-in codes can be sent.
//
//   CONTRIBUTE_URL=https://... node tools/contribute/cloudflare/check_up.mjs [--database]
//
// The workflow "Contribution database check" runs it three times a week. It needs
// no key. With --database it looks at the database only: the weekly sync can do its
// work without email. Exit code 1 if something does not work.

const url = (process.env.CONTRIBUTE_URL || "").replace(/\/+$/, "");
if (!url) {
  console.log("CONTRIBUTE_URL is not set; nothing to check.");
  process.exit(process.env.CI ? 1 : 0);
}
const TRIES = 5;
const WAIT_SECONDS = Number(process.env.CHECK_WAIT_SECONDS ?? 30);

function stop(message) {
  console.log("\nFAIL  " + message);
  if (process.env.GITHUB_ACTIONS) console.log("::error::" + message);
  process.exit(1);
}

async function ask(path) {
  try {
    const res = await fetch(url + path, { signal: AbortSignal.timeout(30000), redirect: "manual" });
    const text = await res.text();
    let body = null;
    try { body = JSON.parse(text); } catch { /* not JSON */ }
    return { status: res.status, body };
  } catch (err) { return { status: err.cause?.code || err.message }; }
}

async function until(label, path, good) {
  let last;
  for (let attempt = 1; attempt <= TRIES; attempt++) {
    last = await ask(path);
    if (good(last)) { console.log(`ok    ${label}`); return last; }
    console.log(`wait  ${label}: not yet (${last.status}), try ${attempt} of ${TRIES}`);
    if (attempt < TRIES) await new Promise((done) => setTimeout(done, WAIT_SECONDS * 1000));
  }
  if (last.status === 429) stop(`${label}: Cloudflare's free limit for today is used up (HTTP 429). It starts again at midnight UTC. If this happens more often, the $5 plan has far more room.`);
  if (last.body?.error === "database") stop(`${label}: the server works, but its database gives an error. The free limit for today may be used up, which ends at midnight UTC: see the D1 page in the Cloudflare dashboard.`);
  stop(`${label}: no good answer after ${TRIES} tries (${last.status}). Nobody can use the tool while this lasts.`);
}

if (!process.argv.includes("--database")) await until("the website loads", "/config.js", (r) => r.status === 200);
const health = await until("the server and the database answer", "/api/health", (r) => r.status === 200 && r.body?.database === true);
if (!process.argv.includes("--database")) {
  if (!health.body.mail) stop("The mail service refuses us, so nobody gets a sign-in code. People who are signed in can go on. In Brevo, check that the API key is active and that unknown IP addresses are not blocked (cloudflare/README.md, \"If nobody gets a code\").");
  console.log("ok    sign-in codes can be sent");
}
console.log("\nThe contribution tool works.");
