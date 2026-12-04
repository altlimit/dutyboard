#!/usr/bin/env node
// Emulator E2E for parent–child delivery in the console (docs/design/parent-child-delivery.md, slice 4):
// npm run setup, npm run demo, npm run dev; use an installed Playwright (DUTYBOARD_PLAYWRIGHT_MODULE).
//
// No daemon runs here. Groups are made and moved the way a protocol 1 machine moves them, through the
// function's own machine routes with a paired machine key, so every state the console draws is one the
// function wrote. What a real machine adds — worktrees, private Git refs, landing — is not exercised.
// Set DELIVERY_SHOTS to a directory for screenshots.
import assert from "node:assert/strict";

const { chromium } = await import(process.env.DUTYBOARD_PLAYWRIGHT_MODULE || "playwright");
const base = (process.env.ALTENGINE_URL || "http://127.0.0.1:9191").replace(/\/+$/, "");
assert.match(base, /^http:\/\/(localhost|127\.0\.0\.1):\d+$/, "emulator only");
const site = `http://localhost:${process.env.DUTYBOARD_PORT || 5173}`;
const email = process.env.DUTYBOARD_DEMO_EMAIL || "demo@dutyboard.test";
const password = process.env.DUTYBOARD_DEMO_PASSWORD || "dutyboard-demo-account";
const shots = process.env.DELIVERY_SHOTS || "";

async function post(url, body, token, board, expectStatus = false) {
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(board ? { "x-dutyboard-board": board } : {}),
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15_000),
  });
  if (expectStatus) return { status: res.status, json: await res.json().catch(() => ({})) };
  assert.ok(res.ok, `${url}: ${res.status} ${await res.clone().text()}`);
  return res.json();
}
const auth = await post(`${base}/v1/auth/dutyboard-auth/signin`, { identifier: email, password });
const human = auth.id_token;
const call = (path, body, token = human, board) => post(`${base}/fn/dutyboard/board${path}`, body, token, board);
/** A token that reads the datastore directly, as the console gets one: the function writes this
 *  person's `boards` claim (`/me/access`), and a sign-in after that carries it. The token signed in
 *  with at the start of a fresh emulator has no such claim, and a rule naming it refuses the read. */
async function readToken() {
  const access = await call("/me/access", {});
  if (!access.refresh) return human;
  return (await post(`${base}/v1/auth/dutyboard-auth/signin`, { identifier: email, password })).id_token;
}
const refused = (path, body) => post(`${base}/fn/dutyboard/board${path}`, body, human, undefined, true);
const health = await call("/health", {});

// One paired machine, as a daemon pairs: it is the group's bound machine on every board below. It never
// opens a socket, so the board sees it offline.
const started = await call("/connect/start", { name: "Delivery laptop", os: "linux", arch: "amd64", cli_version: "delivery-browser" });
await call("/connect/approve", { user_code: started.user_code });
const machine = await call("/connect/poll", { device_code: started.device_code });
const lane = (n) => `${machine.agent_prefix}/${n}`;
const P = { delivery_protocol: 1 };
const sha = (c) => c.repeat(40);

