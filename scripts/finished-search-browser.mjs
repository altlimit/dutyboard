#!/usr/bin/env node
// Emulator browser E2E. Run npm run setup, npm run demo and npm run dev first.
// Use real search, reindex and duty writes. Intercept requests to exercise failure and cancellation.
import assert from "node:assert/strict";

const { chromium } = await import(process.env.DUTYBOARD_PLAYWRIGHT_MODULE || "playwright");
const base = process.env.ALTENGINE_URL || "http://127.0.0.1:9191";
assert.match(base, /^http:\/\/(localhost|127\.0\.0\.1):/, "browser test is emulator-only");
const site = `http://localhost:${process.env.DUTYBOARD_PORT || 5173}`;
const email = process.env.DUTYBOARD_DEMO_EMAIL || "demo@dutyboard.test";
const password = process.env.DUTYBOARD_DEMO_PASSWORD || "dutyboard-demo-account";
const auth = await fetch(`${base}/v1/auth/dutyboard-auth/signin`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ identifier: email, password }),
  signal: AbortSignal.timeout(10_000),
}).then((r) => r.json());
assert.ok(auth.id_token, "seed the demo account first");

function request(path, body, token = auth.id_token) {
  return fetch(`${base}/fn/dutyboard/board${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(10_000),
  });
}
async function api(path, body, token) {
  const res = await request(path, body, token);
  assert.ok(res.ok, `${path}: ${res.status} ${res.ok ? "" : await res.text()}`);
  return res.json();
}

async function tabTo(page, locator) {
  await locator.waitFor();
  for (let n = 0; n < 30; n++) {
    if (await locator.evaluate((el) => el === document.activeElement)) return;
    await page.keyboard.press("Tab");
  }
  assert.fail(`Could not reach ${locator} with Tab`);
}
async function enter(page, locator) {
  await tabTo(page, locator);
  await page.keyboard.press("Enter");
}
async function assertFocused(locator) {
  assert.ok(await locator.evaluate((el) => el === document.activeElement), `Focus should return to ${locator}`);
}

async function checkReindexRetry(page, panel, indexButton) {
  const progress = panel.getByRole("button", { name: "Indexing…", exact: true });
  const completion = panel.getByText(/nothing on this board matches/);
  async function checkPending() {
    await progress.waitFor();
    assert.equal(await progress.isEnabled(), false);
    assert.equal(await completion.count(), 0, "the pending rebuild has no completion message");
  }
  async function checkRetry(message) {
    await panel.getByRole("alert").filter({ hasText: message }).waitFor();
    assert.equal(await progress.count(), 0);
    assert.equal(await completion.count(), 0, "the failed rebuild has no completion message");
    assert.equal(await indexButton.isEnabled(), true);
  }
  const failSecondPage = Promise.withResolvers();
  await page.route("**/board/reindex", async (route) => {
    if (route.request().postDataJSON().cursor === undefined) {
      return route.fulfill({ json: { indexed: 100, more: true, cursor: "second-page" } });
    }
    await failSecondPage.promise;
    return route.fulfill({ status: 503, json: { error: { message: "Second reindex page failed" } } });
  }, { times: 2 });
  try {
    const secondPage = page.waitForRequest((req) => (
      req.url().endsWith("/board/reindex") && req.postDataJSON().cursor === "second-page"
    ));
    await enter(page, indexButton);
    await secondPage;
    await checkPending();
  } finally {
    failSecondPage.resolve();
  }
  await checkRetry("Second reindex page failed");

  const failSearch = Promise.withResolvers();
  await page.route("**/duty/search", async (route) => {
    await failSearch.promise;
    return route.fulfill({ status: 503, json: { error: { message: "Search after indexing failed" } } });
  }, { times: 1 });
  try {
    const followUp = page.waitForRequest((req) => req.url().endsWith("/duty/search"));
    await enter(page, indexButton);
    await followUp;
    await checkPending();
  } finally {
    failSearch.resolve();
  }
  await checkRetry("Search after indexing failed");

  await enter(page, indexButton);
  await completion.waitFor();
  assert.match(await completion.innerText(), /^Indexed 1 finished duty\./);
  assert.equal(await panel.getByRole("alert").count(), 0);
  assert.equal(await progress.count(), 0);
}

async function checkRepeatSearch(page, searchBox, duty, title) {
  const query = "repeatsearch";
  const heading = (count) => page.getByRole("heading", {
    name: `${count} finished ${count === 1 ? "duty" : "duties"} matching ${query}`,
    exact: true,
  });
  const hit = page.locator(".hits").getByRole("link", { name: new RegExp(title) });
  const search = page.getByRole("button", { name: "Search", exact: true });
  const pending = page.getByRole("button", { name: "…", exact: true });
  await searchBox.fill(query);
  await searchBox.press("Enter");
  await heading(1).waitFor();

  const captured = Promise.withResolvers();
  const release = Promise.withResolvers();
  await page.route("**/duty/search", async (route) => {
    const response = route.fetch({ timeout: 8000 });
    captured.resolve(response.then((res) => res.json()));
    await release.promise;
    await route.fulfill({ response: await response });
  }, { times: 1 });
  try {
    const requested = page.waitForRequest((req) => req.url().endsWith("/duty/search"));
    await search.click();
    await requested;
    const snapshot = await captured.promise;
    assert.deepEqual(snapshot.hits.map((result) => result.title), [title]);
    await enter(page, hit);
    await duty.getByRole("button", { name: "Edit", exact: true }).click();
    await duty.getByLabel("Status", { exact: true }).selectOption("queued");
    await duty.getByRole("button", { name: "Save", exact: true }).click();
    await duty.getByText("Queued", { exact: true }).waitFor();
    await page.goBack();
    await duty.waitFor({ state: "detached" });
    await heading(0).waitFor();
    assert.equal(await pending.isEnabled(), false);
    await assertFocused(searchBox);
    await page.keyboard.type("x");
    assert.equal(await searchBox.inputValue(), query, "the pending search field remains read-only");
  } finally {
    release.resolve();
  }
  await search.waitFor();
  assert.equal(await hit.count(), 0, "a response captured before the reopen must preserve the removal");
  await heading(0).waitFor();
  await assertFocused(searchBox);

  const freshResponse = page.waitForResponse((res) => res.url().endsWith("/duty/search"));
  await searchBox.press("Enter");
  assert.deepEqual((await (await freshResponse).json()).hits, []);
  await search.waitFor();
  await heading(0).waitFor();
}

const browser = await chromium.launch();
try {
  for (const [width, theme] of [[1280, "light"], [390, "dark"]]) {
    const board = `finished-search-${Date.now()}-${width}`;
    const boardPath = `/b/${board}`;
    const officePath = `${boardPath}/office`;
    await api("/projects/create", { project_id: board, name: "Finished search browser check" });
    const { search } = await api("/board/open", { project_id: board });
    const context = await browser.newContext({ viewport: { width, height: 900 }, colorScheme: theme, reducedMotion: "reduce" });
    try {
      const page = await context.newPage();
      page.setDefaultTimeout(8000);
      const errors = [];
      page.on("pageerror", (error) => errors.push(error.message));
      page.on("dialog", (dialog) => dialog.accept());
      const go = (path) => page.goto(`${site}/#${path}`);
      const searchBox = page.getByRole("searchbox", { name: "Search finished duties" });
      const results = page.getByRole("dialog", { name: "Finished work" });
      const duty = page.getByRole("dialog", { name: "Duty", exact: true });
      const indexName = "Index this board's finished duties";
      const run = async (query) => {
        await tabTo(page, searchBox);
        await page.keyboard.type(query);
        await page.keyboard.press("Enter");
      };
      const enqueue = async (title) => (
        await api("/duty/enqueue", { project_id: board, title, brief: "Finished search fixture" })
      ).duty_id;
      const finish = async (title) => {
        const dutyId = await enqueue(title);
        await api("/duty/update", { duty_id: dutyId, status: "done" });
      };

      await go(officePath);
      await page.getByLabel("Email", { exact: true }).fill(email);
      await page.getByLabel("Password", { exact: true }).fill(password);
      await page.getByRole("button", { name: "Sign in", exact: true }).click();
      await page.getByRole("button", { name: "Add a duty", exact: true }).waitFor();

      if (!search) {
        assert.equal(await searchBox.count(), 0, "Office hides search without a search binding");
        await go(boardPath);
        await page.getByRole("heading", { name: "Finished search browser check", exact: true }).waitFor();
        assert.equal(await searchBox.count(), 0, "Duties hides search without a search binding");
        const unavailable = await request("/duty/search", { project_id: board, query: "historical" });
        assert.equal(unavailable.status, 400);
        assert.match(await unavailable.text(), /search is not configured/);
        console.log(`✓ search-unconfigured path at ${width}px in ${theme} mode`);
        continue;
      }

      await page.route("**/duty/search", (route) => route.fulfill({
        status: 503, json: { error: { message: "Search temporarily unavailable" } },
      }), { times: 1 });
      await run("unavailable");
      await results.getByRole("alert").filter({ hasText: "Search temporarily unavailable" }).waitFor();
      await page.keyboard.press("Escape");
      await results.waitFor({ state: "detached" });
      await assertFocused(searchBox);

      const release = Promise.withResolvers();
      await page.route("**/duty/search", async (route) => {
        await release.promise;
        await route.fallback();
      }, { times: 1 });
      try {
        const failed = page.waitForEvent("requestfailed", { predicate: (req) => req.url().endsWith("/duty/search") });
        await run("interrupted");
        await results.getByRole("status").filter({ hasText: "Searching…" }).waitFor();
        await page.keyboard.press("Escape");
        await results.waitFor({ state: "detached" });
        assert.match((await failed).failure().errorText, /ERR_ABORTED/);
        await assertFocused(searchBox);
      } finally {
        release.resolve();
      }

      assert.equal(await page.locator("html").evaluate((el) => getComputedStyle(el).colorScheme), theme);

      if (width === 1280) {
        await finish("Completed unrelated work");
        await run("missinghistoryterm");
        await checkReindexRetry(page, results, results.getByRole("button", { name: indexName, exact: true }));
        await page.keyboard.press("Escape");
        await results.waitFor({ state: "detached" });
      }

      for (const view of ["office", "duties"]) {
        const office = view === "office";
        const path = office ? officePath : boardPath;
        const title = "Historical fixture";
        await finish(title);
        if (office && width === 1280) {
          // Make the fixture older than the first reindex page.
          for (let first = 0; first < 100; first += 10) {
            await Promise.all(Array.from({ length: 10 }, (_, offset) => finish(`Archived duty ${first + offset}`)));
          }
        }
        await go(path);
        await page.getByRole("button", { name: office ? "Add a duty" : "Add duty", exact: true }).waitFor();
        const scope = office ? results : page;
        await run("historical");
        await scope.getByRole("heading", { name: "0 finished duties matching historical" }).waitFor();
        await scope.getByText(/Only finished duties are searchable/).waitFor();
        const reindexed = page.waitForResponse((res) => res.url().endsWith("/board/reindex"));
        await enter(page, scope.getByRole("button", { name: indexName, exact: true }));
        assert.equal((await reindexed).status(), 200);
        const resultHeading = scope.getByRole("heading", { name: "1 finished duty matching historical" });
        await resultHeading.waitFor();
        assert.equal(new URL(page.url()).hash, `#${path}`, "search stays out of the address");
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width);
        if (office) assert.equal(await results.evaluate((el) => el.scrollWidth), await results.evaluate((el) => el.clientWidth));
        else assert.equal(await page.locator(".column").count(), 0, "results replace the Duties columns");

        const link = scope.locator(".hits").getByRole("link", { name: new RegExp(title) });
        await enter(page, link);
        await duty.getByRole("heading", { name: title, exact: true }).waitFor();
        assert.equal(await page.locator("dialog[open]").count(), office ? 2 : 1);
        await page.keyboard.press("Escape");
        await duty.waitFor({ state: "detached" });
        await assertFocused(link);

        await enter(page, link);
        await duty.getByRole("button", { name: "Edit", exact: true }).click();
        const revised = "Revised finished title";
        await duty.getByLabel("Title", { exact: true }).fill(revised);
        await duty.getByLabel("Status", { exact: true }).selectOption("failed");
        await duty.getByRole("button", { name: "Save", exact: true }).click();
        await duty.getByRole("heading", { name: revised, exact: true }).waitFor();
        await page.keyboard.press("Escape");
        await duty.waitFor({ state: "detached" });
        assert.equal(await link.count(), 0);
        const revisedLink = scope.locator(".hits").getByRole("link", { name: /Revised finished title/ });
        await revisedLink.getByText("failed", { exact: true }).waitFor();

        await enter(page, revisedLink);
        await duty.getByRole("button", { name: "Edit", exact: true }).click();
        await duty.getByRole("button", { name: "Delete", exact: true }).click();
        await duty.waitFor({ state: "detached" });
        await scope.getByRole("heading", { name: "0 finished duties matching historical" }).waitFor();
        await scope.getByText(/nothing on this board matches/).waitFor();
        assert.equal(await revisedLink.count(), 0);
        if (office) await assertFocused(results.getByRole("button", { name: "Close", exact: true }));

        await enter(page, scope.getByRole("button", { name: office ? "Back to the office" : "Back to the board", exact: true }));
        if (office) {
          await results.waitFor({ state: "detached" });
          await assertFocused(searchBox);
        } else {
          await page.locator(".column").first().waitFor();
        }
        assert.equal(await searchBox.inputValue(), "");
        assert.equal(new URL(page.url()).hash, `#${path}`);

        const query = office ? "officereopen" : "dutiesreopen";
        const cancelledTitle = `${query} cancelled duty`;
        const editedTitle = `${query} edited duty`;
        const deskLink = page.getByRole("link", { name: /open desk$/ });
        const desk = page.getByRole("dialog", { name: "Agent", exact: true });
        const queued = office ? desk : page.getByRole("region", { name: "Queued", exact: true });

        if (office) {
          await page.getByRole("button", { name: "Add a duty", exact: true }).click();
          const add = page.getByRole("dialog", { name: "New duty" });
          await add.getByLabel("Title", { exact: true }).fill(cancelledTitle);
          await add.getByLabel("Brief", { exact: true }).fill("Cancel and send back this duty.");
          await add.getByRole("button", { name: "Add to the queue", exact: true }).click();
          await add.waitFor({ state: "detached" });
          await deskLink.click();
        } else {
          await enqueue(cancelledTitle);
          await page.getByRole("button", { name: "Refresh", exact: true }).click();
        }
        await queued.getByRole("link", { name: new RegExp(cancelledTitle) }).click();
        await duty.getByRole("button", { name: "Cancel duty", exact: true }).click();
        await duty.getByRole("heading", { name: "Did not work?", exact: true }).waitFor();
        await page.keyboard.press("Escape");
        await duty.waitFor({ state: "detached" });
        if (office) {
          await page.keyboard.press("Escape");
          await desk.waitFor({ state: "detached" });
        }

        await finish(editedTitle);
        await api("/board/reindex", { project_id: board });
        await searchBox.click();
        await run(query);
        await scope.getByRole("heading", { name: `2 finished duties matching ${query}`, exact: true }).waitFor();
        const cancelledHit = scope.locator(".hits").getByRole("link", { name: new RegExp(cancelledTitle) });
        const editedHit = scope.locator(".hits").getByRole("link", { name: new RegExp(editedTitle) });
        const backToPage = scope.getByRole("button", { name: office ? "Back to the office" : "Back to the board", exact: true });
        const drawerFallback = office ? results.getByRole("button", { name: "Close", exact: true }) : searchBox;
        await cancelledHit.getByText(/Cancelled by/).waitFor();
        await enter(page, cancelledHit);
        await duty.getByLabel("What is wrong").fill("Try the work again.");
        await duty.getByRole("button", { name: "Send back to the queue", exact: true }).click();
        await duty.getByText(/Previously reported as failed/).waitFor();
        await page.keyboard.press("Escape");
        await duty.waitFor({ state: "detached" });
        await scope.getByRole("heading", { name: `1 finished duty matching ${query}`, exact: true }).waitFor();
        assert.equal(await cancelledHit.count(), 0);
        await editedHit.getByText("done", { exact: true }).waitFor();
        await assertFocused(drawerFallback);

        await enter(page, editedHit);
        await duty.getByRole("button", { name: "Edit", exact: true }).click();
        await duty.getByLabel("Status", { exact: true }).selectOption("queued");
        const save = duty.getByRole("button", { name: "Save", exact: true });
        if (width === 390) {
          // Return to the still-present hit before the real write completes.
          const saveRequest = page.waitForRequest((req) => req.url().endsWith("/duty/update"));
          const allowSave = Promise.withResolvers();
          await page.route("**/duty/update", async (route) => {
            await allowSave.promise;
            await route.continue();
          }, { times: 1 });
          try {
            await save.click();
            await saveRequest;
            await page.keyboard.press("Escape");
            await duty.waitFor({ state: "detached" });
            await assertFocused(editedHit);
          } finally {
            allowSave.resolve();
          }
        } else {
          await save.click();
          await duty.getByText("Queued", { exact: true }).waitFor();
          await page.keyboard.press("Escape");
          await duty.waitFor({ state: "detached" });
        }
        const noHits = scope.getByRole("heading", { name: `0 finished duties matching ${query}`, exact: true });
        await noHits.waitFor();
        assert.equal(await editedHit.count(), 0);
        await assertFocused(width === 390 ? backToPage : drawerFallback);

        if (office) {
          await page.keyboard.press("Escape");
          await results.waitFor({ state: "detached" });
          await assertFocused(searchBox);
          await deskLink.click();
        } else {
          await enter(page, backToPage);
        }
        await queued.getByRole("link", { name: new RegExp(cancelledTitle) }).waitFor();
        await queued.getByRole("link", { name: new RegExp(editedTitle) }).waitFor();
        if (office) {
          await page.keyboard.press("Escape");
          await desk.waitFor({ state: "detached" });
        }
        await searchBox.click();
        await run(query);
        await noHits.waitFor();
        if (office) {
          await page.keyboard.press("Escape");
          await results.waitFor({ state: "detached" });
        } else {
          const repeatedTitle = "repeatsearch finished work";
          await finish(repeatedTitle);
          await api("/board/reindex", { project_id: board });
          await checkRepeatSearch(page, searchBox, duty, repeatedTitle);
        }
      }

      if (width === 390) {
        await go(officePath);
        const query = "a".repeat(500);
        await run(query);
        await results.getByRole("heading", { name: `0 finished duties matching ${query}` }).waitFor();
        assert.equal(await results.evaluate((el) => el.scrollWidth), await results.evaluate((el) => el.clientWidth));
        await page.keyboard.press("Escape");
        await results.waitFor({ state: "detached" });

        const longTitle = "uniquewidthterm " + "mobilewidth".repeat(16);
        const agentId = "release-engineering/europe-west-production-nightly-deploy-agent";
        const dutyId = await enqueue(longTitle);
        const { token } = await api("/tokens/mint", { project_id: board, name: "Search layout fixture", default_agent_id: agentId });
        await api("/duty/claim", { duty_id: dutyId }, token);
        await api("/duty/complete", { duty_id: dutyId, outcome_summary: "Published the checklist." }, token);
        await api("/board/reindex", { project_id: board });

        await run("uniquewidthterm");
        const hit = results.locator(".hits").getByRole("link", { name: new RegExp(longTitle) });
        await hit.getByText(longTitle, { exact: true }).waitFor();
        await hit.getByText(agentId, { exact: true }).waitFor();
        const panelSize = await results.evaluate((el) => ({ scroll: el.scrollWidth, client: el.clientWidth }));
        assert.equal(panelSize.scroll, panelSize.client, "the long title and agent ID fit within the Office panel");
        await page.keyboard.press("Escape");
        await results.waitFor({ state: "detached" });
      }

      await go("/office");
      await page.getByRole("heading", { name: "Office", exact: true }).waitFor();
      assert.equal(await searchBox.count(), 0, "the all-boards Office has no finished search");

      // Check the advertised capability guard even on an emulator that has real search.
      await page.route("**/board/open", async (route) => {
        const response = await route.fetch();
        await route.fulfill({ response, json: { ...await response.json(), search: false } });
      }, { times: 1 });
      await go(officePath);
      await page.getByRole("button", { name: "Add a duty", exact: true }).waitFor();
      assert.equal(await searchBox.count(), 0, "Office honors /board/open search: false");

      assert.deepEqual(errors, []);
      console.log(`✓ finished search at ${width}px in ${theme} mode (real emulator search and reindex)`);
    } finally {
      await context.close();
    }
  }
} finally {
  await browser.close();
}
