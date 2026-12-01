#!/usr/bin/env node
// Optional browser E2E: run npm run setup, npm run demo and npm run dev on the emulator.
// DUTYBOARD_PLAYWRIGHT_MODULE can point at an already installed Playwright index.mjs.
// SECRETS_SHOTS names a folder for screenshots of each width and theme.
//
// The MCP secrets UI: a machine's Secrets tab (all set, some missing, set, replace, offline, no key)
// and board settings' secret rows (add, remove, the machines' dots, set from there, waiting for a
// machine to see a name just saved). The emulator has no machines that report secrets, so
// `/machines/list` and the machine request routes are stubbed; the board and its profile are real.
import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";
const { chromium } = await import(process.env.DUTYBOARD_PLAYWRIGHT_MODULE || "playwright");
const base = process.env.ALTENGINE_URL || "http://127.0.0.1:9191";
assert.match(base, /^http:\/\/(localhost|127\.0\.0\.1):/, "browser test is emulator-only");
const site = `http://localhost:${process.env.DUTYBOARD_PORT || 5173}`;
const shots = process.env.SECRETS_SHOTS || "";
const email = process.env.DUTYBOARD_DEMO_EMAIL || "demo@dutyboard.test";
const password = process.env.DUTYBOARD_DEMO_PASSWORD || "dutyboard-demo-account";
const auth = await fetch(`${base}/v1/auth/dutyboard-auth/signin`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ identifier: email, password }) }).then(r => r.json());
assert.ok(auth.id_token, "seed demo account first");
async function api(path, body, token = auth.id_token) {
  const res = await fetch(`${base}/fn/dutyboard/board${path}`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: JSON.stringify(body) });
  assert.ok(res.ok, `${path}: ${res.status}`);
  return res.json();
}

// A real P-256 key, so the browser seals to it as it would to a machine's.
const machineKey = await webcrypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
const sealKey = Buffer.from(await webcrypto.subtle.exportKey("raw", machineKey.publicKey)).toString("base64url");

/** Four machines on `board`: some missing, all set, no key, offline. */
function fleet(board) {
  const S = (server, name) => ({ board, server, name, header: server === "shop", note: server === "shop" ? "The shop's API" : "" });
  const all = [S("shop", "Authorization"), S("shop", "X-Team"), S("gh", "GITHUB_TOKEN")];
  const machine = (id, name, { online = true, key = sealKey } = {}) => ({
    machine_id: id, name, agent_prefix: `dutyboard/${name}`, os: "linux", arch: "amd64", cli_version: "2.63.0", paused: false, max_sessions: 3,
    agent_options: null, auto_levels: [], seal_key: key, remote_setup: "auto", workspace_root: "", created_at: Date.now(), last_seen_at: Date.now(), online,
    links: [{ project_id: board, machine_id: id, machine_name: name, agent_prefix: `dutyboard/${name}`, path_hint: "", runs: [], problem: "", notice: "" }],
    requests: [],
    readiness: {
      items: [
        { key: "claude-code", label: "Claude Code", state: "ok", needed: true, boards: [], detail: "", fix: "", actions: [] },
        { key: "mcp_secrets", label: "MCP server secrets", state: "todo", needed: true, boards: [board], detail: "", fix: "dutyboard --mcp-secrets", actions: [], secrets: [], stored: [] },
      ],
      checked_at: Date.now(), reported_at: Date.now(),
    },
  });
  const machines = [
    machine("m-laptop", "laptop"),
    machine("m-desk", "desk"),
    machine("m-old", "oldbox", { key: "" }),
    machine("m-travel", "travel", { online: false }),
  ];
  const missingOf = { "m-laptop": ["Authorization"], "m-old": ["Authorization", "X-Team", "GITHUB_TOKEN"], "m-travel": ["GITHUB_TOKEN"] };
  for (const m of machines) {
    const item = m.readiness.items[1];
    item.secrets = all.filter(s => (missingOf[m.machine_id] || []).includes(s.name));
    item.stored = all.filter(s => !(missingOf[m.machine_id] || []).includes(s.name));
    item.state = item.secrets.length ? "todo" : "ok";
  }
  return machines;
}

