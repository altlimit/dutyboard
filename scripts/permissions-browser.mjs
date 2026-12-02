#!/usr/bin/env node
// Optional browser E2E: run npm run setup, npm run demo and npm run dev on the emulator.
// DUTYBOARD_PLAYWRIGHT_MODULE can point at an already installed Playwright index.mjs.
//
// A board's permission choice is one value each agent reads in its own terms. With Antigravity among
// the agents that may work a board — named on it, in its priority list, or in its machines' defaults —
// no choice promises a sandbox, and what the choice does with each agent is said where it is chosen.
import assert from "node:assert/strict";
const { chromium } = await import(process.env.DUTYBOARD_PLAYWRIGHT_MODULE || "playwright");
const base = process.env.ALTENGINE_URL || "http://127.0.0.1:9191";
assert.match(base, /^http:\/\/(localhost|127\.0\.0\.1):/, "browser test is emulator-only");
const site = `http://localhost:${process.env.DUTYBOARD_PORT || 5173}`;
const email = process.env.DUTYBOARD_DEMO_EMAIL || "demo@dutyboard.test";
const password = process.env.DUTYBOARD_DEMO_PASSWORD || "dutyboard-demo-account";
const auth = await fetch(`${base}/v1/auth/dutyboard-auth/signin`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ identifier: email, password }) }).then((r) => r.json());
assert.ok(auth.id_token, "seed demo account first");
async function api(path, body, token = auth.id_token) {
  const res = await fetch(`${base}/fn/dutyboard/board${path}`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: JSON.stringify(body) });
  assert.ok(res.ok, `${path}: ${res.status} ${await res.clone().text()}`);
  return res.json();
}

const stamp = Date.now();
const any = (agent) => ({ agent, model: "", effort: "" });
const boards = {
  named: { runner: { agent: "antigravity" }, agents: ["Antigravity"] },
  mixed: { runner: { options: [any("codex"), any("antigravity")] }, agents: ["Codex", "Antigravity"] },
  defaults: { runner: { use_machine_defaults: true }, agents: ["Antigravity"] },
};
for (const [name, b] of Object.entries(boards)) {
  b.id = `permissions-${name}-${stamp}`;
  await api("/projects/create", { project_id: b.id, name: `Permissions: ${name}`, profile: { workspace: "files", description: "Permission labels." }, runner: { parallel: 1, ...b.runner } });
}
// The machine whose defaults the last board inherits: Antigravity enabled on it, linked to the board.
const started = await api("/connect/start", { name: `permissions-${stamp}`, os: "linux", arch: "amd64", cli_version: "2.40.0" });
await api("/connect/approve", { user_code: started.user_code });
const paired = await api("/connect/poll", { device_code: started.device_code });
await api("/machine/readiness", { items: [{ key: "antigravity", label: "Antigravity", state: "ok" }] }, paired.machine_key);
await api("/machines/update", { machine_id: paired.machine_id, agent_options: [any("antigravity")] });
await api("/machine/link", { project_id: boards.defaults.id }, paired.machine_key);

const browser = await chromium.launch({ headless: true });
try {
  for (const [width, theme] of [[1280, "light"], [390, "dark"]]) {
    const context = await browser.newContext({ viewport: { width, height: 900 }, reducedMotion: "reduce" });
    // Not on about:blank, which has no storage: each board is opened from it, so the page reloads.
    await context.addInitScript((theme) => location.protocol.startsWith("http") && localStorage.setItem("dutyboard.theme", theme), theme);
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", (err) => errors.push(err.message));
    let signedIn = false;
    for (const [name, b] of Object.entries(boards)) {
      await page.goto("about:blank");
      await page.goto(`${site}/#/b/${b.id}/settings?tab=project`);
      if (!signedIn) {
        await page.getByLabel("Email", { exact: true }).fill(email);
        await page.getByLabel("Password", { exact: true }).fill(password);
        await page.getByRole("button", { name: "Sign in", exact: true }).click();
        signedIn = true;
      }
      const select = page.getByLabel("Permissions", { exact: true });
      await select.waitFor();
      const labels = await select.locator("option").allTextContents();
      assert.ok(labels.every((l) => !/with sandbox/i.test(l)), `${name}: ${labels}`);
      assert.match(await select.locator("option:checked").textContent(), /no sandbox for Antigravity/, name);

      // What the choice does with each agent is read out with the choice itself.
      const described = await select.getAttribute("aria-describedby");
      assert.ok(described, `${name}: the choice is not described`);
      const effects = page.locator(`[id="${described}"]`);
      const items = () => effects.getByRole("listitem").allTextContents();
      assert.deepEqual((await items()).map((t) => t.split(" — ")[0]), b.agents, name);
      assert.match((await items()).find((t) => t.startsWith("Antigravity")), /no sandbox: runs any command/);
      if (name === "mixed") assert.match((await items())[0], /^Codex — sandboxed to its worktree/);

      await select.focus();
      await select.selectOption("bypassPermissions");
      assert.match((await items()).find((t) => t.startsWith("Antigravity")), /no sandbox: approves everything/);
      assert.match(await select.locator("option:checked").textContent(), /sandboxed machines only/);
      await select.selectOption("acceptEdits");

      await effects.scrollIntoViewIfNeeded();
      await page.screenshot({ path: `/tmp/permissions-${name}-${width}-${theme}.png` });
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${name}: page overflow at ${width}px`);
    }
    assert.deepEqual(errors, []);
    await context.close();
  }
} finally {
  await browser.close();
  for (const b of Object.values(boards)) await api("/projects/delete", { project_id: b.id }).catch(() => {});
}
console.log("Permissions: Antigravity's choices promise no sandbox, and say what each does with each agent, at 1280px and 390px.");
