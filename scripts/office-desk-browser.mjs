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

async function claim(title, agentId, projectId = board) {
  const { token } = await api("/tokens/mint", { project_id: projectId, name: agentId, default_agent_id: agentId });
  const { duty_id: dutyId } = await api("/duty/enqueue", { project_id: projectId, title, brief: "Desk browser fixture" });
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
const { duty_id: scheduledRun } = await api("/duty/enqueue", { project_id: scheduleBoard, title: "One duty in the tray", brief: "A short tray" });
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

async function signIn(page, path, identifier = email) {
  await page.goto(`${site}/#${path}`);
  await page.getByLabel("Email", { exact: true }).fill(identifier);
  await page.getByLabel("Password", { exact: true }).fill(password);
  await page.getByRole("button", { name: "Sign in", exact: true }).press("Enter");
}

async function parkQuestion(dutyId, agentId, token) {
  await api("/duty/checkpoint", {
    duty_id: dutyId, agent_id: agentId, kind: "question", set_status: "needs_decision",
    message: "Which option should we use?", suggested_options: ["Use the first option", "Use the second option"],
  }, token);
}

async function ask(title, agentId, projectId = board) {
  const { dutyId, token } = await claim(title, agentId, projectId);
  await parkQuestion(dutyId, agentId, token);
  return dutyId;
}

async function deskCheck(page, { all, width, theme }) {
  const path = all ? "/office" : `/b/${board}/office`;
  const question = `Desk question ${all ? "all" : "one"} ${width} ${theme}`;
  const dutyId = await ask(question, "desk-question");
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
    await newTab.goto(`${href}&duty=${second}${all ? `&on=${board}` : ""}`);
    const bookmarkedDuty = newTab.getByRole("dialog", { name: "Duty", exact: true });
    const bookmarkedDesk = newTab.getByRole("dialog", { name: "Agent", exact: true });
    await bookmarkedDuty.getByRole("heading", { name: "Second in the tray", exact: true }).waitFor();
    assert.equal(await newTab.locator("dialog[open]").count(), 2);
    await newTab.keyboard.press("Escape");
    await bookmarkedDuty.waitFor({ state: "detached" });
    await bookmarkedDesk.waitFor();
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
  await page.goBack();
  await desk.waitFor({ state: "detached" });
  await focused(cube);
  assert.equal(routeOf(page).search, "?keep=1");

  await page.goto(`${site}/#${path}?desk=${encodeURIComponent(deskKey)}&keep=%31&filter=left+right&filter=next`);
  await desk.waitFor();
  const encodedDesk = await page.evaluate(() => history.state.current);
  assert.match(encodedDesk, /%3A/);
  await tabTo(page, card);
  await page.keyboard.press("Enter");
  await duty.getByRole("heading", { name: "Second in the tray", exact: true }).waitFor();
  await page.keyboard.press("Escape");
  await duty.waitFor({ state: "detached" });
  await focused(card);
  assert.equal(await page.evaluate(() => history.state.current), encodedDesk, "Escape returns to the encoded desk entry");
  assert.deepEqual(routeOf(page).searchParams.getAll("filter"), ["left right", "next"]);
  await page.goBack();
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

  const answerCard = desk.locator(".ask").filter({ has: page.getByRole("link", { name: question, exact: true }) });
  const answer = answerCard.getByRole("button", { name: "Use the second option", exact: true });
  const loadOptions = answerCard.getByRole("button", { name: "Show answer options" });
  await answer.or(loadOptions).first().waitFor();
  if (await loadOptions.isVisible()) {
    await tabTo(page, loadOptions);
    await page.keyboard.press("Enter");
  }
  await answer.waitFor();
  const resolvePath = "**/duty/resolve";
  const landing = page.waitForResponse((response) => response.url().endsWith("/duty/resolve") && response.request().method() === "POST")
    .then((response) => ({ response }), (error) => ({ error }));
  const hold = Promise.withResolvers();
  let posts = 0;
  await page.route(resolvePath, async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    posts++;
    await hold.promise;
    await route.continue();
  });
  try {
    if (all) {
      await tabTo(page, answer);
      await page.keyboard.press("Enter");
      await answer.waitFor();
      assert.equal(await answer.isDisabled(), true);
      await page.keyboard.press("Escape");
      await desk.waitFor({ state: "detached" });
      await tabTo(page, cube);
      await page.keyboard.press("Enter");
      await desk.waitFor();
      assert.equal(await answer.isDisabled(), true, "reopening shares the pending write");
      const box = answerCard.getByRole("textbox", { name: "Your answer" });
      await tabTo(page, box);
      await page.keyboard.type("Another answer while the first is pending.");
      await page.keyboard.press("Enter");
      await page.keyboard.press("Escape");
      await desk.waitFor({ state: "detached" });
    } else {
      const box = answerCard.getByRole("textbox", { name: "Your answer" });
      await tabTo(page, box);
      await page.keyboard.type("Use the second option, please.");
      await page.keyboard.press("Enter");
      await answerCard.getByRole("button", { name: "Sending…" }).waitFor();
      await page.keyboard.press("Enter");
      await page.keyboard.press("Enter");
    }
  } finally {
    hold.resolve();
  }
  const { response: resolution, error: landingError } = await landing;
  if (landingError) throw landingError;
  assert.ok(resolution.ok(), `Answer returned ${resolution.status()}: ${await resolution.text()}`);
  if (!all) {
    await answerCard.waitFor({ state: "detached" });
    await desk.getByRole("link", { name: new RegExp(`^${question}`) }).waitFor();
    await focused(desk.getByRole("button", { name: "Close", exact: true }));
    await page.keyboard.press("Escape");
    await desk.waitFor({ state: "detached" });
  }
  assert.equal(posts, 1, "the answer sent exactly one POST");
  await page.waitForFunction((key) => !document.querySelector(`[data-desk="${key}"]`)?.getAttribute("aria-label").includes("waiting on you"), deskKey);
  await page.locator(".room").filter({ has: cube }).locator(".plate__ask").waitFor({ state: "detached" });

  await api("/duty/update", { duty_id: dutyId, status: "done" });
  console.log(`  ✓ ${path}, ${width}px ${theme}: stacked drawers, focus, reload, new-tab link, tray, Retry now, answer`);
}

