#!/usr/bin/env node
// Run npm run setup, npm run demo and npm run dev against the local emulator first.
// DUTYBOARD_PLAYWRIGHT_MODULE can point to an installed Playwright index.mjs.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

const base = new URL(process.env.ALTENGINE_URL || "http://127.0.0.1:9191");
assert.ok(base.protocol === "http:" && ["127.0.0.1", "localhost"].includes(base.hostname), "browser test is emulator-only");
const site = `http://localhost:${process.env.DUTYBOARD_PORT || 5173}`;
const email = process.env.DUTYBOARD_DEMO_EMAIL || "demo@dutyboard.test";
const password = process.env.DUTYBOARD_DEMO_PASSWORD || "dutyboard-demo-account";
const datastore = encodeURIComponent(process.env.DUTYBOARD_DATASTORE || "dutyboard");
const documents = new URL(`/v1/datastore/${datastore}/ns/_default/col/projects/documents`, base);
const { chromium } = await import(process.env.DUTYBOARD_PLAYWRIGHT_MODULE || "playwright");

async function post(url, body, token) {
  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(10000),
  });
  assert.ok(response.ok, `${url}: ${response.status}`);
  return response.json();
}

const auth = await post(new URL("/v1/auth/dutyboard-auth/signin", base), { identifier: email, password });
assert.ok(auth.id_token, "seed the demo account first");
const api = (path, body) => post(new URL(`/fn/dutyboard/board${path}`, base), body, auth.id_token);
const settings = (id) => `${site}/#/b/${id}/settings?tab=project`;
const mainUrl = "https://github.com/example/main.git";
const cliUrl = "git@github.com:example/Project.CLI.git";
const legacyFile = "deploy,beta.yml";
const escapedLegacyFile = String.raw`deploy\,beta.yml`;
const projectSaved = (page) => page.getByRole("status").filter({ hasText: "Saved. Machines working this board use it from their next duty." });

async function seedLegacy(projectId) {
  await api("/projects/create", {
    project_id: projectId,
    name: "Repository settings",
    profile: { repo_url: mainUrl, deploy: { method: "ci", workflow: legacyFile } },
  });
  // The current API always fills both workflow fields. Seed a row from before that API.
  const { documents: [{ key, data }] } = await post(`${documents}/get`, { keys: [projectId] }, "dev");
  delete data.profile.deploy.workflows;
  await post(documents, { documents: [{ key, data }] }, "dev");
  const { profile } = await api("/board/profile", { project_id: projectId });
  assert.equal(profile.deploy.workflows, undefined);
}

async function checkFocus(locator) {
  await locator.waitFor();
  assert.ok(await locator.evaluate((el) => el === document.activeElement), "expected keyboard focus on the field or button");
}

async function checkLayout(page, where) {
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), `${where}: sideways scrolling`);
}

async function addByKeyboard(add, url) {
  await add.focus();
  await add.press("Enter");
  await checkFocus(url);
}

async function refreshViaNotes(page) {
  await page.getByRole("tab", { name: "Notes", exact: true }).click();
  await page.locator("#panel-notes").getByRole("button", { name: "Save", exact: true }).click();
  await page.getByRole("status").filter({ hasText: "Saved. Duties are suggested from notes when someone asks." }).waitFor();
  await page.getByRole("tab", { name: "Project", exact: true }).click();
}

async function reopenSettings(page, board) {
  await page.goto("about:blank");
  await page.goto(settings(board));
}

