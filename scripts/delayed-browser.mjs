#!/usr/bin/env node
// Optional browser E2E: run npm run setup, npm run demo and npm run dev on the emulator.
// DUTYBOARD_PLAYWRIGHT_MODULE can point at an already installed Playwright index.mjs.
import assert from "node:assert/strict";
const { chromium } = await import(process.env.DUTYBOARD_PLAYWRIGHT_MODULE || "playwright");
const base = process.env.ALTENGINE_URL || "http://127.0.0.1:9191";
assert.match(base, /^http:\/\/(localhost|127\.0\.0\.1):/, "browser test is emulator-only");
const site = `http://127.0.0.1:${process.env.DUTYBOARD_PORT || 5173}`;
const email = process.env.DUTYBOARD_DEMO_EMAIL || "demo@dutyboard.test";
const password = process.env.DUTYBOARD_DEMO_PASSWORD || "dutyboard-demo-account";
const auth = await fetch(`${base}/v1/auth/dutyboard-auth/signin`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ identifier: email, password }) }).then(r => r.json());
assert.ok(auth.id_token, "seed demo account first");
async function api(path, body) {
  const res = await fetch(`${base}/fn/dutyboard/board${path}`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${auth.id_token}` }, body: JSON.stringify(body) });
  assert.ok(res.ok, `${path}: ${res.status}`);
  return res.json();
}
const board = `delayed-browser-${Date.now()}`;
await api("/projects/create", { project_id: board, name: "Delayed browser checks" });
const browser = await chromium.launch({ headless: true });
try {
  for (const [width, theme] of [[1280, "light"], [390, "dark"]]) {
    const context = await browser.newContext({ viewport: { width, height: 900 }, reducedMotion: "reduce" });
    await context.addInitScript(theme => localStorage.setItem("dutyboard.theme", theme), theme);
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", err => errors.push(err.message));
    await page.goto(`${site}/#/b/${board}`);
    await page.getByLabel("Email", { exact: true }).fill(email);
    await page.getByLabel("Password", { exact: true }).fill(password);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await page.getByRole("button", { name: "Add duty", exact: true }).click();
    const form = page.getByRole("dialog", { name: "New duty", exact: true });
    const title = `Delayed UI ${width}`;
    await form.getByLabel("Title", { exact: true }).fill(title);
    await form.getByLabel("Brief", { exact: true }).fill("Retry once after the specified delay.");
    await form.locator("summary").filter({ hasText: "More options" }).click();
    await form.getByLabel("Priority", { exact: true }).selectOption("delayed");
    const seconds = form.getByLabel("Delay in seconds", { exact: true });
    await seconds.focus();
    assert.equal(await seconds.evaluate(e => e === document.activeElement), true);
    for (const invalid of ["", "0", "1.5", "31536001"]) {
      await seconds.fill(invalid);
      assert.equal(await seconds.evaluate(e => e.checkValidity()), false, invalid);
    }
    await seconds.fill("5");
    await seconds.scrollIntoViewIfNeeded();
    await page.screenshot({ path: `/tmp/delayed-form-${width}-${theme}.png` });
    const response = page.waitForResponse(r => r.url().endsWith("/duty/enqueue"));
    await form.getByRole("button", { name: "Add to the queue", exact: true }).click();
    const created = await (await response).json();
    assert.equal(created.delay_seconds, 5);
    await form.waitFor({ state: "hidden" });
    const card = page.locator("article.duty").filter({ hasText: title });
    await card.getByText(/Available in/).waitFor();
    assert.match(await card.innerText(), /5 seconds/);
    await card.getByText(/Delay elapsed/).waitFor({ timeout: 10000 });
    await page.goto(`${site}/#/b/${board}/d/${created.duty_id}`);
    await page.getByRole("button", { name: "Edit", exact: true }).click();
    assert.equal(await page.getByLabel("Priority", { exact: true }).inputValue(), "delayed");
    await page.getByLabel("Title", { exact: true }).fill(`${title} retained`);
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await page.getByRole("button", { name: "Edit", exact: true }).waitFor();
    const retained = await api("/duty/get", { duty_id: created.duty_id });
    assert.equal(retained.duty.eligible_at, created.eligible_at);
    await page.screenshot({ path: `/tmp/delayed-${width}-${theme}.png`, fullPage: true });
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), "no page overflow");
    await page.getByRole("button", { name: "Edit", exact: true }).click();
    await page.getByLabel("Priority", { exact: true }).selectOption("next");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await page.getByRole("button", { name: "Edit", exact: true }).waitFor();
    assert.equal((await api("/duty/get", { duty_id: created.duty_id })).duty.eligible_at, null);
    await page.getByRole("button", { name: "Edit", exact: true }).click();
    assert.equal(await page.getByLabel("Priority", { exact: true }).locator('option[value="delayed"]').count(), 0);
    await page.goto(`${site}/#/b/${board}`);
    await page.getByRole("button", { name: "Add duty", exact: true }).click();
    await form.getByLabel("Title", { exact: true }).fill(`Ordinary UI ${width}`);
    await form.getByLabel("Brief", { exact: true }).fill("Ordinary work");
    await form.locator("summary").filter({ hasText: "More options" }).click();
    await form.getByLabel("Priority", { exact: true }).selectOption("delayed");
    await seconds.fill("60");
    await form.getByLabel("Priority", { exact: true }).selectOption("next");
    assert.equal(await seconds.count(), 0);
    // A rejected request stays editable and explains the failure.
    await page.route("**/duty/enqueue", route => route.fulfill({ status: 400, contentType: "application/json", body: JSON.stringify({ error: { message: "Test filing error" } }) }), { times: 1 });
    await form.getByRole("button", { name: "Add to the queue", exact: true }).click();
    await form.getByRole("alert").filter({ hasText: "Test filing error" }).waitFor();
    const ordinaryResponse = page.waitForResponse(r => r.url().endsWith("/duty/enqueue"));
    await form.getByRole("button", { name: "Add to the queue", exact: true }).click();
    const ordinary = await (await ordinaryResponse).json();
    assert.equal(ordinary.eligible_at, null);
    await form.waitFor({ state: "hidden" });
    // Resolutions can change priority while the shared claim gate preserves the deadline.
    const pending = await api("/duty/enqueue", { project_id: board, title: "Pending after resolution", brief: "Wait once", priority: "delayed", delay_seconds: 60 });
    await api("/duty/update", { duty_id: pending.duty_id, status: "needs_decision" });
    await api("/duty/resolve", { duty_id: pending.duty_id, resolution_text: "Continue when eligible" });
    await page.goto(`${site}/#/b/${board}/d/${pending.duty_id}`);
    await page.getByRole("button", { name: "Edit", exact: true }).click();
    assert.equal(await page.getByLabel("Priority", { exact: true }).inputValue(), "keep_delay");
    await page.getByLabel("Title", { exact: true }).fill("Pending deadline retained");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await page.getByRole("button", { name: "Edit", exact: true }).waitFor();
    const stillPending = (await api("/duty/get", { duty_id: pending.duty_id })).duty;
    assert.equal(stillPending.eligible_at, pending.eligible_at);
    assert.equal(stillPending.priority, "immediate_blocker");
    await page.getByRole("button", { name: "Edit", exact: true }).click();
    await page.getByLabel("Priority", { exact: true }).selectOption("immediate_blocker");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await page.getByRole("button", { name: "Edit", exact: true }).waitFor();
    assert.equal((await api("/duty/get", { duty_id: pending.duty_id })).duty.eligible_at, null);
    assert.deepEqual(errors, []);
    await context.close();
    console.log(`Browser ${width}px ${theme}: validation, keyboard label, filing, elapsed display, retain/remove, ordinary regression and error recovery passed.`);
  }
} finally {
  await browser.close();
  await api("/projects/delete", { project_id: board, confirm: board });
}