/** A board with the groups each pass looks at, made through the function's routes. */
async function seed(stamp) {
  const board = `delivery-${stamp}`;
  const { rules_duty_id } = await call("/projects/create", {
    project_id: board, name: "Grouped delivery", profile: { repo_url: "https://github.com/example/delivery.git" }, runner: { parallel: 6 },
  });
  await call("/duty/update", { duty_id: rules_duty_id, status: "done" });
  await call("/machine/link", { project_id: board, setup: false }, machine.machine_key);
  await call("/machine/readiness", { items: [{ key: "parent_child_delivery_v1", label: "Grouped delivery", state: "ok" }] }, machine.machine_key);
  const m = (path, body) => call(path, body, machine.machine_key, board);
  const groups = new Map();
  const enqueue = async (title) => (await call("/duty/enqueue", { project_id: board, title, brief: `${title}.` })).duty_id;

  async function root(title, agent = lane(1)) {
    const id = await enqueue(title);
    await m("/duty/claim", { duty_id: id, agent_id: agent });
    await m("/duty/delivery/prepare", { duty_id: id, agent_id: agent, ...P, generation: 0, operation_id: "prepare", unpublished: true, repos: [{ name: "_main", head: sha("1") }] });
    groups.set(id, { generation: 0, head: sha("1"), agent });
    return id;
  }
  const child = async (root, title) =>
    (await m("/duty/enqueue", { title, brief: `${title}.`, agent_id: groups.get(root).agent, ...P, delivery_parent_id: root })).duty_id;
  const wait = (root) => m("/duty/wait-children", { duty_id: root, agent_id: groups.get(root).agent, ...P, message: "Waiting for the children." });
  const claim = (id, agent) => m("/duty/claim", { duty_id: id, agent_id: agent, ...P });
  /** A held child's tested contribution, acknowledged, then its finish. No `head` is a no-change receipt. */
  async function contribute(root, id, agent, head = null) {
    const g = groups.get(root);
    const op = { duty_id: id, agent_id: agent, ...P, generation: g.generation, operation_id: `contribution-${g.generation}` };
    await m("/duty/delivery/begin", op);
    await m("/duty/delivery/ack", { ...op, no_changes: !head, repos: head ? [{ name: "_main", base: g.head, head }] : [] });
    g.generation += 1;
    if (head) g.head = head;
    await m("/duty/complete", { duty_id: id, agent_id: agent, ...P, outcome_summary: head ? "Added its piece, tested." : "Nothing needed to change." });
  }
  /** The woken parent claimed and sealed; `finish` records its one delivery and completes it. */
  async function seal(root, agent) {
    const g = groups.get(root);
    await claim(root, agent);
    const sealed = { duty_id: root, agent_id: agent, ...P, generation: g.generation, operation_id: "seal", repos: [{ name: "_main", head: g.head }] };
    await m("/duty/delivery/seal", sealed);
    return async (mode) => {
      await m("/duty/delivery/result", { ...sealed, repos: [{ name: "_main", head: mode === "pr" ? g.head : sha("9"), mode, ...(mode === "pr" ? { number: 12 } : {}) }] });
      await m("/duty/complete", { duty_id: root, agent_id: agent, ...P, outcome_summary: "Reviewed the combined work and delivered it once." });
    };
  }

  // Delivered as a pull request, then one child deleted: its count stays, its row is gone.
  const docs = await root("Ship the docs bundle");
  const guide = await child(docs, "Docs: write the guide");
  const links = await child(docs, "Docs: check the links");
  await wait(docs);
  for (const id of [guide, links]) {
    await claim(id, lane(2));
    await contribute(docs, id, lane(2));
  }
  await (await seal(docs, lane(1)))("pr");
  await call("/duty/delete", { duty_id: guide });

  // Waiting for five children: one integrated, two failed, one running, one queued.
  const checkout = await root("Ship the checkout redesign");
  const names = ["Checkout: new layout", "Checkout: old coupon path", "Checkout: payment form", "Checkout: receipts", "Checkout: legacy flag cleanup"];
  const kids = [];
  for (const title of names) kids.push(await child(checkout, title));
  await wait(checkout);
  await claim(kids[0], lane(2));
  await contribute(checkout, kids[0], lane(2), sha("2"));
  await call("/duty/cancel", { duty_id: kids[1], reason: "The old coupon path is being removed." });
  await call("/duty/cancel", { duty_id: kids[4], reason: "The flag is already gone." });
  await claim(kids[3], lane(2));

  // More children than one page.
  const onboarding = await root("Ship the onboarding flow");
  for (let i = 1; i <= 23; i++) await child(onboarding, `Onboarding step ${String(i).padStart(2, "0")}`);
  await wait(onboarding);

  // Prepared, nothing filed yet: its parent still holds it.
  const billing = await root("Plan the billing split");

  // A legacy blocker: `parent_id` and `blocked_by`, and no group at all.
  const flaky = await enqueue("Fix the flaky export");
  await m("/duty/claim", { duty_id: flaky, agent_id: lane(3) });
  const { duty_id: blocker } = await m("/duty/enqueue", { title: "Unblock: pin the CSV library", brief: "Pin it.", priority: "immediate_blocker", agent_id: lane(3) });

  return {
    board, m, docs, links, checkout, kids, names, onboarding, billing, flaky, blocker,
    finishPayment: async () => { await claim(kids[2], lane(3)); await contribute(checkout, kids[2], lane(3), sha("3")); },
    finishReceipts: () => contribute(checkout, kids[3], lane(2)),
    sealCheckout: () => seal(checkout, lane(4)),
    /** Fill the board's working set past what one query reads, so every column pages on its own. */
    async fill(to) {
      const res = await post(`${base}/v1/datastore/dutyboard/ns/_default/col/duties/aggregate`, {
        where: [{ field: "project_id", op: "=", value: board }, { field: "status", op: "in", value: ["queued", "active", "needs_decision", "blocked", "failed"] }],
        metrics: [{ fn: "count", as: "n" }],
      }, await readToken());
      const have = res.groups?.[0]?.metrics?.n ?? 0;
      for (let i = have; i < to; i += 25) {
        await Promise.all(Array.from({ length: Math.min(25, to - i) }, (_, j) => call("/duty/enqueue", { project_id: board, title: `Filler ${i + j}`, brief: "x", priority: "backlog" })));
      }
    },
  };
}