async function acceptedAnswerCheck(page) {
  const title = "Answer reconciliation";
  const agentId = "desk-reconcile";
  const { dutyId, token } = await claim(title, agentId);
  await parkQuestion(dutyId, agentId, token);
  await page.goto(`${site}/#/b/${board}/office`);
  const cube = page.locator(`a[data-desk="${deskKey}"]`);
  await tabTo(page, cube);
  await page.keyboard.press("Enter");
  const desk = page.getByRole("dialog", { name: "Agent", exact: true });
  const card = desk.locator(".ask").filter({ has: page.getByRole("link", { name: title, exact: true }) });
  const box = card.getByRole("textbox", { name: "Your answer" });
  const send = card.getByRole("button", { name: "Send", exact: true });
  const saved = card.getByRole("status").filter({ hasText: "Response saved" });
  const resolvePath = "**/duty/resolve";
  const isAnswer = (request) => request.method() === "POST" && request.url().endsWith("/duty/resolve");
  const postAndEnter = async () => {
    const [response] = await Promise.all([
      page.waitForResponse((response) => isAnswer(response.request())),
      page.keyboard.press("Enter"),
    ]);
    assert.equal(response.status(), 200);
  };
  const posts = [];
  page.on("request", (request) => {
    if (isAnswer(request)) posts.push(request.postDataJSON().resolution_text);
  });

  await page.route(resolvePath, (route) => route.abort(), { times: 1 });
  await tabTo(page, box);
  await page.keyboard.type("Save the first answer once.");
  await page.keyboard.press("Enter");
  await card.getByRole("alert").waitFor();
  assert.equal(await send.isEnabled(), true, "a failed answer can be retried");

  const hold = Promise.withResolvers();
  await page.route("**/col/duties/query", async (route) => {
    if (route.request().postDataJSON().where.some((field) => field.field === "status" && field.op === "in")) {
      await hold.promise;
    }
    await route.continue();
  });
  try {
    await postAndEnter();
    await saved.waitFor();
    assert.equal(await send.isDisabled(), true, "the accepted answer stays locked until reconciliation");
    await page.keyboard.press("Enter");
    await page.keyboard.press("Escape");
    await desk.waitFor({ state: "detached" });
    const floorCard = page.locator(".waiting .ask").filter({ has: page.getByRole("link", { name: title, exact: true }) });
    const floorBox = floorCard.getByRole("textbox", { name: "Your answer" });
    await tabTo(page, floorBox);
    await page.keyboard.type("The floor must not submit a duplicate.");
    await page.keyboard.press("Enter");
    await tabTo(page, cube);
    await page.keyboard.press("Enter");
    await saved.waitFor();
    assert.deepEqual(posts, ["Save the first answer once.", "Save the first answer once."], "only the failed write and its retry sent POSTs");

    // Re-ask with identical wording before the floor ever sees an intermediate queued row.
    await api("/duty/claim", { duty_id: dutyId, agent_id: agentId }, token);
    await parkQuestion(dutyId, agentId, token);
  } finally {
    hold.resolve();
  }
  await saved.waitFor({ state: "detached" });
  assert.equal(await box.inputValue(), "", "the next question starts with a clean answer");
  await tabTo(page, box);
  await page.keyboard.type("Answer the next question once.");
  await postAndEnter();
  await card.waitFor({ state: "detached" });
  const queued = desk.getByRole("link", { name: new RegExp(`^${title}`) });
  await tabTo(page, queued);
  await page.keyboard.press("Enter");
  const timeline = page.getByRole("dialog", { name: "Duty", exact: true }).locator(".entry--resolution");
  await timeline.filter({ hasText: "Answer the next question once." }).waitFor();
  assert.equal(await timeline.count(), 2, "there is one resolution per question");
  assert.equal(await timeline.filter({ hasText: "Save the first answer once." }).count(), 1);
  await api("/duty/update", { duty_id: dutyId, status: "done" });
  console.log("  ✓ an accepted answer stays locked across cards, a failed answer retries, and a later identical question can be answered");
}

