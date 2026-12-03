#!/usr/bin/env node
// Emulator E2E: npm run setup, npm run demo, npm run dev; use an installed Playwright.
import assert from "node:assert/strict";

const { chromium } = await import(process.env.DUTYBOARD_PLAYWRIGHT_MODULE || "playwright");
const base = new URL(process.env.ALTENGINE_URL || "http://127.0.0.1:9191");
assert.ok(base.protocol === "http:" && ["localhost", "127.0.0.1"].includes(base.hostname), "emulator only");
const site = `http://localhost:${process.env.DUTYBOARD_PORT || 5173}`;
const email = process.env.DUTYBOARD_DEMO_EMAIL || "demo@dutyboard.test";
const password = process.env.DUTYBOARD_DEMO_PASSWORD || "dutyboard-demo-account";

async function post(path, body, token) {
  const res = await fetch(new URL(path, base), {
    method: "POST",
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(10_000),
  });
  assert.ok(res.ok, `${path} returned ${res.status}`);
  return res.json();
}

const auth = await post("/v1/auth/dutyboard-auth/signin", { identifier: email, password });
assert.ok(auth.id_token, "seed demo first");
const api = (path, body, token = auth.id_token) => post(`/fn/dutyboard/board${path}`, body, token);
const board = `fullscreen-${Date.now()}`;
const second = `${board}-2`;
for (let n = 1; n <= 6; n++) {
  const project_id = n === 1 ? board : `${board}-${n}`;
  await api("/projects/create", { project_id, name: `Fullscreen room ${n}` });
  await api("/duty/enqueue", { project_id, title: `Keep room ${n} on the floor`, brief: "Fullscreen browser fixture" });
}
const { token } = await api("/tokens/mint", { project_id: board, name: "Fullscreen fixture", default_agent_id: "fullscreen-fixture" });

async function ask(title) {
  const { duty_id } = await api("/duty/enqueue", { project_id: board, title, brief: "Fullscreen browser fixture" });
  await api("/duty/claim", { duty_id, agent_id: "fullscreen-fixture" }, token);
  await api("/duty/checkpoint", {
    duty_id, agent_id: "fullscreen-fixture", kind: "question", set_status: "needs_decision",
    message: "Which option should we use?", suggested_options: ["Use the first option", "Use the second option"],
  }, token);
}

async function focused(page, control) {
  const element = await control.elementHandle();
  await page.waitForFunction((el) => document.activeElement === el, element);
  await element.dispose();
}

