#!/usr/bin/env node
// Emulator E2E: npm run setup, npm run demo, npm run dev; use an installed Playwright.
import assert from "node:assert/strict";
const { chromium } = await import(process.env.DUTYBOARD_PLAYWRIGHT_MODULE || "playwright");
const base = (process.env.ALTENGINE_URL || "http://127.0.0.1:9191").replace(/\/+$/, "");
assert.match(base, /^http:\/\/(localhost|127\.0\.0\.1):\d+$/, "emulator only");
const site = `http://localhost:${process.env.DUTYBOARD_PORT || 5173}`;
const email = process.env.DUTYBOARD_DEMO_EMAIL || "demo@dutyboard.test";
const password = process.env.DUTYBOARD_DEMO_PASSWORD || "dutyboard-demo-account";
async function post(url, body, token) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15_000),
  });
  assert.ok(res.ok, `${url}: ${res.status}`);
  return res.json();
}
const auth = await post(`${base}/v1/auth/dutyboard-auth/signin`, { identifier: email, password });
const api = (path, body) => post(`${base}/fn/dutyboard/board${path}`, body, auth.id_token);
const board = `duty-save-${Date.now()}`;
await api("/projects/create", { project_id: board, name: "Duty edit feedback" });

const legacyBrief = "The full finding stays in the brief with a [reference](https://example.test/).\r\n\r\n".repeat(150);
const getDuty = async duty_id => (await api("/duty/get", { duty_id })).duty;
async function legacyDuty(title) {
  const { duty_id } = await api("/duty/enqueue", { project_id: board, title, brief: "Seed" });
  // The current API cannot file an oversized brief. Reproduce a row from an older release.
  const documentsUrl = `${base}/v1/datastore/dutyboard/ns/_default/col/duties/documents`;
  const { documents: [{ data }] } = await post(`${documentsUrl}/get`, { keys: [duty_id] }, "dev");
  await post(documentsUrl, {
    documents: [{ key: duty_id, data: { ...data, kind: "retro", brief: legacyBrief } }],
  }, "dev");
  return duty_id;
}

