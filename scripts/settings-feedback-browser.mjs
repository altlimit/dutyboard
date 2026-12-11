#!/usr/bin/env node
// Emulator E2E: npm run setup, npm run demo, npm run dev; use an installed Playwright.
import assert from "node:assert/strict";
const { chromium } = await import(process.env.DUTYBOARD_PLAYWRIGHT_MODULE || "playwright");
const base = process.env.ALTENGINE_URL || "http://127.0.0.1:9191";
assert.match(base, /^http:\/\/(localhost|127\.0\.0\.1):/, "emulator only");
const site = `http://127.0.0.1:${process.env.DUTYBOARD_PORT || 5173}`;
const email = process.env.DUTYBOARD_DEMO_EMAIL || "demo@dutyboard.test";
const password = process.env.DUTYBOARD_DEMO_PASSWORD || "dutyboard-demo-account";
const auth = await fetch(`${base}/v1/auth/dutyboard-auth/signin`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ identifier: email, password }) }).then(r => r.json());
assert.ok(auth.id_token, "seed demo first");
async function api(path, body) {
  const res = await fetch(`${base}/fn/dutyboard/board${path}`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${auth.id_token}` }, body: JSON.stringify(body) });
  assert.ok(res.ok, `${path}: ${res.status}`);
  return res.json();
}
const board = `feedback-${Date.now()}`;
await api("/projects/create", { project_id: board, name: "Settings feedback" });
await api("/projects/profile", { project_id: board, profile: {
  workspace: "repo", type: "webapp", repo_url: "https://github.com/example/test.git",
  deploy: { method: "altengine" },
} });
await api("/board/roster/set", { project_id: board, preset: "software" });

const link = { project_id: board, machine_id: "feedback-laptop", machine_name: "Laptop", online: true, runs: [] };
const laptop = {
  machine_id: link.machine_id, name: link.machine_name, online: true, paused: false, links: [link],
  os: "linux", arch: "amd64",
  readiness: { checked_at: Date.now(), items: [
    { key: "codex", label: "Codex", state: "todo", needed: true, actions: ["install"] },
    { key: "deploy_key", label: "Altengine", state: "todo", actions: ["sign_in"] },
  ] },
};
const desk = { machine_id: "feedback-desk", name: "Desk", online: false, paused: true, links: [], os: "linux", arch: "amd64" };

async function assertButtonText(scope, name, expected) {
  const button = scope.getByRole("button", { name });
  assert.equal((await button.textContent()).replace(/\s+/g, " ").trim(), expected);
}

const browser = await chromium.launch({ headless: true });
try {
  for (const [width, theme] of [[1280, "light"], [1280, "dark"], [390, "light"], [390, "dark"]]) {
    const context = await browser.newContext({ viewport: { width, height: 800 }, reducedMotion: "reduce" });
    await context.addInitScript(theme => localStorage.setItem("dutyboard.theme", theme), theme);
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", e => errors.push(e.message));
    await page.route("**/board/machines/list", route => route.fulfill({ json: { machines: [laptop, desk] } }));
    await page.route("**/board/runners", route => route.fulfill({ json: { runners: [link] } }));
    await page.route("**/board/members/list", route => route.fulfill({ json: {
      members: [{ uid: "feedback-member", name: "Board member", identifier: "member@dutyboard.test", added_at: Date.now() }],
      max_members: 10,
    } }));
    await page.goto(`${site}/#/b/${board}/settings?tab=project`);
    await page.getByLabel("Email", { exact: true }).fill(email);
    await page.getByLabel("Password", { exact: true }).fill(password);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    assert.equal(await page.locator("html").getAttribute("data-theme"), theme);
    const feedback = page.locator(".save-feedback--visible:visible");
    async function visibleFeedback(message, role = "status") {
      await feedback.getByRole(role).filter({ hasText: message }).waitFor();
      assert.equal(await feedback.count(), 1, "one visible notification");
      const box = await feedback.boundingBox();
      assert.ok(box.x >= 0 && box.y >= 0 && box.x + box.width <= width && box.y + box.height <= 800, "entire feedback in viewport");
      assert.equal(await feedback.getByRole(role).getAttribute("aria-atomic"), "true");
      assert.equal(await feedback.evaluate(e => e.contains(document.activeElement)), false, "feedback does not steal focus");
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), "no horizontal overflow");
    }
    async function dismissFeedback(scope) {
      const scrollBefore = await scope.evaluate(e => [scrollX, scrollY, e.scrollLeft, e.scrollTop]);
      // No close button: Escape from the toast (or a click on it) dismisses it.
      const dismiss = feedback.locator("[aria-live]:not(:empty)");
      await dismiss.focus();
      await dismiss.press("Escape");
      await feedback.waitFor({ state: "hidden" });
      assert.equal(await scope.evaluate(e => {
        const focused = document.activeElement;
        return e.contains(focused) && focused !== document.body && focused.tabIndex >= 0
          && !focused.matches(":disabled") && focused.getClientRects().length > 0
          && !focused.closest(".save-feedback");
      }), true, "dismissal returns focus to a usable control in the same page or dialog");
      assert.deepEqual(await scope.evaluate(e => [scrollX, scrollY, e.scrollLeft, e.scrollTop]), scrollBefore, "dismissal does not scroll");
    }
    const save = page.locator("#panel-project").getByRole("button", { name: "Save", exact: true });
    await save.scrollIntoViewIfNeeded();
    await save.focus();
    assert.ok(await page.evaluate(() => scrollY > 400), "save while top is off-screen");
    const scrollBefore = await page.evaluate(() => scrollY);
    await save.press("Enter");
    await visibleFeedback("Saved. Machines");
    assert.ok(Math.abs(await page.evaluate(() => scrollY) - scrollBefore) < 10, "no jump to top");
    // Repeated success clears the existing announcement during the next request.
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    await page.route("**/projects/profile", async route => { await gate; await route.continue(); }, { times: 1 });
    await save.click();
    await page.locator(".save-feedback--visible:visible").waitFor({ state: "hidden" });
    assert.equal(await save.isDisabled(), true);
    release();
    await visibleFeedback("Saved. Machines");
    for (let attempt = 0; attempt < 2; attempt++) {
      await page.route("**/projects/profile", route => route.fulfill({ status: 400, contentType: "application/json", body: JSON.stringify({ error: { message: "Test save rejected" } }) }), { times: 1 });
      const rejected = page.waitForResponse(r => r.url().endsWith("/projects/profile"));
      await save.click();
      await rejected;
      await visibleFeedback("Test save rejected", "alert");
    }
    await page.screenshot({ path: `/tmp/settings-feedback-${width}-${theme}.png` });
    await dismissFeedback(page.locator("#panel-project"));
    assert.equal(await save.evaluate(e => e === document.activeElement), true, "page save regains focus");
    await save.click();
    await visibleFeedback("Saved. Machines");
    await dismissFeedback(page.locator("#panel-project"));
    await assertButtonText(page.locator('[aria-labelledby="deploy-connect-h"]'), /^Connect/, "Connect Laptop to altengine");

    await page.locator("#tab-machines").click();
    await assertButtonText(page.locator("#panel-machines"), /^Unlink/, "Unlink Laptop");
    await page.locator("#tab-members").click();
    await assertButtonText(page.locator("#panel-members"), /^Remove/, "Remove Board member");

    await page.getByRole("tab", { name: "Rules", exact: true }).click();
    await page.getByRole("button", { name: "Edit rules" }).click();
    await page.getByLabel("Rules, in markdown").fill("Keep save feedback visible.");
    await page.getByRole("button", { name: "Save rules" }).click();
    await visibleFeedback("Rules saved.");

    await page.getByRole("tab", { name: "Recurring", exact: false }).click();
    await page.getByRole("button", { name: "Add a recurring duty" }).click();
    const schedule = page.getByRole("dialog", { name: "New recurring duty" });
    await schedule.getByLabel("Title", { exact: true }).fill(`Feedback schedule ${width}`);
    await schedule.getByLabel("What needs doing, every time").fill("Local browser verification only.");
    await page.route("**/schedules/create", route => route.fulfill({ status: 400, contentType: "application/json", body: JSON.stringify({ error: { message: "Test schedule rejected" } }) }), { times: 1 });
    await schedule.getByRole("button", { name: "Make it recur" }).click();
    await visibleFeedback("Test schedule rejected", "alert");
    assert.equal(await schedule.locator("p.notice--error").innerText(), "Test schedule rejected");
    await schedule.getByRole("button", { name: "Make it recur" }).click();
    await schedule.waitFor({ state: "hidden" });
    await visibleFeedback("Recurring duty created.");
    const row = page.locator(".schedules > li").filter({ hasText: `Feedback schedule ${width}` });
    await row.getByRole("button", { name: "Pause", exact: true }).click();
    await visibleFeedback("Recurring duty paused.");
    await row.getByRole("button", { name: "Start again", exact: true }).click();
    await visibleFeedback("Recurring duty resumed.");
    await row.getByRole("button", { name: "Edit", exact: true }).click();
    await page.getByRole("dialog", { name: "Recurring duty", exact: true }).getByRole("button", { name: "Save", exact: true }).click();
    await visibleFeedback("Recurring duty saved.");
    const stopName = `Stop Feedback schedule ${width}`;
    await assertButtonText(row, /^Stop/, stopName);
    page.once("dialog", d => d.accept());
    await row.getByRole("button", { name: stopName, exact: true }).click();
    await visibleFeedback("Recurring duty stopped.");

    await page.getByRole("tab", { name: "Team", exact: true }).click();
    await feedback.waitFor({ state: "hidden" });
    const teamPanel = page.locator("#panel-team");
    await assertButtonText(teamPanel, /^Edit\s*Engineer$/, "Edit Engineer");
    const memory = page.locator('section[aria-labelledby="memory-h"]');
    const editMemory = memory.getByRole("button", { name: "Edit", exact: true });
    const dialog = page.getByRole("dialog", { name: "Edit the team's memory", exact: true });
    async function escapeMemory(message) {
      await page.keyboard.press("Escape");
      await dialog.waitFor({ state: "detached" });
      assert.equal(await editMemory.evaluate(e => e === document.activeElement), true, message);
    }
    await editMemory.click();
    await dialog.waitFor();
    await escapeMemory("ordinary Escape returns focus to Edit memory");

    const draft = `Memory from ${width}px ${theme} browser`;
    const memoryField = dialog.getByLabel("Memory, in markdown");
    await editMemory.click();
    await memoryField.fill(draft);
    await page.route("**/board/memory/write", route => route.fulfill({ status: 403, contentType: "application/json", body: JSON.stringify({ error: { message: "Test memory permission changed" } }) }), { times: 1 });
    await dialog.getByRole("button", { name: "Save memory" }).click();
    await visibleFeedback("Test memory permission changed", "alert");
    assert.equal(await dialog.locator(".save-feedback--visible").count(), 1, "feedback belongs to modal top layer");
    assert.equal(await dialog.locator("p.notice--error").innerText(), "Test memory permission changed", "inline validation retained");
    await page.screenshot({ path: `/tmp/settings-modal-${width}-${theme}.png` });
    await dismissFeedback(dialog);
    assert.equal(await dialog.getByRole("button", { name: "Save memory" }).evaluate(e => e === document.activeElement), true, "modal save regains focus");
    await page.keyboard.press("Tab");
    await escapeMemory("after dismissing a failed save and pressing Tab, Escape returns focus to Edit memory");
    await editMemory.press("Enter");
    await memoryField.fill(draft);
    await dialog.getByRole("button", { name: "Save memory" }).click();
    await dialog.waitFor({ state: "hidden" });
    await visibleFeedback("The memory is saved.");
    assert.ok(await page.evaluate(() => scrollY > 400), "team result visible while scrolled");
    await page.screenshot({ path: `/tmp/settings-team-${width}-${theme}.png` });

    // Real repeated actions must issue fresh feedback even when the server returns identical text.
    for (const action of ["retro", "draft"]) {
      for (let attempt = 0; attempt < 3; attempt++) {
        if (action === "draft") {
          await page.getByRole("button", { name: "Have an agent draft one for this board" }).click();
        }
        const result = page.waitForResponse(r => r.url().endsWith(`/board/roster/${action}`));
        await page.getByRole("button", { name: action === "retro" ? "Look back now" : "Draft a team", exact: true }).click();
        const response = await result;
        assert.equal(response.ok(), true);
        const { existing } = await response.json();
        const message = action === "retro"
          ? (existing ? "A look back is already under way" : "A duty to look at what keeps being sent back")
          : (existing ? "A team is already being drafted" : "A duty to draft this board's team");
        await visibleFeedback(message);
        await dismissFeedback(teamPanel);
      }
    }

    await page.getByRole("tab", { name: "Board access", exact: true }).click();
    const add = page.getByRole("button", { name: "Add board access" });
    await add.waitFor();
    await page.locator("#access-source option").first().waitFor({ state: "attached" });
    await page.route("**/board/access/set", route => route.fulfill({ status: 400, contentType: "application/json", body: JSON.stringify({ error: { message: "Test access rejected" } }) }), { times: 1 });
    await add.click();
    await visibleFeedback("Test access rejected", "alert");
    await add.click();
    await visibleFeedback("Saved:");
    await page.getByRole("button", { name: "Remove access", exact: true }).click();
    await visibleFeedback("Access removed.");

    await page.goto(`${site}/#/machines`);
    const laptopRow = page.locator(`#machine-${laptop.machine_id}`);
    await assertButtonText(laptopRow, /^Pause/, "Pause Laptop");
    await assertButtonText(page.locator(`#machine-${desk.machine_id}`), /^Resume/, "Resume Desk");
    await laptopRow.getByRole("button", { name: "Laptop", exact: true }).click();
    await assertButtonText(laptopRow, /^Install/, "Install Codex");
    assert.deepEqual(errors, []);
    await context.close();
    console.log(`${width}px ${theme}: settings feedback, recurring, modal validation, Escape focus, team, access and button name spacing passed.`);
  }
} finally {
  await browser.close();
  await api("/projects/delete", { project_id: board, confirm: board });
}
