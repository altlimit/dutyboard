#!/usr/bin/env node
// Emulator E2E: npm run setup, npm run demo, npm run dev; use an installed Playwright.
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
  assert.ok(res.ok, `${url}: ${res.status}`);
  return res.json();
}
const auth = await post(`${base}/v1/auth/dutyboard-auth/signin`, { identifier: email, password });
const api = (path, body) => post(`${base}/fn/dutyboard/board${path}`, body, auth.id_token);
const browser = await chromium.launch({ headless: true });
const reportBox = scope => scope.getByRole("checkbox", { name: "Its output is a report", exact: true });
const badge = scope => scope.locator(".badge").filter({ hasText: /^report$/ });

try {
  for (const [width, theme] of [[1280, "light"], [390, "dark"]]) {
    const board = `report-${width}-${Date.now()}`;
    await api("/projects/create", { project_id: board, name: "Water readings" });
    const context = await browser.newContext({ viewport: { width, height: 800 }, reducedMotion: "reduce" });
    try {
      await context.addInitScript(theme => {
        if (location.protocol === "http:") localStorage.setItem("dutyboard.theme", theme);
      }, theme);
      const page = await context.newPage();
      page.setDefaultTimeout(10_000);
      const errors = [];
      page.on("pageerror", err => errors.push(err.message));
      const open = async path => {
        await page.goto("about:blank");
        await page.goto(`${site}/#/b/${board}${path}`);
      };
      const fits = async scope => assert.ok(await scope.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
      await open("");
      await page.getByLabel("Email", { exact: true }).fill(email);
      await page.getByLabel("Password", { exact: true }).fill(password);
      await page.getByRole("button", { name: "Sign in", exact: true }).click();
      await page.getByRole("button", { name: "Add duty", exact: true }).click();

      const form = page.getByRole("dialog", { name: "New duty", exact: true });
      const title = "Daily water level";
      await form.getByLabel("Title", { exact: true }).fill(title);
      await form.getByLabel("Brief", { exact: true }).fill("Summarize the water level.");
      const options = form.locator("summary").filter({ hasText: "More options" });
      await options.press("Enter");
      const filingBox = reportBox(form);
      assert.equal(await filingBox.isChecked(), false);
      await filingBox.press("Space");
      assert.equal(await filingBox.isChecked(), true);
      await options.press("Enter");
      assert.match(await options.textContent(), /More options · report/);
      await fits(form);

      const submit = form.getByRole("button", { name: "Add to the queue", exact: true });
      await page.route("**/duty/enqueue", route => route.fulfill({ status: 409, json: { error: { message: "Please try filing again." } } }), { times: 1 });
      await submit.click();
      await form.getByRole("alert").getByText("Please try filing again.").waitFor();
      assert.equal(await form.getByLabel("Title", { exact: true }).inputValue(), title);
      await options.press("Enter");
      assert.equal(await filingBox.isChecked(), true);

      const filing = page.waitForResponse(res => res.url().endsWith("/duty/enqueue") && res.ok());
      await submit.click();
      const { duty_id } = await (await filing).json();
      await form.waitFor({ state: "detached" });
      const card = page.locator("article.duty").filter({ has: page.locator(`a[href="#/b/${board}/d/${duty_id}"]`) });
      await badge(card).waitFor();
      await card.getByRole("link").click();

      const drawer = page.getByRole("dialog", { name: "Duty", exact: true });
      await badge(drawer).waitFor();
      const edit = drawer.getByRole("button", { name: "Edit", exact: true });
      await edit.click();
      const editingBox = reportBox(drawer);
      assert.equal(await editingBox.isChecked(), true);
      await editingBox.press("Space");
      const release = Promise.withResolvers();
      const requested = page.waitForRequest(req => req.url().endsWith("/duty/update"));
      const settled = page.waitForResponse(res => res.url().endsWith("/duty/update"));
      await page.route("**/duty/update", async route => {
        await release.promise;
        const response = await route.fetch({ timeout: 8000 });
        await route.fulfill({ response });
      }, { times: 1 });
      const save = drawer.getByRole("button", { name: "Save", exact: true });
      try {
        await save.click();
        assert.equal((await requested).postDataJSON().report, false);
        await drawer.getByRole("button", { name: "Close", exact: true }).click();
        await drawer.waitFor({ state: "detached" });
        await card.getByRole("link").click();
        await badge(drawer).waitFor();
        await edit.click();
        const draft = drawer.getByLabel("Title", { exact: true });
        await draft.fill("Review of daily water levels");
        release.resolve();
        assert.ok((await settled).ok());
        await badge(drawer).waitFor({ state: "detached" });
        assert.equal(await draft.inputValue(), "Review of daily water levels");
        assert.ok(await draft.evaluate(el => el === document.activeElement));
        const editRequest = page.waitForRequest(req => req.url().endsWith("/duty/update"));
        await save.click();
        assert.equal(Object.hasOwn((await editRequest).postDataJSON(), "report"), false);
        await drawer.getByRole("heading", { name: "Review of daily water levels" }).waitFor();
      } finally {
        release.resolve();
      }
      await drawer.getByRole("button", { name: "Close", exact: true }).click();
      await card.getByText("Review of daily water levels", { exact: true }).waitFor();
      await badge(card).waitFor({ state: "detached" });
      await open(`/d/${duty_id}`);
      const main = page.getByRole("main");
      await main.getByRole("button", { name: "Edit", exact: true }).click();
      assert.equal(await reportBox(main).isChecked(), false);
      await reportBox(main).check();
      await main.getByRole("button", { name: "Save", exact: true }).click();
      await badge(main).waitFor();
      await fits(main);

      await open(`/office?desk=${board}:`);
      const desk = page.getByRole("dialog", { name: "Agent", exact: true });
      await badge(desk.locator("article.duty").filter({ hasText: "Review of daily water levels" })).waitFor();

      await open("/settings?tab=recurring");
      await page.getByRole("button", { name: "Add a recurring duty", exact: true }).click();
      const recurring = page.getByRole("dialog", { name: "New recurring duty", exact: true });
      const scheduleTitle = "Weekly water report";
      await recurring.getByLabel("Title", { exact: true }).fill(scheduleTitle);
      await recurring.getByLabel("What needs doing, every time", { exact: true }).fill("Summarize the week's water levels.");
      assert.equal(await reportBox(recurring).isChecked(), false);
      await reportBox(recurring).check();
      await fits(recurring);
      await recurring.getByRole("button", { name: "Make it recur", exact: true }).click();
      const scheduleRow = page.locator(".schedules > li").filter({ hasText: scheduleTitle });
      await scheduleRow.getByText(/a report each time/).waitFor();
      const { schedules: [schedule] } = await api("/schedules/list", { project_id: board });
      assert.equal(schedule.report, true);
      await open(`/office?schedule=${schedule.schedule_id}`);
      await page.getByRole("dialog", { name: "Recurring duty", exact: true }).getByText("a report each time", { exact: true }).waitFor();

      await open("/settings?tab=recurring");
      await scheduleRow.getByRole("button", { name: "Edit", exact: true }).click();
      const recurringEdit = page.getByRole("dialog", { name: "Recurring duty", exact: true });
      assert.equal(await reportBox(recurringEdit).isChecked(), true);
      // The open draft keeps its checkbox while another client clears the saved flag.
      const independent = await api("/schedules/update", { schedule_id: schedule.schedule_id, report: false });
      assert.equal(independent.schedule.report, false);
      assert.equal(await reportBox(recurringEdit).isChecked(), true);
      const revised = "Weekly water readings";
      await recurringEdit.getByLabel("Title", { exact: true }).fill(revised);
      const savingTitle = page.waitForRequest(req => req.url().endsWith("/schedules/update"));
      await recurringEdit.getByRole("button", { name: "Save", exact: true }).click();
      await recurringEdit.waitFor({ state: "detached" });
      assert.equal(Object.hasOwn((await savingTitle).postDataJSON(), "report"), false);
      const updatedRow = page.locator(".schedules > li").filter({ hasText: revised });
      await updatedRow.waitFor();
      const { schedules: [saved] } = await api("/schedules/list", { project_id: board });
      assert.equal(saved.title, revised);
      assert.equal(saved.report, false);

      await updatedRow.getByRole("button", { name: "Edit", exact: true }).click();
      assert.equal(await reportBox(recurringEdit).isChecked(), false);
      await reportBox(recurringEdit).check();
      await recurringEdit.getByRole("button", { name: "Save", exact: true }).click();
      await updatedRow.getByText(/a report each time/).waitFor();
      assert.equal((await api("/schedules/list", { project_id: board })).schedules[0].report, true);

      const setup = await api("/duty/enqueue", { project_id: board, kind: "setup", title: "Prepare the runner", brief: "Register the tools." });
      await open(`/d/${setup.duty_id}`);
      await main.getByRole("button", { name: "Edit", exact: true }).click();
      await main.getByLabel("Title", { exact: true }).waitFor();
      assert.equal(await reportBox(main).count(), 0);
      assert.deepEqual(errors, []);
      console.log(`Report form, badges, late save, and recurring settings passed at ${width}px (${theme}).`);
    } finally {
      await context.close();
      await api("/projects/delete", { project_id: board, confirm: board });
    }
  }
} finally {
  await browser.close();
}
