#!/usr/bin/env node
// Optional browser E2E: a board page hears another writer's duty through its live socket, with no
// reload. Run npm run setup, npm run demo and npm run dev on the emulator first.
// DUTYBOARD_PLAYWRIGHT_MODULE can point at an already installed Playwright index.mjs.
//
// It also pins how the socket carries its token: in the URL only when the server names no
// `ws_endpoint` (an emulator before 0.2.32), and otherwise never.
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join } from "node:path";
const { chromium } = await import(process.env.DUTYBOARD_PLAYWRIGHT_MODULE || "playwright");
const base = process.env.ALTENGINE_URL || "http://127.0.0.1:9191";
assert.match(base, /^http:\/\/(localhost|127\.0\.0\.1):/, "browser test is emulator-only");
const site = `http://localhost:${process.env.DUTYBOARD_PORT || 5173}`;
const email = process.env.DUTYBOARD_DEMO_EMAIL || "demo@dutyboard.test";
const password = process.env.DUTYBOARD_DEMO_PASSWORD || "dutyboard-demo-account";
const auth = await fetch(`${base}/v1/auth/dutyboard-auth/signin`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ identifier: email, password }) }).then((r) => r.json());
assert.ok(auth.id_token, "seed demo account first");
async function api(path, body) {
  const res = await fetch(`${base}/fn/dutyboard/board${path}`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${auth.id_token}` }, body: JSON.stringify(body) });
  assert.ok(res.ok, `${path}: ${res.status}`);
  return res.json();
}

const board = `live-browser-${Date.now()}`;
await api("/projects/create", { project_id: board, name: "Live browser checks" });
const advertised = !!(await api("/live/token", { project_id: board })).ws_endpoint;
const browser = await chromium.launch({ headless: true });
try {
  for (const width of [1280, 390]) {
    const context = await browser.newContext({ viewport: { width, height: 900 }, reducedMotion: "reduce" });
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", (err) => errors.push(err.message));
    const sockets = [];
    page.on("websocket", (ws) => sockets.push(ws.url()));
    await page.goto(`${site}/#/b/${board}`);
    await page.getByLabel("Email", { exact: true }).fill(email);
    await page.getByLabel("Password", { exact: true }).fill(password);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await page.getByRole("status", { name: "Live updates connected", exact: true }).waitFor({ timeout: 15000 });

    const boardSockets = sockets.filter((u) => new URL(u).pathname === "/v1/channel/dutyboard-live/subscribe");
    assert.ok(boardSockets.length >= 1, `no board socket among ${JSON.stringify(sockets)}`);
    for (const u of boardSockets) assert.equal(new URL(u).searchParams.has("token"), !advertised, `token in the URL: ${u}`);

    // Another writer — the API with no origin of this tab's — files a duty. A page that does not
    // reload must show it from the live event alone.
    await page.evaluate(() => (window.__sameDocument = true));
    const title = `Filed elsewhere ${width}`;
    await api("/duty/enqueue", { project_id: board, title, brief: "Seen through the socket." });
    await page.locator("article.duty").filter({ hasText: title }).waitFor({ timeout: 10000 });
    assert.equal(await page.evaluate(() => window.__sameDocument), true, "the page reloaded instead of hearing the event");
    await page.screenshot({ path: join(tmpdir(), `live-${width}.png`) });
    assert.deepEqual(errors, []);
    await context.close();
  }
  console.log(`  ✓ the board hears another writer's duty live, token ${advertised ? "in the subprotocol" : "in the URL of an emulator that names no endpoint"}`);
} finally {
  await browser.close();
  await api("/projects/delete", { project_id: board, confirm: board });
}
