#!/usr/bin/env node
// Optional browser E2E: run npm run setup, npm run demo and npm run dev on the emulator.
// DUTYBOARD_PLAYWRIGHT_MODULE can point at an already installed Playwright index.mjs.
//
// Notes as sticky cards on the Notes page and in the office's notes panel: add, open, delete, a failed
// read or delete that recovers, a read taken before a delete that must not bring the note back, and
// Escape and focus when a note is opened over the panel. At 1280 px (light, two cards to a row) and
// 390 px (dark, one).
import assert from "node:assert/strict";
const { chromium } = await import(process.env.DUTYBOARD_PLAYWRIGHT_MODULE || "playwright");
const base = process.env.ALTENGINE_URL || "http://127.0.0.1:9191";
assert.match(base, /^http:\/\/(localhost|127\.0\.0\.1):/, "browser test is emulator-only");
const site = `http://localhost:${process.env.DUTYBOARD_PORT || 5173}`;
const email = process.env.DUTYBOARD_DEMO_EMAIL || "demo@dutyboard.test";
const password = process.env.DUTYBOARD_DEMO_PASSWORD || "dutyboard-demo-account";
const auth = await fetch(`${base}/v1/auth/dutyboard-auth/signin`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ identifier: email, password }) }).then(r => r.json());
assert.ok(auth.id_token, "seed demo account first");
async function api(path, body, token = auth.id_token) {
  const res = await fetch(`${base}/fn/dutyboard/board${path}`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: JSON.stringify(body) });
  assert.ok(res.ok, `${path}: ${res.status} ${await res.clone().text()}`);
  return res.json();
}
const stamp = Date.now();
const boards = [];
async function newBoard(label) {
  const id = `notes-panel-${label}-${stamp}`;
  boards.push(id);
  await api("/projects/create", { project_id: id, name: `Notes panel ${label}` });
  return id;
}
const addNote = (project_id, title) => api("/note/create", { project_id, title, brief: `${title} body` }).then(r => r.duty_id);
const listed = async (project_id) => (await api("/note/list", { project_id })).notes.map(n => n.title);
const failOnce = async (page, pattern, status = 500) => {
  let failed = false;
  const handler = async (route) => {
    if (failed) return route.fallback();
    failed = true;
    await route.fulfill({ status, contentType: "application/json", body: JSON.stringify({ error: { code: "INJECTED", message: "injected failure" } }) });
  };
  await page.route(pattern, handler);
  return handler;
};
const inDialog = (page) => page.evaluate(() => !!document.activeElement?.closest("dialog.side"));

const browser = await chromium.launch({ headless: true });
let signedIn = false;
async function visit(page, path) {
  await page.goto("about:blank");
  await page.goto(`${site}/#${path}`);
  if (!signedIn) {
    await page.getByLabel("Email", { exact: true }).fill(email);
    await page.getByLabel("Password", { exact: true }).fill(password);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    signedIn = true;
  }
}

