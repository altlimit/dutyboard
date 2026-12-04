#!/usr/bin/env node
// Emulator E2E for report notifications: the checkbox on the Notifications page, and a tab notification
// when a report is done. npm run setup, npm run demo, npm run dev; use an installed Playwright. It runs
// as the demo account, and leaves its report notifications off.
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
const api = (path, body = {}) => call(path, body, auth.id_token);
const saved = async () => (await api("/notify/settings")).reports;

const browser = await chromium.launch({ headless: true });
try {
  for (const [width, theme] of [[1280, "light"], [390, "dark"]]) {
    const board = `notify-${width}-${Date.now()}`;
    await api("/notify/settings", { reports: false });
    await api("/projects/create", { project_id: board, name: "Water readings" });
    const agent = (await api("/tokens/mint", { project_id: board, name: "Gauges", default_agent_id: "gauge" })).token;
    /** A report on the board, finished by its agent. Answers the duty's id. */
    const finishReport = async (title) => {
      const { duty_id } = await api("/duty/enqueue", { project_id: board, title, brief: "Read the gauges.", report: true });
      await call("/duty/claim", { duty_id, agent_id: "gauge" }, agent);
      await call("/duty/complete", { duty_id, agent_id: "gauge", outcome_summary: "## Steady\n\nNo gauge moved." }, agent);
      return duty_id;
    };

    const context = await browser.newContext({ viewport: { width, height: 900 }, reducedMotion: "reduce" });
    try {
      await context.addInitScript((theme) => {
        if (location.protocol !== "http:") return;
        localStorage.setItem("dutyboard.theme", theme);
        // Headless Chromium denies notifications whatever a context is granted, so the browser's side is
        // stood in for: permission granted, and every notification the page shows kept where the test
        // can read and click it.
        window.shownNotifications = [];
        window.Notification = class {
          static permission = "granted";
          static requestPermission = async () => "granted";
          constructor(title, { body, tag } = {}) {
            window.shownNotifications.push({ title, body, tag, notification: this });
          }
          close() {}
        };
      }, theme);
      const page = await context.newPage();
      page.setDefaultTimeout(10_000);
      const errors = [];
      page.on("pageerror", (err) => errors.push(err.message));
      const section = page.locator('section[aria-labelledby="told-h"]');
      const box = section.getByRole("checkbox", { name: "Reports, when one is ready", exact: true });
      const feedback = page.locator(".save-feedback");
      const boxFocused = () => box.evaluate((el) => document.activeElement === el);
      const until = async (fn, what) => {
        for (const end = Date.now() + 10_000; Date.now() < end; await page.waitForTimeout(50)) if (await fn()) return;
        assert.fail(`timed out: ${what}`);
      };
      const shown = () => page.evaluate(() => window.shownNotifications.map(({ title, body, tag }) => ({ title, body, tag })));
      const saves = [];
      page.on("request", (req) => {
        if (req.url().endsWith("/notify/settings") && "reports" in (req.postDataJSON() || {})) saves.push(req.postDataJSON());
      });
      /** The next request to `/notify/settings` is answered as it was when it was asked, but only on release. */
      async function hold() {
        const asked = Promise.withResolvers();
        const released = Promise.withResolvers();
        let first = true;
        await page.route("**/notify/settings", async (route) => {
          if (!first) return route.fallback();
          first = false;
          const response = await route.fetch();
          asked.resolve();
          await released.promise;
          await route.fulfill({ response }).catch(() => {});
        });
        return { requested: asked.promise, release: released.resolve };
      }
      const failOnce = () => page.route("**/notify/settings", (route) => route.fulfill({ status: 503, json: { error: { message: "datastore unavailable" } } }), { times: 1 });
      const open = async () => {
        await page.goto("about:blank");
        await page.goto(`${site}/#/notifications`);
      };

      await page.goto(`${site}/#/`);
      await page.getByLabel("Email", { exact: true }).fill(email);
      await page.getByLabel("Password", { exact: true }).fill(password);
      await page.getByRole("button", { name: "Sign in", exact: true }).click();
      await page.locator('section[aria-labelledby="reports-h"]').waitFor();

      // The setting's first read fails: the page says so and the box cannot be changed, so a choice that
      // was not read is never shown as off. "Try again" reads it, and hands its focus to the box.
      await failOnce();
      await open();
      await section.getByText(/Your choice could not be read: datastore unavailable/).waitFor();
      assert.ok(await box.isDisabled());
      await section.getByRole("button", { name: "Try again", exact: true }).click();
      await until(() => box.isEnabled(), "the box is usable once its setting is read");
      assert.equal(await section.getByRole("alert").count(), 0);
      await until(boxFocused, "focus on the box after Try again goes");
      assert.equal(await box.isChecked(), false, "off until a person turns it on");
      assert.ok(await section.getByRole("checkbox", { name: /Questions waiting on you/ }).isDisabled(), "questions are always told");

      // While the read is on its way the box waits too.
      const reading = await hold();
      await open();
      await reading.requested;
      await section.getByText("Reading your choice…", { exact: true }).waitFor();
      assert.ok(await box.isDisabled());
      reading.release();
      await until(() => box.isEnabled(), "the box is usable once its setting is read");
      await page.unroute("**/notify/settings");

      // Ticking it saves it, says so, and keeps the keyboard where it was.
      await box.focus();
      await page.keyboard.press("Space");
      await feedback.getByText("Saved. You will be told when a report is ready.", { exact: true }).waitFor();
      assert.deepEqual(saves, [{ reports: true }]);
      assert.equal(await saved(), true);
      assert.ok(await box.isChecked());
      assert.ok(await boxFocused());
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), "nothing overflows the page");

      // A report finished on the emulator shows in this tab, and clicking it opens the report.
      const first = await finishReport("Reservoir A");
      await until(async () => (await shown()).length === 1, "a notification for the finished report");
      assert.deepEqual(await shown(), [{ title: "Report ready · Water readings", body: "Reservoir A: Steady", tag: first }]);
      await page.evaluate(() => window.shownNotifications[0].notification.onclick());
      await page.waitForURL(`**/#/b/${board}/d/${first}`);
      await page.getByRole("heading", { name: "Reservoir A" }).first().waitFor();

      // A save that fails says so and puts the box back to what is saved, and can be made again.
      await open();
      await until(() => box.isChecked(), "the saved choice is read back");
      saves.length = 0;
      await failOnce();
      await box.click();
      await feedback.getByRole("alert").getByText("Not saved: datastore unavailable", { exact: true }).waitFor();
      assert.ok(await box.isChecked(), "the box shows what is saved");
      assert.equal(await saved(), true);
      await box.click();
      await feedback.getByText("Saved. You will not be told about reports.", { exact: true }).waitFor();
      assert.equal(await saved(), false);
      assert.deepEqual(saves, [{ reports: false }, { reports: false }]);

      // Turned off, a finished report is unread as before and shows nothing.
      await finishReport("Reservoir B");
      await page.waitForTimeout(1500);
      assert.equal((await shown()).length, 0);

      // Changed twice while the first save is on its way: each is sent once, in order, and the last stays.
      saves.length = 0;
      const slow = await hold();
      await box.click();
      await slow.requested;
      await box.click();
      await page.waitForTimeout(200);
      assert.deepEqual(saves, [{ reports: true }], "one save at a time");
      assert.equal(await box.isChecked(), false);
      slow.release();
      await feedback.getByText("Saved. You will not be told about reports.", { exact: true }).waitFor();
      assert.deepEqual(saves, [{ reports: true }, { reports: false }]);
      assert.equal(await saved(), false);
      assert.equal(await box.isChecked(), false);
      await page.unroute("**/notify/settings");

      // The page left while a save is on its way: the save lands, and the page reads it when it is back.
      saves.length = 0;
      const leaving = await hold();
      await box.click();
      await leaving.requested;
      await page.goto(`${site}/#/`);
      await page.locator('section[aria-labelledby="reports-h"]').waitFor();
      leaving.release();
      await until(saved, "the save made before leaving landed");
      await page.unroute("**/notify/settings");
      await page.goto(`${site}/#/notifications`);
      await until(() => box.isChecked(), "the saved choice is read back");
      assert.deepEqual(saves, [{ reports: true }]);
      assert.deepEqual(errors, []);
      console.log(`Report notifications: failed and held reads, save on change with focus, a tab notification and its link, failed and overlapping saves, leaving mid-save passed at ${width}px (${theme}).`);
    } finally {
      await context.close();
      await api("/notify/settings", { reports: false });
      await api("/projects/delete", { project_id: board, confirm: board });
    }
  }
} finally {
  await browser.close();
}
