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
const PANEL = 'dialog[aria-label="Notes"]';
/** Keyboard focus is on a control inside `selector`, not dropped to the page. */
const focusIn = (page, selector) => page.waitForFunction(sel => !!document.activeElement?.closest(sel), selector, { timeout: 5000 });
const focusedIs = (locator) => locator.evaluate(el => el === document.activeElement);
/** A note with a suggestion linked to it, made the way a review does. */
async function linkedNote(board, title) {
  const id = await addNote(board, title);
  const reviewer = (await api("/tokens/mint", { project_id: board, name: "reviewer", default_agent_id: "reviewer" })).token;
  const review = await api("/note/process", { project_id: board });
  await api("/duty/claim", { duty_id: review.duty_id }, reviewer);
  await api("/duty/suggest", { title: `From ${title}`, brief: "The idea.", source_note_ids: [id] }, reviewer);
  await api("/duty/complete", { duty_id: review.duty_id, outcome_summary: "One suggestion." }, reviewer);
  return id;
}
/** A person who is a member of the board, not its owner. */
const memberEmail = `notes-panel-member-${stamp}@dutyboard.test`;
const memberPassword = "notes-panel-member-password";
const signup = await fetch(`${base}/v1/auth/dutyboard-auth/signup`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: memberEmail, name: "Notes Member", password: memberPassword }) });
assert.ok(signup.ok, `signup: ${signup.status}`);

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

async function signInAs(page, who, pass) {
  await page.getByLabel("Email", { exact: true }).fill(who);
  await page.getByLabel("Password", { exact: true }).fill(pass);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
}

/** What a member sees: the notes, and no way to delete one, on the page and in the office panel. */
async function memberSees(browser, board, viewport, colorScheme) {
  await api("/board/members/add", { project_id: board, email: memberEmail });
  const context = await browser.newContext({ viewport, colorScheme, reducedMotion: "reduce" });
  const page = await context.newPage();
  await page.goto(`${site}/#/b/${board}/notes`);
  await signInAs(page, memberEmail, memberPassword);
  await page.locator("article.sticky").first().waitFor();
  assert.ok(await page.locator("article.sticky").count() > 0);
  assert.equal(await page.locator(".sticky__delete").count(), 0, "a member is offered no Delete on the Notes page");
  await page.goto("about:blank");
  await page.goto(`${site}/#/b/${board}/office`);
  await page.getByRole("button", { name: "Notes", exact: true }).click();
  const panel = page.getByRole("dialog", { name: "Notes", exact: true });
  await panel.locator("article.sticky").first().waitFor();
  assert.equal(await panel.locator(".sticky__delete").count(), 0, "a member is offered no Delete in the office panel");
  await context.close();
}

