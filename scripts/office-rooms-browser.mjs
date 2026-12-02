#!/usr/bin/env node
// Emulator browser test. Run npm run setup, npm run demo, and npm run dev first.
// DUTYBOARD_PLAYWRIGHT_MODULE can point at an installed Playwright index.mjs.
import assert from "node:assert/strict";

const { chromium } = await import(process.env.DUTYBOARD_PLAYWRIGHT_MODULE || "playwright");
const base = process.env.ALTENGINE_URL || "http://127.0.0.1:9191";
assert.match(base, /^http:\/\/(localhost|127\.0\.0\.1):\d+\/?$/, "browser test is emulator-only");
const site = `http://localhost:${process.env.DUTYBOARD_PORT || 5173}`;
const email = process.env.DUTYBOARD_DEMO_EMAIL || "demo@dutyboard.test";
const password = process.env.DUTYBOARD_DEMO_PASSWORD || "dutyboard-demo-account";
const request = (url, body, token) => fetch(url, {
  method: "POST",
  headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
  body: JSON.stringify(body),
  signal: AbortSignal.timeout(10000),
});
const auth = await request(new URL("/v1/auth/dutyboard-auth/signin", base), { identifier: email, password }).then((r) => r.json());
assert.ok(auth.id_token, "seed the demo account first");
async function api(path, body, token = auth.id_token) {
  const res = await request(new URL(`/fn/dutyboard/board${path}`, base), body, token);
  assert.ok(res.ok, `${path}: ${res.status}`);
  return res.json();
}

const board = `office-rooms-${Date.now()}`;
const other = `${board}-other`;
const boardName = "Office rooms fixtures";
const otherName = "Other office fixtures";
await api("/projects/create", { project_id: board, name: boardName, profile: { workspace: "files" } });
await api("/projects/create", { project_id: other, name: otherName });
const enqueue = (title, project_id = board) => api("/duty/enqueue", { project_id, title, brief: "Exercise the Office rooms." }).then((r) => r.duty_id);
const cancelTitle = "Cancel this work";
const cancellable = await enqueue(cancelTitle);
const agent = (await api("/tokens/mint", { project_id: board, name: "Office fixture agent", default_agent_id: "office-agent" })).token;
for (let i = 1; i <= 5; i++) {
  const duty_id = await enqueue(`Waiting job ${i}`);
  await api("/duty/claim", { duty_id, agent_id: "office-agent" }, agent);
  await api("/duty/enqueue", { project_id: board, title: `Blocking job ${i}`, brief: "Interrupt the waiting job.", priority: "immediate_blocker" }, agent);
}
const archived = await enqueue("Finished job 0");
await api("/duty/complete", { duty_id: archived, outcome_summary: "**Fixture outcome** with [details](https://example.test)." });
for (let i = 1; i < 67; i += 6) {
  await Promise.all(Array.from({ length: 6 }, async (_, offset) => {
    const duty_id = await enqueue(`Finished job ${i + offset}`);
    await api("/duty/complete", { duty_id, outcome_summary: "**Fixture outcome** with [details](https://example.test)." });
  }));
}
const editedTitle = "Edited finished job 0";
await api("/duty/update", { duty_id: archived, title: editedTitle });
const failedId = await enqueue("Failed on the other board", other);
await api("/duty/cancel", { duty_id: failedId, reason: "**Fixture failure**" });
const started = await api("/connect/start", { name: "Office fixture machine", os: "linux", arch: "amd64", cli_version: "2.40.0" }, null);
await api("/connect/approve", { user_code: started.user_code });
const machine = await api("/connect/poll", { device_code: started.device_code }, null);
await api("/machine/link", { project_id: board }, machine.machine_key);

const queryPath = /\/col\/duties\/query$/;
function dutyQuery(req, status) {
  return queryPath.test(req.url()) && req.method() === "POST" && req.postDataJSON()?.where?.some((filter) => filter.field === "status" && filter.value === status);
}
const afterPaint = (page) => page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));

async function failDoneRefresh(page, message) {
  await page.route(queryPath, async (route) => {
    if (!dutyQuery(route.request(), "done") || route.request().postDataJSON().cursor) return route.continue();
    await route.fulfill({ status: 503, headers: { "access-control-allow-origin": site }, json: { error: { message } } });
  });
}

