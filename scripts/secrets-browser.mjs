#!/usr/bin/env node
// Optional browser E2E: run npm run setup, npm run demo and npm run dev on the emulator.
// DUTYBOARD_PLAYWRIGHT_MODULE can point at an already installed Playwright index.mjs.
// SECRETS_SHOTS names a folder for screenshots of each width and theme.
//
// The MCP secrets UI: a machine's Secrets tab (all set, some missing, set, replace, offline, no key)
// and board settings' secret rows (add, remove, the machines' dots, set from there, waiting for a
// machine to see a name just saved). Then board secrets, on board settings' Secrets tab: add and
// remove (owner only), set on two machines at once, a file read in the browser, replace, waiting for a
// machine to see a name, offline, a machine too old to keep them, a refusal in the board's words, no
// machine of yours on the board, a member's view; and the same rows on the Machines page. A refusal's
// alert goes with Cancel. Two tabs on one board: the one following the board's channel shows another's
// change at once; one cut off from it, behind, still keeps the names and servers added elsewhere when it
// saves, says it was behind, refuses a server changed on both sides, and reads the board again when its
// write loses a race (a real 409). A machine too old to report its MCP secrets says so and is not
// polled. The emulator has no machines that report secrets, so `/machines/list` and the machine request
// routes are stubbed; the board, its profile, its members and its live channel are real.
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