async function notesPage(browser, context, tag, viewport, colorScheme) {
  const board = await newBoard(`page-${tag}`);
  await linkedNote(board, "Linked");
  for (const title of ["Alpha", "Beta", "Gamma"]) await addNote(board, title);
  const alpha = (await api("/note/list", { project_id: board })).notes.find(n => n.title === "Alpha").id;
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", err => errors.push(err.message));
  page.on("dialog", d => d.accept());
  const cards = page.locator("article.sticky");
  const count = (n) => page.waitForFunction(want => document.querySelectorAll("article.sticky").length === want, n);

  // A first read that fails shows the error, never an empty board; Refresh recovers in the same view.
  const failing = await failOnce(page, "**/note/list");
  await visit(page, `/b/${board}/notes`);
  await page.getByRole("alert").filter({ hasText: "injected failure" }).waitFor();
  assert.equal(await page.getByText("Your notes board is empty").count(), 0, "a failed read is not an empty board");
  await page.unroute("**/note/list", failing);
  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  await count(4);

  // Add a note from the page.
  await page.getByRole("button", { name: "Add note", exact: true }).click();
  await page.getByLabel("Title", { exact: true }).fill("Delta");
  await page.getByLabel("Note", { exact: true }).fill("Delta body");
  await page.getByRole("button", { name: "Save note", exact: true }).click();
  await count(5);
  assert.ok((await listed(board)).includes("Delta"));

  // A refresh that fails after the first read keeps the cards on screen, and recovers in place.
  const refreshing = await failOnce(page, "**/note/list");
  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  await page.getByRole("alert").filter({ hasText: "injected failure" }).waitFor();
  assert.equal(await cards.count(), 5, "the cards stay after a failed refresh");
  await page.unroute("**/note/list", refreshing);
  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  await page.getByRole("alert").waitFor({ state: "detached" });
  assert.equal(await cards.count(), 5);

  // A failed delete keeps the card, says why, keeps focus on the button, and can be tried again.
  const flaky = await failOnce(page, "**/duty/delete");
  const del = page.getByRole("button", { name: "Delete note Beta", exact: true });
  await del.click();
  await page.getByRole("alert").filter({ hasText: 'Could not delete "Beta": injected failure' }).waitFor();
  assert.equal(await cards.count(), 5, "the card stays after a failed delete");
  assert.ok(await focusedIs(del), "focus is still on the Delete button after it failed");
  await page.unroute("**/duty/delete", flaky);
  await del.click();
  await count(4);
  assert.ok(!(await listed(board)).includes("Beta"), "the note is deleted for real");
  // The card that held focus is gone: focus falls to a usable control, not the page.
  await focusIn(page, ".notes-page");

  // A failed Clear link keeps focus on its button; a Clear link by keyboard leaves focus on the card.
  const clear = page.getByRole("button", { name: "Clear suggestion link for Linked", exact: true });
  const flakyClear = await failOnce(page, "**/note/clear");
  await clear.click();
  await page.getByRole("alert").filter({ hasText: "injected failure" }).waitFor();
  assert.ok(await focusedIs(clear), "focus is still on Clear link after it failed");
  await page.unroute("**/note/clear", flakyClear);
  await page.keyboard.press("Enter");
  await clear.waitFor({ state: "detached" });
  await focusIn(page, ".notes-page article.sticky");

  // A note deleted elsewhere while its card holds focus: focus stays on the page's controls.
  await cards.filter({ hasText: "Alpha" }).getByRole("link", { name: "Alpha", exact: true }).focus();
  await api("/duty/delete", { duty_id: alpha });
  await count(3);
  await focusIn(page, ".notes-page");

  // Two clicks in one tick delete once.
  let deletes = 0;
  page.on("request", req => { if (req.url().endsWith("/duty/delete")) deletes++; });
  await page.getByRole("button", { name: "Delete note Delta", exact: true }).evaluate(el => { el.click(); el.click(); });
  await count(2);
  assert.equal(deletes, 1, "a repeated click does not delete twice");

  // Opening a note reads it in the panel; the note is the same one.
  await cards.filter({ hasText: "Gamma" }).getByRole("link", { name: /Open note/ }).click();
  await page.getByRole("dialog", { name: "Duty" }).waitFor();
  await page.keyboard.press("Escape");
  await page.getByRole("dialog", { name: "Duty" }).waitFor({ state: "detached" });
  assert.deepEqual(errors, []);
  await page.close();
  await memberSees(browser, board, viewport, colorScheme);
}

