#!/usr/bin/env node
// Optional browser E2E: run npm run setup, npm run demo and npm run dev on the emulator.
// DUTYBOARD_PLAYWRIGHT_MODULE can point at an already installed Playwright index.mjs.
//
// Deleting a duty or note from the side panel drops it from the page behind at once, without a
// reload. The delete's live event is the tab's own echo and is ignored, so this must not rely on it.
import assert from "node:assert/strict";
const { chromium } = await import(process.env.DUTYBOARD_PLAYWRIGHT_MODULE || "playwright");
const base = process.env.ALTENGINE_URL || "http://127.0.0.1:9191";
assert.match(base, /^http:\/\/(localhost|127\.0\.0\.1):/, "browser test is emulator-only");
const site = `http://127.0.0.1:${process.env.DUTYBOARD_PORT || 5173}`;
const email = process.env.DUTYBOARD_DEMO_EMAIL || "demo@dutyboard.test";
const password = process.env.DUTYBOARD_DEMO_PASSWORD || "dutyboard-demo-account";
const auth = await fetch(`${base}/v1/auth/dutyboard-auth/signin`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ identifier: email, password }) }).then(r => r.json());
assert.ok(auth.id_token, "seed demo account first");
async function api(path, body, token = auth.id_token) {
  const res = await fetch(`${base}/fn/dutyboard/board${path}`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: JSON.stringify(body) });
  assert.ok(res.ok, `${path}: ${res.status}`);
  return res.json();
}
const board = `delete-drawer-${Date.now()}`;
await api("/projects/create", { project_id: board, name: "Delete from the drawer" });

/**
 * A board past the working set, so each column is read on its own, with "Parent waiting" blocked
 * on "Child blocker": deleting the child moves the parent from Blocked to Queued.
 */
const paged = `delete-drawer-paged-${Date.now()}`;
await api("/projects/create", { project_id: paged, name: "Delete on a paged board" });
for (let i = 0; i < 205; i += 25) {
  await Promise.all(Array.from({ length: Math.min(25, 205 - i) }, (_, j) => api("/duty/enqueue", { project_id: paged, title: `Filler ${i + j}`, brief: "x" })));
}
const agent = (await api("/tokens/mint", { project_id: paged, name: "delete drawer agent", default_agent_id: "e2e-agent" })).token;

async function queued(title) {
  return (await api("/duty/enqueue", { project_id: board, title, brief: "Delete me from the panel." })).duty_id;
}
/** Waiting on a person: the lane the dashboard and both offices list by title. */
async function asking(title) {
  const id = await queued(title);
  await api("/duty/update", { duty_id: id, status: "needs_decision" });
  return id;
}
async function note(title) {
  return (await api("/note/create", { project_id: board, title, brief: "Delete me from the panel." })).duty_id;
}

/** Places the page shows `title` outside the panel. */
const listedBehind = title => [...document.querySelectorAll("body *")].filter(e => !e.closest("dialog") && [...e.childNodes].some(n => n.nodeType === 3 && n.textContent.includes(title))).length;

// Each page that reads duties in a panel, and how to put one on it.
const pages = [
  { name: "board", path: `/b/${board}`, make: queued },
  { name: "notes", path: `/b/${board}/notes`, make: note },
  { name: "office", path: `/b/${board}/office`, make: asking },
  { name: "dashboard", path: "/", make: asking, on: true },
  { name: "all offices", path: "/office", make: asking, on: true },
];

