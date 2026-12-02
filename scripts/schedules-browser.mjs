#!/usr/bin/env node
// Optional browser E2E: run npm run setup, npm run demo and npm run dev on the emulator.
// DUTYBOARD_PLAYWRIGHT_MODULE can point at an already installed Playwright index.mjs.
// SCHEDULES_SHOTS names a folder for screenshots of each width and theme.
//
// Board settings' Recurring tab, laid out: one schedule with a long multi-line check and one without.
// Each fact sits on its own line, the check is folded and, opened by keyboard, keeps its line breaks
// inside its own scrolling box, the list stands clear of the intro, and each schedule has one row of
// actions and never an empty one, for the owner and for a member. The schedules are real on the
// emulator; only the counts of what they filed and found quiet are stubbed into the list.
import assert from "node:assert/strict";
const { chromium } = await import(process.env.DUTYBOARD_PLAYWRIGHT_MODULE || "playwright");
const base = process.env.ALTENGINE_URL || "http://127.0.0.1:9191";
assert.match(base, /^http:\/\/(localhost|127\.0\.0\.1):/, "browser test is emulator-only");
const site = `http://localhost:${process.env.DUTYBOARD_PORT || 5173}`;
const shots = process.env.SCHEDULES_SHOTS || "";
const email = process.env.DUTYBOARD_DEMO_EMAIL || "demo@dutyboard.test";
const password = process.env.DUTYBOARD_DEMO_PASSWORD || "dutyboard-demo-account";
const auth = await fetch(`${base}/v1/auth/dutyboard-auth/signin`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ identifier: email, password }) }).then(r => r.json());
assert.ok(auth.id_token, "seed demo account first");
async function api(path, body) {
  const res = await fetch(`${base}/fn/dutyboard/board${path}`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${auth.id_token}` }, body: JSON.stringify(body) });
  assert.ok(res.ok, `${path}: ${res.status}`);
  return res.json();
}

const memberEmail = `schedules-member-${Date.now()}@dutyboard.test`;
const memberPassword = "schedules-member-password";
const signup = await fetch(`${base}/v1/auth/dutyboard-auth/signup`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: memberEmail, name: "Schedules Member", password: memberPassword }) });
assert.ok(signup.ok, `signup: ${signup.status}`);

async function signIn(page, who, pass) {
  await page.getByLabel("Email", { exact: true }).fill(who);
  await page.getByLabel("Password", { exact: true }).fill(pass);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
}

// Shaped like the owner's: a heredoc with long lines, and one token too long to wrap at all.
const longCheck = [
  `"$HOME/.local/share/alt/storage/github.com/altlimit/dutyboard/v2.66.0/dutyboard" with-secrets CF_API_TOKEN CF_ACCOUNT_ID -- python3 -I - <<'PY'`,
  "import json,os,re,sys,time,urllib.request as U,pathlib",
  "E=os.environ",
  "now=int(time.time()*1000)",
  "def q(lv):",
  `    f=[{"key":"$metadata.service","operation":"eq","type":"string","value":"altengine"},{"key":"$metadata.level","operation":"eq","type":"string","value":lv}]`,
  `    b={"queryId":"triage-"+lv,"timeframe":{"from":now-86400000,"to":now},"view":"calculations","limit":100,"parameters":{"calculations":[{"operator":"count"}],"groupBys":[{"type":"string","value":"$metadata.message"}],"filters":f}}`,
  `    r=U.Request("https://api.cloudflare.com/client/v4/accounts/%s/workers/observability/telemetry/query"%E["CF_ACCOUNT_ID"],data=json.dumps(b).encode(),headers={"Authorization":"Bearer "+E["CF_API_TOKEN"],"Content-Type":"application/json"})`,
  "    d=json.load(U.urlopen(r,timeout=60))",
  `    if not d.get("success"): sys.exit("log query failed: %s"%d.get("errors"))`,
  `    return [(a.get("count",a.get("value",0)),str((a.get("groups") or [{}])[0].get("value",""))) for c in d["result"].get("calculations") or [] for a in c.get("aggregates",[])]`,
  `st=pathlib.Path(os.environ.get("DUTYBOARD_STATE_DIR") or "/tmp")/"altengine-log-triage.json"`,
  "seen=json.loads(st.read_text()) if st.exists() else {}",
  "new=[]",
  `# ${"x".repeat(260)}`,
  `if new: print("Signatures to triage:\\n"+"\\n".join(new))`,
  "PY",
].join("\n");
assert.ok(longCheck.length > 1400 && longCheck.length <= 2000, `the check is ${longCheck.length} characters`);

const browser = await chromium.launch({ headless: true });
try {
  for (const [width, theme] of [[1280, "dark"], [390, "light"], [1280, "light"], [390, "dark"]]) {
    const tag = `${width}-${theme}`;
    const board = `recurring-${width}-${theme}-${Date.now()}`;
    await api("/projects/create", { project_id: board, name: "Kitchen" });
    const nightly = "Nightly production log triage — hosted worker";
    const weekly = "Weekly blog post — altengine.net";
    await api("/schedules/create", { project_id: board, title: nightly, brief: "Triage what the check printed.", cron: "30 5 * * *", tz: "UTC", expire_after_days: 30, check: longCheck });
    await api("/schedules/create", { project_id: board, title: weekly, brief: "Write this week's post.", cron: "0 10 * * 3", tz: "UTC", expire_after_days: 7 });
    const listed = (await api("/schedules/list", { project_id: board })).schedules;
    assert.equal(listed.find(s => s.title === nightly).check, longCheck, "the check is stored whole, line breaks and all");

    // What they have filed and found quiet takes machines and days; only those counts are made up.
    const counts = async route => {
      const res = await route.fetch();
      const json = await res.json();
      const day = 24 * 60 * 60 * 1000;
      for (const s of json.schedules || []) {
        if (s.title === nightly) Object.assign(s, { quiet_runs: 3, last_quiet_at: Date.now() - day });
        if (s.title === weekly) Object.assign(s, { runs: 6, last_fired_at: Date.now() - 6 * day });
      }
      await route.fulfill({ response: res, json });
    };

    const context = await browser.newContext({ viewport: { width, height: 900 }, reducedMotion: "reduce" });
    await context.addInitScript(theme => location.protocol.startsWith("http") && localStorage.setItem("dutyboard.theme", theme), theme);
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", err => errors.push(err.message));
    await page.route("**/schedules/list", counts);
    const noSideScroll = async (p, where) => assert.ok(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), `${tag} ${where}: the page scrolls sideways`);
    const shot = async (p, name) => shots && p.screenshot({ path: `${shots}/${name}-${tag}.png`, fullPage: true });

    await page.goto(`${site}/#/b/${board}/settings?tab=recurring`);
    await signIn(page, email, password);
    const panel = page.locator("#panel-recurring");
    const items = panel.locator(".schedules > li");
    await panel.locator("strong", { hasText: nightly }).waitFor();
    await panel.getByText("Filed 6 duties").waitFor();
    await shot(page, "recurring");
    await noSideScroll(page, "Recurring tab");

    // The list stands clear of the intro above it.
    const intro = await panel.getByText("Work that is never finished").boundingBox();
    const list = await panel.locator(".schedules").boundingBox();
    assert.ok(list.y - (intro.y + intro.height) >= 16, `${tag}: the first schedule sits right under the intro`);

    // Every fact of a schedule is a line of its own: nothing shares a line with what is before it.
    for (const li of await items.all()) {
      const lines = await li.evaluate(el => [...el.children].map(c => {
        const r = c.getBoundingClientRect();
        return { what: c.textContent.trim().slice(0, 40), top: r.top, bottom: r.bottom };
      }));
      for (let i = 1; i < lines.length; i++) {
        assert.ok(lines[i].top >= lines[i - 1].bottom, `${tag}: "${lines[i].what}" shares a line with "${lines[i - 1].what}"`);
      }
    }
    const weeklyItem = items.filter({ hasText: weekly });
    const nightlyItem = items.filter({ hasText: nightly });
    assert.match(await nightlyItem.locator("p").first().textContent(), /each removed 30 days after it is done\s*$/, `${tag}: the meta line ends at the meta`);
    assert.match(await weeklyItem.locator("p").nth(1).textContent(), /^\s*Filed 6 duties, last 6d ago\.\s*$/);

    // One row of actions each, never an empty one: what it filed beside the owner's links.
    for (const li of await items.all()) {
      assert.equal(await li.locator(".row").filter({ has: page.getByRole("button", { name: "Edit" }) }).count(), 1, `${tag}: one row of actions`);
      for (const row of await li.locator(".row").all()) {
        assert.ok(await row.evaluate(el => el.children.length > 0 && el.getBoundingClientRect().height > 0), `${tag}: an empty row`);
      }
    }
    const weeklyActions = weeklyItem.locator(".row").filter({ has: page.getByRole("button", { name: "Edit" }) });
    assert.deepEqual((await weeklyActions.getByRole("button").allTextContents()).map(t => t.replace(/\s+/g, " ").trim()), ["What it filed", "Edit", "Pause", "File one now", `Stop ${weekly}`]);
    assert.equal(await panel.getByRole("button", { name: `Stop ${nightly}`, exact: true }).count(), 1, `${tag}: Stop is named for its schedule`);

    // The check is folded; opened by keyboard it keeps its line breaks and scrolls inside its own box.
    const check = nightlyItem.locator("details");
    const pre = check.locator("pre");
    assert.equal(await pre.isVisible(), false, `${tag}: the check starts folded`);
    assert.match(await check.locator("summary").textContent(), /Checks first with a command; 3 runs found nothing to do, last 1d ago/);
    await check.locator("summary").focus();
    await page.keyboard.press("Enter");
    await pre.waitFor();
    assert.equal(await pre.textContent(), longCheck, `${tag}: the check is shown whole`);
    const box = await pre.evaluate(el => {
      const r = el.getBoundingClientRect();
      const card = el.closest(".panel").getBoundingClientRect();
      return { whiteSpace: getComputedStyle(el).whiteSpace, right: r.right, cardRight: card.right, client: el.clientHeight, scroll: el.scrollHeight, lineHeight: parseFloat(getComputedStyle(el).lineHeight) || 20 };
    });
    assert.equal(box.whiteSpace, "pre-wrap", `${tag}: the check keeps its line breaks`);
    assert.ok(box.right <= box.cardRight, `${tag}: the check runs past the card`);
    assert.ok(box.client < box.scroll, `${tag}: a long check scrolls inside its box rather than filling the page`);
    assert.ok(box.client <= 18 * 16, `${tag}: the check's box is ${box.client}px tall`);
    await noSideScroll(page, "check opened");
    await shot(page, "recurring-check-open");

    // What it filed opens under it and keeps the one row.
    await weeklyItem.getByRole("button", { name: "What it filed" }).click();
    await weeklyItem.getByText("It has not filed anything yet.").waitFor();
    assert.equal(await weeklyItem.locator(".row").count(), 2, `${tag}: the title row and one row of actions`);
    assert.equal((await weeklyActions.getByRole("button").first().textContent()).trim(), "Hide what it filed");
    await noSideScroll(page, "what it filed");
    await shot(page, "recurring-history");

    // A member sees the same lines with no owner links, and no row at all where nothing is left in it.
    await api("/board/members/add", { project_id: board, email: memberEmail });
    const memberContext = await browser.newContext({ viewport: { width, height: 900 }, reducedMotion: "reduce" });
    await memberContext.addInitScript(theme => location.protocol.startsWith("http") && localStorage.setItem("dutyboard.theme", theme), theme);
    const memberPage = await memberContext.newPage();
    memberPage.on("pageerror", err => errors.push(`member: ${err.message}`));
    await memberPage.route("**/schedules/list", counts);
    await memberPage.goto(`${site}/#/b/${board}/settings?tab=recurring`);
    await signIn(memberPage, memberEmail, memberPassword);
    const memberItems = memberPage.locator("#panel-recurring .schedules > li");
    await memberItems.filter({ hasText: weekly }).getByRole("button", { name: "What it filed" }).waitFor();
    assert.equal(await memberPage.locator("#panel-recurring").getByRole("button", { name: "Edit" }).count(), 0, `${tag}: a member has no owner links`);
    assert.equal(await memberItems.filter({ hasText: nightly }).locator(".row").count(), 1, `${tag}: only the title row where there is nothing to act on`);
    await noSideScroll(memberPage, "member");
    await shot(memberPage, "recurring-member");
    await memberContext.close();

    assert.deepEqual(errors, [], `${tag}: no page errors`);
    await context.close();
    await api("/projects/delete", { project_id: board, confirm: board });
    console.log(`  ✓ ${tag}`);
  }
} finally {
  await browser.close();
}
console.log("Recurring settings browser passed: each fact on its own line, a long check folded and kept whole in its own scrolling box, the list clear of the intro, one row of actions and no empty one for owner and member, at 1280 and 390 px in both themes.");