async function officePanel(context, tag, columns) {
  const board = await newBoard(`office-${tag}`);
  const linked = await linkedNote(board, "Linked");
  for (const title of ["One", "Two", "Three"]) await addNote(board, title);
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", err => errors.push(err.message));
  page.on("dialog", d => d.accept());
  await visit(page, `/b/${board}/office`);
  const opener = page.getByRole("button", { name: "Notes", exact: true });
  const panel = page.getByRole("dialog", { name: "Notes", exact: true });
  const form = page.getByRole("dialog", { name: "New note", exact: true });
  const cards = panel.locator("article.sticky");
  const count = (n) => page.waitForFunction(want => document.querySelectorAll('dialog[aria-label="Notes"] article.sticky').length === want, n);
  const openNotes = async () => { await opener.click(); await panel.waitFor(); };
  const startNote = async (title) => {
    await panel.getByRole("button", { name: "Add note", exact: true }).click();
    await form.getByLabel("Title", { exact: true }).fill(title);
    await form.getByLabel("Note", { exact: true }).fill(`${title} body`);
  };
  const save = () => form.getByRole("button", { name: "Save note", exact: true }).click();
  /** Hold the next note save until released, then let it through or fail it. */
  const holdCreate = async (outcome) => {
    let release, seen;
    const gate = new Promise(resolve => { release = resolve; });
    const started = new Promise(resolve => { seen = resolve; });
    let taken = false;
    const handler = async (route) => {
      if (taken) return route.fallback();
      taken = true;
      seen();
      await gate;
      if (outcome === "fail") await route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: { code: "INJECTED", message: "injected failure" } }) });
      else await route.continue();
    };
    await page.route("**/note/create", handler);
    return { started, release };
  };

  // A failed read shows the error rather than an empty board, and Try again recovers in place.
  const failing = await failOnce(page, "**/note/list");
  await opener.click();
  await panel.getByRole("alert").filter({ hasText: "injected failure" }).waitFor();
  assert.equal(await panel.getByText("Your notes board is empty").count(), 0, "a failed read is not an empty board");
  await panel.getByRole("button", { name: "Try again", exact: true }).click();
  await count(4);
  await page.unroute("**/note/list", failing);
  assert.equal(await panel.getByRole("alert").count(), 0, "the error is gone once a read succeeds");

  // Two to a row at desktop width, one at phone width.
  const boxes = await cards.evaluateAll(list => list.map(el => { const r = el.getBoundingClientRect(); return { x: Math.round(r.x), y: Math.round(r.y), w: r.width }; }));
  const perRow = boxes.filter(b => b.y === boxes[0].y).length;
  assert.equal(perRow, columns, `${columns} card(s) to a row, saw ${JSON.stringify(boxes)}`);
  assert.ok(boxes.every(b => b.x + b.w <= (page.viewportSize().width) + 1), "no card runs off the screen");

  // A failed save keeps the draft and focus in the form; the retry adds the card.
  await startNote("Four");
  const flakyCreate = await failOnce(page, "**/note/create");
  await save();
  await form.getByRole("alert").filter({ hasText: "injected failure" }).waitFor();
  assert.equal(await form.getByLabel("Title", { exact: true }).inputValue(), "Four", "the draft survives a failed save");
  await focusIn(page, 'dialog[aria-label="New note"]');
  assert.equal(await page.evaluate(() => document.activeElement?.textContent), "Save note", "focus is still on Save after it failed");
  await page.unroute("**/note/create", flakyCreate);
  await save();
  await count(5);
  assert.ok((await listed(board)).includes("Four"));

  // A note added elsewhere shows up in the open panel by itself.
  await addNote(board, "Five");
  await count(6);

  // A refresh that fails after the first read keeps the cards, and Try again recovers in place.
  const refreshing = await failOnce(page, "**/note/list");
  const seven = await addNote(board, "Seven");
  await panel.getByRole("alert").filter({ hasText: "injected failure" }).waitFor({ timeout: 15_000 });
  assert.equal(await cards.count(), 6, "the cards stay after a failed refresh");
  await page.unroute("**/note/list", refreshing);
  await panel.getByRole("button", { name: "Try again", exact: true }).click();
  await count(7);
  await panel.getByRole("alert").waitFor({ state: "detached" });

  // A note deleted elsewhere while its card holds focus: focus stays in the panel.
  await cards.filter({ hasText: "Seven" }).getByRole("link", { name: "Seven", exact: true }).focus();
  await api("/duty/delete", { duty_id: seven });
  await count(6);
  await focusIn(page, PANEL);

  // Opening a note over the panel: Escape closes the note first, then the panel, and focus returns.
  await cards.filter({ hasText: "Two" }).getByRole("link", { name: /Open note/ }).click();
  const duty = page.getByRole("dialog", { name: "Duty" });
  await duty.waitFor();
  assert.ok(await panel.isVisible(), "the panel stays behind the note");
  await page.keyboard.press("Escape");
  await duty.waitFor({ state: "detached" });
  assert.ok(await panel.isVisible(), "Escape closed only the note");
  assert.equal(await cards.count(), 6);

  // A note deleted inside the drawer over the panel: the drawer closes, the card goes, focus stays in the panel.
  await cards.filter({ hasText: "Five" }).getByRole("link", { name: /Open note/ }).click();
  await duty.waitFor();
  await duty.getByRole("button", { name: "Edit", exact: true }).click();
  await duty.getByRole("button", { name: "Delete", exact: true }).click();
  await duty.waitFor({ state: "detached" });
  await count(5);
  await focusIn(page, PANEL);

  // A failed Clear link keeps focus on its button; Clear link by keyboard leaves focus on the card.
  const clear = panel.getByRole("button", { name: "Clear suggestion link for Linked", exact: true });
  const flakyClear = await failOnce(page, "**/note/clear");
  await clear.click();
  await panel.getByRole("alert").filter({ hasText: "injected failure" }).waitFor();
  assert.ok(await focusedIs(clear), "focus is still on Clear link after it failed");
  await page.unroute("**/note/clear", flakyClear);
  await page.keyboard.press("Enter");
  await clear.waitFor({ state: "detached" });
  await focusIn(page, `${PANEL} article.sticky`);

  // Delete from the panel: a failure keeps the card and the button's focus; the retry removes it, and a
  // read taken before the delete, released after it, does not bring the note back.
  const flaky = await failOnce(page, "**/duty/delete");
  const del = panel.getByRole("button", { name: "Delete note Three", exact: true });
  await del.click();
  await panel.getByRole("alert").filter({ hasText: 'Could not delete "Three": injected failure' }).waitFor();
  assert.equal(await cards.count(), 5, "the card stays after a failed delete");
  assert.ok(await focusedIs(del), "focus is still on Delete after it failed");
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
  await focusIn(page, PANEL);
  assert.ok(!(await listed(board)).includes("Three"));

  // A deleted note leaves the panel at once, before the read that follows the delete answers.
  let openReads;
  const readsHeld = new Promise(resolve => { openReads = resolve; });
  const blockReads = async (route) => { await readsHeld; await route.fallback(); };
  await page.route("**/note/list", blockReads);
  await panel.getByRole("button", { name: "Delete note Six", exact: true }).click();
  await cards.filter({ hasText: "Six" }).waitFor({ state: "detached", timeout: 3000 });
  openReads();
  await page.waitForTimeout(300);
  await page.unroute("**/note/list", blockReads);
  await focusIn(page, PANEL);

  // A note moved elsewhere is a note event: the office does not read its duties again for it.
  let dutyReads = 0;
  page.on("request", req => { if (req.url().includes("/col/duties/query")) dutyReads++; });
  await api("/note/move", { note_id: linked, x: 40, y: 40 });
  await page.waitForTimeout(1500);
  assert.equal(dutyReads, 0, "a note event does not reload the office's duties");

  // A draft outlives the panel: closing the form and the panel keeps what was typed.
  await startNote("Keep me");
  await page.keyboard.press("Escape");
  await form.waitFor({ state: "detached" });
  await page.keyboard.press("Escape");
  await panel.waitFor({ state: "detached" });
  await openNotes();
  await panel.getByRole("button", { name: "Add note", exact: true }).click();
  assert.equal(await form.getByLabel("Title", { exact: true }).inputValue(), "Keep me", "the draft is still there after closing the panel");
  await page.keyboard.press("Escape");

  // A save still under way when the panel is closed lands in the panel opened after it.
  await startNote("Late");
  const late = await holdCreate("pass");
  await save();
  await late.started;
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");
  await panel.waitFor({ state: "detached" });
  await openNotes();
  await panel.getByRole("status").filter({ hasText: "Saving your note" }).waitFor();
  late.release();
  await cards.filter({ hasText: "Late" }).waitFor();
  assert.ok((await listed(board)).includes("Late"));

  // A save that fails after the panel is closed is shown when it is opened again, with its draft.
  await startNote("Doomed");
  const doomed = await holdCreate("fail");
  await save();
  await doomed.started;
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");
  await panel.waitFor({ state: "detached" });
  doomed.release();
  await openNotes();
  await panel.getByRole("alert").filter({ hasText: "Your note was not saved: injected failure" }).waitFor();
  await panel.getByRole("button", { name: "Open the draft", exact: true }).click();
  assert.equal(await form.getByLabel("Title", { exact: true }).inputValue(), "Doomed");
  await page.keyboard.press("Escape");
  await form.waitFor({ state: "detached" });

  // Closing the panel right after a live event does not read the notes once it is gone.
  let reads = 0;
  page.on("request", req => { if (req.url().endsWith("/note/list")) reads++; });
  await addNote(board, "Eight");
  await page.keyboard.press("Escape");
  await panel.waitFor({ state: "detached" });
  reads = 0;
  await page.waitForTimeout(800);
  assert.equal(reads, 0, "a closed panel reads nothing");
  await page.waitForFunction(() => document.activeElement?.getAttribute("aria-label") === "Notes");
  assert.deepEqual(errors, []);
  await page.close();
}

try {
  for (const [tag, viewport, colorScheme, columns] of [["wide", { width: 1280, height: 900 }, "light", 2], ["phone", { width: 390, height: 844 }, "dark", 1]]) {
    const context = await browser.newContext({ viewport, colorScheme, reducedMotion: "reduce" });
    signedIn = false;
    await notesPage(browser, context, tag, viewport, colorScheme);
    await officePanel(context, tag, columns);
    await context.close();
  }
  console.log("Notes panel passed: add, open, delete, Clear link and failed read, refresh, save, delete and clear recovery on the Notes page and in the office panel, focus kept in the open layer, a draft and a late save outliving the panel, and no Delete for a member, at 1280 px light and 390 px dark.");
} finally {
  await browser.close();
  for (const id of boards) await api("/projects/delete", { project_id: id, confirm: id }).catch(() => {});
}
