#!/usr/bin/env node
// Use the emulator with npm run setup, npm run demo and npm run dev.
// DUTYBOARD_PLAYWRIGHT_MODULE can point to the installed Playwright index.mjs.
import assert from "node:assert/strict";

const { chromium } = await import(process.env.DUTYBOARD_PLAYWRIGHT_MODULE || "playwright");
const base = process.env.ALTENGINE_URL || "http://127.0.0.1:9191";
assert.match(base, /^http:\/\/(localhost|127\.0\.0\.1):/, "browser test is emulator-only");
const site = `http://localhost:${process.env.DUTYBOARD_PORT || 5173}`;
const email = process.env.DUTYBOARD_DEMO_EMAIL || "demo@dutyboard.test";
const password = process.env.DUTYBOARD_DEMO_PASSWORD || "dutyboard-demo-account";
const auth = await fetch(`${base}/v1/auth/dutyboard-auth/signin`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ identifier: email, password }),
  signal: AbortSignal.timeout(10_000),
}).then((r) => r.json());
assert.ok(auth.id_token, "seed demo account first");

async function api(path, body, token = auth.id_token) {
  const res = await fetch(`${base}/fn/dutyboard/board${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(10_000),
  });
  assert.ok(res.ok, `${path}: ${res.status}: ${res.ok ? "" : await res.text()}`);
  return res.json();
}

const board = `desk-check-${Date.now()}`;
const name = "Desk browser check";
const deskKey = `${board}:`;
await api("/projects/create", {
  project_id: board, name,
  profile: { workspace: "files" },
  runner: { parallel: 4 },
});
const enqueue = async (title) => (await api("/duty/enqueue", { project_id: board, title, brief: "Desk browser fixture" })).duty_id;
const first = await enqueue("First in the tray");
const second = await enqueue("Second in the tray");
for (let i = 3; i <= 22; i++) await enqueue(`Tray duty ${i}`);

const device = await api("/connect/start", { name: "Desk browser machine", os: "linux", arch: "amd64", cli_version: "2.70.0" }, null);
await api("/connect/approve", { user_code: device.user_code });
const machine = await api("/connect/poll", { device_code: device.device_code }, null);
await api("/machine/link", { project_id: board, setup: false }, machine.machine_key);

async function claim(title, agentId) {
  const { token } = await api("/tokens/mint", { project_id: board, name: agentId, default_agent_id: agentId });
  const dutyId = await enqueue(title);
  await api("/duty/claim", { duty_id: dutyId, agent_id: agentId }, token);
  return { dutyId, token };
}

const { dutyId: limited } = await claim("Work with a usage limit", "desk-limited");
const { dutyId: working } = await claim("Second working duty", "desk-working");
await api("/machine/state", { project_id: board, runs: [
  { duty_id: limited, state: "limited" },
  { duty_id: working, state: "working", detail: "Checking the tray" },
] }, machine.machine_key);

const scheduleBoard = `${board}-schedule`;
const scheduleDesk = `${scheduleBoard}:duty-officer`;
await api("/projects/create", { project_id: scheduleBoard, name: "On call desk check", roster: "software" });
await api("/schedules/create", { project_id: scheduleBoard, title: "Recurring desk check", brief: "On call fixture", cron: "0 9 * * *", tz: "UTC" });
await api("/duty/enqueue", { project_id: scheduleBoard, title: "One duty in the tray", brief: "A short tray" });
const emptyBoard = `${board}-empty`;
await api("/projects/create", { project_id: emptyBoard, name: "Empty desk check" });

async function tabTo(page, locator) {
  for (let n = 0; n < 120; n++) {
    if (await locator.evaluate((el) => el === document.activeElement)) return;
    await page.keyboard.press("Tab");
  }
  assert.fail(`Could not reach ${locator} with Tab`);
}
async function focused(locator) {
  await locator.evaluate((el) => {
    if (document.activeElement !== el) throw new Error(`Unexpected focus: ${document.activeElement?.outerHTML.slice(0, 200)}`);
  });
}
function routeOf(page) {
  return new URL(page.url().split("#")[1], site);
}
async function deskCheck(page, { all, width, theme }) {
  const path = all ? "/office" : `/b/${board}/office`;
  const question = `Desk question ${all ? "all" : "one"} ${width} ${theme}`;
  const { dutyId, token } = await claim(question, "desk-question");
  await api("/duty/checkpoint", {
    duty_id: dutyId, agent_id: "desk-question", kind: "question", set_status: "needs_decision",
    message: "Which option should we use?", suggested_options: ["Use the first option", "Use the second option"],
  }, token);
  const duty = page.getByRole("dialog", { name: "Duty", exact: true });
  await page.goto(`${site}/#${path}?duty=${working}${all ? `&on=${board}` : ""}`);
  await duty.getByRole("heading", { name: "Second working duty", exact: true }).waitFor();
  assert.equal(await page.locator("dialog[open]").count(), 1);
  await page.keyboard.press("Escape");
  await duty.waitFor({ state: "detached" });

  await page.goto(`${site}/#${path}?keep=1`);
  const cube = page.locator(`a[data-desk="${deskKey}"]`);
  await cube.waitFor();
  assert.match(await cube.getAttribute("aria-label"), /waiting on you about.*open desk$/);
  const browserHandlesClick = await cube.evaluate((link) => {
    let allowed;
    link.addEventListener("click", (event) => {
      allowed = !event.defaultPrevented;
      event.preventDefault();
    }, { once: true });
    link.dispatchEvent(new MouseEvent("click", { cancelable: true, ctrlKey: true }));
    return allowed;
  });
  assert.equal(browserHandlesClick, true, "the desk handler leaves a modified click to the browser");

  // Follow the cubicle URL in a separate tab without running the in-page click handler.
  const href = await cube.evaluate((link) => link.href);
  const newTab = await page.context().newPage();
  try {
    await newTab.goto(href);
    await newTab.getByRole("dialog", { name: "Agent", exact: true }).waitFor();
    assert.equal(routeOf(newTab).pathname, path);
    assert.equal(routeOf(newTab).searchParams.get("desk"), deskKey);
    assert.equal(routeOf(page).searchParams.has("desk"), false);
  } finally {
    await newTab.close();
    await page.bringToFront();
  }

  await tabTo(page, cube);
  await page.keyboard.press("Enter");
  const desk = page.getByRole("dialog", { name: "Agent", exact: true });
  await desk.waitFor();
  assert.equal(routeOf(page).searchParams.get("desk"), deskKey);
  assert.equal(routeOf(page).searchParams.get("keep"), "1");
  assert.equal(await desk.getByText(name, { exact: true }).count(), all ? 1 : 0);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width);
  assert.equal(await desk.locator("label").evaluate((label) => label.control?.closest("dialog") === label.closest("dialog")), true);
  const tray = desk.locator("section").filter({ has: page.getByRole("heading", { name: "In tray · 22" }) });
  assert.equal(await tray.getByRole("link").count(), 20, (await desk.getByRole("heading").allTextContents()).join(", "));
  assert.match(await tray.getByRole("link").nth(0).getAttribute("href"), new RegExp(first + "$"));
  const card = tray.getByRole("link").nth(1);
  assert.match(await card.getAttribute("href"), new RegExp(second + "$"));
  await tabTo(page, card);
  await page.keyboard.press("Enter");
  await duty.getByRole("heading", { name: "Second in the tray", exact: true }).waitFor();
  assert.equal(routeOf(page).searchParams.get("desk"), deskKey);
  assert.equal(routeOf(page).searchParams.get("on"), all ? board : null);

  await page.keyboard.press("Escape");
  await duty.waitFor({ state: "detached" });
  await focused(card);
  await page.keyboard.press("Escape");
  await desk.waitFor({ state: "detached" });
  await focused(cube);
  assert.equal(routeOf(page).search, "?keep=1");

  await page.keyboard.press("Enter");
  await desk.waitFor();
  await tabTo(page, card);
  await page.keyboard.press("Enter");
  await duty.getByRole("heading", { name: "Second in the tray", exact: true }).waitFor();
  const openPath = all ? "**/projects/list" : "**/board/open";
  const proceed = Promise.withResolvers();
  await page.route(openPath, async (route) => {
    await proceed.promise;
    await route.continue();
  }, { times: 1 });
  try {
    await page.reload();
    await page.getByRole("status").filter({ hasText: /^Loading…$/ }).waitFor();
    assert.equal(await page.locator("dialog[open]").count(), 0);
  } finally {
    proceed.resolve();
  }
  await duty.getByRole("heading", { name: "Second in the tray", exact: true }).waitFor();
  assert.equal(await page.locator("dialog[open]").count(), 2);
  assert.equal(await duty.evaluate((el) => el.contains(document.activeElement)), true);
  await page.keyboard.press("Escape");
  await duty.waitFor({ state: "detached" });
  await desk.waitFor();

  const show = desk.getByRole("button", { name: "Show all 22" });
  await tabTo(page, show);
  await page.keyboard.press("Enter");
  await tray.getByRole("link", { name: /^Tray duty 22\b/ }).waitFor();
  assert.equal(await tray.getByRole("link").count(), 22);
  assert.equal(await show.count(), 0);
  await focused(tray.getByRole("link").nth(20));

  const work = desk.getByRole("link", { name: /^Second working duty\b/ });
  assert.match(await work.textContent(), /Checking the tray/);
  await tabTo(page, work);
  await page.keyboard.press("Enter");
  await duty.getByRole("heading", { name: "Second working duty", exact: true }).waitFor();
  await page.keyboard.press("Escape");
  await duty.waitFor({ state: "detached" });
  const retry = desk.getByRole("button", { name: "Retry now", exact: true });
  await tabTo(page, retry);
  await page.keyboard.press("Enter");
  await desk.getByRole("status").filter({ hasText: /Retry (requested|saved)/ }).waitFor();

  const answer = desk.getByRole("button", { name: "Use the second option", exact: true });
  await answer.waitFor();
  const resolvePath = "**/duty/resolve";
  const landing = page.waitForResponse((response) => response.url().endsWith("/duty/resolve") && response.request().method() === "POST");
  const hold = Promise.withResolvers();
  if (all) await page.route(resolvePath, async (route) => {
    await hold.promise;
    await route.continue();
  }, { times: 1 });
  try {
    await tabTo(page, answer);
    await page.keyboard.press("Enter");
    if (all) {
      await answer.waitFor();
      assert.equal(await answer.isDisabled(), true);
      await page.keyboard.press("Escape");
      await desk.waitFor({ state: "detached" });
    }
  } finally {
    hold.resolve();
  }
  const resolution = await landing;
  assert.ok(resolution.ok(), `Answer returned ${resolution.status()}: ${await resolution.text()}`);
  if (!all) {
    await answer.waitFor({ state: "detached" });
    await desk.getByRole("link", { name: new RegExp(`^${question}`) }).waitFor();
    await page.keyboard.press("Escape");
    await desk.waitFor({ state: "detached" });
  }
  await page.waitForFunction((key) => !document.querySelector(`[data-desk="${key}"]`)?.getAttribute("aria-label").includes("waiting on you"), deskKey);
  await page.locator(".room").filter({ has: cube }).locator(".plate__ask").waitFor({ state: "detached" });

  await api("/duty/update", { duty_id: dutyId, status: "done" });
  console.log(`  ✓ ${path}, ${width}px ${theme}: stacked drawers, focus, reload, new-tab link, tray, Retry now, answer`);
}

