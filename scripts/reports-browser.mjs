#!/usr/bin/env node
// Emulator E2E for unread reports: the Dashboard's list, the Boards page's Reports column, a board's
// In tray at the top of its Office, the unread notice and panel on its Board page, and the list under
// the all-boards Office. npm run setup, npm run demo,
// npm run dev; use an installed Playwright. It reads as the demo account, and marks every report of
// that account read. Each width runs in both themes.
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
  const ids = [];
  for (const title of titles) {
    const { duty_id } = await call("/duty/enqueue", { project_id: board, title, brief: "Read the gauges.", report: true, expire_after_days }, token);
    ids.push(duty_id);
    await call("/duty/claim", { duty_id, agent_id: "gauge" }, agent[board]);
    for (let n = 1; n <= files; n++) {
      await call("/duty/attach", { duty_id, agent_id: "gauge", name: `gauge-${n}.csv`, content_type: "text/csv", content_base64: "bGV2ZWwsMTIK" }, agent[board]);
    }
    await call("/duty/complete", { duty_id, agent_id: "gauge", outcome_summary: `**${title}**: steady.\n\nNothing to do.` }, agent[board]);
  }
  return ids;
}
const agent = {};
async function board(id, name, token = auth.id_token) {
  await call("/projects/create", { project_id: id, name }, token);
  agent[id] = (await call("/tokens/mint", { project_id: id, name: "Gauges", default_agent_id: "gauge" }, token)).token;
}

