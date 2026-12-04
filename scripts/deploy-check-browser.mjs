#!/usr/bin/env node
// Optional browser E2E: run npm run setup, npm run demo and npm run dev on the emulator.
// DUTYBOARD_PLAYWRIGHT_MODULE can point at an already installed Playwright index.mjs.
// DEPLOY_CHECK_SHOTS names a folder for screenshots of each width and theme.
//
// Checking each deploy before a duty is done (docs/design/post-deploy.md, piece 4), in board settings and
// on the board. Settings: with no secrets declared, "Secrets it needs" points at the Secrets tab; with
// some, the box, "What to check" and two secrets are set by keyboard, saved, read back from
// `/board/profile` and shown again after a reload; no more than ten secrets can be picked, and none for
// a method other than a command; and each of your machines on the board whose readiness has no
// `deploy_checks` item is named, with the update command, while the box is ticked. A board being made
// offers no secrets to pick and saves the box with it. The board: a duty held for its deploy says Deploying on its card and
// in its drawer, with when it is woken and what the agent reported, rendered; once woken it does not. The machines are stubbed
// (the emulator has none that report readiness) and the waiting duty is written straight to the
// datastore; everything else is real.
import assert from "node:assert/strict";
const { chromium } = await import(process.env.DUTYBOARD_PLAYWRIGHT_MODULE || "playwright");
const base = process.env.ALTENGINE_URL || "http://127.0.0.1:9191";
assert.match(base, /^http:\/\/(localhost|127\.0\.0\.1):/, "browser test is emulator-only");
const site = `http://localhost:${process.env.DUTYBOARD_PORT || 5173}`;
const datastore = `${base}/v1/datastore/${encodeURIComponent(process.env.DUTYBOARD_DATASTORE || "dutyboard")}/ns/_default/col`;
const shots = process.env.DEPLOY_CHECK_SHOTS || "";
const email = process.env.DUTYBOARD_DEMO_EMAIL || "demo@dutyboard.test";
const password = process.env.DUTYBOARD_DEMO_PASSWORD || "dutyboard-demo-account";
const auth = await fetch(`${base}/v1/auth/dutyboard-auth/signin`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ identifier: email, password }) }).then(r => r.json());
assert.ok(auth.id_token, "seed demo account first");
async function api(path, body) {
  const res = await fetch(`${base}/fn/dutyboard/board${path}`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${auth.id_token}` }, body: JSON.stringify(body) });
  assert.ok(res.ok, `${path}: ${res.status} ${await res.clone().text()}`);
  return res.json();
}

/** A duty as the function's `/duty/deploy-wait` leaves it: Blocked, waiting on its deploy, no agent. */
async function holdForDeploy(dutyId, fields) {
  const read = await fetch(`${datastore}/duties/documents/get`, { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer dev" }, body: JSON.stringify({ keys: [dutyId] }) }).then(r => r.json());
  const row = read.documents[0].data;
  const res = await fetch(`${datastore}/duties/documents`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer dev" },
    body: JSON.stringify({ documents: [{ key: dutyId, data: { ...row, status: "blocked", assigned_agent_id: null, updated_at: Date.now(), ...fields } }] }),
  });
  assert.ok(res.ok, `holding the duty: ${res.status}`);
}

// Eleven declared secrets: one more than a deploy command may name.
const SECRETS = ["DEPLOY_TOKEN", "CDN_KEY", "SENTRY_DSN", ...Array.from({ length: 8 }, (_, i) => `EXTRA_${i + 1}`)];
const PROFILE = { repo_url: "git@github.com:example/shop.git", default_branch: "main", deploy: { method: "command", command: "npm run deploy" } };

const readiness = (keys) => ({
  items: keys.map(key => ({ key, label: key, state: "ok", needed: false, boards: [], detail: "", fix: "", actions: [] })),
  checked_at: Date.now(),
  reported_at: Date.now(),
});
/** Your machines: one too old to check deploys, one that can, one too old but on another board. */
function fleet(board) {
  const machine = (id, name, onBoard, keys) => ({
    machine_id: id, name, agent_prefix: `dutyboard/${name}`, os: "linux", arch: "amd64", cli_version: "2.70.0", paused: false, max_sessions: 1,
    agent_options: null, auto_levels: [], seal_key: "", remote_setup: "auto", workspace_root: "", created_at: Date.now(), last_seen_at: Date.now(), online: true,
    links: [{ project_id: onBoard ? board : "another-board", machine_id: id, machine_name: name, agent_prefix: `dutyboard/${name}`, path_hint: "", runs: [], problem: "", notice: "" }],
    requests: [],
    readiness: readiness(keys),
  });
  return [
    machine("m-old", "oldbox", true, ["claude-code", "board_secrets"]),
    machine("m-new", "newbox", true, ["claude-code", "board_secrets", "deploy_checks"]),
    machine("m-away", "awaybox", false, ["claude-code"]),
  ];
}

async function signIn(page) {
  await page.getByLabel("Email", { exact: true }).fill(email);
  await page.getByLabel("Password", { exact: true }).fill(password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
}

const browser = await chromium.launch({ headless: true });
try {
  for (const [width, theme] of [[1280, "light"], [390, "dark"], [1280, "dark"], [390, "light"]]) {
    const tag = `${width}-${theme}`;
    const board = `deploy-check-${width}-${theme}-${Date.now()}`;
    await api("/projects/create", { project_id: board, name: "Shop", profile: PROFILE });

    const context = await browser.newContext({ viewport: { width, height: 900 }, reducedMotion: "reduce" });
    await context.addInitScript(theme => location.protocol.startsWith("http") && localStorage.setItem("dutyboard.theme", theme), theme);
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", err => errors.push(err.message));
    const noSideScroll = async where => assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), `${tag} ${where}: the page scrolls sideways`);
    const shot = async name => shots && page.screenshot({ path: `${shots}/${name}-${tag}.png`, fullPage: true });
    const focused = () => page.evaluate(() => {
      const el = document.activeElement;
      return { id: el?.id || "", value: el?.value || "", label: el?.closest("label")?.textContent.trim() || "", text: el?.textContent.trim() || "" };
    });
    const machines = fleet(board);
    await page.route("**/board/machines/list", route => route.fulfill({ json: { machines, max_machines: 10 } }));

    // No secrets declared: the deploy command's section says where to declare them, and takes you there.
    await page.goto(`${site}/#/b/${board}/settings?tab=project`);
    await signIn(page);
    const project = page.locator("#panel-project");
    await project.getByRole("heading", { name: "The project" }).waitFor();
    await project.getByRole("button", { name: "Edit Main repository" }).click();
    await page.locator("#set-cmd").waitFor();
    assert.equal(await page.locator("#set-cmd").inputValue(), "npm run deploy");
    const pointer = project.getByText("This board has no secrets yet.");
    await pointer.waitFor();
    await shot("deploy-no-secrets");
    await pointer.getByRole("button", { name: "Secrets" }).click();
    await page.waitForFunction(() => document.activeElement?.id === "tab-secrets");
    await page.locator("#panel-secrets").getByRole("heading", { name: "Board secrets" }).waitFor();
    assert.equal(await page.getByRole("tab", { name: /^Secrets/ }).getAttribute("aria-selected"), "true", `${tag}: the pointer opens the Secrets tab`);

    // Declare them, then open the settings afresh.
    const opened = await api("/board/profile", { project_id: board });
    await api("/projects/profile", { project_id: board, profile: { secrets: SECRETS.map(name => ({ name, as: "env", note: "" })) }, updated_at: opened.profile.updated_at });
    await page.goto("about:blank");
    await page.goto(`${site}/#/b/${board}/settings?tab=project`);
    await project.getByRole("heading", { name: "The project" }).waitFor();
    const checkBox = project.getByLabel("Check each deploy before a duty is done");
    await checkBox.waitFor();
    assert.equal(await checkBox.isChecked(), false, `${tag}: off until ticked`);
    assert.equal(await page.locator("#set-check-note").count(), 0, `${tag}: "What to check" waits for the box`);
    assert.equal(await project.getByText("runs an older dutyboard").count(), 0, `${tag}: no machine is named while the box is clear`);
    await project.getByRole("button", { name: "Edit Main repository" }).click();
    const secretsGroup = project.getByRole("group", { name: "Secrets it needs" });
    await secretsGroup.waitFor();
    assert.equal(await secretsGroup.getByRole("checkbox").count(), SECRETS.length, `${tag}: one checkbox per declared secret`);
    await noSideScroll("deploy secrets");
    // Only a deploy command is run with them.
    const shipsBy = project.getByRole("group", { name: "Main repository", exact: true }).getByLabel("Ships by");
    await shipsBy.selectOption("ci");
    assert.equal(await secretsGroup.count(), 0, `${tag}: no secrets to pick for CI`);
    await shipsBy.selectOption("command");
    await secretsGroup.waitFor();

    // By keyboard: from the command into its secrets, ticking the first and third.
    await page.locator("#set-cmd").focus();
    await page.keyboard.press("Tab");
    assert.equal((await focused()).value, "DEPLOY_TOKEN", `${tag}: Tab goes from the command to its first secret`);
    await page.keyboard.press("Space");
    await page.keyboard.press("Tab");
    assert.equal((await focused()).value, "CDN_KEY");
    await page.keyboard.press("Tab");
    assert.equal((await focused()).value, "SENTRY_DSN");
    await page.keyboard.press("Space");
    assert.equal(await secretsGroup.getByLabel("DEPLOY_TOKEN").isChecked(), true);
    assert.equal(await secretsGroup.getByLabel("SENTRY_DSN").isChecked(), true);

    // No more than ten: with ten ticked the last cannot be, and unticking one frees it.
    const boxes = secretsGroup.getByRole("checkbox");
    for (let i = 0; i < SECRETS.length - 1; i++) await boxes.nth(i).check();
    const eleventh = secretsGroup.getByLabel(SECRETS.at(-1));
    assert.equal(await eleventh.isDisabled(), true, `${tag}: an eleventh secret cannot be picked`);
    assert.equal(await boxes.nth(0).isDisabled(), false, `${tag}: a ticked one can still be unticked`);
    for (let i = 3; i < SECRETS.length - 1; i++) await boxes.nth(i).uncheck();
    await secretsGroup.getByLabel("CDN_KEY").uncheck();
    assert.equal(await eleventh.isDisabled(), false, `${tag}: below ten, every secret can be picked again`);

    // The box and what to check, by keyboard: from Add a repository on.
    await project.getByRole("button", { name: "Add a repository" }).focus();
    await page.keyboard.press("Tab");
    assert.equal((await focused()).label.startsWith("Check each deploy before a duty is done"), true, `${tag}: Tab reaches the box`);
    await page.keyboard.press("Space");
    assert.equal(await checkBox.isChecked(), true);
    const named = project.getByRole("status").filter({ hasText: "runs an older dutyboard" });
    await named.waitFor();
    assert.match(await named.innerText(), /oldbox runs an older dutyboard and completes duties without checking: update it\./, `${tag}: the old machine is named`);
    assert.match(await named.innerText(), /On it, run alt update altlimit\/dutyboard && dutyboard --service/, `${tag}: with the command that updates it`);
    assert.doesNotMatch(await named.innerText(), /newbox|awaybox/, `${tag}: neither a machine that checks nor one on another board is named`);
    await page.keyboard.press("Tab");
    assert.equal((await focused()).id, "set-check-note", `${tag}: Tab reaches "What to check"`);
    const note = "https://shop.example.com/health shows the new version.";
    await page.keyboard.type(note);
    await page.locator("#set-check-note").fill(`${note}${"x".repeat(1200)}`);
    assert.equal((await page.locator("#set-check-note").inputValue()).length, 1000, `${tag}: "What to check" holds at most 1000 characters`);
    await page.locator("#set-check-note").fill(note);
    await noSideScroll("deploy check");
    await shot("deploy-check-ticked");

    await project.getByRole("button", { name: "Save", exact: true }).click();
    await page.getByRole("status").filter({ hasText: "Saved. Machines working this board use it from their next duty." }).waitFor();
    const saved = (await api("/board/profile", { project_id: board })).profile.deploy;
    assert.equal(saved.check_after, true, `${tag}: the board has the box ticked`);
    assert.equal(saved.check_note, note, `${tag}: and what to check`);
    assert.deepEqual(saved.secrets, ["DEPLOY_TOKEN", "SENTRY_DSN"], `${tag}: and the two secrets`);
    assert.equal(saved.command, "npm run deploy");

    // A reload shows what was saved.
    await page.goto("about:blank");
    await page.goto(`${site}/#/b/${board}/settings?tab=project`);
    await project.getByRole("heading", { name: "The project" }).waitFor();
    await page.waitForFunction(() => document.getElementById("set-check-note")?.value);
    assert.equal(await checkBox.isChecked(), true, `${tag}: kept across a reload`);
    assert.equal(await page.locator("#set-check-note").inputValue(), note);
    await project.getByRole("button", { name: "Edit Main repository" }).click();
    for (const name of SECRETS) {
      assert.equal(await secretsGroup.getByLabel(name).isChecked(), ["DEPLOY_TOKEN", "SENTRY_DSN"].includes(name), `${tag}: ${name} after a reload`);
    }
    await named.waitFor();

    // Unticking hides the named machines and is saved as off; what to check is kept.
    await checkBox.uncheck();
    assert.equal(await project.getByText("runs an older dutyboard").count(), 0, `${tag}: no machine named with the box clear`);
    await project.getByRole("button", { name: "Save", exact: true }).click();
    await page.getByRole("status").filter({ hasText: "Saved." }).waitFor();
    const off = (await api("/board/profile", { project_id: board })).profile.deploy;
    assert.equal(off.check_after, false, `${tag}: unticking is saved`);
    assert.equal(off.check_note, note);

    // A duty held for its deploy.
    const { duty_id: dutyId } = await api("/duty/enqueue", { project_id: board, title: "Ship the cart page", brief: "Make the cart page live." });
    const wakeAt = Date.now() + 90 * 60_000;
    await holdForDeploy(dutyId, {
      waiting_on: "deploy",
      waiting_for: "deploy.yml for 3f2a9c1b7d4e",
      wake_at: wakeAt,
      pending_outcome: "**Cart page** shipped behind `cart_v2`.",
    });
    await page.goto("about:blank");
    await page.goto(`${site}/#/b/${board}`);
    const card = page.locator("article.duty").filter({ hasText: "Ship the cart page" });
    // A phone shows one column at a time: the duty is in Blocked.
    const showColumn = async label => width < 1080 && page.getByRole("group", { name: "Show a status" }).getByRole("button", { name: label }).click();
    await showColumn("Blocked");
    await card.waitFor();
    assert.equal(await card.locator(".badge", { hasText: "Deploying" }).count(), 1, `${tag}: the card says Deploying`);
    await noSideScroll("board");
    await shot("deploy-card");
    await card.locator(".duty__link").click();
    const drawer = page.getByRole("dialog");
    await drawer.getByRole("heading", { name: "Ship the cart page" }).waitFor();
    assert.equal(await drawer.locator(".badge", { hasText: /^Deploying$/ }).count(), 1, `${tag}: the drawer's status says Deploying`);
    const waitPanel = drawer.locator(".panel").filter({ has: page.getByRole("heading", { name: "Deploying" }) });
    const localWake = await page.evaluate(ms => new Date(ms).toLocaleString(), wakeAt);
    assert.ok(
      (await waitPanel.innerText()).includes(`Landed; waiting for its deploy before it is done. If the machine following it does not report back, it is woken at ${localWake}.`),
      `${tag}: the drawer says when it is woken, on this clock`,
    );
    assert.equal(await waitPanel.locator(".md strong", { hasText: "Cart page" }).count(), 1, `${tag}: what it did is rendered as Markdown`);
    assert.equal(await waitPanel.locator(".md code", { hasText: "cart_v2" }).count(), 1);
    await noSideScroll("drawer");
    await shot("deploy-drawer");
    await page.keyboard.press("Escape");
    await drawer.waitFor({ state: "detached" });

    // A board being made has no secrets to pick, so the command asks for none; the box is saved with it.
    const made = `made-${Date.now().toString(36)}`;
    await page.goto("about:blank");
    await page.goto(`${site}/#/boards`);
    await page.getByRole("button", { name: "New board" }).click();
    const form = page.getByRole("dialog", { name: "New board" });
    await form.getByLabel("Name", { exact: true }).fill("Made with checks");
    await form.getByLabel("Board id").fill(made);
    const main = form.getByRole("group", { name: "Main repository", exact: true });
    await main.getByLabel("Repository URL").fill("git@github.com:example/made.git");
    await main.getByLabel("Ships by").selectOption("command");
    await main.getByLabel("Deploy command").fill("npm run ship");
    assert.equal(await form.getByText("Secrets it needs").count(), 0, `${tag}: no secrets to pick on a board being made`);
    assert.equal(await form.getByText("This board has no secrets yet.").count(), 0);
    await form.getByLabel("Check each deploy before a duty is done").check();
    await form.getByLabel("What to check").fill("The ship page loads.");
    await noSideScroll("new board");
    await form.getByRole("button", { name: "Create board" }).click();
    await page.waitForURL(`**/#/b/${made}/settings?created=runner`);
    const madeDeploy = (await api("/board/profile", { project_id: made })).profile.deploy;
    assert.equal(madeDeploy.check_after, true, `${tag}: a new board keeps the box`);
    assert.equal(madeDeploy.check_note, "The ship page loads.");
    assert.deepEqual(madeDeploy.secrets, []);
    await api("/projects/delete", { project_id: made, confirm: made });

    // Once it is woken it is no longer Deploying.
    await holdForDeploy(dutyId, { status: "queued", waiting_on: null, waiting_for: null, wake_at: null });
    await page.goto("about:blank");
    await page.goto(`${site}/#/b/${board}`);
    await showColumn("Queued");
    await card.waitFor();
    assert.equal(await card.locator(".badge", { hasText: "Deploying" }).count(), 0, `${tag}: a woken duty is not Deploying`);
    assert.equal(await card.locator(".badge", { hasText: /^Queued$/ }).count(), 0, `${tag}: and its card does not repeat its column's status`);
    await card.locator(".duty__link").click();
    await drawer.getByRole("heading", { name: "Ship the cart page" }).waitFor();
    assert.equal(await drawer.locator(".badge", { hasText: /^Queued$/ }).count(), 1, `${tag}: its drawer says Queued`);
    assert.equal(await drawer.getByRole("heading", { name: "Deploying" }).count(), 0, `${tag}: and has no wait to describe`);
    await page.keyboard.press("Escape");
    await drawer.waitFor({ state: "detached" });

    assert.deepEqual(errors, [], `${tag}: no page errors`);
    await context.close();
    await api("/projects/delete", { project_id: board, confirm: board });
    console.log(`  ✓ ${tag}`);
  }
} finally {
  await browser.close();
}
console.log("Deploy check browser passed: the Secrets pointer with none declared, the box, What to check and two deploy secrets set by keyboard, saved, read back and kept across a reload, the ten-secret cap and none for CI, the old machine named with its update command only while the box is ticked, unticking saved, the box on a new board, and a duty held for its deploy shown as Deploying on its card and in its drawer until it is woken, at 1280 and 390 px in both themes.");
