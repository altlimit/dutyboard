#!/usr/bin/env node
// npm run setup && npm run demo && npm run dev; uses the installed Playwright.
import assert from "node:assert/strict";
import { buildVersion } from "./build-version.mjs";
const { chromium } = await import(process.env.DUTYBOARD_PLAYWRIGHT_MODULE || "playwright");
const version = buildVersion();
const site = `http://localhost:${process.env.DUTYBOARD_PORT || 5173}`;
const browser = await chromium.launch({ headless: true });
try {
  for (const [width, theme] of [[1280, "light"], [390, "dark"]]) {
    const context = await browser.newContext({ viewport: { width, height: 800 } });
    await context.addInitScript(theme => localStorage.setItem("dutyboard.theme", theme), theme);
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", e => errors.push(e.message));
    let mismatch = false, releaseFailure = false, update = false, machinesFailure = false, unknownVersion = false;
    let finishLoading;
    const loading = new Promise(resolve => { finishLoading = resolve; });
    await page.route("**/health", route => route.fulfill({ json: { ok: true, version: unknownVersion ? "dev" : mismatch ? "2.3.0" : version } }));
    await page.route("**/release", route => route.fulfill(releaseFailure ? { status: 404, body: "old server" } : { json: { current: version, latest: update ? "2.999.0" : version, update_available: update } }));
    await page.route("**/machines/list", async route => { await loading; return route.fulfill(machinesFailure ? { status: 503, json: { error: { message: "Machines unavailable" } } } : { json: { machines: ["2.1.0", "2.900.0"].map((v, i) => ({ machine_id: `version-${i}`, name: `Machine ${i}`, cli_version: v, links: [], online: false, os: "linux", arch: "amd64" })) } }); });
    await page.goto(`${site}/#/machines`);
    await page.getByLabel("Email", { exact: true }).fill(process.env.DUTYBOARD_DEMO_EMAIL || "demo@dutyboard.test");
    await page.getByLabel("Password", { exact: true }).fill(process.env.DUTYBOARD_DEMO_PASSWORD || "dutyboard-demo-account");
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await page.getByRole("status").filter({ hasText: "Loading…" }).waitFor();
    finishLoading();
    const versions = page.locator("details.versions");
    await versions.waitFor();
    assert.match(await versions.locator("summary").innerText(), /console and board/);
    assert.equal(await versions.getAttribute("open"), null, "independent CLI versions do not open a warning");
    await versions.locator("summary").focus();
    await versions.locator("summary").press("Enter");
    assert.match(await versions.innerText(), /2\.1\.0/);
    assert.match(await versions.innerText(), /2\.900\.0/);
    assert.match(await versions.innerText(), /Machine CLI versions are independent/);
    assert.doesNotMatch(await versions.innerText(), /Behind:|versions differ/);
    mismatch = true;
    await page.reload();
    await versions.locator("summary").filter({ hasText: "versions differ" }).waitFor();
    assert.notEqual(await versions.getAttribute("open"), null);
    assert.match(await versions.innerText(), /Reload the console after an upgrade/);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), "no horizontal overflow");
    await page.screenshot({ path: `/tmp/duty-versions-${width}.png`, fullPage: true });
    mismatch = false; releaseFailure = true;
    await page.reload();
    await versions.waitFor();
    assert.doesNotMatch(await versions.innerText(), /is out|versions differ/);
    unknownVersion = true;
    await page.reload();
    await versions.waitFor();
    assert.doesNotMatch(await versions.locator("summary").innerText(), /console and board/);
    unknownVersion = false; releaseFailure = false; update = true;
    await page.reload();
    await versions.locator("summary").filter({ hasText: "2.999.0 is out" }).waitFor();
    assert.match(await versions.innerText(), /machines update separately/);
    machinesFailure = true;
    await page.reload();
    await page.getByText("Machines unavailable", { exact: true }).waitFor();
    assert.deepEqual(errors, []);
    await context.close();
    console.log(`${width}px ${theme}: independent CLI versions, hosted mismatch/update, old-server fallback and keyboard passed.`);
  }
} finally { await browser.close(); }
