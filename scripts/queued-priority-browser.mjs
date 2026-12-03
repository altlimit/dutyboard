#!/usr/bin/env node
// Optional browser E2E: run npm run setup, npm run demo and npm run dev on the emulator.
// DUTYBOARD_PLAYWRIGHT_MODULE can point at an already installed Playwright index.mjs.
import assert from "node:assert/strict";

const { chromium } = await import(process.env.DUTYBOARD_PLAYWRIGHT_MODULE || "playwright");
const base = process.env.ALTENGINE_URL || "http://127.0.0.1:9191";
assert.match(base, /^http:\/\/(localhost|127\.0\.0\.1):\d+$/, "browser test is emulator-only");
const site = `http://localhost:${process.env.DUTYBOARD_PORT || 5173}`;
const email = process.env.DUTYBOARD_DEMO_EMAIL || "demo@dutyboard.test";
const password = process.env.DUTYBOARD_DEMO_PASSWORD || "dutyboard-demo-account";

async function post(url, body, token) {
  const headers = { "content-type": "application/json" };
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await fetch(base + url, {
    method: "POST", headers, body: JSON.stringify(body), signal: AbortSignal.timeout(15_000),
  });
  assert.ok(res.ok, `${url}: ${res.status}`);
  return res.json();
}

const auth = await post("/v1/auth/dutyboard-auth/signin", { identifier: email, password });
const api = (path, body) => post(`/fn/dutyboard/board${path}`, body, auth.id_token);
const getDuty = async duty_id => (await api("/duty/get", { duty_id })).duty;
const enqueue = (project_id, title, priority, extra = {}) =>
  api("/duty/enqueue", { project_id, title, brief: title, priority, ...extra });
const updateUrl = "**/duty/update";
const moving = "Reorder me";

