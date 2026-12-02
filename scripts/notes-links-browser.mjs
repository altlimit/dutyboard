#!/usr/bin/env node
// Optional browser E2E: run npm run setup, npm run demo and npm run dev on the emulator.
// DUTYBOARD_PLAYWRIGHT_MODULE can point at an already installed Playwright index.mjs.
//
// The Notes page on a board with more notes than one page holds: which notes are linked to a
// suggestion, Clear link, and Suggest duties over every unlinked note. Big enough that working out
// each note's links one at a time took Suggest duties past the function's 500 datastore calls.
import assert from "node:assert/strict";
const { chromium } = await import(process.env.DUTYBOARD_PLAYWRIGHT_MODULE || "playwright");
const base = process.env.ALTENGINE_URL || "http://127.0.0.1:9191";
assert.match(base, /^http:\/\/(localhost|127\.0\.0\.1):/, "browser test is emulator-only");
const site = `http://localhost:${process.env.DUTYBOARD_PORT || 5173}`;
const email = process.env.DUTYBOARD_DEMO_EMAIL || "demo@dutyboard.test";
const password = process.env.DUTYBOARD_DEMO_PASSWORD || "dutyboard-demo-account";
const NOTES = 260;

const auth = await fetch(`${base}/v1/auth/dutyboard-auth/signin`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ identifier: email, password }) }).then(r => r.json());
assert.ok(auth.id_token, "seed demo account first");
async function api(path, body, token = auth.id_token) {
  const res = await fetch(`${base}/fn/dutyboard/board${path}`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: JSON.stringify(body) });
  assert.ok(res.ok, `${path}: ${res.status} ${await res.clone().text()}`);
  return res.json();
}

const board = `notes-links-${Date.now()}`;
await api("/projects/create", { project_id: board, name: "Ideas" });
const reviewer = (await api("/tokens/mint", { project_id: board, name: "reviewer", default_agent_id: "reviewer" })).token;
const ids = [];
for (let i = 0; i < NOTES; i++) ids.push((await api("/note/create", { project_id: board, title: `Note ${i}`, brief: `Idea ${i}` })).duty_id);
// A first review suggests from three notes, one suggestion naming two of them.
const first = await api("/note/process", { project_id: board });
await api("/duty/claim", { duty_id: first.duty_id }, reviewer);
await api("/duty/suggest", { title: "From the first two", brief: "Both ideas together.", source_note_ids: [ids[0], ids[1]] }, reviewer);
await api("/duty/suggest", { title: "From the third", brief: "The third idea.", source_note_ids: [ids[2]] }, reviewer);
await api("/duty/complete", { duty_id: first.duty_id, outcome_summary: "Two suggestions." }, reviewer);

const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  const errors = [];
  page.on("pageerror", err => errors.push(err.message));
  await page.goto(`${site}/#/b/${board}/notes`);
  await page.getByLabel("Email", { exact: true }).fill(email);
  await page.getByLabel("Password", { exact: true }).fill(password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();

  const stickies = page.locator("article.sticky");
  const linked = page.locator(".sticky__links");
  const ready = page.getByText(/notes? ready for suggestions\./);
  await page.waitForFunction(n => document.querySelectorAll("article.sticky").length === n, NOTES, { timeout: 30_000 });
  assert.equal(await linked.count(), 3, "the three notes suggested from are linked");
  assert.equal(await ready.textContent(), `${NOTES - 3} notes ready for suggestions.`);
  for (const i of [0, 1, 2]) assert.equal(await stickies.nth(i).locator(".sticky__links").count(), 1, `Note ${i} shows Linked`);

  await page.getByRole("button", { name: "Clear suggestion link for Note 0", exact: true }).click();
  await page.waitForFunction(() => document.querySelectorAll(".sticky__links").length === 2);
  assert.equal(await stickies.nth(0).locator(".sticky__links").count(), 0, "Clear link unlinks that note");
  assert.equal(await stickies.nth(1).locator(".sticky__links").count(), 1, "and not the other source of the same suggestion");
  await page.getByText(`${NOTES - 2} notes ready for suggestions.`).waitFor();

  // A linked note moved by keyboard: its place is saved, and it is still linked.
  await page.getByRole("button", { name: "Move Note 1. Use arrow keys to arrange.", exact: true }).focus();
  await page.keyboard.press("Shift+ArrowRight");
  const noteOne = async () => (await api("/note/list", { project_id: board })).notes.find((n) => n.id === ids[1]);
  for (let i = 0; i < 50 && !(await noteOne()).note_position; i++) await new Promise((done) => setTimeout(done, 100));
  const moved = await noteOne();
  assert.deepEqual(moved.note_position, { x: 364, y: 24 }, "the move is saved");
  assert.equal(moved.has_suggestions, true, "and the note is still linked");
  assert.equal(await stickies.nth(1).locator(".sticky__links").count(), 1);

  await page.getByRole("button", { name: "Suggest duties", exact: true }).click();
  await page.getByRole("status").filter({ hasText: "Review requested." }).waitFor();
  const { review } = await api("/note/list", { project_id: board });
  assert.equal(review.source_note_ids.length, NOTES - 2, "the review is given every unlinked note, across pages");
  assert.ok(!review.source_note_ids.includes(ids[1]) && review.source_note_ids.includes(ids[0]));
  assert.deepEqual(errors, []);
  console.log(`Notes links passed: ${NOTES} notes across pages, three linked, Clear link on one source of a shared suggestion, a linked note moved by keyboard, and Suggest duties over the ${NOTES - 2} unlinked.`);
} finally {
  await browser.close();
  await api("/projects/delete", { project_id: board, confirm: board });
}