async function checkOverlappingRefresh(page, failed, staleError) {
  const staleTitle = "Failure only in the older refresh";
  const currentTitle = "Failure from the latest refresh";
  const staleDuty = await enqueue(staleTitle);
  const currentDuty = await enqueue(currentTitle);
  const otherCurrentDuty = await enqueue("Another failure from the latest refresh");
  const stale = failed.getByRole("link", { name: staleTitle, exact: true });
  const current = failed.getByRole("link", { name: currentTitle, exact: true });
  const boardPlate = page.locator(".plate").filter({ hasText: boardName }).locator(".plate__note");
  const held = Promise.withResolvers();
  const release = Promise.withResolvers();
  const served = page.waitForResponse((response) => response.headers()["x-office-test"] === "older-failed-read");
  let captured = false;
  await page.route(queryPath, async (route) => {
    if (captured || !dutyQuery(route.request(), "failed") || route.request().postDataJSON().where.length !== 1) return route.continue();
    const response = await route.fetch();
    const result = await response.json();
    if (captured || !result.documents.some((row) => row.key === staleDuty)) return route.fulfill({ response });
    captured = true;
    held.resolve();
    await release.promise;
    const headers = { ...response.headers(), "x-office-test": "older-failed-read" };
    delete headers["content-length"];
    const failure = { status: 503, json: { error: { message: "Obsolete failure response" } } };
    await route.fulfill({ response, headers, ...(staleError ? failure : {}) });
  });
  try {
    await api("/duty/cancel", { duty_id: staleDuty, reason: "The older response captured this row." });
    await Promise.race([held.promise, served]);
    await api("/duty/reopen", { duty_id: staleDuty, note: "The older response must not restore this failure." });
    await api("/duty/cancel", { duty_id: currentDuty, reason: "The latest response captured this row." });
    await api("/duty/cancel", { duty_id: otherCurrentDuty, reason: "The latest response has two failures." });
    await current.waitFor();
    await boardPlate.filter({ hasText: "2 failed" }).waitFor();
  } finally {
    release.resolve();
  }
  await (await served).finished();
  await page.unroute(queryPath);
  await afterPaint(page);
  assert.equal(await stale.count(), 0, "an older refresh cannot restore the reopened duty");
  assert.equal(await current.count(), 1, "an older refresh cannot remove the current failure");
  assert.match(await boardPlate.innerText(), /2 failed/);
  assert.equal(await page.getByRole("alert").filter({ hasText: "Obsolete failure response" }).count(), 0, "an older error cannot replace the current state");
  await api("/duty/reopen", { duty_id: currentDuty, note: "Clear the current failure fixture." });
  await api("/duty/reopen", { duty_id: otherCurrentDuty, note: "Clear the other current failure fixture." });
  await boardPlate.filter({ hasText: /\bfailed\b/ }).waitFor({ state: "detached" });
}