/** Four machines on `board`: some missing, all set, no key, offline. All but oldbox can keep board secrets. */
function fleet(board) {
  const S = (server, name) => ({ board, server, name, header: server === "shop", note: server === "shop" ? "The shop's API" : "" });
  const all = [S("shop", "Authorization"), S("shop", "X-Team"), S("gh", "GITHUB_TOKEN")];
  const machine = (id, name, { online = true, key = sealKey } = {}) => ({
    machine_id: id, name, agent_prefix: `dutyboard/${name}`, os: "linux", arch: "amd64", cli_version: "2.63.0", paused: false, max_sessions: 3,
    agent_options: null, auto_levels: [], seal_key: key, remote_setup: "auto", workspace_root: "", created_at: Date.now(), last_seen_at: Date.now(), online,
    links: [{ project_id: board, machine_id: id, machine_name: name, agent_prefix: `dutyboard/${name}`, path_hint: "", runs: [], problem: "", notice: "" }],
    requests: [],
    boardCapable: name !== "oldbox",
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

/**
 * Stub the machine routes on `page` over `machines`; what was sent is pushed to `sent`.
 * `state.seeBoard`: a machine asked to look again reads the board's own secrets and reports them, if it
 * can keep them. `state.refuse`: machine_id → the conflict the board answers a request for it with.
 */
async function stub(page, machines, sent, board) {
  const state = { seeNew: false, seeBoard: false, refuse: {}, retried: [], listed: 0 };
  const item = m => m.readiness.items.find(it => it.key === "mcp_secrets");
  const boardItem = m => m.readiness.items.find(it => it.key === "board_secrets");
  await page.route("**/board/machines/list", route => {
    state.listed += 1;
    route.fulfill({ json: { machines, max_machines: 10 } });
  });
  await page.route("**/board/machines/retry", async route => {
    const { machine_id } = route.request().postDataJSON();
    state.retried.push(machine_id);
    const m = machines.find(x => x.machine_id === machine_id);
    if (state.seeBoard) {
      // What the daemon's board_secrets item says: each declared name, set or not, and no item at all from one too old.
      const declared = (await api("/board/open", { project_id: board })).project.profile.secrets || [];
      if (m.boardCapable) {
        const had = boardItem(m) ? boardItem(m).board_secrets : [];
        const entries = declared.map(d => ({ board, name: d.name, as: d.as, set: had.some(e => e.name === d.name && e.set) }));
        if (!boardItem(m)) m.readiness.items.push({ key: "board_secrets", label: "Board secrets", state: "todo", needed: true, boards: [board], detail: "", fix: "dutyboard --secrets", actions: [] });
        boardItem(m).board_secrets = entries;
        boardItem(m).state = entries.every(e => e.set) ? "ok" : "todo";
      }
      m.readiness.reported_at = Date.now();
    }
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
    if (state.refuse[body.machine_id]) return route.fulfill({ status: 409, json: { error: { code: "conflict", message: state.refuse[body.machine_id] } } });
    const request = { request_id: `req-${sent.length}`, machine_id: body.machine_id, kind: body.kind, tool: body.kind, status: "pending", result: "", created_at: Date.now(), updated_at: Date.now() };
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
    if (one.body.kind === "board_secrets") {
      for (const e of boardItem(m).board_secrets) if (names.some(n => n.board === e.board && n.name === e.name)) e.set = true;
    } else {
      item(m).stored.push(...item(m).secrets.filter(s => names.some(n => n.server === s.server && n.name === s.name)));
      item(m).secrets = item(m).secrets.filter(s => !names.some(n => n.server === s.server && n.name === s.name));
      item(m).state = item(m).secrets.length ? "todo" : "ok";
    }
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

// A second person, made a member of each board, to see what a member sees.
const memberEmail = `secrets-member-${Date.now()}@dutyboard.test`;
const memberPassword = "secrets-member-password";
const signup = await fetch(`${base}/v1/auth/dutyboard-auth/signup`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: memberEmail, name: "Secrets Member", password: memberPassword }) });
assert.ok(signup.ok, `signup: ${signup.status}`);

/** Wait for `test()` to hold, for a few seconds at most. */
async function until(test, what) {
  for (let i = 0; i < 50 && !test(); i++) await new Promise(resolve => setTimeout(resolve, 100));
  assert.ok(test(), what);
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

    // A refusal stays on screen only while the rows it was about are open: Cancel, or closing the row, takes it away.
    state.refuse["m-desk"] = "desk is already storing secrets — wait for it to finish";
    const deskAlert = desk.getByRole("alert").filter({ hasText: "desk is already storing secrets" });
    for (const close of [() => desk.getByRole("button", { name: "Cancel", exact: true }).click(), () => desk.getByRole("button", { name: "Cancel GITHUB_TOKEN" }).click()]) {
      await desk.getByRole("button", { name: "Replace GITHUB_TOKEN" }).click();
      await desk.getByLabel(`New value for GITHUB_TOKEN, ${board} gh`).fill("gh-refused-1");
      await desk.getByRole("button", { name: "Send 1 to desk" }).click();
      await deskAlert.waitFor();
      await close();
      await deskAlert.waitFor({ state: "detached" });
    }
    delete state.refuse["m-desk"];
    assert.equal(sent.length, 1, "nothing was sent");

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

    // A refusal in a row goes when the row is closed.
    state.refuse["m-desk"] = "desk is already storing secrets — wait for it to finish";
    await auth.getByRole("button", { name: "Replace Authorization on desk" }).click();
    await auth.getByLabel("New value for Authorization on desk").fill("refused-cred");
    await auth.getByLabel("New value for Authorization on desk").press("Enter");
    const rowAlert = auth.getByRole("alert").filter({ hasText: "desk is already storing secrets" });
    await rowAlert.waitFor();
    await auth.getByRole("button", { name: "Cancel Authorization on desk" }).click();
    await rowAlert.waitFor({ state: "detached" });
    delete state.refuse["m-desk"];

    // Set right there; Enter sends to the machine, not the board form.
    await auth.getByRole("button", { name: "Replace Authorization on desk" }).click();
    assert.equal(await auth.getByRole("alert").count(), 0, "opened again, the row has no old alert");
    const deskField = auth.getByLabel("New value for Authorization on desk");
    assert.ok(await deskField.evaluate(el => el === document.activeElement));
    await deskField.fill("basic-cred");
    await auth.getByLabel("Scheme for Authorization").selectOption("Basic");
    await deskField.press("Enter");
    await page.getByText("Sent to desk, encrypted").waitFor();
    assert.equal(sent.length, 2);
    assert.deepEqual(await opened(sent[1].body.sealed), [{ board, server: "shop", name: "Authorization", value: "Basic basic-cred" }]);
    assert.equal(await page.locator("input[type=password]").count(), 0, "nothing typed stays on the page");
    await page.getByText("Done on desk: stored 1 secret.").waitFor({ timeout: 15000 });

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

    // Two servers of one name are refused before anything is sent: matched by name, the new one would
    // replace the saved one. Added with a saved server's name, then renamed to another's.
    const savedStamp = (await api("/board/profile", { project_id: board })).profile.updated_at;
    const profileWritesBefore = [];
    const countWrites = req => req.url().endsWith("/projects/profile") && profileWritesBefore.push(req.url());
    page.on("request", countWrites);
    const mcpPanel = page.locator("#panel-mcp");
    await mcpPanel.getByRole("button", { name: "Add an MCP server", exact: true }).click();
    await page.locator("#set-mcp-2-name").fill("shop");
    await page.locator("#set-mcp-2-cmd").fill("replacement-command");
    await mcpPanel.getByRole("button", { name: "Save", exact: true }).click();
    await page.getByRole("alert").filter({ hasText: "Two MCP servers are named shop. Give each its own name, then save." }).waitFor();
    await page.locator("#set-mcp-2-name").fill("gh");
    await mcpPanel.getByRole("button", { name: "Save", exact: true }).click();
    await page.getByRole("alert").filter({ hasText: "Two MCP servers are named gh. Give each its own name, then save." }).waitFor();
    assert.equal(await page.locator("#set-mcp-2-cmd").inputValue(), "replacement-command", "the form is left as it was, to fix");
    const untouched = (await api("/board/profile", { project_id: board })).profile;
    assert.equal(untouched.updated_at, savedStamp, "the board's profile was not written");
    assert.deepEqual(untouched.mcp_servers.map(x => [x.name, x.url || x.command, x.secrets.join()]), [["shop", "https://mcp.example.com/mcp", "Authorization,X-Team,X-Extra"], ["gh", "npx", "GITHUB_TOKEN"]], "the saved servers are untouched");
    assert.deepEqual(profileWritesBefore, [], "nothing was sent");
    page.off("request", countWrites);
    await noSideScroll("duplicate server");
    await shot("settings-duplicate-server");

    // --- Board secrets, on board settings' own Secrets tab. ---
    await page.goto("about:blank");
    await page.goto(`${site}/#/b/${board}/settings?tab=mcp`);
    await page.getByRole("heading", { name: "MCP servers" }).waitFor();
    // Linked from the MCP servers tab; arrows reach it too.
    await page.getByRole("button", { name: "Secrets", exact: true }).click();
    const secretsTabB = page.locator("#tab-secrets");
    assert.equal(await secretsTabB.getAttribute("aria-selected"), "true");
    assert.ok(await secretsTabB.evaluate(el => el === document.activeElement), "the link moves focus to the tab");
    await page.keyboard.press("ArrowLeft");
    assert.equal(await page.locator("#tab-mcp").getAttribute("aria-selected"), "true");
    await page.keyboard.press("ArrowRight");
    assert.equal(await secretsTabB.getAttribute("aria-selected"), "true");
    const bpanel = page.locator("#panel-secrets");
    await bpanel.getByText("This board names no secrets yet.").waitFor();
    assert.ok(await bpanel.getByText("dutyboard with-secrets NPM_TOKEN -- npm publish").isVisible(), "the with-secrets line");
    assert.ok(await bpanel.getByText("Masking is for accidents.").isVisible(), "what is not protected");
    // The MCP servers' secrets: the same rows as their tab, so this one tab answers where every secret is set.
    const mcpRow = bpanel.locator(".bsecret").filter({ has: page.getByText("GITHUB_TOKEN", { exact: true }) });
    assert.deepEqual(await mcpRow.locator(".secretdot").allInnerTexts(), ["laptop: set", "desk: set", "oldbox: missing", "travel: missing"]);

    // Add: what the board refuses is said before saving.
    const nameField = bpanel.getByLabel("Name", { exact: true });
    const addButton = bpanel.getByRole("button", { name: "Add", exact: true });
    for (const [bad, said] of [
      ["npm_token", "Capital letters, digits and _, starting with a letter, like NPM_TOKEN."],
      ...["LD_PRELOAD", "HTTPS_PROXY", "GIT_CONFIG_COUNT"].map((name) => [name, `${name} changes how commands run on the machines that work this board. Choose another name.`]),
    ]) {
      await nameField.fill(bad);
      await addButton.click();
      await bpanel.getByText(said).waitFor();
      assert.equal(await nameField.getAttribute("aria-invalid"), "true");
      assert.equal(await nameField.inputValue(), bad);
    }
    await nameField.fill("NPM_TOKEN");
    const noteField = bpanel.getByLabel("What it is for");
    for (const bad of ["token ghp_abcdefgh1234", "token db_AbcdefghIjklmnopQrstuvwxYzAbcdef", "token ak_abcd1234"]) {
      await noteField.fill(bad);
      await addButton.click();
      await bpanel.getByText("The note looks like it holds a credential.", { exact: false }).waitFor();
      assert.equal(await noteField.inputValue(), bad);
    }
    assert.equal((await api("/board/open", { project_id: board })).project.profile.secrets?.length || 0, 0, "refusals save no declaration");
    const npmNote = "Publishing to npm after checking the db_readonly_user and ak_reporting_user roles";
    await noteField.fill(npmNote);
    const asked = state.retried.length;
    await nameField.press("Enter");
    const npmRow = bpanel.locator(".bsecret").filter({ has: page.getByText("NPM_TOKEN", { exact: true }) });
    await npmRow.getByText(npmNote).waitFor();
    assert.deepEqual((await api("/board/open", { project_id: board })).project.profile.secrets, [{ name: "NPM_TOKEN", as: "env", note: npmNote }]);
    assert.equal(await nameField.inputValue(), "", "the form is ready for the next");
    // Saved, not yet seen: every machine waits, and the online ones are asked to look now.
    assert.deepEqual(await npmRow.locator(".secretdot").allInnerTexts(), ["waiting for laptop to see it", "waiting for desk to see it", "waiting for oldbox to see it", "waiting for travel to see it"]);
    await until(() => ["m-laptop", "m-desk", "m-old"].every(id => state.retried.slice(asked).includes(id)), "online machines asked to look after the save");
    assert.ok(!state.retried.includes("m-travel"), "an offline one is not asked");
    await shot("board-secrets-waiting");

    // They look: laptop and desk lack it, oldbox is too old to keep one, travel is still offline.
    state.seeBoard = true;
    for (const name of ["laptop", "desk", "oldbox"]) await npmRow.getByRole("button", { name: `Ask it to look now (${name})` }).click();
    await npmRow.getByText("oldbox: update dutyboard").waitFor({ timeout: 15000 });
    await npmRow.getByText("laptop: missing").waitFor({ timeout: 15000 });
    assert.deepEqual(await npmRow.locator(".secretdot").allInnerTexts(), ["laptop: missing", "desk: missing", "oldbox: update dutyboard", "waiting for travel to see it"]);
    await bpanel.locator(".bsecrets__blocked").getByText("Update dutyboard on oldbox before it can keep board secrets: run alt update altlimit/dutyboard && dutyboard --service there.").waitFor();
    await bpanel.locator(".bsecrets__blocked").getByText("travel is offline. Values can be sent once it is back.").waitFor();
    assert.equal(await secretsTabB.locator(".tabs__alert").count(), 1, "the tab's dot while a machine lacks a value");
    assert.equal(await npmRow.locator(".secretdot--missing").count(), 2, "red, with its word");

    // A file secret too.
    await nameField.fill("GCP_KEY");
    await bpanel.getByLabel("Given to a command as").selectOption("file");
    await bpanel.getByLabel("What it is for").fill("Service account for deploys");
    await addButton.click();
    const gcpRow = bpanel.locator(".bsecret").filter({ has: page.getByText("GCP_KEY", { exact: true }) });
    await gcpRow.getByText("file", { exact: true }).waitFor();
    await gcpRow.getByText("laptop: missing").waitFor({ timeout: 15000 });
    await gcpRow.getByText("desk: missing").waitFor({ timeout: 15000 });

    // Set on two machines at once, by keyboard: the online ones that can take it are ticked.
    await npmRow.getByRole("button", { name: "Set NPM_TOKEN" }).focus();
    await page.keyboard.press("Enter");
    const npmField = npmRow.getByLabel("Value for NPM_TOKEN");
    assert.ok(await npmField.evaluate(el => el === document.activeElement), "the opened field has focus");
    assert.equal(await npmField.getAttribute("type"), "password");
    const box = name => npmRow.getByRole("checkbox", { name: new RegExp(`^${name}`) });
    assert.equal(await box("laptop").isChecked(), true);
    assert.equal(await box("desk").isChecked(), true);
    assert.equal(await box("oldbox").isDisabled(), true);
    assert.equal(await box("travel").isDisabled(), true);
    assert.ok(await npmRow.getByText("travel — offline").isVisible());
    await npmField.fill("short");
    await npmRow.getByText(/At least 8 characters/).waitFor();
    assert.equal(await npmRow.getByRole("button", { name: "Send to 2 machines" }).isDisabled(), true);
    // A paste past the limit is kept whole and refused, never cut short to a credential that is not the one given.
    await npmField.fill("");
    await npmField.focus();
    await page.keyboard.insertText("n".repeat(9000));
    assert.equal((await npmField.inputValue()).length, 9000, "the whole paste is kept");
    await npmRow.getByText("At most 8192 characters; this is 9000.").waitFor();
    assert.equal(await npmField.getAttribute("aria-invalid"), "true");
    assert.equal(await npmRow.getByRole("button", { name: "Send to 2 machines" }).isDisabled(), true);
    await npmField.fill("npm-secret-123");
    await shot("board-secrets-set");
    await noSideScroll("board secrets, setting one");
    const before = sent.length;
    await npmField.press("Enter");
    await page.getByText(/Sent to laptop, desk, encrypted/).waitFor();
    const npmSent = sent.slice(before);
    assert.deepEqual(npmSent.map(x => x.body.machine_id).sort(), ["m-desk", "m-laptop"], "one request per machine");
    for (const x of npmSent) {
      assert.deepEqual(Object.keys(x.body).sort(), ["kind", "machine_id", "seal_key", "sealed"], "the body holds only the envelope");
      assert.equal(x.body.kind, "board_secrets");
      assert.ok(!JSON.stringify(x.body).includes("npm-secret-123"), "only ciphertext leaves the browser");
      assert.deepEqual(await opened(x.body.sealed), [{ board, name: "NPM_TOKEN", value: "npm-secret-123" }]);
    }
    assert.equal(await page.locator("input[type=password]").count(), 0, "nothing typed stays on the page");
    await npmRow.getByText("laptop: set").waitFor({ timeout: 15000 });
    await npmRow.getByText("desk: set").waitFor({ timeout: 15000 });
    await page.getByText(/Done on (laptop|desk): stored 1 secret\./).waitFor({ timeout: 15000 });
    assert.equal(await npmRow.getByRole("button", { name: "Replace NPM_TOKEN" }).count(), 1, "Replace once every machine has it");

    // A file, read in this browser: one that is not text is refused; desk refuses, in the board's words.
    await gcpRow.getByRole("button", { name: "Set GCP_KEY" }).click();
    const gcpField = gcpRow.getByLabel("Value for GCP_KEY");
    assert.equal(await gcpField.evaluate(el => el.tagName), "TEXTAREA");
    await gcpField.focus();
    await page.keyboard.insertText("c".repeat(20000));
    assert.equal((await gcpField.inputValue()).length, 20000, "the whole paste is kept");
    await gcpRow.getByText("At most 16384 characters; this is 20000.").waitFor();
    assert.equal(await gcpRow.getByRole("button", { name: "Send to 2 machines" }).isDisabled(), true);
    await gcpField.fill("");
    const picker = gcpRow.locator("input[type=file]");
    await picker.setInputFiles({ name: "key.bin", mimeType: "application/octet-stream", buffer: Buffer.from([0xff, 0xfe, 0x00, 0x81, 0x41, 0x42, 0x43, 0x44, 0x45]) });
    await gcpRow.getByText("key.bin is not text. Only text files can be kept.").waitFor();
    const beforeFiles = sent.length;
    const fileSubmit = gcpRow.getByRole("button", { name: "Send to 2 machines" });
    for (const [name, fileValue, problem] of [
      ["short.txt", "qa12345\n", /At least 8 characters/],
      ["whitespace.txt", " \t\n \t\n \t", /At least 8 characters/],
      ["nul.txt", "qa12345\0\n", /NUL/],
    ]) {
      await picker.setInputFiles({ name, mimeType: "text/plain", buffer: Buffer.from(fileValue) });
      await gcpRow.getByText(`Read ${name}: ${fileValue.length} characters.`).waitFor();
      await gcpRow.getByText(problem).waitFor();
      assert.equal(await gcpField.inputValue(), fileValue, "the draft retains the original bytes");
      assert.equal(await gcpField.getAttribute("aria-invalid"), "true");
      assert.equal(await fileSubmit.isDisabled(), true);
      assert.equal(sent.length, beforeFiles, "no request was sent");
      assert.ok(await gcpRow.getByText("laptop: missing").isVisible());
    }
    const keyFile = "qa123456\n";
    await picker.setInputFiles({ name: "key.txt", mimeType: "text/plain", buffer: Buffer.from(keyFile) });
    await gcpRow.getByText(`Read key.txt: ${[...keyFile].length} characters.`).waitFor();
    assert.equal(await gcpField.inputValue(), keyFile, "kept exactly as on disk");
    assert.equal(await picker.inputValue(), "", "the page keeps no hold on the file");
    state.refuse["m-desk"] = "desk is already storing secrets — wait for it to finish";
    const before2 = sent.length;
    await gcpRow.getByRole("button", { name: "Send to 2 machines" }).click();
    await gcpRow.getByText("desk: desk is already storing secrets — wait for it to finish").waitFor();
    assert.equal(sent.length, before2 + 1, "laptop's went");
    assert.deepEqual(await opened(sent[before2].body.sealed), [{ board, name: "GCP_KEY", value: keyFile }]);
    assert.equal(await gcpField.inputValue(), "", "once on its way to any machine, the value is gone from the page");
    await shot("board-secrets-refused");
    delete state.refuse["m-desk"];
    await gcpRow.getByRole("button", { name: "Cancel setting GCP_KEY" }).click();
    await gcpRow.getByText("laptop: set").waitFor({ timeout: 15000 });

    // Replace: the same editor, the same sealed path.
    await npmRow.getByRole("button", { name: "Replace NPM_TOKEN" }).click();
    await box("desk").uncheck();
    await npmRow.getByLabel("Value for NPM_TOKEN").fill("npm-secret-456");
    const before3 = sent.length;
    await npmRow.getByRole("button", { name: "Send to laptop" }).click();
    await page.getByText(/Sent to laptop/).waitFor();
    assert.equal(sent.length, before3 + 1, "only the machine left ticked");
    assert.deepEqual(await opened(sent[before3].body.sealed), [{ board, name: "NPM_TOKEN", value: "npm-secret-456" }]);
    await page.getByText(/Done on laptop/).waitFor({ timeout: 15000 });

    // Set opened before the machines have seen a new name: each is ticked as it comes to see it.
    state.seeBoard = false;
    await nameField.fill("FRESH_KEY");
    await bpanel.getByLabel("Given to a command as").selectOption("env");
    await bpanel.getByLabel("What it is for").fill("");
    await addButton.click();
    const freshRow = bpanel.locator(".bsecret").filter({ has: page.getByText("FRESH_KEY", { exact: true }) });
    await freshRow.getByText("waiting for laptop to see it").waitFor();
    await freshRow.getByRole("button", { name: "Set FRESH_KEY" }).click();
    const freshBox = name => freshRow.getByRole("checkbox", { name: new RegExp(`^${name}`) });
    assert.equal(await freshBox("laptop").isDisabled(), true);
    assert.ok(await freshRow.getByText("laptop — has not seen FRESH_KEY yet").isVisible());
    assert.equal(await freshRow.getByRole("button", { name: "Send to 0 machines" }).isDisabled(), true);
    await freshRow.getByLabel("Value for FRESH_KEY").fill("fresh-secret-1");
    state.seeBoard = true;
    for (const name of ["laptop", "desk"]) await freshRow.getByRole("button", { name: `Ask it to look now (${name})` }).click();
    await freshRow.getByText("laptop: missing").waitFor({ timeout: 15000 });
    await freshRow.getByText("desk: missing").waitFor({ timeout: 15000 });
    assert.equal(await freshBox("laptop").isChecked(), true, "ticked once it can take it");
    assert.equal(await freshBox("desk").isChecked(), true);
    assert.equal(await freshRow.getByRole("button", { name: "Send to 2 machines" }).isEnabled(), true);
    // One the person unticks stays unticked.
    await freshBox("desk").uncheck();
    await freshRow.getByRole("button", { name: "Send to laptop" }).waitFor();
    await freshRow.getByRole("button", { name: "Cancel setting FRESH_KEY" }).click();
    page.once("dialog", dialog => dialog.accept());
    await freshRow.getByRole("button", { name: "Remove FRESH_KEY" }).click();
    await freshRow.waitFor({ state: "detached" });

    // Remove: confirmed, saved whole, and machines are asked to look so they forget it now.
    const dialogs = [];
    page.once("dialog", dialog => {
      dialogs.push(dialog.message());
      dialog.accept();
    });
    await gcpRow.getByRole("button", { name: "Remove GCP_KEY" }).click();
    await gcpRow.waitFor({ state: "detached" });
    await page.getByText("Removed. Machines that work this board forget its value when they next read it.").waitFor();
    assert.match(dialogs[0], /Every machine that works this board forgets its value/);
    assert.equal(await bpanel.locator(".bsecret").filter({ has: page.getByText("GCP_KEY", { exact: true }) }).count(), 0);
    assert.deepEqual((await api("/board/open", { project_id: board })).project.profile.secrets, [{ name: "NPM_TOKEN", as: "env", note: npmNote }]);
    await noSideScroll("board secrets");
    await shot("board-secrets");

    // The Machines page lists the board's own secrets with the same rows; one Send makes a request per kind.
    await page.goto("about:blank");
    await page.goto(`${site}/#/machines`);
    await page.getByRole("button", { name: "laptop", exact: true }).click();
    const laptopB = page.locator("#machine-m-laptop");
    await laptopB.getByRole("tab", { name: /Secrets/ }).click();
    const lpanel = laptopB.getByRole("tabpanel");
    await lpanel.getByRole("heading", { name: `${board} — board secrets` }).waitFor();
    // NPM_TOKEN and three MCP secrets; X-Extra, saved above and removed unsaved, is still missing.
    await lpanel.getByText("4 of 5 set on laptop").waitFor();
    await lpanel.getByRole("button", { name: "Replace NPM_TOKEN" }).click();
    const machineValue = lpanel.getByLabel(`New value for NPM_TOKEN, ${board}`);
    await machineValue.fill(" qa12345 ");
    await lpanel.getByRole("button", { name: "Replace GITHUB_TOKEN" }).click();
    await lpanel.getByLabel(`New value for GITHUB_TOKEN, ${board} gh`).fill("gh-token-1");
    const before4 = sent.length;
    const sendBoth = lpanel.getByRole("button", { name: "Send 2 to laptop" });
    await lpanel.getByText(/At least 8 characters/).waitFor();
    assert.equal(await sendBoth.isDisabled(), true);
    assert.equal(await machineValue.inputValue(), " qa12345 ");
    await machineValue.fill("npm-secret-789");
    await sendBoth.click();
    await page.getByText("Sent to laptop, encrypted").waitFor();
    const both = sent.slice(before4);
    assert.deepEqual(both.map(x => x.body.kind), ["mcp_secrets", "board_secrets"]);
    assert.deepEqual(await opened(both[1].body.sealed), [{ board, name: "NPM_TOKEN", value: "npm-secret-789" }]);
    assert.deepEqual(await opened(both[0].body.sealed), [{ board, server: "gh", name: "GITHUB_TOKEN", value: "gh-token-1" }]);
    assert.equal(await page.locator("input[type=password]").count(), 0, "nothing typed stays on the page");
    await noSideScroll("machine secrets with board secrets");
    await shot("machines-board-secrets");

    // A member: names and notes, no adding or removing; values only on machines of their own.
    await api("/board/members/add", { project_id: board, email: memberEmail });
    const memberContext = await browser.newContext({ viewport: { width, height: 900 }, reducedMotion: "reduce" });
    await memberContext.addInitScript(theme => location.protocol.startsWith("http") && localStorage.setItem("dutyboard.theme", theme), theme);
    const memberPage = await memberContext.newPage();
    memberPage.on("pageerror", err => errors.push(`member: ${err.message}`));
    const memberMachines = [];
    const memberSent = [];
    await stub(memberPage, memberMachines, memberSent, board);
    await memberPage.goto(`${site}/#/b/${board}/settings?tab=secrets`);
    await memberPage.getByLabel("Email", { exact: true }).fill(memberEmail);
    await memberPage.getByLabel("Password", { exact: true }).fill(memberPassword);
    await memberPage.getByRole("button", { name: "Sign in", exact: true }).click();
    const mpanel = memberPage.locator("#panel-secrets");
    await mpanel.getByText(npmNote).waitFor();
    await mpanel.getByText("Only the owner names them; you set their values on machines of your own.").waitFor();
    await mpanel.getByText("None of your machines works this board, so there is nowhere here to set a value.", { exact: false }).waitFor();
    assert.equal(await mpanel.getByText("None of your machines works this board", { exact: false }).count(), 2, "said once for each kind, not on every row");
    assert.equal(await mpanel.getByText("Add a board secret").count(), 0, "a member does not add");
    assert.equal(await mpanel.getByRole("button", { name: /^Remove/ }).count(), 0, "or remove");
    assert.equal(await mpanel.getByRole("button", { name: /^Set NPM_TOKEN|^Replace NPM_TOKEN/ }).count(), 0, "nowhere to set it");
    if (shots) await memberPage.screenshot({ path: `${shots}/board-secrets-member-${tag}.png`, fullPage: true });
    // With a machine of their own on the board, they set it there.
    const own = fleet(board)[0];
    Object.assign(own, { machine_id: "m-member", name: "member-pc" });
    own.readiness.items.push({ key: "board_secrets", label: "Board secrets", state: "todo", needed: true, boards: [board], detail: "", fix: "dutyboard --secrets", actions: [], board_secrets: [{ board, name: "NPM_TOKEN", as: "env", set: false }] });
    memberMachines.push(own);
    await memberPage.goto("about:blank");
    await memberPage.goto(`${site}/#/b/${board}/settings?tab=secrets`);
    const mrow = memberPage.locator("#panel-secrets .bsecret").filter({ has: memberPage.getByText("NPM_TOKEN", { exact: true }) });
    await mrow.getByText("member-pc: missing").waitFor();
    await mrow.getByRole("button", { name: "Set NPM_TOKEN" }).click();
    await mrow.getByLabel("Value for NPM_TOKEN").fill("member-secret-1");
    await mrow.getByRole("button", { name: "Send to member-pc" }).click();
    await mrow.getByText("member-pc: set").waitFor({ timeout: 15000 });
    assert.deepEqual(memberSent.map(x => [x.body.machine_id, x.body.kind]), [["m-member", "board_secrets"]]);
    await memberContext.close();

    // --- Two tabs on one board. ---
    // Tab "watching" follows the board's channel; tab "behind" is cut off from it, so it falls behind.
    const openTab = async (name, { live = true } = {}) => {
      const tab = await context.newPage();
      tab.on("pageerror", err => errors.push(`${name}: ${err.message}`));
      await stub(tab, machines, sent, board);
      if (!live) await tab.route("**/live/token", route => route.abort());
      await tab.goto(`${site}/#/b/${board}/settings?tab=secrets`);
      await tab.locator("#panel-secrets").getByText(npmNote).waitFor();
      return tab;
    };
    const watching = await openTab("watching");
    const behind = await openTab("behind", { live: false });
    const rowIn = (tab, name) => tab.locator("#panel-secrets .bsecret").filter({ has: tab.getByText(name, { exact: true }) });
    const boardNames = async () => ((await api("/board/profile", { project_id: board })).profile.secrets || []).map(x => x.name);
    // The first tab adds DEPLOY_KEY.
    await page.goto("about:blank");
    await page.goto(`${site}/#/b/${board}/settings?tab=secrets`);
    await bpanel.getByLabel("Name", { exact: true }).fill("DEPLOY_KEY");
    await bpanel.getByLabel("What it is for").fill("");
    await bpanel.getByRole("button", { name: "Add", exact: true }).click();
    await rowIn(page, "DEPLOY_KEY").waitFor();
    // The watching tab shows it without a reload; the one behind does not.
    await rowIn(watching, "DEPLOY_KEY").waitFor({ timeout: 10000 });
    assert.equal(await rowIn(behind, "DEPLOY_KEY").count(), 0, "the tab cut off from the channel is behind");
    // Behind, it removes NPM_TOKEN: that is all it does, and DEPLOY_KEY stays.
    behind.once("dialog", dialog => dialog.accept());
    await rowIn(behind, "NPM_TOKEN").getByRole("button", { name: "Remove NPM_TOKEN" }).click();
    await behind.getByText("This page was out of date: DEPLOY_KEY was added elsewhere, and the list shows that now.", { exact: false }).waitFor();
    await rowIn(behind, "DEPLOY_KEY").waitFor();
    await rowIn(behind, "NPM_TOKEN").waitFor({ state: "detached" });
    assert.deepEqual(await boardNames(), ["DEPLOY_KEY"], "the stale tab's removal kept the other tab's name");
    await rowIn(watching, "NPM_TOKEN").waitFor({ state: "detached", timeout: 10000 });
    if (shots) await behind.screenshot({ path: `${shots}/two-tabs-behind-${tag}.png`, fullPage: true });

    // Its next write loses a race: another lands between its read and its write. The board refuses it
    // with a 409, nothing is stored, and the tab says so and reads the board again.
    await behind.route("**/projects/profile", async route => {
      const now = await api("/board/profile", { project_id: board });
      await api("/projects/profile", { project_id: board, profile: { secrets: [...now.profile.secrets, { name: "RACE_KEY" }] }, updated_at: now.profile.updated_at });
      await route.continue();
    }, { times: 1 });
    const behindPanel = behind.locator("#panel-secrets");
    await behindPanel.getByLabel("Name", { exact: true }).fill("SLOW_KEY");
    await behindPanel.getByRole("button", { name: "Add", exact: true }).click();
    await behindPanel.getByRole("alert").filter({ hasText: "Someone else changed this board's secrets at the same moment, so nothing was saved." }).waitFor();
    await rowIn(behind, "RACE_KEY").waitFor();
    assert.deepEqual(await boardNames(), ["DEPLOY_KEY", "RACE_KEY"], "the refused write stored nothing");
    assert.equal(await behindPanel.getByLabel("Name", { exact: true }).inputValue(), "SLOW_KEY", "what was typed is kept, to add again");
    await noSideScroll("two tabs");
    if (shots) await behind.screenshot({ path: `${shots}/two-tabs-race-${tag}.png`, fullPage: true });
    await behindPanel.getByRole("button", { name: "Add", exact: true }).click();
    await rowIn(behind, "SLOW_KEY").waitFor();
    assert.equal(await behindPanel.getByRole("alert").count(), 0, "the alert goes with the next save");
    assert.deepEqual(await boardNames(), ["DEPLOY_KEY", "RACE_KEY", "SLOW_KEY"]);

    // MCP servers: one added elsewhere is kept when the tab behind removes another.
    const servers = async () => (await api("/board/profile", { project_id: board })).profile.mcp_servers;
    const addServer = async (server) => {
      const now = await api("/board/profile", { project_id: board });
      await api("/projects/profile", { project_id: board, profile: { mcp_servers: [...now.profile.mcp_servers, server] }, updated_at: now.profile.updated_at });
    };
    await addServer({ name: "docs", url: "https://docs.example.com/mcp", note: "Docs" });
    await behind.getByRole("tab", { name: /MCP servers/ }).click();
    const behindMcp = behind.locator("#panel-mcp");
    assert.equal(await behindMcp.getByRole("button", { name: /^docs/ }).count(), 0, "behind: it has not seen docs");
    await behindMcp.getByRole("button", { name: /gh\s+Command/ }).click();
    await behindMcp.getByRole("button", { name: "Remove gh", exact: true }).click();
    await behindMcp.getByRole("button", { name: "Save", exact: true }).click();
    await behind.getByText("This page was out of date: docs was added elsewhere, and the list shows that now.", { exact: false }).waitFor();
    assert.deepEqual((await servers()).map(x => x.name), ["shop", "docs"], "gh removed, docs kept");
    await behindMcp.getByRole("button", { name: /docs\s+URL/ }).waitFor();

    // A server changed here and elsewhere is not saved over either change.
    const now = await api("/board/profile", { project_id: board });
    await api("/projects/profile", { project_id: board, profile: { mcp_servers: now.profile.mcp_servers.map(x => (x.name === "shop" ? { ...x, note: "Changed in another tab" } : x)) }, updated_at: now.profile.updated_at });
    await behindMcp.getByRole("button", { name: /shop\s+URL/ }).click();
    await behindMcp.locator("#set-mcp-0-note").fill("Changed here");
    await behindMcp.getByRole("button", { name: "Save", exact: true }).click();
    await behind.getByRole("alert").filter({ hasText: "shop was changed elsewhere since this page read the MCP servers, so nothing was saved." }).waitFor();
    assert.equal((await servers()).find(x => x.name === "shop").note, "Changed in another tab", "the other change stands");
    await behindMcp.getByRole("button", { name: /shop\s+URL/ }).click();
    assert.equal(await behindMcp.locator("#set-mcp-0-note").inputValue(), "Changed in another tab", "the tab shows the board's now");
    await noSideScroll("MCP conflict");
    if (shots) await behind.screenshot({ path: `${shots}/two-tabs-mcp-conflict-${tag}.png`, fullPage: true });

    // The Project tab: a save based on an older read is refused, keeps what was typed, and takes the rest.
    const before5 = await api("/board/profile", { project_id: board });
    await api("/projects/profile", { project_id: board, profile: { description: "Described in another tab" }, updated_at: before5.profile.updated_at });
    await behind.getByRole("tab", { name: "Project" }).click();
    await behind.locator("#set-repo").fill("https://github.com/example/secrets.git");
    await behind.locator("#set-test").fill("npm test");
    await behind.locator("#panel-project").getByRole("button", { name: "Save", exact: true }).click();
    await behind.getByRole("alert").filter({ hasText: "The board's settings were changed elsewhere since this page read them." }).waitFor();
    assert.equal(await behind.locator("#set-test").inputValue(), "npm test", "what was typed is kept");
    assert.equal(await behind.locator("#set-desc").inputValue(), "Described in another tab", "what was not is the board's");
    await behind.locator("#panel-project").getByRole("button", { name: "Save", exact: true }).click();
    await behind.getByText("Saved. Machines working this board use it from their next duty.").waitFor();
    const project = (await api("/board/profile", { project_id: board })).profile;
    assert.equal(project.test_command, "npm test");
    assert.equal(project.description, "Described in another tab", "saved again, it kept the other tab's change");
    assert.deepEqual(project.secrets.map(x => x.name), ["DEPLOY_KEY", "RACE_KEY", "SLOW_KEY"], "and a Project save leaves the secrets alone");
    assert.deepEqual(project.mcp_servers.map(x => x.name), ["shop", "docs"], "and the MCP servers");
    await watching.close();
    await behind.close();

    // A machine too old to report which MCP secrets it has: said so, and not waited for.
    const ancient = fleet(board)[0];
    Object.assign(ancient, { machine_id: "m-ancient", name: "ancient", cli_version: "2.20.0" });
    ancient.readiness.items = ancient.readiness.items.filter(it => it.key !== "mcp_secrets");
    const oldPage = await context.newPage();
    oldPage.on("pageerror", err => errors.push(`old cli: ${err.message}`));
    const oldState = await stub(oldPage, [ancient], [], board);
    await oldPage.goto(`${site}/#/b/${board}/settings?tab=secrets`);
    const ancientRow = oldPage.locator("#panel-secrets .bsecret").filter({ has: oldPage.getByText("Authorization", { exact: true }) });
    await ancientRow.getByText("ancient: too old to report secrets — update dutyboard there").waitFor();
    assert.equal(await oldPage.getByRole("button", { name: /Ask it to look now/ }).count(), 0, "nothing to ask it");
    assert.equal(await oldPage.getByText("waiting for ancient", { exact: false }).count(), 0, "nor to wait for");
    await noSideScroll("old machine");
    if (shots) await oldPage.screenshot({ path: `${shots}/old-cli-${tag}.png`, fullPage: true });
    const listed = oldState.listed;
    await oldPage.waitForTimeout(5000);
    assert.equal(oldState.listed, listed, "its machines are not read again every few seconds");
    await oldPage.close();

    assert.deepEqual(errors, [], `${tag}: page errors`);
    await context.close();
  }
} finally {
  await browser.close();
}
console.log("secrets-browser: ok");