/** Stub the machine routes on `page` over `machines`; what was sent is pushed to `sent`. */
async function stub(page, machines, sent, board) {
  const state = { seeNew: false, retried: [] };
  const item = m => m.readiness.items.find(it => it.key === "mcp_secrets");
  await page.route("**/board/machines/list", route => route.fulfill({ json: { machines, max_machines: 10 } }));
  await page.route("**/board/machines/retry", async route => {
    const { machine_id } = route.request().postDataJSON();
    state.retried.push(machine_id);
    // The machine reads the board again: names it had not seen show as missing.
    if (state.seeNew) {
      const profile = (await api("/board/open", { project_id: board })).project.profile;
      const m = machines.find(x => x.machine_id === machine_id);
      for (const server of profile.mcp_servers) for (const name of server.secrets) {
        const known = [...item(m).secrets, ...item(m).stored].some(s => s.server === server.name && s.name === name);
        if (!known) item(m).secrets.push({ board, server: server.name, name, header: !!server.url, note: server.note || "" });
      }
      item(m).state = item(m).secrets.length ? "todo" : "ok";
      m.readiness.reported_at = Date.now();
    }
    route.fulfill({ json: { ok: true } });
  });
  await page.route("**/board/machine/request", route => {
    const body = route.request().postDataJSON();
    const request = { request_id: `req-${sent.length}`, machine_id: body.machine_id, kind: body.kind, tool: "mcp_secrets", status: "pending", result: "", created_at: Date.now(), updated_at: Date.now() };
    sent.push({ body, request });
    machines.find(m => m.machine_id === body.machine_id).requests.push(request);
    route.fulfill({ json: { request } });
  });
  // The machine opens the envelope and stores what it was sent: those names move to stored.
  await page.route("**/board/machine/request/get", async route => {
    const { request_id } = route.request().postDataJSON();
    const one = sent.find(s => s.request.request_id === request_id);
    const m = machines.find(x => x.machine_id === one.body.machine_id);
    const names = await opened(one.body.sealed);
    item(m).stored.push(...item(m).secrets.filter(s => names.some(n => n.server === s.server && n.name === s.name)));
    item(m).secrets = item(m).secrets.filter(s => !names.some(n => n.server === s.server && n.name === s.name));
    item(m).state = item(m).secrets.length ? "todo" : "ok";
    m.requests = m.requests.filter(r => r.request_id !== request_id);
    const updated = Date.now();
    m.readiness.reported_at = updated;
    route.fulfill({ json: { request: { ...one.request, status: "done", result: `stored ${names.length} secret${names.length === 1 ? "" : "s"}`, updated_at: updated } } });
  });
  return state;
}

/** What a sealed envelope carries, opened with the machine's key, as lib/seal.js and cli/internal/seal make it. */
async function opened(envelope) {
  const [version, oneTime, nonce, sealed] = envelope.split(".");
  assert.equal(version, "v1");
  const { subtle } = webcrypto;
  const curve = { name: "ECDH", namedCurve: "P-256" };
  const raw = Buffer.from(sealKey, "base64url");
  const oneTimeRaw = Buffer.from(oneTime, "base64url");
  const shared = await subtle.deriveBits({ name: "ECDH", public: await subtle.importKey("raw", oneTimeRaw, curve, false, []) }, machineKey.privateKey, 256);
  const context = new TextEncoder().encode("dutyboard-seal-v1");
  const key = await subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: new Uint8Array(0), info: Buffer.concat([context, raw, oneTimeRaw]) },
    await subtle.importKey("raw", shared, "HKDF", false, ["deriveKey"]),
    { name: "AES-GCM", length: 256 }, false, ["decrypt"],
  );
  const plain = await subtle.decrypt({ name: "AES-GCM", iv: Buffer.from(nonce, "base64url"), additionalData: context }, key, Buffer.from(sealed, "base64url"));
  return JSON.parse(new TextDecoder().decode(plain)).secrets;
}