async function notesPage(context, tag) {
  const board = await newBoard(`page-${tag}`);
  for (const title of ["Alpha", "Beta", "Gamma"]) await addNote(board, title);
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", err => errors.push(err.message));
  page.on("dialog", d => d.accept());

  // A first read that fails shows the error, never an empty board; Refresh recovers in the same view.
  const failing = await failOnce(page, "**/note/list");
  await visit(page, `/b/${board}/notes`);
  await page.getByRole("alert").filter({ hasText: "injected failure" }).waitFor();
  assert.equal(await page.getByText("Your notes board is empty").count(), 0, "a failed read is not an empty board");
  await page.unroute("**/note/list", failing);
  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  await page.waitForFunction(() => document.querySelectorAll("article.sticky").length === 3);

  // Add a note from the page.
  await page.getByRole("button", { name: "Add note", exact: true }).click();
  await page.getByLabel("Title", { exact: true }).fill("Delta");
  await page.getByLabel("Note", { exact: true }).fill("Delta body");
  await page.getByRole("button", { name: "Save note", exact: true }).click();
  await page.waitForFunction(() => document.querySelectorAll("article.sticky").length === 4);
  assert.ok((await listed(board)).includes("Delta"));

  // A failed delete keeps the card, says why, and can be tried again.
  const flaky = await failOnce(page, "**/duty/delete");
  const del = page.getByRole("button", { name: "Delete note Beta", exact: true });
  await del.click();
  await page.getByRole("alert").filter({ hasText: 'Could not delete "Beta": injected failure' }).waitFor();
  assert.equal(await page.locator("article.sticky").count(), 4, "the card stays after a failed delete");
  assert.ok(await del.isEnabled(), "and the delete can be retried");
  await page.unroute("**/duty/delete", flaky);
  await del.focus();
  await del.click();
  await page.waitForFunction(() => document.querySelectorAll("article.sticky").length === 3);
  assert.ok(!(await listed(board)).includes("Beta"), "the note is deleted for real");
  // The card that held focus is gone: focus falls to a usable control, not the page.
  assert.notEqual(await page.evaluate(() => document.activeElement?.tagName), "BODY", "focus stays usable after a delete");

  // Two clicks in one tick delete once.
  let deletes = 0;
  page.on("request", req => { if (req.url().endsWith("/duty/delete")) deletes++; });
  await page.getByRole("button", { name: "Delete note Delta", exact: true }).evaluate(el => { el.click(); el.click(); });
  await page.waitForFunction(() => document.querySelectorAll("article.sticky").length === 2);
  assert.equal(deletes, 1, "a repeated click does not delete twice");

  // Opening a note reads it in the panel; the note is the same one.
  await page.locator("article.sticky").filter({ hasText: "Gamma" }).getByRole("link", { name: /Open note/ }).click();
  await page.getByRole("dialog", { name: "Duty" }).waitFor();
  await page.keyboard.press("Escape");
  await page.getByRole("dialog", { name: "Duty" }).waitFor({ state: "detached" });
  assert.deepEqual(errors, []);
  await page.close();
}