async function liveOpenerCheck(page) {
  const title = "Second in the tray";
  await page.goto(`${site}/#/b/${board}/office`);
  await page.getByRole("status").filter({ hasText: /^Live$/ }).waitFor({ timeout: 20_000 });
  const cube = page.locator(`a[data-desk="${deskKey}"]`);
  await tabTo(page, cube);
  await page.keyboard.press("Enter");
  const desk = page.getByRole("dialog", { name: "Agent", exact: true });
  const card = desk.getByRole("link", { name: new RegExp(`^${title}`) });
  await tabTo(page, card);
  await page.keyboard.press("Enter");
  const duty = page.getByRole("dialog", { name: "Duty", exact: true });
  await duty.getByRole("heading", { name: title, exact: true }).waitFor();
  await api("/duty/update", { duty_id: second, status: "done" });
  // The desk is inert while the child is open, so check the actual DOM rather than its roles.
  await page.locator(`dialog[aria-label="Agent"] a[href$="${second}"]`).waitFor({ state: "detached" });
  assert.equal(await duty.isVisible(), true);
  await page.keyboard.press("Escape");
  await duty.waitFor({ state: "detached" });
  await focused(desk.getByRole("button", { name: "Close", exact: true }));
  console.log("  ✓ after a live update removes the child panel's opening card, Escape focuses Close in the desk");
}

