#!/usr/bin/env node
// Optional browser E2E: run npm run setup, npm run demo and npm run dev on the emulator.
// DUTYBOARD_PLAYWRIGHT_MODULE can point at an already installed Playwright index.mjs.
// NOTES_SHOTS names a folder for screenshots of each width and theme.
//
// Board settings' Notes tab: off by default, reached and worked by keyboard (the tab list, the interval,
// the checkbox, Save), saved with its own notice and kept across a reload, a refused save shown as an
// error, a member's disabled view; and the Notes page saying the board suggests duties by itself, linking
// back here. A save sends the Notes settings alone: a board made with no profile gets those and no
// default profile or runner, and unsaved Project-tab edits — one the board would refuse — are neither
// sent nor in the way. Everything is real on the emulator except the one refused save, which is stubbed.
import assert from "node:assert/strict";
const { chromium } = await import(process.env.DUTYBOARD_PLAYWRIGHT_MODULE || "playwright");
const base = process.env.ALTENGINE_URL || "http://127.0.0.1:9191";
assert.match(base, /^http:\/\/(localhost|127\.0\.0\.1):/, "browser test is emulator-only");
const site = `http://localhost:${process.env.DUTYBOARD_PORT || 5173}`;
const shots = process.env.NOTES_SHOTS || "";
const email = process.env.DUTYBOARD_DEMO_EMAIL || "demo@dutyboard.test";
const password = process.env.DUTYBOARD_DEMO_PASSWORD || "dutyboard-demo-account";
const auth = await fetch(`${base}/v1/auth/dutyboard-auth/signin`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ identifier: email, password }) }).then(r => r.json());
assert.ok(auth.id_token, "seed demo account first");
async function api(path, body) {
  const res = await fetch(`${base}/fn/dutyboard/board${path}`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${auth.id_token}` }, body: JSON.stringify(body) });
  assert.ok(res.ok, `${path}: ${res.status}`);
  return res.json();
}

// A second person, made a member of each board, to see what a member sees.
const memberEmail = `notes-member-${Date.now()}@dutyboard.test`;
const memberPassword = "notes-member-password";
const signup = await fetch(`${base}/v1/auth/dutyboard-auth/signup`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: memberEmail, name: "Notes Member", password: memberPassword }) });
assert.ok(signup.ok, `signup: ${signup.status}`);

async function signIn(page, who, pass) {
  await page.getByLabel("Email", { exact: true }).fill(who);
  await page.getByLabel("Password", { exact: true }).fill(pass);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
}

const browser = await chromium.launch({ headless: true });
try {
  for (const [width, theme] of [[1280, "light"], [390, "dark"], [1280, "dark"], [390, "light"]]) {
    const tag = `${width}-${theme}`;
    const board = `notes-${width}-${theme}-${Date.now()}`;
    await api("/projects/create", { project_id: board, name: "Kitchen" });
    await api("/note/create", { project_id: board, title: "An idea", brief: "Worth a duty one day." });

    const context = await browser.newContext({ viewport: { width, height: 900 }, reducedMotion: "reduce" });
    await context.addInitScript(theme => location.protocol.startsWith("http") && localStorage.setItem("dutyboard.theme", theme), theme);
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", err => errors.push(err.message));
    const noSideScroll = async where => assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), `${tag} ${where}: the page scrolls sideways`);
    const shot = async name => shots && page.screenshot({ path: `${shots}/${name}-${tag}.png`, fullPage: true });
    const profileWrites = [];
    page.on("request", req => req.url().endsWith("/projects/profile") && profileWrites.push(req.postDataJSON()));

    await page.goto(`${site}/#/b/${board}/settings?tab=notes`);
    await signIn(page, email, password);
    const panel = page.locator("#panel-notes");
    await panel.getByRole("heading", { name: "Notes" }).waitFor();
    const interval = panel.getByLabel("Suggest duties from notes");
    const deletes = panel.getByLabel("Delete a note when the work from it is done");
    assert.equal(await page.getByRole("tab", { name: "Notes" }).getAttribute("aria-selected"), "true", `${tag}: the address opens the Notes tab`);
    assert.equal(await interval.inputValue(), "0", `${tag}: off by default`);
    assert.equal(await interval.locator("option:checked").textContent(), "Only when someone asks");
    assert.equal(await deletes.isChecked(), false, `${tag}: deleting is off by default`);
    await noSideScroll("Notes tab");
    await shot("notes-tab-off");

    // Edits on the Project tab, not saved, one of them a repository URL the board would refuse.
    const unsaved = "Typed on the Project tab and never saved";
    await page.getByRole("tab", { name: "Project" }).click();
    await page.locator("#set-desc").fill(unsaved);
    await page.locator("#set-repo").fill("not a repository");
    await page.getByRole("tab", { name: "Notes" }).click();
    await panel.getByRole("heading", { name: "Notes" }).waitFor();

    // The tab list by keyboard: away and back.
    const notesTab = page.getByRole("tab", { name: "Notes" });
    await notesTab.focus();
    await page.keyboard.press("ArrowLeft");
    await page.waitForFunction(() => document.activeElement?.id === "tab-recurring");
    assert.equal(await page.getByRole("tab", { name: "Recurring" }).getAttribute("aria-selected"), "true");
    await page.keyboard.press("ArrowRight");
    await page.waitForFunction(() => document.activeElement?.id === "tab-notes");
    assert.ok(await panel.isVisible(), `${tag}: back on the Notes tab`);

    // Both controls and Save by keyboard: into the panel, past the link to the Notes page, the interval,
    // the checkbox, Save.
    await page.keyboard.press("Tab");
    await page.keyboard.press("Tab");
    assert.equal(await page.evaluate(() => document.activeElement?.textContent.trim()), "notes", `${tag}: Tab reaches the link to the Notes page`);
    await page.keyboard.press("Tab");
    assert.equal(await page.evaluate(() => document.activeElement?.id), "notes-auto", `${tag}: Tab reaches the interval`);
    await interval.selectOption("24");
    await page.keyboard.press("Tab");
    assert.ok(await deletes.evaluate(el => el === document.activeElement), `${tag}: Tab reaches the checkbox`);
    await page.keyboard.press("Space");
    assert.equal(await deletes.isChecked(), true);
    await page.keyboard.press("Tab");
    assert.equal(await page.evaluate(() => document.activeElement?.textContent.trim()), "Save", `${tag}: Tab reaches Save`);
    await page.keyboard.press("Enter");
    await page.getByRole("status").filter({ hasText: "Saved. The board suggests duties from new notes by itself, every day." }).waitFor();
    await shot("notes-tab-saved");
    assert.deepEqual(profileWrites, [{ project_id: board, profile: { notes: { auto_suggest_hours: 24, delete_when_done: true } } }], `${tag}: the Notes tab sends its own settings and nothing else`);
    const saved = await api("/board/profile", { project_id: board });
    assert.deepEqual(saved.profile.notes, { auto_suggest_hours: 24, delete_when_done: true }, `${tag}: the board has what was saved`);
    assert.deepEqual(Object.keys(saved.profile).sort(), ["notes", "updated_at"], `${tag}: a board with no profile gets its Notes settings, not a default profile`);
    assert.equal(saved.runner, null, `${tag}: nor a runner`);
    assert.equal(await page.locator("#set-desc").inputValue(), unsaved, `${tag}: the Project tab's edit is still there to save or drop`);
    assert.equal(await page.locator("#tab-machines").count(), 0, `${tag}: Notes settings alone do not make it a board for a machine`);

    // A reload keeps them.
    await page.goto("about:blank");
    await page.goto(`${site}/#/b/${board}/settings?tab=notes`);
    await panel.getByRole("heading", { name: "Notes" }).waitFor();
    await page.waitForFunction(() => document.getElementById("notes-auto")?.value === "24");
    assert.equal(await interval.locator("option:checked").textContent(), "Every day");
    assert.equal(await deletes.isChecked(), true, `${tag}: kept across a reload`);

    // A refused save says so, and changes nothing.
    await page.route("**/projects/profile", route => route.fulfill({ status: 400, json: { error: { code: "INVALID_ARGUMENT", message: "'profile.notes.auto_suggest_hours' must be a whole number of hours from 0 to 720" } } }), { times: 1 });
    await interval.selectOption("1");
    await panel.getByRole("button", { name: "Save" }).click();
    await page.getByRole("alert").filter({ hasText: "whole number of hours" }).waitFor();
    await noSideScroll("refused save");
    await shot("notes-tab-refused");
    assert.equal((await api("/board/profile", { project_id: board })).profile.notes.auto_suggest_hours, 24);

    // The Notes page says the board suggests duties by itself, and links back here.
    await page.goto("about:blank");
    await page.goto(`${site}/#/b/${board}/notes`);
    const hint = page.getByText("The board also suggests duties from new notes by itself, every day.");
    await hint.waitFor();
    await noSideScroll("Notes page");
    await shot("notes-page-hint");
    await hint.getByRole("link", { name: "Notes settings" }).click();
    await panel.getByRole("heading", { name: "Notes" }).waitFor();
    assert.match(page.url(), /tab=notes/);

    // A member sees the settings and cannot change them.
    await api("/board/members/add", { project_id: board, email: memberEmail });
    const memberContext = await browser.newContext({ viewport: { width, height: 900 }, reducedMotion: "reduce" });
    await memberContext.addInitScript(theme => location.protocol.startsWith("http") && localStorage.setItem("dutyboard.theme", theme), theme);
    const memberPage = await memberContext.newPage();
    memberPage.on("pageerror", err => errors.push(`member: ${err.message}`));
    await memberPage.goto(`${site}/#/b/${board}/settings?tab=notes`);
    await signIn(memberPage, memberEmail, memberPassword);
    const memberPanel = memberPage.locator("#panel-notes");
    await memberPanel.getByText("Only the owner can change it").waitFor();
    assert.equal(await memberPanel.getByLabel("Suggest duties from notes").isDisabled(), true, `${tag}: a member cannot change the interval`);
    assert.equal(await memberPanel.getByLabel("Delete a note when the work from it is done").isDisabled(), true);
    assert.equal(await memberPanel.getByLabel("Suggest duties from notes").inputValue(), "24", `${tag}: a member sees what is set`);
    assert.equal(await memberPanel.getByRole("button", { name: "Save" }).count(), 0, `${tag}: a member has no Save`);
    if (shots) await memberPage.screenshot({ path: `${shots}/notes-tab-member-${tag}.png`, fullPage: true });
    await memberContext.close();

    assert.deepEqual(errors, [], `${tag}: no page errors`);
    await context.close();
    await api("/projects/delete", { project_id: board, confirm: board });
    console.log(`  ✓ ${tag}`);
  }
} finally {
  await browser.close();
}
console.log("Notes settings browser passed: off by default, keyboard through the tabs and both controls, saved alone with its own notice (no default profile or runner, unsaved and invalid Project edits not sent), kept across a reload, a refused save shown, a member's disabled view, and the Notes page hint linking back, at 1280 and 390 px in both themes.");
