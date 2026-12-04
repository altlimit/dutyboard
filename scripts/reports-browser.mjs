#!/usr/bin/env node
// Emulator E2E for the Dashboard's unread reports: npm run setup, npm run demo, npm run dev; use an
// installed Playwright. It reads as the demo account, and marks every report of that account read.
import assert from "node:assert/strict";

const { chromium } = await import(process.env.DUTYBOARD_PLAYWRIGHT_MODULE || "playwright");
const base = (process.env.ALTENGINE_URL || "http://127.0.0.1:9191").replace(/\/+$/, "");
assert.match(base, /^http:\/\/(localhost|127\.0\.0\.1):\d+$/, "emulator only");
const site = `http://localhost:${process.env.DUTYBOARD_PORT || 5173}`;
const email = process.env.DUTYBOARD_DEMO_EMAIL || "demo@dutyboard.test";
const password = process.env.DUTYBOARD_DEMO_PASSWORD || "dutyboard-demo-account";

async function post(url, body, token) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15_000),
  });
  assert.ok(res.ok, `${url}: ${res.status} ${await res.clone().text()}`);
  return res.json();
}
const auth = await post(`${base}/v1/auth/dutyboard-auth/signin`, { identifier: email, password });
const call = (path, body, token) => post(`${base}/fn/dutyboard/board${path}`, body, token);
const api = (path, body) => call(path, body, auth.id_token);

/** The demo account's unread rows on one board, as its browser may read them. */
async function unreadOn(board) {
  const res = await post(`${base}/v1/datastore/dutyboard/ns/_default/col/unread_reports/query`, {
    where: [{ field: "uid", op: "=", value: auth.user.uid }, { field: "project_id", op: "=", value: board }],
    limit: 100,
  }, auth.id_token);
  return (res.documents || []).length;
}
async function readEverything() {
  while ((await api("/reports/read", { all: true })).more);
}
/** Reports on `board`, finished one after another by its agent, so each is unread for the people on it. */
async function finishReports(board, token, titles, { expire_after_days = 0, files = 0 } = {}) {
  for (const title of titles) {
    const { duty_id } = await call("/duty/enqueue", { project_id: board, title, brief: "Read the gauges.", report: true, expire_after_days }, token);
    await call("/duty/claim", { duty_id, agent_id: "gauge" }, agent[board]);
    for (let n = 1; n <= files; n++) {
      await call("/duty/attach", { duty_id, agent_id: "gauge", name: `gauge-${n}.csv`, content_type: "text/csv", content_base64: "bGV2ZWwsMTIK" }, agent[board]);
    }
    await call("/duty/complete", { duty_id, agent_id: "gauge", outcome_summary: `**${title}**: steady.\n\nNothing to do.` }, agent[board]);
  }
}
const agent = {};
async function board(id, name, token = auth.id_token) {
  await call("/projects/create", { project_id: id, name }, token);
  agent[id] = (await call("/tokens/mint", { project_id: id, name: "Gauges", default_agent_id: "gauge" }, token)).token;
}