const browser = await chromium.launch({ headless: true });
try {
  for (const [width, theme] of [[1280, "light"], [390, "dark"]]) {
    const context = await browser.newContext({ viewport: { width, height: 900 }, reducedMotion: "reduce" });
    await context.addInitScript((theme) => location.protocol.startsWith("http") && localStorage.setItem("dutyboard.theme", theme), theme);
    const page = await context.newPage();
    page.setDefaultTimeout(10000);
    const errors = [];
    const projectBatches = [];
    page.on("pageerror", (err) => errors.push(err.message));
    page.on("dialog", (dialog) => dialog.accept());
    page.on("request", (request) => {
      if (request.method() === "POST" && request.url().endsWith("/col/projects/documents/get")) {
        projectBatches.push(request.postDataJSON().keys.toSorted());
      }
    });
    const room = (name) => page.getByRole("region", { name });
    const waiting = room(/^Waiting room/);
    const out = room(/^Out tray/);
    const failed = room(/^Failed/);
    const plate = page.locator(".plate__note");
    const drawer = page.getByRole("dialog", { name: "Duty", exact: true });
    async function enter(locator) {
      await locator.focus();
      await page.keyboard.press("Enter");
    }
    const waitForCount = (section, n) => page.waitForFunction(({ name, n }) => {
      const heading = [...document.querySelectorAll(".room h2")].find((h) => h.textContent.trim().startsWith(name));
      return heading?.closest("section").querySelectorAll("li").length === n;
    }, { name: section, n });

    const path = `/b/${board}/office`;
    await page.goto(`${site}/#${path}`);
    await page.getByLabel("Email", { exact: true }).fill(email);
    await page.getByLabel("Password", { exact: true }).fill(password);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await out.waitFor();
    if (width === 1280) {
      await failDoneRefresh(page, "Initial Out tray read unavailable");
      await page.reload();
      await page.getByRole("alert").filter({ hasText: "Initial Out tray read unavailable" }).waitFor();
      await room(/^Across the floor/).waitFor();
      assert.equal(await out.getByText("Nothing finished yet.").count(), 0, "an unavailable first read is not an empty tray");
      await page.unroute(queryPath);
      await page.getByRole("status").filter({ hasText: /^Live$/ }).waitFor();
      await enqueue("Trigger the first successful tray read");
    }
    await out.waitFor();
    assert.equal(await page.locator("html").getAttribute("data-theme"), theme);
    assert.match(await page.getByRole("link", { name: /of 1 machine online/ }).getAttribute("href"), /\/settings$/);
    const borders = await page.locator(".building .room").evaluateAll((rooms) => rooms.map((room) => getComputedStyle(room).borderTopWidth));
    assert.deepEqual([...new Set(borders)], ["0px"], "room cards must not add borders to the building");
    assert.equal(await out.evaluate((room) => getComputedStyle(room).borderTopWidth), "2px");
    await waitForCount("Waiting room", 4);
    await enter(waiting.getByRole("button", { name: "Show all 5" }));
    await waitForCount("Waiting room", 5);
    assert.ok(await waiting.getByRole("link").last().evaluate((link) => document.activeElement === link));
    for (let i = 1; i <= 5; i++) await waiting.getByText(`behind “Blocking job ${i}”`, { exact: true }).waitFor();

    await page.goto(`${site}/#${path}?duty=${cancellable}`);
    await enter(drawer.getByRole("button", { name: "Cancel duty", exact: true }));
    await drawer.getByRole("heading", { name: "Did not work?" }).waitFor();
    await page.keyboard.press("Escape");
    await failed.getByText(/just now.*Cancelled by Demo Owner/).waitFor();
    await plate.filter({ hasText: "1 failed" }).waitFor();
    await enter(failed.getByRole("link", { name: cancelTitle }));
    await drawer.getByLabel("What is wrong").fill("Try the work again.");
    await enter(drawer.getByRole("button", { name: "Send back to the queue" }));
    await drawer.getByText(/Previously reported as failed/).waitFor();
    await page.keyboard.press("Escape");
    await failed.waitFor({ state: "detached" });
    await plate.filter({ hasText: "1 failed" }).waitFor({ state: "detached" });

    await waitForCount("Out tray", 6);
    const firstPage = await out.getByRole("link").allTextContents();
    if (width === 1280) assert.equal(firstPage[0], editedTitle, "editing a finished duty puts it first in last-updated order");
    await out.getByText(/Fixture outcome with details/).first().waitFor();
    const more = out.getByRole("button", { name: "Show more", exact: true });
    if (width === 1280) {
      await page.route(queryPath, async (route) => {
        if (!dutyQuery(route.request(), "done") || !route.request().postDataJSON().cursor) return route.continue();
        const response = await route.fetch();
        await route.fulfill({ response, status: 503, json: { error: { message: "Out tray test read failed" } } });
      });
      await enter(more);
      await page.getByRole("alert").filter({ hasText: "Out tray test read failed" }).waitFor();
      await waitForCount("Out tray", 6);
      await page.unroute(queryPath);

      await page.route(queryPath, (route) => {
        if (!dutyQuery(route.request(), "done") || !route.request().postDataJSON().cursor) return route.continue();
        // Leave the read unanswered. The client should time out and offer the same page again.
      });
      await enter(more);
      await out.getByRole("button", { name: "Loading…" }).waitFor();
      await page.getByRole("alert").filter({ hasText: "The Out tray took too long to load" }).waitFor({ timeout: 15000 });
      await waitForCount("Out tray", 6);
      await page.unroute(queryPath);
    }
    const nextPage = page.waitForResponse((r) => dutyQuery(r.request(), "done") && !!r.request().postDataJSON().cursor);
    await enter(more);
    assert.equal((await nextPage).request().postDataJSON().limit, 6);
    await waitForCount("Out tray", 12);
    const firstTwoPages = await out.getByRole("link").allTextContents();
    assert.equal(new Set(firstTwoPages).size, 12);
    assert.deepEqual(firstTwoPages.slice(0, 6), firstPage, "appending leaves the existing page in place");
    await page.getByRole("status").filter({ hasText: /^Live$/ }).waitFor();
    const reread = page.waitForResponse((r) => dutyQuery(r.request(), "done") && !r.request().postDataJSON().cursor && r.request().postDataJSON().limit === 12);
    const freshTitle = `Finished while the Office is open at ${width}px`;
    const fresh = await enqueue(freshTitle);
    await api("/duty/complete", { duty_id: fresh, outcome_summary: "A live outcome." });
    await reread;
    await out.getByText(freshTitle, { exact: true }).waitFor();
    await waitForCount("Out tray", 12);
    const refreshed = await out.getByRole("link").allTextContents();

    if (width === 1280) {
      await failDoneRefresh(page, "Out tray refresh unavailable");
      await enqueue("Trigger a failed tray refresh");
      await page.getByRole("alert").filter({ hasText: "Out tray refresh unavailable" }).waitFor();
      assert.deepEqual(await out.getByRole("link").allTextContents(), refreshed, "a failed refresh leaves the displayed tray intact");
      await page.unroute(queryPath);
      for (let n = 18; n <= 60; n += 6) {
        await enter(more);
        await waitForCount("Out tray", n);
      }
      await more.waitFor({ state: "detached" });
    } else {
      // Keep the actual append response in flight while Vue reuses the Office for another board.
      const intercepted = Promise.withResolvers();
      const release = Promise.withResolvers();
      let appends = 0;
      const served = page.waitForResponse((r) => dutyQuery(r.request(), "done") && !!r.request().postDataJSON().cursor);
      await page.route(queryPath, async (route) => {
        if (!dutyQuery(route.request(), "done") || !route.request().postDataJSON().cursor) return route.continue();
        appends++;
        const response = await route.fetch();
        intercepted.resolve();
        await release.promise;
        await route.fulfill({ response });
      });
      try {
        await enter(more);
        await Promise.race([intercepted.promise, served]);
        await out.getByRole("button", { name: "Loading…" }).evaluate((button) => button.click());
        await page.goto(`${site}/#/b/${other}/office`);
        await out.getByText("Nothing finished yet.").waitFor();
      } finally {
        release.resolve();
      }
      await (await served).finished();
      await page.unroute(queryPath);
      await afterPaint(page);
      assert.equal(appends, 1, "another activation cannot start a second append while loading");
      assert.equal(await out.getByRole("link").count(), 0, "the old board's late page cannot add rows to the current board");
    }

    const reads = ["blocked", "failed"].map((status) => page.waitForResponse((r) => dutyQuery(r.request(), status) && r.request().postDataJSON().limit === 200));
    await page.goto(`${site}/#/office`);
    for (const response of await Promise.all(reads)) {
      assert.ok(response.ok());
      const result = await response.json();
      assert.ok(!result.auto_indexed || result.auto_indexed.length === 0, "Office read should use the provisioned index");
    }
    await plate.filter({ hasText: "5 blocked" }).waitFor();
    await plate.filter({ hasText: "1 failed" }).waitFor();
    await failed.getByText(otherName, { exact: true }).waitFor();
    await failed.getByText(/Fixture failure/).waitFor();
    await waiting.getByText(boardName, { exact: true }).first().waitFor();
    await waitForCount("Out tray", 8);
    assert.deepEqual(await out.getByRole("link").allTextContents(), refreshed.slice(0, 8), "both trays use the same recency order");
    await enter(out.getByRole("button", { name: "Show all 30" }));
    await waitForCount("Out tray", 30);
    await enter(failed.getByRole("link", { name: "Failed on the other board" }));
    await drawer.getByRole("heading", { name: "Failed on the other board" }).waitFor();
    assert.match(page.url(), new RegExp(`on=${other}`));
    await page.keyboard.press("Escape");
    const columns = await page.locator(".office-rooms").evaluate((grid) => getComputedStyle(grid).gridTemplateColumns.split(" ").length);
    assert.ok(width === 390 ? columns === 1 : columns >= 3, `${width}px rooms grid has ${columns} columns`);
    assert.equal(projectBatches.length, 0, "names already in the projects list need no point reads");
    if (width === 1280) {
      await page.getByRole("status").filter({ hasText: /^Live$/ }).waitFor();
      await checkOverlappingRefresh(page, failed, false);
      await checkOverlappingRefresh(page, failed, true);
    } else {
      for (let start = 0; start < 50; start += 5) {
        await Promise.all(Array.from({ length: 5 }, (_, offset) => {
          const n = start + offset;
          return api("/projects/create", { project_id: `${board}-later-${n}`, name: `Office fixture newer board ${n}` });
        }));
      }
      await page.reload();
      await failed.getByText(otherName, { exact: true }).waitFor();
      await waiting.getByText(boardName, { exact: true }).first().waitFor();
      assert.equal(projectBatches.length, 1, "one authorized batch resolves the missing board names");
      const [keys] = projectBatches;
      assert.ok(keys.includes(board) && keys.includes(other));
      assert.equal(keys.length, new Set(keys).size, "each missing board is requested once");
    }
    assert.deepEqual(errors, []);
    await context.close();
    console.log(`Office rooms passed at ${width}px in ${theme} theme.`);
  }
} finally {
  await browser.close();
}