async function signIn(page, path) {
  await page.goto(`${site}/#${path}`);
  await page.getByLabel("Email", { exact: true }).fill(email);
  await page.getByLabel("Password", { exact: true }).fill(password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
}

async function fitted(page, expectedRooms) {
  await page.waitForFunction((count) => {
    const building = document.querySelector(".building");
    const rooms = [...building.querySelectorAll(".room")];
    const box = building.getBoundingClientRect();
    const area = building.closest(".office-display__viewport").getBoundingClientRect();
    const inside = (outer, inner) => inner.left >= outer.left - 1 && inner.top >= outer.top - 1
      && inner.right <= outer.right + 1 && inner.bottom <= outer.bottom + 1;
    return rooms.length >= count && box.width > 0 && box.height > 0 && area.bottom <= innerHeight
      && inside(area, box) && rooms.every((room) => inside(box, room.getBoundingClientRect()))
      && Math.min(Math.abs(area.width - box.width), Math.abs(area.height - box.height)) < 1
      && Math.abs(box.width / building.offsetWidth - box.height / building.offsetHeight) < 0.01;
  }, expectedRooms);
}

async function check(page, { path, mode, width, height, all }) {
  const title = `Fullscreen question ${mode} ${all ? "all" : "single"}`;
  await ask(title);
  await page.goto(`${site}/#${path}`);
  const entry = page.getByRole("button", { name: "Full screen", exact: true });
  const exit = page.getByRole("button", { name: "Exit full screen", exact: true });
  const building = page.locator(".building");
  const waiting = page.getByRole("region", { name: /^Waiting on you/ });
  const question = waiting.getByRole("link", { name: title, exact: true });
  const drawer = page.getByRole("dialog", { name: "Duty", exact: true });
  const expectedRooms = all ? 7 : 2;

  await question.waitFor();
  if (!all && width > 1000) assert.ok((await waiting.boundingBox()).x > (await building.boundingBox()).x);
  await entry.press("Enter");
  await focused(page, exit);
  if (mode === "native") await page.waitForFunction(() => document.fullscreenElement?.matches(".office-display--active"));
  else assert.equal(await page.evaluate(() => document.fullscreenElement), null);
  await fitted(page, expectedRooms);
  await page.locator(".topbar").waitFor({ state: "hidden" });
  await page.locator(".office-display__header").getByText("Full screen", { exact: true }).evaluate((button) => button.focus());
  await focused(page, exit);
  await page.keyboard.press("Tab");
  assert.ok(await page.evaluate(() => document.activeElement.closest(".office-display__floor")));
  await page.getByRole("region", { name: /^Out tray/ }).waitFor({ state: "hidden" });
  assert.ok((await waiting.boundingBox()).y >= height, "the first viewport ends before questions");
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width);

  if (mode === "declined") {
    await page.setViewportSize({ width, height: 350 });
    await fitted(page, expectedRooms);
    await page.setViewportSize({ width: 760, height: 480 });
    await fitted(page, expectedRooms);
    await page.locator(".livedot--live").waitFor({ state: "attached" });
    const project_id = all ? second : board;
    const roomName = `Fullscreen room ${all ? 2 : 1}'s office`;
    const room = building.getByRole("region", { name: roomName, exact: true });
    const before = await building.evaluate((el) => el.offsetHeight);
    const roles = Array.from({ length: 8 }, (_, i) => ({
      id: `role-${i + 1}`, name: `Fixture role ${i + 1}`, summary: "Office fixture", charter: "Exercise a growing floor.", intake: i === 0,
    }));
    await api("/board/roster/set", { project_id, roles });
    await room.getByRole("link", { name: /^Fixture role 8:/ }).waitFor();
    assert.ok(await building.evaluate((el) => el.offsetHeight) > before, "live team growth changes the floor size");
    await fitted(page, expectedRooms);
    await page.setViewportSize({ width, height });
    await fitted(page, expectedRooms);
  }

  if (mode === "native") {
    // The room's file dialog starts in the collapsed header and still belongs to fullscreen.
    await building.getByRole("button", { name: "Add a duty to Fullscreen room 1", exact: true }).click();
    const form = page.getByRole("dialog", { name: "New duty", exact: true });
    await form.getByRole("heading", { name: "Add a duty", exact: true }).waitFor();
    assert.ok(await form.evaluate((el) => el.matches(":modal") && document.fullscreenElement.contains(el)));
    await page.keyboard.press("Escape");
    await form.waitFor({ state: "detached" });
  }

  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  const box = await building.boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.wheel(0, height);
  await page.waitForFunction(() => {
    const scroll = document.querySelector(".office-display--active .office-display__scroll");
    return scroll?.scrollTop > 0 && scrollY === 0 && document.querySelector("#waiting-h").getBoundingClientRect().y < innerHeight;
  });
  assert.ok((await exit.boundingBox()).y < 56, "exit stays at the top while scrolling questions");
  await question.press("Enter");
  await drawer.getByRole("heading", { name: title, exact: true }).waitFor();
  assert.ok(await drawer.evaluate((el) => el.matches(":modal") && (!document.fullscreenElement || document.fullscreenElement.contains(el))));
  await page.keyboard.press("Escape");
  await drawer.waitFor({ state: "detached" });
  await exit.waitFor();
  await focused(page, question);

  await question.press("Enter");
  const answer = `Answer from ${mode} fullscreen`;
  await drawer.getByRole("textbox", { name: "Your answer" }).fill(answer);
  const response = page.waitForResponse((res) => res.url().endsWith("/duty/resolve") && res.request().method() === "POST");
  await drawer.getByRole("button", { name: "Send answer" }).click();
  assert.ok((await response).ok());
  await drawer.locator(".entry--resolution").getByText(answer, { exact: true }).waitFor();
  // The focused Send answer button disappears. Escape still belongs to the open drawer.
  await page.keyboard.press("Escape");
  await drawer.waitFor({ state: "detached" });
  await exit.waitFor();
  assert.equal(await page.evaluate(() => !!document.fullscreenElement), mode === "native");
  await question.waitFor({ state: "detached" });
  await page.keyboard.press("Escape");
  await exit.waitFor({ state: "detached" });
  await page.waitForFunction(() => document.fullscreenElement === null);
  await focused(page, entry);

  await entry.press("Enter");
  await focused(page, exit);
  if (mode === "native") await page.waitForFunction(() => document.fullscreenElement?.matches(".office-display--active"));

  if (mode === "declined" && !all) {
    const pendingTitle = "Answer while leaving fullscreen";
    await ask(pendingTitle);
    const card = waiting.locator(".ask").filter({ hasText: pendingTitle });
    await card.getByRole("textbox", { name: "Your answer" }).fill("Keep the answer when I leave.");
    const resolution = page.waitForResponse((res) => res.url().endsWith("/duty/resolve") && res.request().method() === "POST");
    const hold = Promise.withResolvers();
    await page.route("**/duty/resolve", async (route) => {
      await hold.promise;
      await route.continue();
    }, { times: 1 });
    try {
      await card.getByRole("button", { name: "Send", exact: true }).click();
      await card.getByRole("button", { name: "Sending…", exact: true }).waitFor();
      await page.keyboard.press("Escape");
      await exit.waitFor({ state: "detached" });
      await card.getByRole("button", { name: "Sending…", exact: true }).waitFor();
    } finally {
      hold.resolve();
    }
    assert.ok((await resolution).ok());
    await card.waitFor({ state: "detached" });
  }

  if (mode === "native" && all) await page.keyboard.press("Escape");
  else if (mode === "native") await page.evaluate(() => document.exitFullscreen());
  else if (mode === "declined" && all) await page.keyboard.press("Escape");
  else if (mode === "unavailable") await exit.click();
  await exit.waitFor({ state: "detached" });
  await focused(page, entry);
  await page.locator(".topbar").waitFor();
  await page.getByRole("region", { name: /^Out tray/ }).waitFor();
  await page.waitForFunction(() => document.fullscreenElement === null);
  if (!all && width > 1000) assert.ok((await waiting.boundingBox()).x > (await building.boundingBox()).x);

  if (all) {
    await entry.click();
    await fitted(page, expectedRooms);
    await building.getByRole("link", { name: "Fullscreen room 1", exact: true }).click();
    await page.waitForURL(`**/#/b/${board}/office`);
    await page.waitForFunction(() => document.fullscreenElement === null);
    await exit.waitFor({ state: "detached" });
  } else if (mode === "native") {
    // Let the app exit before native fullscreen finishes entering.
    await page.evaluate(() => {
      const request = Element.prototype.requestFullscreen;
      Element.prototype.requestFullscreen = function () {
        Element.prototype.requestFullscreen = request;
        return new Promise((resolve, reject) => {
          requestAnimationFrame(() => {
            this.querySelector(".office-display__controls button").click();
            request.call(this).then(resolve, reject);
          });
        });
      };
      window.fullscreenChanges = [];
      document.addEventListener("fullscreenchange", () => window.fullscreenChanges.push(!!document.fullscreenElement));
    });
    await entry.press("Enter");
    await page.waitForFunction(() => window.fullscreenChanges.join() === "true,false");
    await focused(page, entry);
  } else if (mode === "unavailable") {
    await entry.click();
    await exit.waitFor();
    await page.goto(`${site}/#/b/${second}/office`);
    await entry.waitFor();
    await exit.waitFor({ state: "detached" });
  }
  console.log(`Office fullscreen passed at ${width}×${height} (${mode}, ${path}).`);
}