const browser = await chromium.launch({ headless: true });
try {
  for (const [width, theme] of [[1280, "light"], [390, "dark"]]) {
    const stamp = `${width}-${Date.now()}`;
    const mine = `reports-${stamp}`;
    const theirs = `reports-left-${stamp}`;
    // Someone else's board the demo account was on, and has left: forty newer reports there must not
    // hide the older ones on the account's own board.
    const someone = await post(`${base}/v1/auth/dutyboard-auth/signup`, { email: `reports-${stamp}@dutyboard.test`, name: "Someone", password: "correct-horse-battery-staple" });
    await readEverything();
    await board(mine, "Water readings");
    await finishReports(mine, auth.id_token, ["Reservoir A"], { expire_after_days: 3, files: 2 });
    await finishReports(mine, auth.id_token, ["Reservoir B"]);
    const pump = await api("/duty/enqueue", { project_id: mine, title: "Pump check", brief: "Not a report." });
    await api("/duty/update", { duty_id: pump.duty_id, status: "done" });
    await board(theirs, "Someone's board", someone.id_token);
    await call("/board/members/add", { project_id: theirs, email }, someone.id_token);
    await finishReports(theirs, someone.id_token, Array.from({ length: 40 }, (_, i) => `Elsewhere ${i + 1}`));
    await call("/board/members/remove", { project_id: theirs, uid: auth.user.uid }, someone.id_token);
    assert.equal(await unreadOn(theirs), 40);
    assert.equal(await unreadOn(mine), 2);

    const context = await browser.newContext({ viewport: { width, height: 900 }, reducedMotion: "reduce" });
    try {
      await context.addInitScript((theme) => {
        if (location.protocol === "http:") localStorage.setItem("dutyboard.theme", theme);
      }, theme);
      const page = await context.newPage();
      page.setDefaultTimeout(10_000);
      const errors = [];
      page.on("pageerror", (err) => errors.push(err.message));
      const panel = page.locator('section[aria-labelledby="reports-h"]');
      const items = panel.locator("li.unread");
      const titles = () => items.locator(".duty__title").allTextContents();
      const badge = panel.locator("h2 .badge");
      const empty = panel.getByText("No unread reports. A duty marked as a report lands here when it is done.", { exact: true });
      const item = (title) => items.filter({ has: page.getByText(title, { exact: true }) });
      const focusedText = () => page.evaluate(() => document.activeElement?.textContent.trim() || document.activeElement?.tagName);
      const drawer = page.getByRole("dialog", { name: "Duty", exact: true });
      const until = async (fn, what) => {
        for (const end = Date.now() + 10_000; Date.now() < end; await page.waitForTimeout(50)) if (await fn()) return;
        assert.fail(`timed out: ${what}`);
      };
      const showing = (want) => until(async () => JSON.stringify(await titles()) === JSON.stringify(want), `list shows ${JSON.stringify(want)}`);
      const onEmpty = async () => (await focusedText()) === (await empty.textContent()).trim();
      /** The next request to `pattern` is answered as it was when it was asked, but only on release. */
      async function hold(pattern) {
        const asked = Promise.withResolvers();
        const released = Promise.withResolvers();
        let first = true;
        await page.route(pattern, async (route) => {
          if (!first) return route.fallback();
          first = false;
          const response = await route.fetch();
          asked.resolve();
          await released.promise;
          await route.fulfill({ response });
          await page.unroute(pattern);
        });
        return { requested: asked.promise, release: released.resolve };
      }
      const dashboard = async () => {
        await page.goto("about:blank");
        await page.goto(`${site}/#/`);
      };

      // Sign in, with the first count of unread reports failing: the panel says so, and is not empty.
      await page.route("**/col/unread_reports/aggregate", (route) => route.fulfill({ status: 503, json: { error: { message: "datastore unavailable" } } }), { times: 1 });
      await dashboard();
      await page.getByLabel("Email", { exact: true }).fill(email);
      await page.getByLabel("Password", { exact: true }).fill(password);
      await page.getByRole("button", { name: "Sign in", exact: true }).click();
      await panel.getByText(/Unread reports could not be read: datastore unavailable/).waitFor();
      assert.equal(await empty.count(), 0);
      assert.equal(await badge.count(), 0);

      // Reading one from "Recently finished" reads it, and recovers the list in the same view. Its own
      // link is still there, so closing the panel gives it focus back.
      const finished = page.locator('section[aria-labelledby="finished-h"]');
      const lookups = [];
      page.on("request", (req) => req.url().endsWith("/col/unread_reports/documents/get") && lookups.push(req.postDataJSON()));
      await finished.locator("a").filter({ hasText: "Reservoir B" }).click();
      await drawer.getByRole("heading", { name: "Reservoir B" }).waitFor();
      await showing(["Reservoir A"]);
      assert.equal(await badge.textContent(), "1", "the forty of a board left are not counted");
      await item("Reservoir A").getByText("Water readings", { exact: true }).waitFor();
      await item("Reservoir A").getByText(/^finished /).waitFor();
      await item("Reservoir A").getByText("2 files", { exact: true }).waitFor();
      await item("Reservoir A").getByText("removed in 3 days", { exact: true }).waitFor();
      assert.match(await item("Reservoir A").locator(".duty__ask").textContent(), /^Reservoir A: steady\. · Nothing to do\.$/);
      // Read again after an edit, the report is not looked up again.
      await drawer.getByRole("button", { name: "Edit", exact: true }).click();
      await drawer.getByLabel("Title", { exact: true }).fill("Reservoir B, checked");
      await drawer.getByRole("button", { name: "Save", exact: true }).click();
      await drawer.getByRole("heading", { name: "Reservoir B, checked" }).waitFor();
      assert.equal(lookups.length, 1);
      await drawer.getByRole("button", { name: "Close", exact: true }).click();
      await drawer.waitFor({ state: "detached" });
      await until(async () => await finished.locator("a").filter({ hasText: "Reservoir B" }).evaluate((a) => a === document.activeElement), "focus back on the opener");
      assert.equal(await unreadOn(mine), 1);
      // A duty that is not a report is not looked up at all.
      await finished.locator("a").filter({ hasText: "Pump check" }).click();
      await drawer.getByRole("heading", { name: "Pump check" }).waitFor();
      await drawer.getByText("Not a report.").waitFor();
      assert.equal(lookups.length, 1);
      await drawer.getByRole("button", { name: "Close", exact: true }).click();
      await drawer.waitFor({ state: "detached" });

      // Opening one from the list itself takes it off; focus comes back to the panel, not the page.
      await item("Reservoir A").locator("a").click();
      await drawer.getByRole("heading", { name: "Reservoir A" }).waitFor();
      await empty.waitFor();
      await badge.waitFor({ state: "detached" });
      await page.keyboard.press("Escape");
      await drawer.waitFor({ state: "detached" });
      await until(onEmpty, "focus on the empty list");
      assert.equal(await unreadOn(mine), 0);

      // Five more, newest first. The list waits for the boards: it never shows empty while they are read.
      await finishReports(mine, auth.id_token, ["Reservoir C", "Reservoir D", "Reservoir E", "Reservoir F", "Reservoir G"]);
      await context.addInitScript(() => {
        window.sawEmpty = false;
        addEventListener("DOMContentLoaded", () => {
          new MutationObserver(() => {
            if (document.body.textContent.includes("No unread reports.")) window.sawEmpty = true;
          }).observe(document.body, { subtree: true, childList: true, characterData: true });
        });
      });
      const boards = await hold("**/projects/list");
      await dashboard();
      await boards.requested;
      await page.waitForTimeout(300);
      boards.release();
      await showing(["Reservoir G", "Reservoir F", "Reservoir E", "Reservoir D", "Reservoir C"]);
      assert.equal(await page.evaluate(() => window.sawEmpty), false, "no empty list before the boards were read");
      assert.equal(await badge.textContent(), "5");

      // A report read while focus is on a later one leaves focus where it was.
      const markRead = (title) => item(title).getByRole("button", { name: `Mark read: ${title}`, exact: true });
      const link = (title) => item(title).locator("a");
      await link("Reservoir E").focus();
      await markRead("Reservoir F").dispatchEvent("click");
      await showing(["Reservoir G", "Reservoir E", "Reservoir D", "Reservoir C"]);
      await page.waitForTimeout(300);
      assert.ok(await link("Reservoir E").evaluate((a) => a === document.activeElement), "focus stays on the report it was on");

      // "Mark read" moves focus to the report that takes the place of the one read. Pressed again while
      // it is on its way, it sends nothing more.
      const reads = [];
      page.on("request", (req) => req.url().endsWith("/reports/read") && reads.push(req.postDataJSON()));
      const once = await hold("**/reports/read");
      await markRead("Reservoir E").focus();
      await page.keyboard.press("Enter");
      await once.requested;
      await page.keyboard.press("Enter");
      await page.waitForTimeout(200);
      once.release();
      await showing(["Reservoir G", "Reservoir D", "Reservoir C"]);
      await until(async () => (await focusedText()).startsWith("Reservoir D"), "focus on the next report");
      await until(async () => (await badge.textContent()) === "3", "the count follows");
      assert.equal(reads.length, 1);
      // The last one read: focus goes to the one before it.
      await markRead("Reservoir C").focus();
      await page.keyboard.press("Enter");
      await showing(["Reservoir G", "Reservoir D"]);
      await until(async () => (await focusedText()).startsWith("Reservoir D"), "focus on the report before");
      assert.equal(await unreadOn(mine), 2);

      // A count taken before a read, answering after it, must not bring the read report back.
      const lateCount = await hold("**/col/unread_reports/aggregate");
      await link("Reservoir G").click();
      await drawer.getByRole("heading", { name: "Reservoir G" }).waitFor();
      await lateCount.requested;
      await drawer.getByRole("button", { name: "Close", exact: true }).click();
      await drawer.waitFor({ state: "detached" });
      await markRead("Reservoir D").click();
      await empty.waitFor();
      await badge.waitFor({ state: "detached" });
      await until(onEmpty, "focus on the empty list after the last read");
      lateCount.release();
      await page.waitForTimeout(500);
      assert.deepEqual(await titles(), []);
      assert.equal(await badge.count(), 0);
      assert.equal(await unreadOn(mine), 0);

      // "Mark all read" empties the list and leaves focus on it, the forty of the board left included. A
      // list read before it, answering after it, does not bring any back; a second press sends nothing.
      await finishReports(mine, auth.id_token, ["Reservoir H", "Reservoir I"]);
      await dashboard();
      await showing(["Reservoir I", "Reservoir H"]);
      const fits = await panel.evaluate((el) => el.scrollWidth <= el.clientWidth + 1 && el.getBoundingClientRect().right <= innerWidth + 1);
      assert.ok(fits, `the panel fits ${width}px`);
      assert.equal(await page.evaluate(() => document.documentElement.getAttribute("data-theme")), theme);
      if (process.env.REPORTS_SHOTS) await page.screenshot({ path: `${process.env.REPORTS_SHOTS}/reports-${width}-${theme}.png`, fullPage: true });
      const lateList = await hold("**/col/unread_reports/query");
      await link("Reservoir I").click();
      await drawer.getByRole("heading", { name: "Reservoir I" }).waitFor();
      await lateList.requested;
      await drawer.getByRole("button", { name: "Close", exact: true }).click();
      await drawer.waitFor({ state: "detached" });
      reads.length = 0;
      const all = await hold("**/reports/read");
      const markAll = panel.getByRole("button", { name: "Mark all read", exact: true });
      await markAll.click();
      await all.requested;
      await markAll.click({ force: true });
      await page.waitForTimeout(200);
      // The list read before, answering before the count asked for after: neither brings one back.
      const nextCount = await hold("**/col/unread_reports/aggregate");
      all.release();
      await empty.waitFor();
      await until(onEmpty, "focus on the empty list after mark all read");
      await nextCount.requested;
      lateList.release();
      await page.waitForTimeout(500);
      assert.deepEqual(await titles(), []);
      nextCount.release();
      await badge.waitFor({ state: "detached" });
      await markAll.waitFor({ state: "detached" });
      await page.waitForTimeout(300);
      assert.deepEqual(await titles(), []);
      assert.ok(await onEmpty(), "focus stays on the empty list");
      assert.deepEqual(reads, [{ all: true }]);
      assert.equal(await unreadOn(mine), 0);
      assert.equal(await unreadOn(theirs), 0);
      assert.deepEqual(errors, []);
      console.log(`Unread reports: list, failed and held reads, panel read, mark read with focus, late answers, mark all read passed at ${width}px (${theme}).`);
    } finally {
      await context.close();
      await api("/projects/delete", { project_id: mine, confirm: mine });
      await call("/projects/delete", { project_id: theirs, confirm: theirs }, someone.id_token);
    }
  }
} finally {
  await browser.close();
}