const browser = await chromium.launch({ headless: true });
try {
  for (const [width, theme] of [[1280, "light"], [390, "dark"], [1280, "dark"], [390, "light"]]) {
    const stamp = `${width}-${theme}-${Date.now()}`;
    const mine = `reports-${stamp}`;
    const theirs = `reports-left-${stamp}`;
    const other = `reports-other-${stamp}`;
    const many = `reports-many-${stamp}`;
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

      // --- the Boards page's Reports column ---------------------------------------------------------
      const phone = width <= 700;
      /** How far a text's colour stands out from what is behind it, as WCAG measures it. */
      const contrast = (locator) => locator.evaluate((el) => {
        const paint = document.createElement("canvas").getContext("2d", { willReadFrequently: true });
        const rgba = (color) => {
          paint.clearRect(0, 0, 1, 1);
          paint.fillStyle = color;
          paint.fillRect(0, 0, 1, 1);
          return [...paint.getImageData(0, 0, 1, 1).data];
        };
        const lum = ([r, g, b]) => {
          const f = (c) => ((c /= 255) <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
          return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
        };
        let bg = [255, 255, 255, 255];
        for (let n = el; n; n = n.parentElement) {
          const c = rgba(getComputedStyle(n).backgroundColor);
          if (c[3] > 0) {
            bg = c;
            break;
          }
        }
        const [hi, lo] = [lum(rgba(getComputedStyle(el).color)), lum(bg)].sort((a, b) => b - a);
        return (hi + 0.05) / (lo + 0.05);
      });
      const readable = async (locator, what) => {
        const ratio = await contrast(locator);
        assert.ok(ratio >= 4.5, `${what} is readable in the ${theme} theme (contrast ${ratio.toFixed(2)})`);
      };
      const fitsWidth = (locator) => locator.evaluate((el) => el.scrollWidth <= el.clientWidth + 1 && el.getBoundingClientRect().right <= innerWidth + 1);
      const open = async (path) => {
        await page.goto("about:blank");
        await page.goto(`${site}/#${path}`);
      };

      await board(other, "Other readings");
      await finishReports(mine, auth.id_token, ["Gauge 1", "Gauge 2", "Gauge 3"]);
      await open("/boards");
      const row = (id) => page.locator("tr.btable__row").filter({ hasText: id });
      const reportsCell = (id) => row(id).locator('td[data-label="Reports"]');
      await reportsCell(mine).locator(".badge").filter({ hasText: "3" }).waitFor();
      assert.equal(await reportsCell(mine).textContent(), "3");
      // A board with none says so in words, as the other counts do, and drops the cell on a phone.
      await row(other).waitFor();
      assert.equal((await reportsCell(other).textContent()).trim(), "–none");
      assert.equal(await reportsCell(other).locator(".sr-only").textContent(), "none");
      assert.equal(await reportsCell(other).isVisible(), !phone);
      if (phone) {
        // The row folds into a block: the count with its label in front of it, inside the screen.
        assert.equal(await page.locator("table.btable thead").first().isVisible(), false);
        assert.equal(await reportsCell(mine).evaluate((td) => getComputedStyle(td, "::before").content), '"Reports "');
        assert.ok(await reportsCell(mine).isVisible());
        assert.ok(await row(mine).evaluate((tr) => tr.getBoundingClientRect().right <= innerWidth + 1), `the row fits ${width}px`);
      } else {
        const heads = (await page.locator("table.btable").first().locator("thead th").allTextContents()).map((t) => t.trim());
        assert.deepEqual(heads.slice(0, 4), ["Board", "Needs you", "Reports", "Running"]);
        assert.equal(await reportsCell(mine).evaluate((td) => getComputedStyle(td, "::before").content), "none");
      }
      assert.ok(await fitsWidth(page.locator(".btable-wrap").first()), `the table fits ${width}px`);
      await readable(reportsCell(mine).locator(".badge"), "the Reports count");
      if (process.env.REPORTS_SHOTS) await page.screenshot({ path: `${process.env.REPORTS_SHOTS}/boards-${width}-${theme}.png`, fullPage: true });

      // --- one board's In tray, at the top of its Office -----------------------------------------------
      // The first read of the list fails: the tray says so and is not empty, and the next live event
      // recovers it in the same view.
      await page.route("**/col/unread_reports/query", (route) => route.fulfill({ status: 503, json: { error: { message: "datastore unavailable" } } }), { times: 1 });
      await open(`/b/${mine}/office`);
      const tray = page.locator("section.board-reports").filter({ has: page.getByRole("heading", { name: /^In tray/ }) });
      const room = (name) => page.locator("section.room").filter({ has: page.getByRole("heading", { name }) });
      const trayItems = tray.locator("li.unread");
      const trayTitles = () => trayItems.locator(".duty__title").allTextContents();
      const trayShows = (want) => until(async () => JSON.stringify(await trayTitles()) === JSON.stringify(want), `the In tray shows ${JSON.stringify(want)}`);
      const trayBadge = tray.locator("h2 .badge");
      const trayEmpty = tray.getByText("No unread reports. A duty marked as a report lands here when it is done.", { exact: true });
      const trayRead = (title) => trayItems.filter({ has: page.getByText(title, { exact: true }) }).getByRole("button", { name: `Mark read: ${title}`, exact: true });
      const trayLink = (title) => trayItems.filter({ has: page.getByText(title, { exact: true }) }).locator("a");
      await tray.getByText(/Unread reports could not be read: datastore unavailable/).waitFor();
      assert.equal(await trayEmpty.count(), 0);
      await finishReports(mine, auth.id_token, ["Gauge 4"]);
      await trayShows(["Gauge 4", "Gauge 3", "Gauge 2", "Gauge 1"]);
      await tray.getByText(/could not be read/).waitFor({ state: "detached" });
      await until(async () => (await trayBadge.textContent()) === "4", "the count in the heading");
      assert.match(await trayItems.last().locator(".duty__ask").textContent(), /^Gauge 1: steady\. · Nothing to do\.$/);
      // Above everything else the details hold: the rooms, and the Out tray that lists the same duties.
      for (const below of [room(/^Across the floor/), room(/^Out tray/)]) {
        await below.waitFor();
        assert.ok(await tray.evaluate((a, b) => !!(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING), await below.elementHandle()), "the In tray is above the rooms");
      }
      await readable(trayLink("Gauge 3").locator(".duty__title"), "an In tray report");
      await readable(trayItems.first().locator(".duty__ask"), "an In tray report's outcome");
      await readable(trayBadge, "the In tray count");
      assert.ok(await fitsWidth(tray), `the In tray fits ${width}px`);
      assert.equal(await page.evaluate(() => document.documentElement.getAttribute("data-theme")), theme);
      if (process.env.REPORTS_SHOTS) await page.screenshot({ path: `${process.env.REPORTS_SHOTS}/office-${width}-${theme}.png`, fullPage: true });

      // By keyboard: a report opens in the panel and leaves the tray; closing the panel puts focus on the
      // report that took its place, not the top of the page.
      await trayLink("Gauge 2").focus();
      await page.keyboard.press("Enter");
      await drawer.getByRole("heading", { name: "Gauge 2" }).waitFor();
      await trayShows(["Gauge 4", "Gauge 3", "Gauge 1"]);
      assert.equal(await unreadOn(mine), 3);
      await page.keyboard.press("Escape");
      await drawer.waitFor({ state: "detached" });
      await until(async () => (await focusedText()).startsWith("Gauge 1"), "focus on the report after the one read");
      // "Mark read" by keyboard sends one write however often it is pressed, and moves focus on.
      reads.length = 0;
      const oneRead = await hold("**/reports/read");
      await trayRead("Gauge 3").focus();
      await page.keyboard.press("Enter");
      await oneRead.requested;
      await page.keyboard.press("Enter");
      await page.waitForTimeout(200);
      oneRead.release();
      await trayShows(["Gauge 4", "Gauge 1"]);
      await until(async () => (await focusedText()).startsWith("Gauge 1"), "focus on the report that took its place");
      await until(async () => (await trayBadge.textContent()) === "2", "the count follows");
      assert.equal(reads.length, 1);

      // Reports finished while the office is open land in the tray, newest first.
      await finishReports(mine, auth.id_token, ["Gauge 5", "Gauge 6"]);
      await trayShows(["Gauge 6", "Gauge 5", "Gauge 4", "Gauge 1"]);
      // A list read for one report's read, answering after another's, does not bring it back.
      const lateTray = await hold("**/col/unread_reports/query");
      await trayLink("Gauge 1").click();
      await drawer.getByRole("heading", { name: "Gauge 1" }).waitFor();
      await lateTray.requested;
      await drawer.getByRole("button", { name: "Close", exact: true }).click();
      await drawer.waitFor({ state: "detached" });
      await trayLink("Gauge 4").click();
      await drawer.getByRole("heading", { name: "Gauge 4" }).waitFor();
      await trayShows(["Gauge 6", "Gauge 5"]);
      await drawer.getByRole("button", { name: "Close", exact: true }).click();
      await drawer.waitFor({ state: "detached" });
      lateTray.release();
      await page.waitForTimeout(500);
      assert.deepEqual(await trayTitles(), ["Gauge 6", "Gauge 5"], "the held list did not bring a read report back");
      // The last one read, with the pointer: focus goes to the one before it once the panel closes.
      await trayLink("Gauge 5").click();
      await drawer.getByRole("heading", { name: "Gauge 5" }).waitFor();
      await trayShows(["Gauge 6"]);
      await drawer.getByRole("button", { name: "Close", exact: true }).click();
      await drawer.waitFor({ state: "detached" });
      await until(async () => (await focusedText()).startsWith("Gauge 6"), "focus on the report before the one read");
      assert.equal(await unreadOn(mine), 1);

      // "Mark all read" empties the tray and leaves focus on its empty line.
      reads.length = 0;
      await tray.getByRole("button", { name: "Mark all read", exact: true }).click();
      await trayEmpty.waitFor();
      await until(async () => (await focusedText()) === (await trayEmpty.textContent()).trim(), "focus on the empty tray");
      await trayBadge.waitFor({ state: "detached" });
      assert.deepEqual(reads, [{ all: true, project_id: mine }]);
      assert.equal(await unreadOn(mine), 0);
      assert.deepEqual(errors, []);

      // --- the same reports on the Board page: a notice, and a panel with them -------------------------
      await finishReports(mine, auth.id_token, ["Dial 1", "Dial 2", "Dial 3"]);
      await page.route("**/col/unread_reports/query", (route) => route.fulfill({ status: 503, json: { error: { message: "datastore unavailable" } } }), { times: 1 });
      await open(`/b/${mine}`);
      const notice = page.getByRole("status").filter({ hasText: /unread reports? on this board/ });
      await notice.getByText("3 unread reports on this board.").waitFor();
      await readable(notice, "the unread notice");
      assert.ok(await fitsWidth(notice), `the notice fits ${width}px`);
      const unreadPanel = page.getByRole("dialog", { name: "Unread reports", exact: true });
      const opener = notice.getByRole("button", { name: "Read them", exact: true });
      // The first read of the list failed: the panel says so, and does not say there is nothing.
      await opener.click();
      await unreadPanel.getByText(/Unread reports could not be read: datastore unavailable/).waitFor();
      assert.equal(await unreadPanel.getByText("No unread reports.", { exact: false }).count(), 0);
      await page.keyboard.press("Escape");
      await unreadPanel.waitFor({ state: "detached" });
      await until(async () => (await focusedText()) === "Read them", "focus back on the notice's button");
      // Recovered by the next read of the board, in the same view.
      await opener.click();
      const panelItems = unreadPanel.locator("li.unread");
      const panelShows = (want) => until(async () => JSON.stringify(await panelItems.locator(".duty__title").allTextContents()) === JSON.stringify(want), `the panel shows ${JSON.stringify(want)}`);
      const panelRead = (title) => panelItems.filter({ has: page.getByText(title, { exact: true }) }).getByRole("button", { name: `Mark read: ${title}`, exact: true });
      const panelLink = (title) => panelItems.filter({ has: page.getByText(title, { exact: true }) }).locator("a");
      await finishReports(mine, auth.id_token, ["Dial 4"]);
      await panelShows(["Dial 4", "Dial 3", "Dial 2", "Dial 1"]);
      await unreadPanel.getByText(/could not be read/).waitFor({ state: "detached" });
      await unreadPanel.locator("h2 .badge").filter({ hasText: "4" }).waitFor();
      await readable(panelLink("Dial 3").locator(".duty__title"), "a report in the panel");
      assert.ok(await fitsWidth(unreadPanel), `the panel fits ${width}px`);
      assert.equal(await panelItems.first().locator(".badge").count(), 0, "a board's own list does not name the board");
      if (process.env.REPORTS_SHOTS) await page.screenshot({ path: `${process.env.REPORTS_SHOTS}/board-${width}-${theme}.png`, fullPage: true });

      // A report opens in the duty panel over this one and is read. Escape closes the top panel only,
      // and focus lands on the report that took its place, inside the panel that is left.
      await panelLink("Dial 3").focus();
      await page.keyboard.press("Enter");
      await drawer.getByRole("heading", { name: "Dial 3" }).waitFor();
      await panelShows(["Dial 4", "Dial 2", "Dial 1"]);
      await page.keyboard.press("Escape");
      await drawer.waitFor({ state: "detached" });
      assert.ok(await unreadPanel.isVisible(), "the unread panel is still open");
      await until(async () => (await focusedText()).startsWith("Dial 2"), "focus on the report after the one read");
      // "Mark read" in the panel, pressed twice while it is on its way, sends one write.
      reads.length = 0;
      const boardRead = await hold("**/reports/read");
      await panelRead("Dial 2").focus();
      await page.keyboard.press("Enter");
      await boardRead.requested;
      await page.keyboard.press("Enter");
      await page.waitForTimeout(200);
      boardRead.release();
      await panelShows(["Dial 4", "Dial 1"]);
      await until(async () => (await focusedText()).startsWith("Dial 1"), "focus on the report that took its place");
      assert.equal(reads.length, 1);

      // A list read before "Mark all read", answering after it, does not bring any back.
      const lateBoard = await hold("**/col/unread_reports/query");
      await finishReports(mine, auth.id_token, ["Dial 5"]);
      await lateBoard.requested;
      await unreadPanel.getByRole("button", { name: "Mark all read", exact: true }).click();
      await panelItems.first().waitFor({ state: "detached" });
      await unreadPanel.getByText("No unread reports.", { exact: false }).waitFor();
      lateBoard.release();
      await page.waitForTimeout(500);
      assert.deepEqual(await panelItems.allTextContents(), []);
      assert.ok(await unreadPanel.getByText("No unread reports.", { exact: false }).evaluate((p) => p === document.activeElement), "focus on the empty list");
      assert.equal(await unreadOn(mine), 0);
      await unreadPanel.locator("h2 .badge").waitFor({ state: "detached" });
      // Closing: the notice is gone with the last report, so focus goes to the board's heading.
      await page.keyboard.press("Escape");
      await unreadPanel.waitFor({ state: "detached" });
      await notice.waitFor({ state: "detached" });
      await until(async () => (await focusedText()) === (await page.getByRole("heading", { level: 1 }).textContent()).trim(), "focus on the board's heading");
      assert.deepEqual(errors, []);
      // Nothing unread, so the Board says nothing about it.
      assert.equal(await page.getByText(/unread reports? on this board/).count(), 0);
      // One finished while the board is open brings the notice, with no reload.
      await finishReports(mine, auth.id_token, ["Dial 6"]);
      await notice.getByText("1 unread report on this board.").waitFor();
      await finishReports(mine, auth.id_token, ["Dial 7"]);
      await notice.getByText("2 unread reports on this board.").waitFor();
      await opener.click();
      await panelShows(["Dial 7", "Dial 6"]);
      // Pressed again while it is on its way, "Mark all read" sends nothing more.
      reads.length = 0;
      const allRead = await hold("**/reports/read");
      const markEvery = unreadPanel.getByRole("button", { name: "Mark all read", exact: true });
      await markEvery.click();
      await allRead.requested;
      await markEvery.click({ force: true });
      await page.waitForTimeout(200);
      allRead.release();
      await unreadPanel.getByText("No unread reports.", { exact: false }).waitFor();
      assert.deepEqual(reads, [{ all: true, project_id: mine }]);
      await page.keyboard.press("Escape");
      await unreadPanel.waitFor({ state: "detached" });
      assert.equal(await unreadOn(mine), 0);
      if (process.env.REPORTS_SHOTS) await page.screenshot({ path: `${process.env.REPORTS_SHOTS}/board-read-${width}-${theme}.png`, fullPage: true });
      await finishReports(mine, auth.id_token, ["Gauge 3", "Gauge 4"]);

      // --- more unread reports than the panel lists, and the page moving to another board --------------
      await board(many, "Many readings");
      const bulk = await finishReports(many, auth.id_token, Array.from({ length: 21 }, (_, i) => `Bulk ${i + 1}`));
      await open(`/b/${mine}`);
      await notice.getByText("2 unread reports on this board.").waitFor();
      await opener.click();
      await panelShows(["Gauge 4", "Gauge 3"]);
      // Moving to another board closes the panel, and what it then shows is that board's alone.
      await page.evaluate((id) => { location.hash = `#/b/${id}`; }, many);
      await unreadPanel.waitFor({ state: "detached" });
      await notice.getByText("21 unread reports on this board.").waitFor();
      await opener.click();
      const newest = Array.from({ length: 20 }, (_, i) => `Bulk ${21 - i}`);
      await panelShows(newest);
      await unreadPanel.locator("h2 .badge").filter({ hasText: "21" }).waitFor();
      const more = unreadPanel.getByText("1 more — they show here as you read these.", { exact: true });
      await more.waitFor();
      assert.ok(await fitsWidth(unreadPanel), `the panel fits ${width}px`);
      // The oldest is in no column here (the done column holds only its newest page) and not on the list:
      // reopening it takes it off the count all the same.
      await api("/duty/reopen", { duty_id: bulk[0], note: "once more" });
      await unreadPanel.locator("h2 .badge").filter({ hasText: /^20$/ }).waitFor();
      await more.waitFor({ state: "detached" });
      await panelShows(newest);
      await unreadPanel.getByRole("button", { name: "Mark all read", exact: true }).click();
      await unreadPanel.getByText("No unread reports.", { exact: false }).waitFor();
      assert.equal(await unreadOn(many), 0);
      await page.keyboard.press("Escape");
      await unreadPanel.waitFor({ state: "detached" });
      await notice.waitFor({ state: "detached" });
      assert.deepEqual(errors, []);

      // --- the all-boards Office ---------------------------------------------------------------------
      await finishReports(other, auth.id_token, ["Other gauge"]);
      await open("/office");
      await showing(["Other gauge", "Gauge 4", "Gauge 3"]);
      assert.equal(await badge.textContent(), "3");
      await item("Other gauge").getByText("Other readings", { exact: true }).waitFor();
      await item("Gauge 4").getByText("Water readings", { exact: true }).waitFor();
      const waitingSection = page.locator('section[aria-labelledby="waiting-h"]');
      assert.ok(await waitingSection.evaluate((a, b) => !!(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING), await panel.elementHandle()), "under Waiting on you");
      await readable(item("Gauge 4").locator(".duty__title"), "an unread report's title");
      await readable(item("Gauge 4").locator(".badge"), "an unread report's board");
      assert.ok(await fitsWidth(panel), `the list fits ${width}px`);

      // By keyboard: opened in the panel it leaves the list, and focus comes back to the next one.
      await link("Gauge 4").focus();
      await page.keyboard.press("Enter");
      await drawer.getByRole("heading", { name: "Gauge 4" }).waitFor();
      await showing(["Other gauge", "Gauge 3"]);
      await page.keyboard.press("Escape");
      await drawer.waitFor({ state: "detached" });
      await until(async () => (await focusedText()).startsWith("Gauge 3"), "focus on the report after the one read");
      await until(async () => (await badge.textContent()) === "2", "the count follows");
      // "Mark read" by keyboard: focus moves to what is left, then to the empty list.
      await markRead("Gauge 3").focus();
      await page.keyboard.press("Enter");
      await showing(["Other gauge"]);
      await until(async () => (await focusedText()).startsWith("Other gauge"), "focus on the report left");
      await markRead("Other gauge").focus();
      await page.keyboard.press("Enter");
      await empty.waitFor();
      await badge.waitFor({ state: "detached" });
      await until(onEmpty, "focus on the empty list");
      assert.equal(await unreadOn(mine), 0);
      assert.equal(await unreadOn(other), 0);
      if (process.env.REPORTS_SHOTS) await page.screenshot({ path: `${process.env.REPORTS_SHOTS}/offices-${width}-${theme}.png`, fullPage: true });

      // Read everywhere, so the Boards page has none left to count.
      await open("/boards");
      await row(mine).waitFor();
      await until(async () => (await reportsCell(mine).locator(".sr-only").count()) === 1, "the Reports column empties");
      assert.equal(await page.evaluate(() => document.documentElement.getAttribute("data-theme")), theme);
      assert.deepEqual(errors, []);
      console.log(`Unread reports: the Boards column, the In tray, the Board's unread panel and the Office list, by keyboard and live, passed at ${width}px (${theme}).`);
    } finally {
      await context.close();
      await api("/projects/delete", { project_id: other, confirm: other }).catch(() => {});
      await api("/projects/delete", { project_id: many, confirm: many }).catch(() => {});
      await api("/projects/delete", { project_id: mine, confirm: mine });
      await call("/projects/delete", { project_id: theirs, confirm: theirs }, someone.id_token);
    }
  }
} finally {
  await browser.close();
}