async function openBoard(browser, board, width, theme) {
  const context = await browser.newContext({ viewport: { width, height: 900 } });
  await context.addInitScript(theme => {
    if (location.protocol === "http:") localStorage.setItem("dutyboard.theme", theme);
  }, theme);
  const page = await context.newPage();
  page.setDefaultTimeout(5_000);
  await page.goto(`${site}/#/b/${board}`);
  await page.getByLabel("Email", { exact: true }).fill(email);
  await page.getByLabel("Password", { exact: true }).fill(password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  return page;
}

const queued = page => page.getByRole("region", { name: "Queued", exact: true });
const card = (page, title) => page.locator("article.duty").filter({ has: page.getByText(title, { exact: true }) });
const toggle = (page, destination) => card(page, moving).getByRole("button", { name: `Move to ${destination}`, exact: true });
const pager = page => queued(page).getByRole("button", { name: "Show more", exact: true });

async function waitForOrder(page, titles) {
  await page.waitForFunction(expected => {
    const rows = [...document.querySelectorAll('[aria-labelledby="col-queued"] .duty__title')];
    return expected.every((title, i) => rows[i]?.textContent === title);
  }, titles);
}

async function assertPlacement(page, button, size) {
  const bounds = await button.boundingBox();
  const container = await card(page, moving).boundingBox();
  assert.ok(bounds.width >= size && bounds.height >= size);
  assert.ok(bounds.x + bounds.width > container.x + container.width - 16);
  assert.ok(bounds.y + bounds.height > container.y + container.height - 16);
  assert.equal(await button.evaluate(el => el.closest("a")), null);
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
}

const browser = await chromium.launch({ headless: true });
const boards = [];
try {
  const small = `queue-priority-small-${Date.now()}`;
  await api("/projects/create", { project_id: small, name: "Queue priority working set" });
  boards.push(small);
  const target = await enqueue(small, moving, "backlog");
  await enqueue(small, "Already Next", "next");
  await enqueue(small, "Blocker duty", "immediate_blocker");
  await enqueue(small, "Delayed duty", "delayed", { delay_seconds: 3600 });
  const { duty_id: deadlineId } = await enqueue(small, "Next with deadline", "delayed", { delay_seconds: 3600 });
  const dutiesUrl = "/v1/datastore/dutyboard/ns/_default/col/duties/documents";
  const { documents: [{ key, data: deadline }] } = await post(`${dutiesUrl}/get`, { keys: [deadlineId] }, "dev");
  // A deadline can outlive a priority change made elsewhere. Seed the combination on the emulator.
  await post(dutiesUrl, {
    documents: [{ key, data: { ...deadline, priority: "next" } }],
  }, "dev");
  const { duty_id: doneId } = await enqueue(small, "Finished duty", "next");
  await api("/duty/update", { duty_id: doneId, status: "done" });

  const desktop = await openBoard(browser, small, 1280, "light");
  const errors = [];
  desktop.on("pageerror", err => errors.push(err.message));
  for (const title of ["Blocker duty", "Delayed duty", "Next with deadline", "Finished duty"]) {
    const row = card(desktop, title);
    await row.waitFor();
    assert.equal(await row.getByRole("button", { name: /^Move to / }).count(), 0, title);
  }
  await waitForOrder(desktop, ["Blocker duty", "Already Next"]);
  await assertPlacement(desktop, toggle(desktop, "Next"), 32);
  await desktop.route(updateUrl, route => route.fulfill({
    status: 409, json: { error: { message: "Test priority rejection" } },
  }), { times: 1 });
  await toggle(desktop, "Next").click();
  const alert = card(desktop, moving).getByRole("alert");
  await alert.filter({ hasText: "Test priority rejection" }).waitFor();
  assert.equal((await getDuty(target.duty_id)).priority, "backlog");
  await waitForOrder(desktop, ["Blocker duty", "Already Next"]);

  const stalled = Promise.withResolvers();
  await desktop.route(updateUrl, async route => {
    await stalled.promise;
    await route.abort();
  }, { times: 1 });
  try {
    await toggle(desktop, "Next").click();
    await alert.filter({ hasText: /tim(eout|ed out)/i }).waitFor({ timeout: 18_000 });
    assert.equal(await toggle(desktop, "Next").isEnabled(), true);
    assert.equal((await getDuty(target.duty_id)).priority, "backlog");
  } finally {
    stalled.resolve();
  }

  await card(desktop, moving).getByRole("link").focus();
  await desktop.keyboard.press("Tab");
  assert.equal(await toggle(desktop, "Next").evaluate(el => el === document.activeElement), true);
  const promoted = desktop.waitForResponse(r => r.url().endsWith("/duty/update"));
  await desktop.keyboard.press("Enter");
  const response = await promoted;
  assert.equal(response.status(), 200);
  assert.deepEqual(response.request().postDataJSON(), { duty_id: target.duty_id, priority: "next" });
  await waitForOrder(desktop, ["Blocker duty", moving, "Already Next"]);
  await alert.waitFor({ state: "hidden" });
  assert.equal(await toggle(desktop, "Backlog").evaluate(el => el === document.activeElement), true);
  assert.equal(new URL(desktop.url()).hash, `#/b/${small}`);
  await desktop.reload();
  await toggle(desktop, "Backlog").press("Space");
  await waitForOrder(desktop, ["Blocker duty", "Already Next"]);
  await toggle(desktop, "Next").waitFor();
  await desktop.reload();
  await toggle(desktop, "Next").waitFor();
  assert.equal((await getDuty(target.duty_id)).priority, "backlog");
  assert.equal((await getDuty(deadlineId)).eligible_at, deadline.eligible_at);
  assert.deepEqual(errors, []);
  await desktop.context().close();
  console.log("Desktop working set passed: exclusions, placement, keyboard, focus, rejected and timed-out saves, retry, both directions and reload.");

  const large = `queue-priority-large-${Date.now()}`;
  await api("/projects/create", { project_id: large, name: "Queue priority paged board" });
  boards.push(large);
  const pagedTarget = await enqueue(large, moving, "backlog");
  for (let start = 0; start < 205; start += 25) {
    await Promise.all(Array.from({ length: Math.min(205 - start, 25) }, (_, offset) => {
      const i = start + offset;
      return enqueue(large, `Queue filler ${i}`, i < 33 ? "next" : "backlog");
    }));
  }

  const mobile = await openBoard(browser, large, 390, "dark");
  mobile.on("pageerror", err => errors.push(err.message));
  await pager(mobile).waitFor();
  assert.equal(await queued(mobile).locator("article.duty").count(), 12);
  assert.equal(await card(mobile, moving).count(), 0);
  await pager(mobile).click();
  await pager(mobile).click();
  await toggle(mobile, "Next").waitFor();
  assert.equal(await queued(mobile).locator("article.duty").count(), 36);
  await assertPlacement(mobile, toggle(mobile, "Next"), 44);

  // Hold the real update at the transport, try a second activation, and switch lanes while saving.
  const release = Promise.withResolvers();
  let attempts = 0;
  await mobile.route(updateUrl, async route => {
    attempts += 1;
    await release.promise;
    await route.continue();
  });
  const sent = mobile.waitForRequest(r => r.url().endsWith("/duty/update"));
  await toggle(mobile, "Next").click();
  await sent;
  const refreshed = mobile.waitForResponse(r => {
    if (!r.url().endsWith("/col/duties/query")) return false;
    return r.request().postDataJSON().where?.some(field => field.field === "status" && field.value === "queued");
  });
  try {
    assert.equal(await toggle(mobile, "Next").getAttribute("aria-disabled"), "true");
    assert.equal(await pager(mobile).isDisabled(), true);
    await toggle(mobile, "Next").dispatchEvent("click");
    await mobile.getByRole("button", { name: /^Done\b/ }).click();
    await queued(mobile).waitFor({ state: "hidden" });
  } finally {
    release.resolve();
  }
  await refreshed;
  assert.equal(attempts, 1);
  await mobile.unroute(updateUrl);
  await mobile.getByRole("button", { name: /^Queued\b/ }).click();
  await waitForOrder(mobile, [moving]);
  assert.equal(await queued(mobile).locator("article.duty").count(), 36);
  await mobile.reload();
  await waitForOrder(mobile, [moving]);
  assert.equal(await queued(mobile).locator("article.duty").count(), 12);

  const finishPaging = Promise.withResolvers();
  const queueQuery = "**/col/duties/query";
  await mobile.route(queueQuery, async route => {
    if (route.request().postDataJSON().cursor) await finishPaging.promise;
    await route.continue();
  });
  const pageRequest = mobile.waitForRequest(r => r.url().endsWith("/col/duties/query") && r.postDataJSON()?.cursor);
  const updatesDuringPaging = [];
  const recordUpdate = r => { if (r.url().endsWith("/duty/update")) updatesDuringPaging.push(r); };
  mobile.on("request", recordUpdate);
  await pager(mobile).click();
  await pageRequest;
  try {
    assert.equal(await toggle(mobile, "Backlog").getAttribute("aria-disabled"), "true");
    await toggle(mobile, "Backlog").dispatchEvent("click");
  } finally {
    finishPaging.resolve();
  }
  await pager(mobile).waitFor();
  assert.equal(await queued(mobile).locator("article.duty").count(), 24);
  assert.equal(updatesDuringPaging.length, 0);
  mobile.off("request", recordUpdate);
  await mobile.unroute(queueQuery);
  await toggle(mobile, "Backlog").press("Enter");
  await card(mobile, moving).waitFor({ state: "hidden" });
  await mobile.waitForFunction(() => document.activeElement?.classList.contains("column__more"));
  assert.equal((await getDuty(pagedTarget.duty_id)).priority, "backlog");
  assert.equal(new URL(mobile.url()).hash, `#/b/${large}`);
  await pager(mobile).click();
  await toggle(mobile, "Next").waitFor();
  assert.equal(await queued(mobile).locator("article.duty").count(), 36);
  assert.equal(await queued(mobile).locator(".duty__title").nth(33).textContent(), moving);
  assert.deepEqual(errors, []);
  await mobile.context().close();
  console.log("390px paged board passed: tap target, in-flight lane switch, duplicate guard, page depth, both directions and rediscovery through paging.");
} finally {
  await browser.close();
  for (const project_id of boards) await api("/projects/delete", { project_id, confirm: project_id });
}