const browser = await chromium.launch({ headless: true });
try {
  for (const [width, theme] of [[1280, "light"], [390, "dark"], [1280, "dark"], [390, "light"]]) {
    const tag = `${width}-${theme}`;
    const board = `secrets-${width}-${theme}-${Date.now()}`;
    await api("/projects/create", { project_id: board, name: "Secrets" });
    await api("/projects/profile", {
      project_id: board,
      profile: {
        mcp_servers: [
          { name: "shop", url: "https://mcp.example.com/mcp", secrets: ["Authorization", "X-Team"], note: "The shop's API" },
          { name: "gh", command: "npx", args: ["gh-mcp"], secrets: ["GITHUB_TOKEN"] },
        ],
      },
    });
    const machines = fleet(board);
    const sent = [];

    const context = await browser.newContext({ viewport: { width, height: 900 }, reducedMotion: "reduce" });
    await context.addInitScript(theme => location.protocol.startsWith("http") && localStorage.setItem("dutyboard.theme", theme), theme);
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", err => errors.push(err.message));
    const state = await stub(page, machines, sent, board);
    const noSideScroll = async where => assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), `${tag} ${where}: the page scrolls sideways`);
    const shot = async name => shots && page.screenshot({ path: `${shots}/${name}-${tag}.png`, fullPage: true });

    await page.goto(`${site}/#/machines`);
    await page.getByLabel("Email", { exact: true }).fill(email);
    await page.getByLabel("Password", { exact: true }).fill(password);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await page.getByRole("heading", { name: "Your machines" }).waitFor();

    // Some missing: the checklist keeps one line, pointing at the Secrets tab, which counts what is missing.
    await page.getByRole("button", { name: "laptop", exact: true }).click();
    const laptop = page.locator("#machine-m-laptop");
    const secretsTab = laptop.getByRole("tab", { name: /Secrets/ });
    assert.match(await secretsTab.innerText(), /Secrets\s*1/);
    assert.equal(await laptop.getByRole("tab", { selected: true }).innerText().then(t => t.split("\n")[0].trim()), "Checklist");
    await laptop.getByRole("button", { name: "Set them under Secrets for laptop" }).click();
    assert.equal(await secretsTab.getAttribute("aria-selected"), "true");
    assert.ok(await secretsTab.evaluate(el => el === document.activeElement), "the tab it opened has focus");
    await laptop.getByText("2 of 3 set on laptop").waitFor();
    const panel = laptop.getByRole("tabpanel");
    assert.equal(await panel.locator(".secretdot--missing").count(), 1);
    assert.equal(await panel.locator(".secretdot--set").count(), 2);
    assert.deepEqual(await panel.locator(".secretdot").allInnerTexts(), ["missing", "set", "set"], "each dot has its word");
    assert.equal(await panel.locator("input").count(), 0, "a list, not a form behind a button");
    for (const server of ["shop", "gh"]) assert.ok(await panel.getByRole("heading", { name: `${board} — MCP server ${server}` }).isVisible(), server);
    assert.ok(await panel.getByText("header", { exact: true }).first().isVisible());
    assert.ok(await panel.getByText("environment variable", { exact: true }).isVisible());
    await noSideScroll("machine secrets");
    await shot("machines-some-missing");

    // Keyboard: arrows move between tabs, Tab goes into the panel and through its rows.
    await secretsTab.focus();
    await page.keyboard.press("ArrowLeft");
    assert.equal(await page.evaluate(() => document.activeElement.textContent.trim().split(/\s/)[0]), "Boards");
    await page.keyboard.press("ArrowRight");
    assert.equal(await secretsTab.getAttribute("aria-selected"), "true");
    await page.keyboard.press("Tab"); // the panel
    await page.keyboard.press("Tab");
    assert.equal(await page.evaluate(() => document.activeElement.textContent.replace(/\s+/g, " ").trim()), "Set Authorization");
    await page.keyboard.press("Tab");
    assert.equal(await page.evaluate(() => document.activeElement.textContent.replace(/\s+/g, " ").trim()), "Replace X-Team");

    // Set opens that row's field alone, focused; a pasted scheme moves into the picker.
    await page.keyboard.press("Shift+Tab");
    await page.keyboard.press("Enter");
    const authField = panel.getByLabel("Value for Authorization, " + board + " shop");
    assert.ok(await authField.evaluate(el => el === document.activeElement), "the opened field has focus");
    assert.equal(await panel.locator("input[type=password]").count(), 1, "only that row's field opens");
    await authField.fill("Bearer tok-123");
    assert.equal(await authField.inputValue(), "tok-123");
    assert.equal(await panel.getByLabel("Scheme for Authorization").inputValue(), "Bearer");
    await panel.getByText("Sends Authorization: Bearer •••••••").waitFor();
    // Replace a set one too; one Send carries both.
    await panel.getByRole("button", { name: "Replace X-Team" }).click();
    await panel.getByLabel("New value for X-Team, " + board + " shop").fill("team-9");
    await shot("machines-set-replace");
    await panel.getByRole("button", { name: "Send 2 to laptop" }).click();
    await laptop.getByText("2 of 3 set on laptop").waitFor();
    await page.getByText("Sent to laptop, encrypted").waitFor();
    assert.equal(sent.length, 1);
    assert.equal(sent[0].body.kind, "mcp_secrets");
    assert.equal(sent[0].body.machine_id, "m-laptop");
    assert.equal(sent[0].body.seal_key, sealKey);
    assert.ok(!JSON.stringify(sent[0].body).includes("tok-123") && !JSON.stringify(sent[0].body).includes("team-9"), "only ciphertext leaves the browser");
    assert.deepEqual(await opened(sent[0].body.sealed), [
      { board, server: "shop", name: "Authorization", value: "Bearer tok-123" },
      { board, server: "shop", name: "X-Team", value: "team-9" },
    ]);
    assert.equal(await page.locator("input[type=password]").count(), 0, "nothing typed stays on the page");
    // The machine stores them; the page follows the request and reads the machine again.
    await page.getByText("Done: stored 2 secrets.").waitFor({ timeout: 15000 });
    await laptop.getByText("3 of 3 set on laptop").waitFor({ timeout: 15000 });
    assert.equal(await laptop.locator(".tabs__alert").count(), 0, "no tab asks for attention once all are set");
    assert.equal((await secretsTab.innerText()).trim(), "Secrets");

    // All set: no count, no alert, Replace on every row.
    await page.getByRole("button", { name: "desk", exact: true }).click();
    const desk = page.locator("#machine-m-desk");
    const deskTab = desk.getByRole("tab", { name: /Secrets/ });
    assert.equal((await deskTab.innerText()).trim(), "Secrets");
    await deskTab.click();
    await desk.getByText("3 of 3 set on desk").waitFor();
    assert.equal(await desk.getByRole("button", { name: /^Replace / }).count(), 3);
    await shot("machines-all-set");

    // No key, and offline: one plain line each, and nothing to press.
    await page.getByRole("button", { name: "oldbox", exact: true }).click();
    const old = page.locator("#machine-m-old");
    await old.getByRole("tab", { name: /Secrets/ }).click();
    await old.getByText("oldbox has no key to encrypt to yet: update dutyboard there, or set them on it with dutyboard --mcp-secrets there.").waitFor();
    assert.equal(await old.getByRole("button", { name: /^Set / }).first().isDisabled(), true);
    await page.getByRole("button", { name: "travel", exact: true }).click();
    const travel = page.locator("#machine-m-travel");
    await travel.getByRole("tab", { name: /Secrets/ }).click();
    await travel.getByText("travel is offline. Values can be sent once it is back.").waitFor();
    assert.equal(await travel.getByRole("button", { name: "Set GITHUB_TOKEN" }).isDisabled(), true);
    await noSideScroll("machines, all open");
    await shot("machines-blocked");

    // Board settings: rows for the names, each with the dots of your machines on the board.
    await page.goto("about:blank");
    await page.goto(`${site}/#/b/${board}/settings?tab=mcp`);
    await page.getByRole("heading", { name: "MCP servers" }).waitFor();
    assert.equal(await page.getByText("Where the secrets' values go").count(), 0, "the Machines page notice is gone");
    await page.getByRole("button", { name: /shop\s+URL/ }).click();
    const auth = page.locator(".mcp-secret").filter({ has: page.getByText("Authorization", { exact: true }) });
    await auth.getByText("laptop: set").waitFor();
    assert.deepEqual(await auth.locator(".secretdot").allInnerTexts(), ["laptop: set", "desk: set", "oldbox: missing", "travel: set"]);
    await auth.getByText("oldbox has no key to encrypt to yet").waitFor();
    await auth.getByText("travel is offline.").waitFor();
    await noSideScroll("settings");
    await shot("settings-rows");

    // Set right there; Enter sends to the machine, not the board form.
    await auth.getByRole("button", { name: "Replace Authorization on desk" }).click();
    const deskField = auth.getByLabel("New value for Authorization on desk");
    assert.ok(await deskField.evaluate(el => el === document.activeElement));
    await deskField.fill("basic-cred");
    await auth.getByLabel("Scheme for Authorization").selectOption("Basic");
    await deskField.press("Enter");
    await page.getByText("Sent to desk, encrypted").waitFor();
    assert.equal(sent.length, 2);
    assert.deepEqual(await opened(sent[1].body.sealed), [{ board, server: "shop", name: "Authorization", value: "Basic basic-cred" }]);
    assert.equal(await page.locator("input[type=password]").count(), 0, "nothing typed stays on the page");
    await page.getByText("Done: stored 1 secret.").waitFor({ timeout: 15000 });

    // Add: checked before saving; a new name waits for a save, then for each machine to see it.
    const adder = page.getByLabel("New secret name for shop");
    await adder.fill("X_Bad");
    await adder.press("Enter");
    await page.getByText("A header name: letters, digits and -, like Authorization.").waitFor();
    await adder.fill("X-Extra");
    await adder.press("Enter");
    const extra = page.locator(".mcp-secret").filter({ has: page.getByText("X-Extra", { exact: true }) });
    await extra.getByText("Save the board, then set its value on your machines here.").waitFor();
    assert.equal(await page.getByText("A header name").count(), 0, "the error goes once a name is added");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await page.getByText("Saved.", { exact: false }).first().waitFor();
    await extra.getByText("waiting for laptop to see it").waitFor();
    assert.deepEqual(await extra.locator(".secretdot").allInnerTexts(), ["waiting for laptop to see it", "waiting for desk to see it", "waiting for oldbox to see it", "waiting for travel to see it"]);
    assert.deepEqual([...state.retried].sort(), ["m-desk", "m-laptop", "m-old"], "online machines are asked to read the board now");
    assert.deepEqual((await api("/board/open", { project_id: board })).project.profile.mcp_servers[0].secrets, ["Authorization", "X-Team", "X-Extra"], "same payload shape");
    await shot("settings-waiting");
    state.seeNew = true;
    await extra.getByRole("button", { name: "Ask it to look now (laptop)" }).click();
    await extra.getByText("laptop: missing").waitFor({ timeout: 15000 });
    assert.equal(await extra.getByRole("button", { name: "Set X-Extra on laptop" }).count(), 1);

    // Remove takes the row away; the board is not saved until Save.
    await extra.getByRole("button", { name: "Remove X-Extra" }).click();
    assert.equal(await page.locator(".mcp-secret").filter({ has: page.getByText("X-Extra", { exact: true }) }).count(), 0);

    assert.deepEqual(errors, [], `${tag}: page errors`);
    await context.close();
  }
} finally {
  await browser.close();
}
console.log("secrets-browser: ok");