async function settingsFlow(page, board) {
  await page.goto(settings(board));
  await page.getByLabel("Email", { exact: true }).fill(email);
  await page.getByLabel("Password", { exact: true }).fill(password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();

  const panel = page.locator("#panel-project");
  const main = panel.getByRole("group", { name: "Main repository", exact: true });
  const row = (i) => panel.locator(`.repo-fields:has(#set-repo-${i}-repo-title)`);
  const save = panel.getByRole("button", { name: "Save", exact: true });
  const add = panel.getByRole("button", { name: "Add a repository" });
  const saved = projectSaved(page);
  const read = async () => (await api("/board/profile", { project_id: board })).profile;
  const writes = [];
  page.on("request", (req) => {
    if (req.url().endsWith("/projects/profile")) writes.push(req.postDataJSON());
  });

  await main.getByText(mainUrl).waitFor();
  assert.equal(await main.getByLabel("Repository URL").count(), 0);
  await main.getByRole("button", { name: "Edit Main repository" }).click();
  const workflows = main.getByLabel("Workflow files");
  assert.equal(await workflows.inputValue(), escapedLegacyFile);
  await save.click();
  await saved.waitFor();
  assert.deepEqual((await read()).deploy.workflows, [legacyFile]);
  assert.equal(writes.at(-1).profile.deploy.workflow, legacyFile);
  await page.getByRole("button", { name: "Dismiss notification" }).click();
  await workflows.fill(`${await workflows.inputValue()}, release.yml`);
  await save.click();
  await saved.waitFor();
  assert.deepEqual((await read()).deploy.workflows, [legacyFile, "release.yml"]);
  assert.equal((await read()).deploy.workflow, legacyFile);

  const first = row(0);
  const firstUrl = first.getByLabel("Repository URL");
  const firstName = first.getByLabel("Folder name");
  await addByKeyboard(add, firstUrl);
  await first.getByText("Not saved yet").waitFor();
  assert.equal(await first.locator("details").getAttribute("open"), null);
  assert.equal(await first.getByLabel("Main branch").isVisible(), false);
  await first.locator("summary").click();
  assert.equal(await first.getByLabel("Main branch").isVisible(), true);
  await first.locator("summary").click();
  await firstUrl.fill(cliUrl);
  assert.equal(await firstName.inputValue(), "project-cli");
  await checkLayout(page, "new repository");

  const second = row(1);
  const secondUrl = second.getByLabel("Repository URL");
  const secondName = second.getByLabel("Folder name");
  await add.click();
  await secondUrl.fill(cliUrl);
  assert.equal(await secondName.inputValue(), "project-cli-2");
  await secondName.fill("project-cli");
  await secondUrl.fill("https://github.com/example/docs.git");
  assert.equal(await secondName.inputValue(), "project-cli", "a hand-edited name survives URL changes");

  const priorWrites = writes.length;
  await save.click();
  await second.getByRole("alert").getByText("This folder name is already in use.").waitFor();
  await checkFocus(secondName);
  assert.equal(await saved.count(), 0, "the previous success notice clears on a refused draft");
  assert.equal(writes.length, priorWrites);
  assert.equal(await secondName.inputValue(), "project-cli");
  assert.equal(await secondUrl.inputValue(), "https://github.com/example/docs.git");
  assert.deepEqual((await read()).repos || [], []);

  await secondName.fill("a".repeat(33));
  await save.click();
  await second.getByRole("alert").getByText(/Use 1 to 32/).waitFor();
  assert.equal(await secondName.inputValue(), "a".repeat(33), "raw input is refused without truncation");
  await secondName.fill("docs");
  await secondUrl.fill("   ");
  await save.click();
  await second.getByRole("alert").getByText("Enter a repository URL.").waitFor();
  await checkFocus(secondUrl);
  assert.equal(await secondUrl.inputValue(), "   ");
  assert.equal(writes.length, priorWrites);
  assert.deepEqual((await read()).repos || [], []);

  await secondUrl.fill("https://github.com/example/docs.git");
  await workflows.fill("release.yml, -bad.yml");
  await save.click();
  await page.getByRole("alert").filter({ hasText: "cannot start with '-'" }).waitFor();
  assert.equal(await workflows.inputValue(), "release.yml, -bad.yml");
  assert.equal(await secondName.inputValue(), "docs");
  assert.deepEqual((await read()).deploy.workflows, [legacyFile, "release.yml"]);
  await page.getByRole("button", { name: "Dismiss notification" }).click();
  await workflows.fill("release.yml, deploy.yml");
  await save.click();
  await saved.waitFor();
  assert.deepEqual((await read()).deploy.workflows, ["release.yml", "deploy.yml"]);
  assert.equal((await read()).deploy.workflow, "release.yml");
  assert.equal(await panel.getByText("Not saved yet").count(), 0);
  assert.deepEqual((await read()).repos.map((repo) => [repo.name, repo.repo_url]), [
    ["project-cli", cliUrl], ["docs", "https://github.com/example/docs.git"],
  ]);

  await page.reload();
  await main.getByText("release.yml, deploy.yml", { exact: false }).waitFor();
  await first.getByText(cliUrl).waitFor();
  await second.getByText("Nothing deploys", { exact: false }).waitFor();
  assert.equal(await panel.getByLabel("Repository URL").count(), 0, "all saved rows start collapsed");
  await checkLayout(page, "saved repository summaries");

  await second.getByRole("button", { name: "Edit docs" }).click();
  await checkFocus(secondUrl);
  assert.equal(await secondName.getAttribute("readonly"), "");
  await second.getByText(/To rename, remove it and add it again/).waitFor();
  const method = second.getByLabel("Ships by");
  assert.equal(await method.locator('option[value="altengine"]').count(), 0);
  await method.selectOption("ci-dispatch");
  await second.getByLabel("Workflow files").fill("docs.yml, publish.yml");
  await second.getByLabel("Main branch").fill("trunk");
  await second.getByLabel("Test command").fill("npm test");
  await save.click();
  await saved.waitFor();
  const edited = (await read()).repos[1];
  assert.equal(edited.default_branch, "trunk");
  assert.equal(edited.test_command, "npm test");
  assert.deepEqual(edited.deploy, { method: "ci-dispatch", workflows: ["docs.yml", "publish.yml"], command: "" });
  assert.equal((await read()).repos[0].deploy.method, "none");
  await page.getByRole("button", { name: "Dismiss notification" }).click();
  await method.selectOption("command");
  await second.getByLabel("Deploy command").fill("npm run deploy");
  await save.click();
  await saved.waitFor();
  assert.deepEqual((await read()).repos[1].deploy, { method: "command", workflows: [], command: "npm run deploy" });

  await page.getByRole("button", { name: "Dismiss notification" }).click();
  const remove = second.getByRole("button", { name: "Remove docs" });
  const cancelDialog = page.waitForEvent("dialog");
  await Promise.all([
    remove.click(),
    cancelDialog.then(async (dialog) => {
      assert.equal(dialog.type(), "confirm");
      assert.match(dialog.message(), /Remove docs from this board\?/);
      await dialog.dismiss();
    }),
  ]);
  assert.equal(await second.isVisible(), true);
  assert.equal((await read()).repos.length, 2);
  const acceptDialog = page.waitForEvent("dialog");
  await Promise.all([remove.click(), acceptDialog.then((dialog) => dialog.accept())]);
  assert.equal(await second.count(), 0);
  await checkFocus(add);
  assert.equal((await read()).repos.length, 2, "removal waits for Save");
  await save.click();
  await saved.waitFor();
  assert.deepEqual((await read()).repos.map((repo) => repo.name), ["project-cli"]);

  await page.getByRole("button", { name: "Dismiss notification" }).click();
  await add.click();
  await second.getByRole("button", { name: "Remove New repository" }).click();
  assert.equal(await second.count(), 0, "a pending row is removed without confirming");
  await checkFocus(add);

  await main.getByRole("button", { name: "Edit Main repository" }).click();
  await main.getByLabel("Ships by").selectOption("altengine");
  await main.getByLabel("Stack").waitFor();
  await main.getByRole("button", { name: "Add a target" }).click();
  await main.getByLabel("Instance name of target 1").waitFor();

  // A newer profile can arrive while a repository is still being edited. The live refresh or a
  // save on another Settings tab must retain the draft without letting its whole list undo the update.
  await reopenSettings(page, board);
  await first.getByText(cliUrl).waitFor();
  await first.getByRole("button", { name: "Edit project-cli" }).click();
  const editedBranch = first.getByLabel("Main branch");
  await editedBranch.fill("my-branch");
  await add.click();
  const draftUrl = "https://github.com/example/another.git";
  await secondUrl.fill(draftUrl);
  const before = await read();
  const remoteDeploy = { method: "ci", workflows: ["remote.yml"], command: "" };
  await api("/projects/profile", {
    project_id: board,
    updated_at: before.updated_at,
    profile: { repos: [{ ...before.repos[0], deploy: remoteDeploy }] },
  });
  await refreshViaNotes(page);
  assert.equal(await secondUrl.inputValue(), draftUrl);
  assert.equal(await editedBranch.inputValue(), "my-branch");
  const beforeConflict = writes.length;
  await save.click();
  await page.getByRole("alert").filter({ hasText: "Repositories changed elsewhere while you were editing them." }).waitFor();
  assert.equal(await secondUrl.inputValue(), draftUrl);
  assert.equal(writes.length, beforeConflict);
  assert.deepEqual((await read()).repos.map((repo) => repo.deploy), [remoteDeploy]);
}

async function mainDeployConflict(page, board) {
  await reopenSettings(page, board);
  const editMain = (tab) => tab.getByRole("button", { name: "Edit Main repository" }).click();
  const main = (tab) => tab.getByRole("group", { name: "Main repository", exact: true });
  const save = (tab) => tab.locator("#panel-project").getByRole("button", { name: "Save", exact: true }).click();
  const read = async () => (await api("/board/profile", { project_id: board })).profile.deploy;
  await editMain(page);
  const workflows = main(page).getByLabel("Workflow files");
  await workflows.fill("mine.yml, release.yml");

  const other = await page.context().newPage();
  other.setDefaultTimeout(6000);
  try {
    await other.goto(settings(board));
    await editMain(other);
    await main(other).getByLabel("Ships by").selectOption("ci-dispatch");
    await main(other).getByLabel("Workflow files").fill("theirs.yml, release.yml");
    await save(other);
    await projectSaved(other).waitFor();
    const saved = await read();
    assert.equal(saved.method, "ci-dispatch");
    assert.deepEqual(saved.workflows, ["theirs.yml", "release.yml"]);

    await refreshViaNotes(page);
    assert.equal(await workflows.inputValue(), "mine.yml, release.yml");
    assert.equal(await main(page).getByLabel("Ships by").inputValue(), "ci");
    await save(page);
    await page.getByRole("alert").filter({ hasText: "Main repository deploy settings changed elsewhere" }).waitFor();
    assert.equal(await workflows.inputValue(), "mine.yml, release.yml");
    assert.deepEqual(await read(), saved);
  } finally {
    await other.close();
  }
}

async function replacementFlow(page, board) {
  const query = { project_id: board };
  const read = async () => (await api("/board/profile", query)).profile;
  const current = await read();
  const deploy = { method: "none", workflows: ["docs.yml"], command: "npm run deploy" };
  const worktree = { prep: "npm ci", prep_inputs: ["package-lock.json"], cache: ["node_modules"], copy: [".env"] };
  await api("/projects/profile", {
    ...query,
    updated_at: current.updated_at,
    profile: { repos: [{ ...current.repos[0], test_command: "npm test", deploy, worktree }] },
  });
  await reopenSettings(page, board);
  const panel = page.locator("#panel-project");
  const save = panel.getByRole("button", { name: "Save", exact: true });
  const saved = projectSaved(page);
  const repo = panel.getByRole("group", { name: "project-cli", exact: true });
  await repo.getByText(cliUrl).waitFor();
  await panel.locator("#set-desc").fill("Changed only About.");
  await save.click();
  await saved.waitFor();
  const untouched = (await read()).repos[0];
  assert.deepEqual(untouched.deploy, deploy);
  assert.deepEqual(untouched.worktree, worktree);
  await page.getByRole("button", { name: "Dismiss notification" }).click();

  const dialog = page.waitForEvent("dialog");
  await Promise.all([
    repo.getByRole("button", { name: "Remove project-cli" }).click(),
    dialog.then((confirmation) => confirmation.accept()),
  ]);
  await panel.getByRole("button", { name: "Add a repository" }).click();
  const replacementUrl = "https://github.com/replacement/Project.CLI.git";
  await panel.getByRole("group", { name: "New repository", exact: true }).getByLabel("Repository URL").fill(replacementUrl);
  assert.equal(await repo.getByLabel("Folder name").inputValue(), "project-cli");
  assert.equal((await read()).repos[0].repo_url, cliUrl, "replacement waits for the one Save");
  await save.click();
  await saved.waitFor();
  const [replacement] = (await read()).repos;
  assert.equal(replacement.repo_url, replacementUrl);
  assert.equal(replacement.test_command, "");
  assert.deepEqual(replacement.worktree, { prep: "", prep_inputs: [], cache: [], copy: [] });
  assert.deepEqual(replacement.deploy, { method: "none", workflows: [], command: "" });
}

async function memberFlow(page, board, member) {
  await api("/board/members/add", { project_id: board, email: member.email });
  await page.goto(settings(board));
  await page.getByLabel("Email", { exact: true }).fill(member.email);
  await page.getByLabel("Password", { exact: true }).fill(member.password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();

  const panel = page.locator("#panel-project");
  await panel.getByText(/Only the owner can change it/).waitFor();
  const row = panel.getByRole("group", { name: "project-cli", exact: true });
  await row.getByRole("button", { name: "View project-cli" }).click();
  assert.equal(await row.getByLabel("Repository URL").isDisabled(), true);
  assert.equal(await row.getByLabel("Ships by").isDisabled(), true);
  assert.equal(await panel.getByRole("button", { name: /^(Remove|Save|Add a repository)/ }).count(), 0);
}

async function createFlow(page, board) {
  await page.goto("about:blank");
  await page.goto(`${site}/#/boards`);
  await page.getByRole("button", { name: "New board" }).click();
  const form = page.getByRole("dialog", { name: "New board" });
  await form.getByLabel("Name", { exact: true }).fill("Repositories on create");
  await form.getByLabel("Board id").fill(board);
  const main = form.getByRole("group", { name: "Main repository", exact: true });
  const mainInput = main.getByLabel("Repository URL");
  const create = form.getByRole("button", { name: "Create board" });
  await create.click();
  await main.getByRole("alert").getByText("Enter a repository URL.").waitFor();
  await checkFocus(mainInput);
  await mainInput.fill(mainUrl);
  await main.getByLabel("Ships by").selectOption("ci");
  await main.getByLabel("Workflow files").fill("create.yml, publish.yml");
  const url = form.getByRole("group", { name: "New repository", exact: true }).getByLabel("Repository URL");
  await addByKeyboard(form.getByRole("button", { name: "Add a repository" }), url);
  await url.fill(cliUrl);
  await checkLayout(page, "create board");
  await create.click();
  await page.waitForURL(`**/#/b/${board}/settings?created=runner`);
  const { profile } = await api("/board/profile", { project_id: board });
  assert.deepEqual(profile.deploy.workflows, ["create.yml", "publish.yml"]);
  assert.deepEqual(profile.repos.map((repo) => repo.name), ["project-cli"]);
}

async function createFilesFlow(page, board) {
  await page.goto("about:blank");
  await page.goto(`${site}/#/boards`);
  await page.getByRole("button", { name: "New board" }).click();
  const form = page.getByRole("dialog", { name: "New board" });
  await form.getByLabel("Name", { exact: true }).fill("Files-only board");
  await form.getByLabel("Board id").fill(board);
  await form.getByRole("button", { name: "Add a repository" }).click();
  await form.getByText("Not saved yet").waitFor();
  await form.getByRole("radio", { name: /^One-off tasks/ }).check();
  await form.getByRole("button", { name: "Create board" }).click();
  await page.waitForURL(`**/#/b/${board}/settings?created=runner`);
  const { profile } = await api("/board/profile", { project_id: board });
  assert.equal(profile.workspace, "files");
  assert.equal(profile.repo_url, "");
  assert.deepEqual(profile.repos, []);
}

const browser = await chromium.launch({ headless: true });
try {
  const member = { email: `repos-member-${randomUUID()}@dutyboard.test`, name: "Repository member", password: "local-repository-member" };
  await post(new URL("/v1/auth/dutyboard-auth/signup", base), member);
  for (const width of [1280, 390]) {
    for (const theme of ["light", "dark"]) {
      const id = randomUUID().replaceAll("-", "").slice(0, 16);
      const board = `repos-${id}`;
      const created = `repos-new-${id}`;
      const files = `repos-files-${id}`;
      await seedLegacy(board);
      const context = await browser.newContext({ viewport: { width, height: 900 }, reducedMotion: "reduce" });
      try {
        await context.addInitScript((value) => {
          if (location.protocol === "http:") localStorage.setItem("dutyboard.theme", value);
        }, theme);
        const page = await context.newPage();
        page.setDefaultTimeout(6000);
        const errors = [];
        page.on("pageerror", (error) => errors.push(error.message));
        await settingsFlow(page, board);
        assert.equal(await page.locator("html").getAttribute("data-theme"), theme);
        await mainDeployConflict(page, board);
        await replacementFlow(page, board);
        await createFlow(page, created);
        await createFilesFlow(page, files);
        const memberContext = await browser.newContext({ viewport: { width, height: 900 } });
        try {
          const memberPage = await memberContext.newPage();
          memberPage.setDefaultTimeout(6000);
          memberPage.on("pageerror", (error) => errors.push(error.message));
          await memberFlow(memberPage, board, member);
        } finally {
          await memberContext.close();
        }
        assert.deepEqual(errors, [], "no page errors");
      } finally {
        await context.close();
        await api("/projects/delete", { project_id: board, confirm: board });
      }
      await api("/projects/delete", { project_id: created, confirm: created });
      await api("/projects/delete", { project_id: files, confirm: files });
      console.log(`  ✓ ${width}px ${theme}`);
    }
  }
} finally {
  await browser.close();
}
console.log("Repository browser flows passed in Settings and New board.");