const browser = await chromium.launch({ headless: true });
try {
  for (const [width, theme] of [[1280, "light"], [390, "dark"]]) {
    const context = await browser.newContext({ viewport: { width, height: 900 }, reducedMotion: "reduce" });
    // Not on the blank page between loads, which has no storage.
    await context.addInitScript(theme => location.protocol.startsWith("http") && localStorage.setItem("dutyboard.theme", theme), theme);
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", err => errors.push(err.message));
    page.on("dialog", dialog => dialog.accept());
    await page.goto(`${site}/#/b/${board}`);
    await page.getByLabel("Email", { exact: true }).fill(email);
    await page.getByLabel("Password", { exact: true }).fill(password);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await page.getByRole("button", { name: "Add duty", exact: true }).waitFor();
    // A fresh load: a hash change alone would keep the page that read its list before the duty existed.
    const open = async path => {
      await page.goto("about:blank");
      await page.goto(`${site}/#${path}`);
    };

    for (const view of pages) {
      const title = `Delete on ${view.name} ${width}`;
      const id = await view.make(title);
      const query = `duty=${id}${view.on ? `&on=${board}` : ""}`;
      await open(`${view.path}?${query}`);
      const drawer = page.getByRole("dialog", { name: "Duty", exact: true });
      await drawer.getByRole("heading", { name: title }).waitFor();
      await page.waitForFunction(listedBehind, title, { timeout: 10000 }).catch(async () => {
        await page.screenshot({ path: `/tmp/delete-drawer-missing.png`, fullPage: true });
        throw new Error(`${view.name} at ${width}px never listed "${title}" (screenshot: /tmp/delete-drawer-missing.png)`);
      });
      // A marker that only survives if the page is not reloaded.
      await page.evaluate(() => (window.__notReloaded = true));
      const deleted = page.waitForResponse(r => r.url().endsWith("/duty/delete"));
      await drawer.getByRole("button", { name: "Edit", exact: true }).click();
      await drawer.getByRole("button", { name: "Delete", exact: true }).click();
      assert.equal((await deleted).status(), 200, `${view.name}: delete`);
      await drawer.waitFor({ state: "hidden" });
      // Well inside the pages' own once-a-minute refresh, so only the delete can have done it.
      await page.waitForFunction(`!(${listedBehind})(${JSON.stringify(title)})`, null, { timeout: 5000 }).catch(() => {
        throw new Error(`${view.name} at ${width}px still lists "${title}" after deleting it`);
      });
      assert.equal(await page.evaluate(() => window.__notReloaded), true, `${view.name}: no reload`);
      assert.ok(!new URL(page.url()).hash.includes("duty="), `${view.name}: panel closed in the address`);
    }

    if (width === 1280) {
      const drawer = page.getByRole("dialog", { name: "Duty", exact: true });
      const column = key => page.locator(`section.column[aria-labelledby="col-${key}"]`);

      // A search showing: its results are the list behind the panel, and the columns are hidden. The
      // emulator has no search index, so the board says it has one and the search answers a real duty.
      const found = `Delete from search ${width}`;
      const foundId = await queued(found);
      await api("/duty/update", { duty_id: foundId, status: "done" });
      await page.route("**/board/open", async route => {
        const res = await route.fetch();
        await route.fulfill({ response: res, json: { ...(await res.json()), search: true } });
      });
      await page.route("**/duty/search", route => route.fulfill({ json: { hits: [{ duty_id: foundId, title: found, status: "done", finished_at: Date.now() }] } }));
      await open(`/b/${board}`);
      await page.locator("#b-search").fill(found);
      await page.locator("#b-search").press("Enter");
      const hit = page.locator("ul.hits li").filter({ hasText: found });
      await hit.locator("a").first().click();
      await drawer.getByRole("heading", { name: found }).waitFor();
      await page.evaluate(() => (window.__notReloaded = true));
      await drawer.getByRole("button", { name: "Edit", exact: true }).click();
      await drawer.getByRole("button", { name: "Delete", exact: true }).click();
      await drawer.waitFor({ state: "hidden" });
      await hit.waitFor({ state: "detached", timeout: 5000 });
      assert.match(await page.locator("#hits-h").innerText(), /^0 finished duties/, "search: none left");
      assert.equal(await page.evaluate(() => window.__notReloaded), true, "search: no reload");
      await page.unroute("**/board/open");
      await page.unroute("**/duty/search");

      // A paged board: the duty the delete lets go of leaves Blocked as well as arriving in Queued.
      const parent = await api("/duty/enqueue", { project_id: paged, title: "Parent waiting", brief: "x" }).then(r => r.duty_id);
      await api("/duty/claim", { duty_id: parent, agent_id: "e2e-agent" }, agent);
      const child = await api("/duty/enqueue", { project_id: paged, title: "Child blocker", brief: "x", priority: "immediate_blocker" }, agent).then(r => r.duty_id);
      assert.equal((await api("/duty/get", { duty_id: parent })).duty.status, "blocked", "paged: parent waits on the child");
      await open(`/b/${paged}?duty=${child}`);
      await drawer.getByRole("heading", { name: "Child blocker" }).waitFor();
      await column("blocked").getByText("Parent waiting").waitFor();
      await drawer.getByRole("button", { name: "Edit", exact: true }).click();
      await drawer.getByRole("button", { name: "Delete", exact: true }).click();
      await drawer.waitFor({ state: "hidden" });
      await column("queued").getByText("Parent waiting").waitFor({ timeout: 5000 });
      await column("blocked").getByText("Parent waiting").waitFor({ state: "detached", timeout: 5000 });
      assert.equal(await page.locator("section.column").getByText("Parent waiting").count(), 1, "paged: parent listed once");
      assert.equal(await page.locator("section.column").getByText("Child blocker").count(), 0, "paged: child gone");
    }

    // Closing the panel without deleting leaves the duty where it was and reads nothing again.
    const kept = `Kept on board ${width}`;
    const keptId = await queued(kept);
    await open(`/b/${board}?duty=${keptId}`);
    const drawer = page.getByRole("dialog", { name: "Duty", exact: true });
    await drawer.getByRole("heading", { name: kept }).waitFor();
    const reads = [];
    const count = req => req.url().includes("/v1/datastore/") && reads.push(req.url());
    page.on("request", count);
    await page.keyboard.press("Escape");
    await drawer.waitFor({ state: "hidden" });
    await page.waitForTimeout(800);
    page.off("request", count);
    assert.deepEqual(reads, [], "closing without deleting reads nothing again");
    await page.locator("article.duty").filter({ hasText: kept }).waitFor();

    // On its own page, deleting lands on the board without it.
    await open(`/b/${board}/d/${keptId}`);
    await page.getByRole("heading", { name: kept }).waitFor();
    await page.getByRole("button", { name: "Edit", exact: true }).click();
    await page.getByRole("button", { name: "Delete", exact: true }).click();
    await page.waitForURL(url => url.hash === `#/b/${board}`);
    await page.getByRole("button", { name: "Add duty", exact: true }).waitFor();
    await page.waitForLoadState("networkidle");
    assert.equal(await page.locator("article.duty").filter({ hasText: kept }).count(), 0, "full page delete lands on a board without it");

    await page.screenshot({ path: `/tmp/delete-drawer-${width}-${theme}.png`, fullPage: true });
    assert.deepEqual(errors, [], "no page errors");
    await context.close();
  }
} finally {
  await browser.close();
}
console.log("delete drawer browser checks passed");