async function officePanel(context, tag, columns) {
  const board = await newBoard(`office-${tag}`);
  for (const title of ["One", "Two", "Three"]) await addNote(board, title);
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", err => errors.push(err.message));
  page.on("dialog", d => d.accept());
  await visit(page, `/b/${board}/office`);
  const opener = page.getByRole("button", { name: "Notes", exact: true });
  const panel = page.getByRole("dialog", { name: "Notes", exact: true });
  const cards = panel.locator("article.sticky");

  // A failed read shows the error rather than an empty board, and Try again recovers in place.
  const failing = await failOnce(page, "**/note/list");
  await opener.click();
  await panel.getByRole("alert").filter({ hasText: "injected failure" }).waitFor();
  assert.equal(await panel.getByText("Your notes board is empty").count(), 0, "a failed read is not an empty board");
  await panel.getByRole("button", { name: "Try again", exact: true }).click();
  await cards.nth(2).waitFor();
  await page.unroute("**/note/list", failing);
  assert.equal(await panel.getByRole("alert").count(), 0, "the error is gone once a read succeeds");

  // Two to a row at desktop width, one at phone width.
  const boxes = await cards.evaluateAll(list => list.map(el => { const r = el.getBoundingClientRect(); return { x: Math.round(r.x), y: Math.round(r.y), w: r.width }; }));
  const perRow = boxes.filter(b => b.y === boxes[0].y).length;
  assert.equal(perRow, columns, `${columns} card(s) to a row, saw ${JSON.stringify(boxes)}`);
  assert.ok(boxes.every(b => b.x + b.w <= (page.viewportSize().width) + 1), "no card runs off the screen");

  // Add a note from the panel: a failed save keeps the draft, the retry adds the card.
  await panel.getByRole("button", { name: "Add note", exact: true }).click();
  const form = page.getByRole("dialog", { name: "New note", exact: true });
  await form.getByLabel("Title", { exact: true }).fill("Four");
  await form.getByLabel("Note", { exact: true }).fill("Four body");
  const flakyCreate = await failOnce(page, "**/note/create");
  await form.getByRole("button", { name: "Save note", exact: true }).click();
  await form.getByRole("alert").filter({ hasText: "injected failure" }).waitFor();
  assert.equal(await form.getByLabel("Title", { exact: true }).inputValue(), "Four", "the draft survives a failed save");
  await page.unroute("**/note/create", flakyCreate);
  await form.getByRole("button", { name: "Save note", exact: true }).click();
  await cards.nth(3).waitFor();
  assert.equal(await cards.count(), 4);
  assert.ok((await listed(board)).includes("Four"));

  // A note added elsewhere shows up in the open panel by itself.
  await addNote(board, "Five");
  await cards.nth(4).waitFor({ timeout: 15_000 });

  // Opening a note over the panel: Escape closes the note first, then the panel, and focus returns.
  await cards.filter({ hasText: "Two" }).getByRole("link", { name: /Open note/ }).click();
  const duty = page.getByRole("dialog", { name: "Duty" });
  await duty.waitFor();
  assert.ok(await panel.isVisible(), "the panel stays behind the note");
  await page.keyboard.press("Escape");
  await duty.waitFor({ state: "detached" });
  assert.ok(await panel.isVisible(), "Escape closed only the note");
  assert.equal(await cards.count(), 5);

  // Delete from the panel, with a read taken before the delete released after it.
  const flaky = await failOnce(page, "**/duty/delete");
  const del = panel.getByRole("button", { name: "Delete note Three", exact: true });
  await del.click();
  await panel.getByRole("alert").filter({ hasText: 'Could not delete "Three": injected failure' }).waitFor();
  assert.equal(await cards.count(), 5, "the card stays after a failed delete");
  await page.unroute("**/duty/delete", flaky);

  let release, seen, served;
  const held = new Promise(resolve => { release = resolve; });
  const sawRead = new Promise(resolve => { seen = resolve; });
  const answered = new Promise(resolve => { served = resolve; });
  let taken = false;
  const hold = async (route) => {
    if (taken) return route.fallback();
    taken = true;
    const res = await route.fetch();
    seen();
    await held;
    await route.fulfill({ response: res });
    served();
  };
  await page.route("**/note/list", hold);
  await addNote(board, "Six");
  await sawRead;
  await del.focus();
  await del.click();
  await cards.filter({ hasText: "Three" }).waitFor({ state: "detached" });
  // Watch for the deleted card coming back at any moment, even if a later read would remove it again.
  await page.evaluate(() => {
    window.__sawThree = false;
    new MutationObserver(() => {
      if ([...document.querySelectorAll("dialog article.sticky")].some(a => a.textContent.includes("Three"))) window.__sawThree = true;
    }).observe(document.body, { subtree: true, childList: true });
  });
  release();
  await answered;
  await page.unroute("**/note/list", hold);
  await page.waitForTimeout(600);
  assert.equal(await page.evaluate(() => window.__sawThree), false, "a read taken before the delete does not bring the note back");
  assert.equal(await cards.filter({ hasText: "Three" }).count(), 0);
  assert.equal(await cards.count(), 5, "and the note added meanwhile is there");
  assert.ok(await inDialog(page), "focus stays in the panel after the card that held it is deleted");
  assert.ok(!(await listed(board)).includes("Three"));

  await page.keyboard.press("Escape");
  await panel.waitFor({ state: "detached" });
  await page.waitForFunction(() => document.activeElement?.getAttribute("aria-label") === "Notes");
  assert.deepEqual(errors, []);
  await page.close();
}

try {
  for (const [tag, viewport, colorScheme, columns] of [["wide", { width: 1280, height: 900 }, "light", 2], ["phone", { width: 390, height: 844 }, "dark", 1]]) {
    const context = await browser.newContext({ viewport, colorScheme, reducedMotion: "reduce" });
    signedIn = false;
    await notesPage(context, tag);
    await officePanel(context, tag, columns);
    await context.close();
  }
  console.log("Notes panel passed: add, open, delete and failed read, save and delete recovery on the Notes page and in the office panel, at 1280 px light and 390 px dark.");
} finally {
  await browser.close();
  for (const id of boards) await api("/projects/delete", { project_id: id, confirm: id }).catch(() => {});
}