async function checkMotion(browser) {
  const project_id = `${board}-motion`;
  const agent_id = "fullscreen-motion";
  await api("/projects/create", { project_id, name: "Fullscreen motion room" });
  const enqueue = (title) => api("/duty/enqueue", { project_id, title, brief: "Fullscreen motion fixture" });
  const { duty_id } = await enqueue("Start work from the breakroom");
  const { token } = await api("/tokens/mint", { project_id, name: "Motion fixture", default_agent_id: agent_id });
  const page = await browser.newPage({ viewport: { width: 1920, height: 1080 }, reducedMotion: "no-preference" });
  page.setDefaultTimeout(8000);
  try {
    await signIn(page, `/b/${project_id}/office`);
    await page.getByRole("button", { name: "Full screen", exact: true }).press("Enter");
    await page.waitForFunction(() => document.fullscreenElement?.matches(".office-display--active"));
    await fitted(page, 2);
    const scale = await page.locator(".building").evaluate((el) => el.getBoundingClientRect().width / el.offsetWidth);
    assert.ok(scale > 1.2, `walking fixture needs a magnified floor, got ${scale}×`);
    await page.locator(".livedot--live").waitFor({ state: "attached" });
    await page.locator(".room--break [data-person]").waitFor();
    // Give the floor watcher a previous live snapshot before the claim changes where the agent is.
    await enqueue("Prime the floor watcher");
    await page.getByRole("link", { name: /2 waiting in the tray/ }).waitFor();
    await api("/duty/claim", { duty_id, agent_id }, token);

    const endpoint = await page.waitForFunction(() => {
      const walker = document.querySelector(".building .walker");
      const animation = walker?.getAnimations()[0];
      if (!animation) return false;
      // Read the rendered endpoint before the animation's finish handler removes the walker.
      animation.finish();
      const walk = walker.getBoundingClientRect();
      const seat = document.querySelector(".cube [data-person]").getBoundingClientRect();
      const x = walk.left + walk.width / 2 - (seat.left + seat.width / 2);
      const y = walk.top + walk.height / 2 - (seat.top + seat.height / 2);
      return { offset: Math.hypot(x, y) };
    });
    const { offset } = await endpoint.jsonValue();
    assert.ok(offset < 1, `walker missed its desk by ${offset.toFixed(2)}px at ${scale.toFixed(2)}× scale`);
    await page.locator(".building .walker").waitFor({ state: "detached" });
    console.log(`Office walker reached its desk at ${scale.toFixed(2)}× scale.`);
  } finally {
    await page.close();
  }
}