const browser = await chromium.launch({ headless: true });
const covered = [];
try {
  for (const [width, theme, full] of [[1280, "light", true], [390, "dark", true], [1280, "dark", false], [390, "light", false]]) {
    const stamp = `${width}-${theme}-${Date.now().toString(36)}`;
    const s = await seed(stamp);
    const context = await browser.newContext({ viewport: { width, height: 900 }, reducedMotion: "reduce" });
    await context.addInitScript((theme) => location.protocol.startsWith("http") && localStorage.setItem("dutyboard.theme", theme), theme);
    const page = await context.newPage();
    page.setDefaultTimeout(10_000);
    const errors = [];
    page.on("pageerror", (err) => errors.push(err.message));
    page.on("dialog", (dialog) => dialog.accept());
    const wide = width >= 1080;
    const drawer = page.getByRole("dialog", { name: "Duty", exact: true });
    const panel = drawer.locator("section.delivery");
    const until = async (fn, what) => {
      for (const end = Date.now() + 10_000; Date.now() < end; await page.waitForTimeout(50)) if (await fn()) return;
      assert.fail(`timed out: ${what}`);
    };
    const text = (locator) => locator.evaluate((el) => el.innerText.replace(/\s+/g, " ").trim());
    const shows = async (locator, pattern, what) => {
      let last = "";
      await until(async () => pattern.test((last = await text(locator).catch(() => ""))), what || String(pattern)).catch((err) => {
        console.error(`  showing: ${last}`);
        throw err;
      });
    };
    const focused = () => page.evaluate(() => document.activeElement?.textContent.replace(/\s+/g, " ").trim() || document.activeElement?.tagName);
    const focusInDrawer = () => drawer.evaluate((d) => d.contains(document.activeElement));
    const fits = async (what) => {
      const ok = await page.evaluate(() => {
        const d = document.querySelector("dialog.side[open]");
        const el = d || document.documentElement;
        return el.scrollWidth <= el.clientWidth + 1;
      });
      assert.ok(ok, `${what} fits ${width}px`);
    };
    const shot = async (name) => shots && page.screenshot({ path: `${shots}/delivery-${width}-${theme}-${name}.png`, fullPage: !(await drawer.count()) });
    /** One status column of the board: side by side when wide, behind its chip on a phone. */
    async function column(label) {
      if (!wide) await page.getByRole("group", { name: "Show a status" }).getByRole("button", { name: new RegExp(`^${label}`) }).click();
      return page.locator("section.column").filter({ has: page.getByRole("heading", { name: label, exact: true }) });
    }
    const card = (col, title) => col.locator("article.duty").filter({ has: page.getByText(title, { exact: true }) });
    const badges = async (locator) => (await locator.locator(".duty__meta .badge").allTextContents()).map((t) => t.trim());
    const boardPage = async () => {
      await page.goto("about:blank");
      await page.goto(`${site}/#/b/${s.board}`);
      await page.getByRole("button", { name: "Add duty", exact: true }).waitFor();
    };
    /** The next request to `pattern` is answered as it was when it was asked, but only on release. */
    async function hold(pattern) {
      const asked = Promise.withResolvers();
      const released = Promise.withResolvers();
      let first = true;
      await page.route(pattern, async (route) => {
        if (!first) return route.fallback();
        first = false;
        const response = await route.fetch();
        asked.resolve();
        await released.promise;
        await route.fulfill({ response });
        await page.unroute(pattern);
      });
      return { requested: asked.promise, release: released.resolve };
    }

    await page.goto(`${site}/#/b/${s.board}`);
    await page.getByLabel("Email", { exact: true }).fill(email);
    await page.getByLabel("Password", { exact: true }).fill(password);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await page.getByRole("button", { name: "Add duty", exact: true }).waitFor();
    assert.equal(await page.evaluate(() => document.documentElement.getAttribute("data-theme")), theme);

    // --- Board cards, from each row alone -------------------------------------------------------
    const reads = [];
    page.on("request", (req) => {
      if (req.url().includes("/duty/children") || req.url().endsWith("/col/duties/documents/get")) reads.push(req.url());
    });
    let blocked = await column("Blocked");
    await card(blocked, "Ship the checkout redesign").waitFor();
    assert.deepEqual(await badges(card(blocked, "Ship the checkout redesign")), ["Waiting for children", "Parent · 1 of 5 integrated", "from you"]);
    assert.deepEqual((await badges(card(blocked, "Ship the onboarding flow"))).slice(0, 2), ["Waiting for children", "Parent · 0 of 23 integrated"]);
    const failedCol = await column("Failed");
    assert.equal((await badges(card(failedCol, "Checkout: old coupon path")))[0], "Child · pending");
    const doneCol = await column("Done");
    assert.equal((await badges(card(doneCol, "Checkout: new layout")))[0], "Child · integrated");
    assert.equal((await badges(card(doneCol, "Docs: check the links")))[0], "Child · no changes");
    assert.deepEqual((await badges(card(doneCol, "Ship the docs bundle"))).slice(0, 2), ["Combined work delivered", "Parent · 2 of 2 integrated"]);
    const activeCol = await column("In progress");
    assert.equal((await badges(card(activeCol, "Plan the billing split")))[0], "Parent · No children yet");
    assert.equal((await badges(card(activeCol, "Checkout: receipts")))[0], "Child · pending");
    const queuedCol = await column("Queued");
    assert.equal((await badges(card(queuedCol, "Onboarding step 01")))[0], "Child · pending");
    assert.equal(reads.length, 0, "cards draw from the rows the columns read, with no read per card");
    await shot("board");

    // --- A parent waiting for its children ------------------------------------------------------
    blocked = await column("Blocked");
    const checkoutCard = card(blocked, "Ship the checkout redesign").locator("a.duty__link");
    await checkoutCard.click();
    await drawer.getByRole("heading", { name: "Ship the checkout redesign", level: 1 }).waitFor();
    await shows(panel, /Delivery group Waiting for children 1 of 5 integrated · 2 failed · 2 not finished/);
    assert.equal(await text(drawer.locator("h1 + p .badge").first()), "Waiting for children", "the status says what it waits for");
    await shows(panel.locator(".delivery__machine"), /Bound to Delivery laptop, which is offline\. Only Delivery laptop can run this group's work; it never moves to another machine\./);
    const rows = panel.locator(".delivery__children li");
    await until(async () => (await rows.count()) === 5, "five children");
    assert.deepEqual(await rows.locator(".delivery__child").allTextContents(), s.names);
    assert.match(await text(rows.nth(0)), /Done Integrated$/);
    assert.match(await text(rows.nth(1)), /Failed Not integrated yet Failed: Cancelled by .*: The old coupon path is being removed\.$/);
    assert.match(await text(rows.nth(3)), /In progress Not integrated yet$/);
    assert.match(await text(rows.nth(2)), /Queued Not integrated yet$/);
    await drawer.getByRole("button", { name: "Cancel duty", exact: true }).waitFor();
    await fits("a waiting parent");
    await shot("parent-waiting");

    // Live progress: a child the machine finishes moves the count and its own row, with nobody reloading.
    await s.finishPayment();
    await shows(panel.locator(".delivery__progress"), /^2 of 5 integrated · 2 failed · 1 not finished$/, "live progress");
    await shows(rows.nth(2), /Done Integrated$/, "the finished child's row");

    // Keyboard: from the parent's list to a child and back to the parent by its link.
    await rows.nth(0).locator("a").focus();
    await page.keyboard.press("Enter");
    await drawer.getByRole("heading", { name: "Checkout: new layout", level: 1 }).waitFor();
    await shows(panel, /^Delivery parent Waiting for children Delivered with parent; never deploys separately\. Part of Ship the checkout redesign, whose group has 2 of 5 integrated\. Contribution Integrated Done here means its work is integrated into the parent's private work\. Nothing is deployed until the parent delivers the combined work\./);
    assert.ok(await focusInDrawer(), "focus stays in the panel");
    // Before the group closes the child is evidence: the reason replaces Delete, and the function agrees.
    await drawer.getByRole("button", { name: "Edit", exact: true }).click();
    await drawer.getByText("Deleting: Kept as evidence of its parent's delivery. It can be deleted once the parent is finished or cancelled.").waitFor();
    await drawer.getByText(/^Status: Its status follows the delivery/).waitFor();
    assert.equal(await drawer.getByRole("button", { name: "Delete", exact: true }).count(), 0);
    assert.equal((await refused("/duty/delete", { duty_id: s.kids[0] })).status, 409);
    await drawer.getByRole("button", { name: "Cancel", exact: true }).click();
    await panel.getByRole("link", { name: "Ship the checkout redesign" }).focus();
    await page.keyboard.press("Enter");
    await drawer.getByRole("heading", { name: "Ship the checkout redesign", level: 1 }).waitFor();
    // Back returns to the child, as the address said.
    await page.goBack();
    await drawer.getByRole("heading", { name: "Checkout: new layout", level: 1 }).waitFor();
    await page.goBack();
    await drawer.getByRole("heading", { name: "Ship the checkout redesign", level: 1 }).waitFor();

    // --- The owner excludes a failed child in place: focus lands on what happened -----------------
    await rows.nth(4).locator("a").click();
    await drawer.getByRole("heading", { name: "Checkout: legacy flag cleanup", level: 1 }).waitFor();
    await shows(panel, /Contribution Not integrated yet It ended without contributing\./);
    assert.equal(await drawer.getByText("Did not work?").count(), 1, "an owner may still send a child of an open group back");
    await drawer.getByLabel("Why it is not needed").fill("Removed with the flag itself.");
    await drawer.getByRole("button", { name: "Exclude from delivery" }).focus();
    await page.keyboard.press("Enter");
    await drawer.getByText(/^Excluded from the delivery\./).waitFor();
    await until(async () => /^Excluded from the delivery\./.test(await focused()), "focus on the confirmation");
    await shows(panel, /Contribution Excluded The board's owner excluded it, so the parent delivers without it\. Its link, reason and history are kept\. Why: Removed with the flag itself\./);
    await drawer.getByText("An excluded child cannot be sent back. File new work instead.").waitFor();
    await shot("child-excluded");
    await page.keyboard.press("Escape");
    await drawer.waitFor({ state: "detached" });
    await until(async () => (await focused()).startsWith("Ship the checkout redesign"), "focus back on the card that opened the panel");

    // --- Close or Back while an exclusion is under way, then the same duty opened again -------------
    const failed = await column("Failed");
    const couponCard = card(failed, "Checkout: old coupon path");
    await couponCard.locator("a.duty__link").click();
    await drawer.getByRole("heading", { name: "Checkout: old coupon path", level: 1 }).waitFor();
    await drawer.getByLabel("Why it is not needed").fill("The coupon path is gone from the new checkout.");
    const late = await hold("**/duty/child-exclude");
    await drawer.getByRole("button", { name: "Exclude from delivery" }).click();
    await late.requested;
    if (wide) await page.keyboard.press("Escape");
    else await page.goBack();
    await drawer.waitFor({ state: "detached" });
    await couponCard.locator("a.duty__link").click();
    await drawer.getByRole("heading", { name: "Checkout: old coupon path", level: 1 }).waitFor();
    const draft = drawer.getByLabel("Add a note");
    await draft.fill("Check the coupon path once more.");
    await draft.focus();
    late.release();
    await shows(panel, /Contribution Excluded/, "the late reply refreshes the duty opened again");
    assert.equal(await draft.inputValue(), "Check the coupon path once more.", "an unrelated draft survives the refresh");
    assert.ok(await draft.evaluate((el) => el === document.activeElement), "and keeps focus");
    await until(async () => (await badges(couponCard))[0] === "Child · excluded", "the card behind the panel");
    await draft.fill("");
    await page.keyboard.press("Escape");
    await drawer.waitFor({ state: "detached" });

    // --- The last child finishes: the parent wakes, then delivers once ------------------------------
    await s.finishReceipts();
    const queued = await column("Queued");
    const checkoutQueued = card(queued, "Ship the checkout redesign");
    await until(async () => (await badges(checkoutQueued).catch(() => []))[0] === "Reviewing combined work", "the woken parent's card");
    await checkoutQueued.locator("a.duty__link").click();
    await shows(panel, /^Delivery group Reviewing combined work 3 of 3 integrated · 1 with no changes · 2 excluded/);
    const finish = await s.sealCheckout();
    await shows(panel, /^Delivery group Delivering combined work /, "sealed, live");
    await drawer.getByText("Cancelling: Its bound machine must first settle the contribution or delivery under way.").waitFor();
    assert.equal(await drawer.getByRole("button", { name: "Cancel duty" }).count(), 0);
    await rows.nth(0).locator("a").click();
    await drawer.getByRole("heading", { name: "Checkout: new layout", level: 1 }).waitFor();
    await drawer.getByText("Editing: Its parent is delivering the combined work, so the group is frozen. File a follow-up duty instead.").waitFor();
    assert.ok(await drawer.getByRole("button", { name: "Edit", exact: true }).isDisabled());
    const frozen = await refused("/duty/update", { duty_id: s.kids[0], brief: "Late change." });
    assert.equal(frozen.status, 409);
    assert.match(frozen.json.error.message, /frozen/);
    await finish("push");
    await shows(panel, /^Delivery parent Combined work delivered .*Its work was delivered with the parent's combined work\./, "a done child of a delivered parent");
    await drawer.getByText("Its parent already delivered the combined work, so the group is frozen. File a follow-up duty instead.", { exact: true }).waitFor();
    const reopen = await refused("/duty/reopen", { duty_id: s.kids[0], note: "Again." });
    assert.equal(reopen.status, 409, "the function refuses what the page does not offer");
    await panel.getByRole("link", { name: "Ship the checkout redesign" }).click();
    await shows(panel, /^Delivery group Combined work delivered 3 of 3 integrated .*Delivery result Main repository: pushed to the delivery branch 999999999999/);
    assert.equal(await text(drawer.locator("h1 + p .badge").first()), "Done");
    assert.equal(await panel.locator(".delivery__machine").count(), 0, "a closed group needs no machine");
    await shot("parent-delivered");
    await page.keyboard.press("Escape");
    await drawer.waitFor({ state: "detached" });
    const done = await column("Done");
    await until(async () => (await badges(card(done, "Ship the checkout redesign")).catch(() => []))[0] === "Combined work delivered", "the delivered parent's card");

    if (full) {
      // --- A pull request result, a child that is gone, then a parent that is gone ----------------
      await card(done, "Ship the docs bundle").locator("a.duty__link").click();
      await shows(panel, /Delivery result Main repository: opened PR #12, awaiting merge/);
      await shows(panel, /1 child is no longer on the board: expired or deleted after the group closed\. The counts above still include it\./);
      await page.keyboard.press("Escape");
      await drawer.waitFor({ state: "detached" });
      if (health.search) {
        const searchBox = page.getByLabel("Search finished duties");
        await until(async () => {
          await searchBox.fill("\"check the links\"");
          await page.getByRole("button", { name: "Search", exact: true }).click();
          await page.waitForTimeout(300);
          return (await page.locator(".hits li").count()) > 0;
        }, "the child's hit");
        await page.locator(".hits li").filter({ hasText: "Docs: check the links" }).getByText("delivery child · never deployed alone").waitFor();
        await page.getByRole("button", { name: "Back to the board" }).click();
        covered.push("search");
      }
      await call("/duty/delete", { duty_id: s.docs });
      await page.goto(`${site}/#/b/${s.board}?duty=${s.links}`);
      await shows(panel, new RegExp(`Its parent is unavailable: deleted, or expired from the board \\(${s.docs}\\)\\. This is still a delivery child`));
      await drawer.getByText("Its delivery parent is unavailable, so this group cannot change. File new work instead.", { exact: true }).waitFor();

      // --- Paging, loading and a failed read of the child list ------------------------------------
      const slow = await hold("**/duty/children");
      await page.goto(`${site}/#/b/${s.board}?duty=${s.onboarding}`);
      await slow.requested;
      await panel.getByText("Loading children…").waitFor();
      slow.release();
      await until(async () => (await rows.count()) === 20, "the first page");
      const more = panel.getByRole("button", { name: "Show more children (20 of 23)" });
      await more.focus();
      await page.keyboard.press("Enter");
      await until(async () => (await rows.count()) === 23, "the second page");
      assert.equal(await panel.getByRole("button", { name: /Show more children/ }).count(), 0);
      await page.route("**/duty/children", (route) => route.fulfill({ status: 503, json: { error: { message: "function unavailable" } } }), { times: 1 });
      await page.goto("about:blank");
      await page.goto(`${site}/#/b/${s.board}?duty=${s.onboarding}`);
      await panel.getByText("Its children could not be read: function unavailable").waitFor();
      await panel.getByRole("button", { name: "Try again" }).click();
      await until(async () => (await rows.count()) === 20, "the list after a retry");
      // A machine the board sees online is named without a warning.
      await page.route("**/board/runners", async (route) => {
        const response = await route.fetch();
        const json = await response.json();
        for (const r of json.runners || []) r.online = true;
        await route.fulfill({ response, json });
      });
      await page.goto("about:blank");
      await page.goto(`${site}/#/b/${s.board}?duty=${s.onboarding}`);
      await shows(panel.locator(".delivery__machine"), /^Bound to Delivery laptop\. Only this machine runs this group's work\.$/);
      await page.unroute("**/board/runners");
      await shot("parent-paged");

      // --- Empty, and a legacy blocker that is not a delivery child ---------------------------------
      await page.goto(`${site}/#/b/${s.board}?duty=${s.billing}`);
      await shows(panel, /^Delivery group Group open No children yet .*No children filed yet\./);
      await page.goto(`${site}/#/b/${s.board}?duty=${s.blocker}`);
      await drawer.getByRole("heading", { name: "Unblock: pin the CSV library", level: 1 }).waitFor();
      await drawer.getByText(/Blocking dependency for the duty that filed it\. Not a delivery child: it ships on its own\./).waitFor();
      assert.equal(await panel.count(), 0, "no delivery panel for a legacy link");
      await page.goto(`${site}/#/b/${s.board}?duty=${s.flaky}`);
      await drawer.getByText(/Blocked behind a blocking dependency\./).waitFor();
      covered.push(`${width}/${theme}: paging, loading, error, empty, legacy, missing links`);
    }

    // --- Paged columns: past the working set, every column reads on its own ---------------------------
    if (full && wide) {
      await s.fill(200);
      await boardPage();
      const queuedPaged = await column("Queued");
      await queuedPaged.getByRole("button", { name: "Show more" }).waitFor();
      assert.equal((await badges(card(queuedPaged, "Onboarding step 01")))[0], "Child · pending");
      await queuedPaged.getByRole("button", { name: "Show more" }).click();
      await until(async () => (await queuedPaged.locator("article.duty").count()) > 12, "the next page");
      assert.equal((await badges(card(queuedPaged, "Onboarding step 13")))[0], "Child · pending");
      const blockedPaged = await column("Blocked");
      assert.deepEqual((await badges(card(blockedPaged, "Ship the onboarding flow"))).slice(0, 2), ["Waiting for children", "Parent · 0 of 23 integrated"]);
      covered.push("paged columns");
    }

    assert.deepEqual(errors, [], "no page errors");
    covered.push(`${width}px ${theme}: cards, waiting parent, live progress, keyboard, exclusion, close/Back during exclusion, delivery`);
    await context.close();
  }
} finally {
  await browser.close();
}
console.log(`delivery-browser: ok\n  ${covered.join("\n  ")}`);