const browser = await chromium.launch({ headless: true });
try {
  for (const [width, theme] of [[1280, "light"], [390, "dark"]]) {
    const context = await browser.newContext({ viewport: { width, height: 900 }, reducedMotion: "reduce" });
    try {
      await context.addInitScript((value) => {
        if (location.protocol.startsWith("http")) localStorage.setItem("dutyboard.theme", value);
      }, theme);
      const page = await context.newPage();
      page.setDefaultTimeout(12_000);
      const errors = [];
      page.on("pageerror", (err) => errors.push(err.message));
      await page.goto(`${site}/#/b/${board}/office`);
      await page.getByLabel("Email", { exact: true }).fill(email);
      await page.getByLabel("Password", { exact: true }).fill(password);
      await page.getByRole("button", { name: "Sign in", exact: true }).press("Enter");
      await page.locator(`a[data-desk="${deskKey}"]`).waitFor();
      assert.equal(await page.locator("html").getAttribute("data-theme"), theme);
      for (const all of [false, true]) {
        const office = await context.newPage();
        office.setDefaultTimeout(12_000);
        office.on("pageerror", (err) => errors.push(err.message));
        try {
          await deskCheck(office, { all, width, theme });
        } finally {
          await office.close();
        }
      }

      const scheduleUrl = `${site}/#/b/${scheduleBoard}/office?desk=${scheduleDesk}`;
      await page.goto(scheduleUrl);
      const desk = page.getByRole("dialog", { name: "Duty Officer", exact: true });
      const onCall = desk.getByRole("button", { name: /Recurring desk check/ });
      await onCall.waitFor();
      await desk.getByText("Reads new duties first", { exact: true }).waitFor();
      await desk.getByRole("link", { name: /^One duty in the tray/ }).waitFor();
      assert.equal(await desk.getByRole("button", { name: /^Show all/ }).count(), 0);
      await tabTo(page, onCall);
      await page.keyboard.press("Enter");
      const schedule = page.getByRole("dialog", { name: "Recurring duty", exact: true });
      await schedule.getByText("Recurring desk check", { exact: true }).first().waitFor();
      await page.keyboard.press("Escape");
      await schedule.waitFor({ state: "detached" });
      await focused(onCall);
      assert.equal(routeOf(page).searchParams.get("desk"), scheduleDesk);

      // A pre-schedule-ID server can still tell the desk when to be on call.
      await page.route("**/projects/upcoming", async (route) => {
        const response = await route.fetch();
        const result = await response.json();
        delete result.next[scheduleBoard].schedule_id;
        await route.fulfill({ response, json: result });
      }, { times: 1 });
      await page.reload();
      await desk.getByText(/Recurring desk check/).waitFor();
      assert.equal(await onCall.count(), 0);

      await page.goto(`${site}/#/b/${emptyBoard}/office?desk=${emptyBoard}:`);
      await page.getByRole("dialog", { name: "Agent", exact: true }).getByText("Nothing at this desk. Agent is on a break.").waitFor();
      await page.goto(`${site}/#/office?desk=${emptyBoard}:removed`);
      await page.getByRole("dialog", { name: "Desk", exact: true }).getByText("This desk is not in the office now.").waitFor();
      await page.goto(`${site}/#/office?desk=${emptyBoard}:&desk=${deskKey}`);
      await page.locator(`a[data-desk="${deskKey}"]`).waitFor();
      assert.equal(await page.locator("dialog[open]").count(), 0);
      await page.goto(`${site}/#/b/${emptyBoard}-missing/office?desk=${emptyBoard}-missing:`);
      await page.getByRole("alert").filter({ hasText: /not found/i }).waitFor();
      assert.equal(await page.locator("dialog[open]").count(), 0);
      assert.deepEqual(errors, []);
      console.log(`  ✓ ${width}px ${theme}: on-call, empty, and missing desk states`);
    } finally {
      await context.close();
    }
  }
} finally {
  await browser.close();
}
