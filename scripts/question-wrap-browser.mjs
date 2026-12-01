#!/usr/bin/env node
// Optional browser E2E: run npm run setup, npm run demo and npm run dev on the emulator.
// DUTYBOARD_PLAYWRIGHT_MODULE can point at an already installed Playwright index.mjs.
//
// A question with long lines, unbroken URLs, inline code, a code block and long suggested answers
// wraps inside its card on every view that shows it, so the page never scrolls sideways.
import assert from "node:assert/strict";
const { chromium } = await import(process.env.DUTYBOARD_PLAYWRIGHT_MODULE || "playwright");
const base = process.env.ALTENGINE_URL || "http://127.0.0.1:9191";
assert.match(base, /^http:\/\/(localhost|127\.0\.0\.1):/, "browser test is emulator-only");
const site = `http://127.0.0.1:${process.env.DUTYBOARD_PORT || 5173}`;
const email = process.env.DUTYBOARD_DEMO_EMAIL || "demo@dutyboard.test";
const password = process.env.DUTYBOARD_DEMO_PASSWORD || "dutyboard-demo-account";
const auth = await fetch(`${base}/v1/auth/dutyboard-auth/signin`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ identifier: email, password }) }).then(r => r.json());
assert.ok(auth.id_token, "seed demo account first");
async function api(path, body, token = auth.id_token) {
  const res = await fetch(`${base}/fn/dutyboard/board${path}`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: JSON.stringify(body) });
  assert.ok(res.ok, `${path}: ${res.status}`);
  return res.json();
}

const board = `question-wrap-${Date.now()}`;
await api("/projects/create", { project_id: board, name: "Long questions" });
const agent = (await api("/tokens/mint", { project_id: board, name: "question wrap agent", default_agent_id: "wrap-agent" })).token;
const url = `https://dutyboard-console-fn.altengine.app/board/duty/enqueue/${"segment".repeat(20)}`;
const question = [
  `Two things block the test. What is the full DutyBoard enqueue address, and which Google Maps business should the sample client use? ${"averyveryverylongunbrokenidentifier".repeat(4)}`,
  "",
  `- **Address is set to** \`dutyboard-console\`. The plugin only accepts \`${url}\` (\`lib/service/config.js:9\`).`,
  `- Did you mean ${url}?`,
  "",
  "```",
  `curl -X POST ${url} -H 'content-type: application/json' -d '{"title":"${"x".repeat(120)}"}'`,
  "```",
].join("\n");
const options = [`Address is https://dutyboard-console-fn.altengine.app/board/duty/enqueue/${"segment".repeat(8)} — you set it; use the Maps link I add in my answer`, "Hold the test"];

const duty = (await api("/duty/enqueue", { project_id: board, title: "Long question card", brief: "x" })).duty_id;
await api("/duty/claim", { duty_id: duty, agent_id: "wrap-agent" }, agent);
await api("/duty/checkpoint", { duty_id: duty, agent_id: "wrap-agent", kind: "question", message: question, suggested_options: options, set_status: "needs_decision" }, agent);

// Every view that shows the question, and the card it shows it in.
const views = [
  { name: "duty page", path: `/b/${board}/d/${duty}`, cards: ".entry--question, form.panel" },
  { name: "drawer", path: `/b/${board}?duty=${duty}`, cards: "dialog .entry--question, dialog form.panel" },
  { name: "office", path: `/b/${board}/office`, cards: ".ask" },
  { name: "all offices", path: "/office", cards: ".ask" },
  // The dashboard shows a clipped preview of the question rather than the card.
  { name: "dashboard", path: "/", cards: ".duty__ask", text: "Two things block the test" },
];

/** What sticks out of `cards`, or makes the page scroll sideways. Code blocks may scroll in their own box. */
function overflow(selector) {
  const problems = [];
  const root = document.scrollingElement;
  if (root.scrollWidth > root.clientWidth) problems.push(`page scrolls sideways: ${root.scrollWidth} > ${root.clientWidth}`);
  const cards = [...document.querySelectorAll(selector)].filter(card => card.textContent.includes("Two things block the test") || card.textContent.includes("Hold the test"));
  if (!cards.length) problems.push(`no card matches ${selector}`);
  for (const card of cards) {
    const edge = card.getBoundingClientRect().right + 0.5;
    if (card.scrollWidth > card.clientWidth) problems.push(`${card.className} scrolls: ${card.scrollWidth} > ${card.clientWidth}`);
    for (const el of card.querySelectorAll("*")) {
      if (el.closest("pre") && el.tagName !== "PRE") continue;
      const right = el.getBoundingClientRect().right;
      if (right > edge) problems.push(`<${el.tagName.toLowerCase()} class="${el.className}"> ends at ${Math.round(right)}, past the card at ${Math.round(edge)}`);
    }
  }
  return problems;
}

const browser = await chromium.launch({ headless: true });
try {
  for (const width of [1280, 390]) {
    const context = await browser.newContext({ viewport: { width, height: 900 }, reducedMotion: "reduce" });
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", err => errors.push(err.message));
    await page.goto(`${site}/#/b/${board}`);
    await page.getByLabel("Email", { exact: true }).fill(email);
    await page.getByLabel("Password", { exact: true }).fill(password);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await page.getByRole("button", { name: "Add duty", exact: true }).waitFor();

    for (const view of views) {
      // A fresh load: a hash change alone would keep the page that is already open.
      await page.goto("about:blank");
      await page.goto(`${site}/#${view.path}`);
      await page.getByText(view.text || "Hold the test").first().waitFor().catch(async err => {
        await page.screenshot({ path: `/tmp/question-wrap-${width}.png`, fullPage: true });
        throw new Error(`${view.name} at ${width}px never showed the question (screenshot: /tmp/question-wrap-${width}.png): ${err.message}`);
      });
      await page.waitForLoadState("networkidle");
      const problems = await page.evaluate(overflow, view.cards);
      if (problems.length) await page.screenshot({ path: `/tmp/question-wrap-${width}.png`, fullPage: true });
      assert.deepEqual(problems, [], `${view.name} at ${width}px (screenshot: /tmp/question-wrap-${width}.png)`);
      const pre = page.locator(`${view.cards.split(",")[0]} pre`).first();
      if (await pre.count()) {
        assert.ok(await pre.evaluate(el => el.scrollWidth > el.clientWidth && getComputedStyle(el).overflowX === "auto"), `${view.name}: the code block scrolls in its own box`);
      }
    }
    assert.deepEqual(errors, [], "no page errors");
    await context.close();
  }
} finally {
  await browser.close();
}
console.log("question wrap browser checks passed");