const browser = await chromium.launch({ headless: true });
try {
  for (const [width, theme] of [[1280, "light"], [390, "dark"]]) {
    const context = await browser.newContext({ viewport: { width, height: 680 }, reducedMotion: "reduce" });
    const page = await context.newPage();
    page.setDefaultTimeout(10_000);
    await context.addInitScript(theme => location.protocol.startsWith("http") && localStorage.setItem("dutyboard.theme", theme), theme);
    const errors = [];
    page.on("pageerror", err => errors.push(err.message));
    const boardPath = `/b/${board}`;
    await page.goto(`${site}/#${boardPath}`);
    await page.getByLabel("Email", { exact: true }).fill(email);
    await page.getByLabel("Password", { exact: true }).fill(password);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await page.getByRole("button", { name: "Add duty", exact: true }).waitFor();
    const open = async path => {
      await page.goto("about:blank");
      await page.goto(`${site}/#${path}`);
    };
    const updateResponse = () => page.waitForResponse(r => r.url().endsWith("/duty/update"));
    const focused = control => control.evaluate(el => el === document.activeElement);
    const readsDuty = (req, id) => req.url().endsWith("/col/duties/documents/get") && req.postDataJSON().keys.includes(id);
    async function expectNoRead(id, message) {
      const request = await page.waitForRequest(req => readsDuty(req, id), { timeout: 1200 }).catch(err => {
        if (err.name !== "TimeoutError") throw err;
        return null;
      });
      assert.equal(request === null, true, message);
    }

    for (const embedded of [true, false]) {
      const label = `${embedded ? "Drawer" : "Standalone"} at ${width}px`;
      const id = await legacyDuty(label);
      await open(embedded ? `${boardPath}?duty=${id}` : `${boardPath}/d/${id}`);
      const scope = embedded ? page.getByRole("dialog", { name: "Duty", exact: true }) : page.getByRole("main");
      const edit = scope.getByRole("button", { name: "Edit", exact: true });
      const save = scope.getByRole("button", { name: "Save", exact: true });
      const brief = scope.getByLabel("Brief", { exact: true });
      const title = scope.getByLabel("Title", { exact: true });
      const feedback = scope.locator(".save-feedback--visible");
      const scroll = () => scope.evaluate((el, embedded) => embedded ? el.scrollTop : scrollY, embedded);

      async function scrollToSave() {
        await save.scrollIntoViewIfNeeded();
        assert.ok(await scroll() > 200, `${label}: editing above the fold is scrolled away`);
      }
      async function visibleFeedback(role, message) {
        const announcement = feedback.getByRole(role).filter({ hasText: message });
        await announcement.waitFor();
        const box = await feedback.boundingBox();
        assert.ok(box.x >= 0 && box.y >= 0 && box.x + box.width <= width && box.y + box.height <= 680, label);
        assert.equal(await announcement.getAttribute("aria-atomic"), "true");
        assert.ok(await announcement.evaluate(el => {
          const rect = el.getBoundingClientRect();
          return el.contains(document.elementFromPoint(rect.left + 4, rect.top + 4))
            && el.scrollWidth <= el.clientWidth && el.parentElement.scrollHeight <= el.parentElement.clientHeight;
        }), `${label}: feedback is readable and in front of the scroller`);
      }
      async function dismissTo(control) {
        const before = await scroll();
        const dismiss = feedback.getByRole("button", { name: "Dismiss notification" });
        if (control === edit) {
          await page.keyboard.press("Tab");
          assert.equal(await focused(dismiss), true, `${label}: Tab reaches feedback before links in the brief`);
        } else {
          await dismiss.focus();
        }
        await dismiss.press("Enter");
        await feedback.waitFor({ state: "hidden" });
        assert.equal(await focused(control), true, `${label}: dismissal restores focus in the duty`);
        assert.equal(await scroll(), before, `${label}: dismissal preserves scroll`);
      }

      await edit.click();
      const original = legacyBrief.replaceAll("\r\n", "\n");
      assert.equal(await brief.inputValue(), original);
      if (!embedded) {
        await brief.fill("A draft to discard");
        await brief.fill(original);
      }
      await scope.getByLabel("Priority", { exact: true }).selectOption("backlog");
      await scrollToSave();
      const refreshed = page.waitForResponse(res => readsDuty(res.request(), id));
      const updated = updateResponse();
      await save.press("Enter");
      const result = await updated;
      assert.equal(result.status(), 200, label);
      assert.equal(Object.hasOwn(result.request().postDataJSON(), "brief"), false, label);
      await (await refreshed).finished();
      await expectNoRead(id, `${label}: its own write announcement does not repeat the read`);
      await visibleFeedback("status", "Saved.");
      assert.ok(await scroll() > 200, `${label}: save preserves the reading position`);
      assert.equal(await focused(edit), true, `${label}: focus returns to Edit when the form closes`);
      await dismissTo(edit);
      const stored = await getDuty(id);
      assert.equal(stored.priority, "backlog");
      assert.equal(stored.brief, legacyBrief);

      await edit.click();
      const limit = "x".repeat(4000);
      await brief.fill(`${limit}x`);
      await scrollToSave();
      const before = await scroll();
      await save.press("Enter");
      await visibleFeedback("alert", "Shorten the brief to 4,000 characters or fewer before saving.");
      assert.equal(await brief.inputValue(), `${limit}x`, `${label}: draft text survives validation`);
      assert.equal(await scroll(), before, `${label}: validation preserves scroll`);
      assert.equal(await focused(save), true, `${label}: validation leaves the editor focused`);
      await dismissTo(save);

      // A rejected write keeps the editor and respects another control focused during the request.
      await brief.fill(limit);
      await scrollToSave();
      await page.route("**/duty/update", async route => {
        await title.evaluate(el => el.focus({ preventScroll: true }));
        await route.fulfill({ status: 409, json: { error: { message: "This duty changed. Save again to retry." } } });
      }, { times: 1 });
      await save.press("Enter");
      await visibleFeedback("alert", "This duty changed. Save again to retry.");
      assert.equal(await focused(title), true, `${label}: feedback does not steal focus`);
      await dismissTo(title);

      const edited = updateResponse();
      await save.press("Enter");
      const accepted = await edited;
      assert.equal(accepted.status(), 200, label);
      assert.equal(accepted.request().postDataJSON().brief, limit, label);
      await visibleFeedback("status", "Saved.");
      await dismissTo(edit);
      assert.equal((await getDuty(id)).brief, limit);
      console.log(`${label}: scrolled success and errors, keyboard dismissal, priority-only save, and the brief limit passed.`);
    }

    const id = await legacyDuty(`Close during save at ${width}px`);
    await open(`${boardPath}?duty=${id}`);
    const drawer = page.getByRole("dialog", { name: "Duty", exact: true });
    await drawer.getByRole("button", { name: "Edit", exact: true }).click();
    const revised = `Saved after close at ${width}px`;
    await drawer.getByLabel("Title", { exact: true }).fill(revised);
    const request = page.waitForRequest(r => r.url().endsWith("/duty/update"));
    const response = updateResponse();
    const gate = Promise.withResolvers();
    await page.route("**/duty/update", async route => {
      await gate.promise;
      await route.continue();
    }, { times: 1 });
    try {
      await drawer.getByRole("button", { name: "Save", exact: true }).click();
      await request;
      await drawer.getByRole("button", { name: "Close", exact: true }).click();
      await drawer.waitFor({ state: "hidden" });
    } finally {
      gate.resolve();
    }
    assert.equal((await response).status(), 200);
    await page.getByText(revised, { exact: true }).waitFor();
    assert.equal(await page.locator(".save-feedback--visible").count(), 0);
    console.log(`Drawer at ${width}px: a write finishing after close updates the board.`);

    const originalBrief = "Original brief.";
    const queued = async title => (await api("/duty/enqueue", { project_id: board, title, brief: originalBrief })).duty_id;
    const dutyPath = id => `${boardPath}/d/${id}`;
    const heading = title => page.getByRole("heading", { name: title, exact: true });
    const edit = page.getByRole("button", { name: "Edit", exact: true });
    const save = page.getByRole("button", { name: "Save", exact: true });
    const brief = page.getByLabel("Brief", { exact: true });
    const feedback = page.locator(".save-feedback--visible");
    const navigate = id => page.evaluate(path => { location.hash = path; }, dutyPath(id));

    // Hold one browser fetch after the server answers, so the initial read contains the old row.
    const holdInitialRead = (id, fail) => page.evaluate(({ id, fail }) => {
      const fetch = window.fetch;
      window.fetch = async (url, options) => {
        if (!url.endsWith("/col/duties/documents/get") || !JSON.parse(options.body).keys.includes(id)) {
          return fetch(url, options);
        }
        window.fetch = fetch;
        const response = await fetch(url, options);
        return new Promise(resolve => {
          window.releaseDutyRead = () => {
            delete window.releaseDutyRead;
            resolve(fail ? new Response("Late duty read failed.", { status: 500 }) : response);
          };
        });
      };
    }, { id, fail });
    const afterPaint = () => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const cases = [
      [200, "B"], [409, "B"], [200, "A reader"], [200, "A editor"],
      [200, "A loading"], [200, "A loading error"],
    ];
    for (const [status, destination] of cases) {
      const label = `Standalone at ${width}px, delayed ${status}, ${destination}`;
      const titleA = `${label}: A`;
      const titleB = `${label}: B`;
      const dutyA = await queued(titleA);
      const dutyB = await queued(titleB);
      await open(dutyPath(dutyB));
      await heading(titleB).waitFor();
      await navigate(dutyA);
      await heading(titleA).waitFor();
      await edit.click();
      const submitted = "Save this on the first visit to A.";
      const savedTitle = `${titleA} saved`;
      await page.getByLabel("Title", { exact: true }).fill(savedTitle);
      await brief.fill(submitted);
      const pending = page.waitForRequest(r => r.url().endsWith("/duty/update"));
      const settled = updateResponse();
      const release = Promise.withResolvers();
      await page.route("**/duty/update", async route => {
        await release.promise;
        if (status === 200) await route.continue();
        else await route.fulfill({ status, json: { error: { message: "A's old write was refused." } } });
      }, { times: 1 });

      const draft = "Keep this draft and the cursor in its brief.";
      const delayedRead = destination.startsWith("A loading");
      try {
        await save.click();
        assert.equal((await pending).postDataJSON().duty_id, dutyA);
        await page.goBack();
        await heading(titleB).waitFor();
        if (delayedRead) {
          await holdInitialRead(dutyA, destination === "A loading error");
          await navigate(dutyA);
          await page.waitForFunction(() => typeof window.releaseDutyRead === "function");
        } else if (destination !== "B") {
          await navigate(dutyA);
          await heading(titleA).waitFor();
          await page.getByText(originalBrief, { exact: true }).waitFor();
        }
        if (delayedRead) {
          await page.getByText("Loading…", { exact: true }).waitFor();
        } else if (destination === "A reader") {
          await edit.focus();
        } else {
          await edit.click();
          await brief.fill(draft);
        }
      } finally {
        release.resolve();
      }
      const result = await settled;
      assert.equal(result.status(), status, label);
      await result.finished();
      if (destination === "B" && status === 200) {
        await expectNoRead(dutyB, `${label}: a write to A does not refresh B`);
      }
      if (destination !== "B") await heading(savedTitle).waitFor();
      if (delayedRead) {
        await page.evaluate(() => window.releaseDutyRead());
        await afterPaint();
        assert.equal(await page.getByText(submitted, { exact: true }).count(), 1, `${label}: the late read cannot restore the stale brief`);
        assert.equal(await page.getByRole("alert").filter({ hasText: /500/ }).count(), 0, `${label}: the late read cannot show an error`);
        console.log(`${label}: the delayed initial read leaves the refreshed brief in place.`);
        continue;
      }
      if (destination === "A reader") {
        await page.getByText(submitted, { exact: true }).waitFor();
        assert.equal(await page.getByText(originalBrief, { exact: true }).count(), 0, label);
        assert.equal(await focused(edit), true, `${label}: the read refresh keeps focus`);
        assert.equal(await feedback.count(), 0, `${label}: the old response cannot show feedback`);
        assert.equal((await getDuty(dutyA)).brief, submitted);
        console.log(`${label}: the reopened read view shows the saved brief.`);
        continue;
      }
      // Flush the response's UI updates before checking for unwanted feedback or focus changes.
      await afterPaint();
      assert.equal(await brief.count(), 1, `${label}: the draft stays open`);
      assert.equal(await brief.inputValue(), draft, label);
      assert.equal(await feedback.count(), 0, `${label}: the old response cannot show feedback`);
      assert.equal(await focused(brief), true, `${label}: the old response cannot move focus`);
      assert.equal(await save.isEnabled(), true, `${label}: the new editor is ready to save`);
      assert.equal((await getDuty(dutyA)).brief, status === 200 ? submitted : originalBrief);
      assert.equal((await getDuty(dutyB)).brief, originalBrief);
      console.log(`${label}: the active editor keeps its draft, feedback and focus.`);
    }
    assert.deepEqual(errors, []);
    await context.close();
  }
} finally {
  await browser.close();
}