async function questionReadsCheck(page) {
  const projectId = `${board}-questions`;
  await api("/projects/create", { project_id: projectId, name: "Questions desk check" });
  const ids = [];
  for (let i = 1; i <= 12; i++) ids.push(await ask(`Question ${i}`, "desk-many", projectId));

  const reads = [];
  page.on("request", (request) => {
    if (request.method() === "POST" && request.url().endsWith("/col/threads/query")) {
      reads.push(request.postDataJSON().where[0].value);
    }
  });
  await page.goto(`${site}/#/b/${projectId}/office`);
  const optionName = "Use the second option";
  const floorOptions = page.locator(".waiting").getByRole("button", { name: optionName });
  await floorOptions.nth(7).waitFor();
  const cube = page.locator(`a[data-desk="${projectId}:"]`);
  const desk = page.getByRole("dialog", { name: "Agent", exact: true });
  await tabTo(page, cube);
  await page.keyboard.press("Enter");
  await desk.waitFor();
  assert.equal(await desk.locator(".ask").count(), 12);
  assert.equal(await desk.getByRole("button", { name: optionName }).count(), 8);
  assert.equal(await desk.getByRole("button", { name: "Show answer options" }).count(), 4);
  assert.deepEqual([...reads].sort(), ids.slice(0, 8).sort(), "opening the desk adds zero thread requests");

  const ninth = desk.locator(".ask").filter({ has: page.getByRole("link", { name: "Question 9", exact: true }) });
  const loader = ninth.getByRole("button", { name: "Show answer options" });
  const hold = Promise.withResolvers();
  await page.route("**/col/threads/query", async (route) => {
    await hold.promise;
    await route.continue();
  });
  try {
    await tabTo(page, loader);
    await page.keyboard.press("Enter");
    await ninth.getByRole("button", { name: "Loading answer options…" }).waitFor();
    await page.keyboard.press("Enter");
  } finally {
    hold.resolve();
  }
  const choice = ninth.getByRole("button", { name: "Use the first option" });
  await choice.waitFor();
  await focused(choice);
  assert.deepEqual(reads.slice(8), [ids[8]], "only the requested question is fetched");
  await page.unroute("**/col/threads/query");

  const tenth = desk.locator(".ask").filter({ has: page.getByRole("link", { name: "Question 10", exact: true }) });
  const retry = tenth.getByRole("button", { name: "Show answer options" });
  await page.route("**/col/threads/query", (route) => route.abort(), { times: 1 });
  await tabTo(page, retry);
  await page.keyboard.press("Enter");
  await tenth.getByRole("alert").waitFor();
  await page.keyboard.press("Enter");
  await tenth.getByRole("button", { name: optionName }).waitFor();
  assert.deepEqual(reads.slice(8), [ids[8], ids[9], ids[9]], "a failed options read can be retried");
  await page.keyboard.press("Escape");
  await desk.waitFor({ state: "detached" });
  await focused(cube);
  await page.keyboard.press("Enter");
  await desk.getByRole("button", { name: optionName }).nth(9).waitFor();
  assert.equal(reads.length, 11, "closing and reopening a desk reuses its fetched options");
  await tabTo(page, tenth.getByRole("button", { name: optionName }));
  await page.keyboard.press("Enter");
  await tenth.waitFor({ state: "detached" });
  assert.equal(reads.length, 11, "refreshing the floor reuses unchanged questions");
  await page.keyboard.press("Escape");
  await desk.waitFor({ state: "detached" });
  const showAll = page.locator(".waiting").getByRole("button", { name: "Show all 11" });
  await tabTo(page, showAll);
  await page.keyboard.press("Enter");
  assert.equal(await page.locator(".waiting .ask").count(), 11);
  assert.equal(reads.length, 11, "expanding the floor leaves uncached options on demand");
  await page.close();
  await api("/projects/delete", { project_id: projectId, confirm: projectId });
  console.log("  ✓ 12 questions: no reads on open, cached options, one read on demand, failure and retry");
}

