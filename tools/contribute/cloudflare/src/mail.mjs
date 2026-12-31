// The sign-in email, sent by Brevo (https://developers.brevo.com/reference/sendtransacemail).
// English only until a teacher has checked a Papiamento version (ui-strings.tsv).

import { Refusal } from "./refusal.mjs";

const SUBJECT = "Your sign-in code for Papiamento contributions";

const text = (code) => `Your sign-in code for the Papiamento contribution tool: ${code}

Type it in the tool. It works for one hour.

If you did not ask for this code, you can ignore this email. Nobody can sign in without it.

Papiamento contributions, open data for Aruban Papiamento: github.com/ARUBAGOV33/papiamento
`;

const html = (code) => `<div style="font-family: system-ui, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif; max-width: 480px; margin: 0 auto; color: #0f1b2d;">
  <p style="font-size: 16px; margin: 0 0 12px;">Your sign-in code for the Papiamento contribution tool:</p>
  <p style="font-size: 32px; font-weight: 700; letter-spacing: 8px; margin: 0 0 16px; color: #0b3c78;">${code}</p>
  <p style="font-size: 16px; margin: 0 0 12px;">Type it in the tool. It works for one hour.</p>
  <p style="font-size: 14px; margin: 0 0 24px; color: #5d6a7d;">If you did not ask for this code, you can ignore this email. Nobody can sign in without it.</p>
  <p style="font-size: 13px; margin: 0; color: #5d6a7d;">Papiamento contributions · open data for Aruban Papiamento · github.com/ARUBAGOV33/papiamento</p>
</div>`;

const headers = (env) => ({ "api-key": env.BREVO_API_KEY, "content-type": "application/json", accept: "application/json" });

// Nothing when it was sent, or the Refusal that says why not.
export async function sendCode(env, email, code) {
  let status = 0, reason = "no answer";
  try {
    const res = await fetch(env.MAIL_URL + "/smtp/email", {
      method: "POST",
      headers: headers(env),
      body: JSON.stringify({ sender: { name: "Papiamento contributions", email: env.MAIL_FROM }, to: [{ email }],
                             subject: SUBJECT, textContent: text(code), htmlContent: html(code) }),
      signal: AbortSignal.timeout(10000)
    });
    if (res.ok) return null;
    status = res.status;
    reason = await res.json().then((b) => `${b.code}: ${b.message}`, () => "no reason");
  } catch (e) { reason = e.name; }
  if (status === 400 && /\bto\b/i.test(reason) && !/sender/i.test(reason)) return new Refusal(400, "bad_address");
  console.error("the mail service refused a code:", status, reason.split(email).join("(address)").slice(0, 200));
  return new Refusal(503, "mail");
}

// Would the mail service accept our key, from here? Null when it would. A key that
// may only send gets 403 on this question, which is fine too.
export async function mailProblem(env) {
  if (!env.BREVO_API_KEY || !env.MAIL_FROM) return "not set up";
  try {
    const res = await fetch(env.MAIL_URL + "/account", { headers: headers(env), signal: AbortSignal.timeout(10000) });
    await res.body?.cancel();
    return res.ok || res.status === 403 ? null : "HTTP " + res.status;
  } catch (e) { return e.name; }
}

// A short mark that changes with the key and says nothing about it.
export async function mailKeyMark(env) {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`mark:${env.BREVO_API_KEY}:${env.MAIL_FROM}`));
  return [...new Uint8Array(hash).slice(0, 6)].map((x) => x.toString(16).padStart(2, "0")).join("");
}