// Match the actual headless window to the TV viewport so wheel input can reach its center.
const browser = await chromium.launch({ args: ["--window-size=1920,1080"] });
try {
  for (const [mode, width, height, theme] of [["native", 1920, 1080, "dark"], ["declined", 1280, 800, "light"], ["unavailable", 390, 844, "dark"]]) {
    const context = await browser.newContext({ viewport: { width, height }, reducedMotion: "reduce" });
    await context.addInitScript(({ mode, theme }) => {
      localStorage.setItem("dutyboard.theme", theme);
      if (mode === "declined") Element.prototype.requestFullscreen = () => Promise.reject(new DOMException("Fullscreen declined", "NotAllowedError"));
      if (mode === "unavailable") Element.prototype.requestFullscreen = undefined;
      if (mode !== "native") {
        window.exitFullscreenCalls = 0;
        const exit = Document.prototype.exitFullscreen;
        Document.prototype.exitFullscreen = function () {
          window.exitFullscreenCalls++;
          return exit.call(this);
        };
      }
    }, { mode, theme });
    const page = await context.newPage();
    page.setDefaultTimeout(8000);
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await signIn(page, "/office");
    await page.getByRole("button", { name: "Full screen", exact: true }).waitFor();
    assert.equal(await page.locator("html").getAttribute("data-theme"), theme);

    await check(page, { path: "/office", mode, width, height, all: true });
    await check(page, { path: `/b/${board}/office`, mode, width, height, all: false });
    if (mode !== "native") assert.equal(await page.evaluate(() => window.exitFullscreenCalls), 0);

    if (mode === "declined") {
      const read = /\/col\/duties\/query$/;
      for (const path of ["/office", `/b/${board}/office`]) {
        await page.route(read, (route) => route.fulfill({ status: 503, json: { error: { message: "Office fixture unavailable" } } }));
        await page.goto(`${site}/#${path}`);
        await page.getByRole("alert").filter({ hasText: "Office fixture unavailable" }).waitFor();
        assert.equal(await page.getByRole("button", { name: "Full screen", exact: true }).count(), 0);
        await page.unroute(read);
        await page.reload();
        await page.getByRole("button", { name: "Full screen", exact: true }).waitFor();
      }
    }
    assert.deepEqual(errors, []);
    await context.close();
  }
  await checkMotion(browser);
} finally {
  await browser.close();
}