async function failedLoadCheck(page) {
  await page.route("**/col/duties/query", (route) => {
    const unfinished = route.request().postDataJSON().where.some((where) => where.field === "status" && where.op === "in");
    return unfinished ? route.abort() : route.continue();
  });
  await page.goto(`${site}/#/b/${board}/office?desk=${deskKey}&duty=${second}`);
  await page.getByRole("alert").filter({ hasText: /failed to fetch/i }).waitFor();
  assert.equal(await page.locator("dialog[open]").count(), 0);
  assert.equal(await page.getByText(/Nothing at this desk/).count(), 0);
  console.log("  ✓ a failed working-set read leaves the error accessible");
}

async function noBoardsCheck(browser) {
  const identifier = `desk-empty-${Date.now()}@dutyboard.test`;
  const signedUp = await fetch(`${base}/v1/auth/dutyboard-auth/signup`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: identifier, name: "No Office boards", password }),
    signal: AbortSignal.timeout(10_000),
  });
  assert.ok(signedUp.ok, `signup: ${signedUp.status}`);
  const page = await browser.newPage();
  page.setDefaultTimeout(12_000);
  try {
    const dutyReads = [];
    page.on("request", (request) => {
      if (request.url().includes("/col/duties/documents/get")) dutyReads.push(request.url());
    });
    await signIn(page, `/office?desk=${deskKey}&duty=${second}&on=${board}&schedule=old&keep=1`, identifier);
    const desk = page.getByRole("dialog", { name: "Desk", exact: true });
    await desk.getByText("This desk is not in the office now.").waitFor();
    assert.equal(await page.locator("dialog[open]").count(), 1);
    assert.deepEqual(dutyReads, []);
    await page.keyboard.press("Escape");
    await desk.waitFor({ state: "detached" });
    assert.equal(routeOf(page).search, "?keep=1");
    await page.getByText(/No boards yet/).waitFor();
  } finally {
    await page.close();
  }
  console.log("  ✓ a stale bookmark on an empty Office opens and dismisses without reading the unrelated duty");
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
      await signIn(page, `/b/${board}/office`);
      await page.locator(`a[data-desk="${deskKey}"]`).waitFor().catch(async (error) => {
        throw new Error(`Opening Office at ${page.url()}: ${errors.join("; ")} ${(await page.locator("main").innerText()).slice(0, 500)}`, { cause: error });
      });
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

      await page.route("**/schedules/history", async (route) => {
        const response = await route.fetch();
        await route.fulfill({ response, json: { duties: [{ duty_id: scheduledRun, title: "One duty in the tray", status: "queued" }] } });
      }, { times: 1 });
      const deskPosition = await page.evaluate(() => history.state.position);
      await page.keyboard.press("Enter");
      const run = schedule.getByRole("link", { name: /^One duty in the tray/ });
      await tabTo(page, run);
      await page.keyboard.press("Enter");
      const runDrawer = page.getByRole("dialog", { name: "Duty", exact: true });
      await runDrawer.getByRole("heading", { name: "One duty in the tray", exact: true }).waitFor();
      await page.keyboard.press("Escape");
      await runDrawer.waitFor({ state: "detached" });
      await focused(onCall);
      assert.equal(routeOf(page).searchParams.get("desk"), scheduleDesk);
      assert.equal(routeOf(page).searchParams.has("schedule"), false);
      assert.equal(await page.evaluate(() => history.state.position), deskPosition, "a schedule run shares the upper panel entry");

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
      if (width === 390) {
        await failedLoadCheck(await context.newPage());
        await questionReadsCheck(await context.newPage());
        const accepted = await context.newPage();
        await acceptedAnswerCheck(accepted);
        await accepted.close();
        const live = await context.newPage();
        await liveOpenerCheck(live);
        await live.close();
      }
      assert.deepEqual(errors, []);
      console.log(`  ✓ ${width}px ${theme}: on-call, empty, and missing desk states`);
    } finally {
      await context.close();
    }
  }
  await noBoardsCheck(browser);
} finally {
  await browser.close();
}
