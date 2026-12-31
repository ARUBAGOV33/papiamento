// Drives a Chromium browser through its own debugging protocol, so the browser
// test needs no packages. CHROME is the program to run; GitHub's Ubuntu images
// have google-chrome.

import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const wait = (ms) => new Promise((ok) => setTimeout(ok, ms));

export async function launch() {
  const profile = mkdtempSync(path.join(tmpdir(), "contribute-browser-"));
  const program = spawn(process.env.CHROME || "google-chrome", ["--headless=new", "--remote-debugging-port=0", "--user-data-dir=" + profile,
    "--no-first-run", "--no-default-browser-check", "--disable-gpu", "--disable-dev-shm-usage", ...(process.env.CI ? ["--no-sandbox"] : []), "about:blank"],
    { stdio: ["ignore", "ignore", "pipe"] });
  const address = await new Promise((ok, bad) => {
    let text = "";
    program.on("error", bad);
    program.on("exit", () => bad(new Error("the browser stopped: " + text.slice(-400))));
    program.stderr.on("data", (d) => { text += d; const m = text.match(/DevTools listening on (ws:\S+)/); if (m) ok(m[1]); });
  });
  const ws = new WebSocket(address);
  await new Promise((ok, bad) => { ws.onopen = ok; ws.onerror = bad; });
  let last = 0;
  const open = new Map(), pages = new Map();
  ws.onmessage = (m) => {
    const d = JSON.parse(m.data);
    if (d.id) { const p = open.get(d.id); open.delete(d.id); d.error ? p.bad(new Error(d.error.message)) : p.ok(d.result); }
    else if (pages.has(d.sessionId)) pages.get(d.sessionId)(d);
  };
  const send = (method, params = {}, sessionId) => new Promise((ok, bad) => {
    open.set(++last, { ok, bad });
    ws.send(JSON.stringify({ id: last, method, params, sessionId }));
  });

  // One person: a page with its own storage. size: "phone" or "laptop". With beside,
  // it is another tab in that person's browser.
  async function person(who, url, size = "phone", beside = null) {
    const browserContextId = beside ? beside.browserContextId : (await send("Target.createBrowserContext")).browserContextId;
    const { targetId } = await send("Target.createTarget", { url: "about:blank", browserContextId });
    const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true });
    const cdp = (method, params) => send(method, params, sessionId);
    const errors = [];
    pages.set(sessionId, (d) => {
      if (d.method === "Runtime.exceptionThrown") errors.push(d.params.exceptionDetails.exception?.description || d.params.exceptionDetails.text);
    });
    await Promise.all([cdp("Runtime.enable"), cdp("Page.enable"), cdp("Network.enable")]);
    const phone = size === "phone";
    await cdp("Emulation.setDeviceMetricsOverride", { width: phone ? 390 : 1280, height: phone ? 844 : 900, deviceScaleFactor: 1, mobile: phone });
    await cdp("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] });

    const p = {
      who, errors, browserContextId,
      async js(code) {
        const r = await cdp("Runtime.evaluate", { expression: code, awaitPromise: true, returnByValue: true });
        if (r.exceptionDetails) throw new Error(who + ": " + (r.exceptionDetails.exception?.description || r.exceptionDetails.text) + "\n  in " + code);
        return r.result.value;
      },
      // Wait until the code gives something true, and return it.
      async until(code, what, ms = 8000) {
        const end = Date.now() + ms;
        for (;;) {
          const v = await p.js(code).catch((e) => { if (Date.now() > end) throw e; return null; });
          if (v) return v;
          if (Date.now() > end) throw new Error(`${who}: waited for ${what || code}\n--- on the screen:\n${await p.text()}`);
          await wait(40);
        }
      },
      text: () => p.js("document.body.innerText"),
      sees: (text, ms) => p.until(`document.body.innerText.toLowerCase().includes(${JSON.stringify(text.toLowerCase())})`, `the text “${text}”`, ms),
      // A real mouse click on what the person sees; it fails when something covers it.
      async click(text, inside = "body") {
        const find = `(() => {
          const all = [...document.querySelectorAll(${JSON.stringify(inside)} + " :is(button, a, label, [role=tab])")];
          const same = (e) => e.innerText.trim().toLowerCase() === ${JSON.stringify(text.toLowerCase())} || (e.getAttribute("aria-label") || "").toLowerCase() === ${JSON.stringify(text.toLowerCase())};
          const has = (e) => e.innerText.toLowerCase().includes(${JSON.stringify(text.toLowerCase())});
          const ready = all.filter((e) => e.getClientRects().length && !e.disabled && !e.closest("[inert]"));
          const e = ready.find(same) || ready.find(has);
          if (!e) return null;
          e.scrollIntoView({ block: "center" });
          const r = e.getBoundingClientRect(), x = r.x + r.width / 2, y = r.y + r.height / 2;
          const top = document.elementFromPoint(x, y);
          return top && (e.contains(top) || top.contains(e)) ? { x, y } : null;
        })()`;
        const { x, y } = await p.until(find, `a button “${text}” to click`);
        for (const type of ["mousePressed", "mouseReleased"]) await cdp("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: 1 });
      },
      // Replace what is in a field, the way a keyboard does.
      async type(field, text) {
        await p.until(`(() => { const e = document.querySelector(${JSON.stringify(field)}); if (!e || e.disabled) return false; e.focus(); if (e.select) e.select(); return document.activeElement === e; })()`, `the field ${field}`);
        await cdp("Input.insertText", { text });
      },
      async key(key) {
        for (const type of ["keyDown", "keyUp"]) await cdp("Input.dispatchKeyEvent", { type, key, code: key, windowsVirtualKeyCode: { Escape: 27, Tab: 9, Enter: 13 }[key] });
      },
      offline: (offline) => cdp("Network.emulateNetworkConditions", { offline, latency: 0, downloadThroughput: -1, uploadThroughput: -1 }),
      reload: () => cdp("Page.reload"),
      async screenshot() { return Buffer.from((await cdp("Page.captureScreenshot", { format: "png" })).data, "base64"); }
    };
    await cdp("Page.navigate", { url });
    return p;
  }

  return { person, async close() { ws.close(); program.removeAllListeners("exit"); program.kill(); await wait(200); rmSync(profile, { recursive: true, force: true, maxRetries: 5 }); } };
}
