#!/usr/bin/env node
// End to end: a real `dutyboard` daemon working a real board on the emulator, with a fake agent.
//
//   altengine dev && npm run setup      # in another terminal
//   npm run smoke:runner
//
// It builds the binary, pairs it as a person would, links a git repository that has a real (bare)
// remote, and files duties. The daemon claims them, prepares a worktree per duty, starts
// scripts/fake-claude.mjs as the agent, and checks the board afterwards — so what is asserted here
// is the daemon's loop, not the agent's judgement:
//
//   - a linked board's setup and rules duties run first, alone, and record what they found;
//   - a work duty is done on its own branch in its own folder, lands on the remote's main branch,
//     and its worktree is gone afterwards; the bridge refused claiming, touching another duty, and
//     completing before integrating;
//   - a duty parked on a question keeps its folder; answered, it resumes the same conversation in
//     the same place, uncommitted file and all;
//   - a session that keeps stopping is retried, then parked with its log attached;
//   - deleting a duty stops its session and removes its worktree;
//   - on a board that checks each deploy before a duty is done, a landing CI deploys is held, followed
//     through scripts/fake-gh.mjs, and the same conversation is woken with how it went — or the duty is
//     completed with no second session when nothing deployed; a daemon restarted while it follows a
//     deploy, or before it learned whether the board held the duty, still has the deploy checked; a
//     hold or a complete that reaches the board late, after tools landed — with the daemon restarted
//     meanwhile, too — is fenced off, so tools is checked before the duty is done, and a complete
//     passed on finishes the duty before a landing waiting for it can push.

import { execFileSync, spawn } from "node:child_process";
import { createServer } from "node:http";
import { connect } from "node:net";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, chmodSync, renameSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { dutyId } from "../functions/src/ids.js";
import { sealSecrets } from "../app/src/lib/seal.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const BASE = (process.env.ALTENGINE_URL || "http://127.0.0.1:9191").replace(/\/+$/, "");
const AUTH = process.env.DUTYBOARD_AUTH || "dutyboard-auth";
const API = process.env.DUTYBOARD_API || `${BASE}/fn/${process.env.DUTYBOARD_FN_INSTANCE || "dutyboard"}/board`;

let passed = 0;
const failures = [];
function check(label, cond, detail) {
  if (cond) {
    passed++;
    console.log(`  ✓ ${label}`);
  } else {
    failures.push(label);
    console.log(`  ✗ ${label}${detail === undefined ? "" : `\n      got: ${JSON.stringify(detail)}`}`);
  }
}

async function call(path, body, token, { board, version } = {}) {
  const res = await fetch(API + path, {
    method: "POST",
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}), ...(board ? { "x-dutyboard-board": board } : {}), ...(version ? { "x-dutyboard-version": version } : {}) },
    body: JSON.stringify(body || {}),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`${path} → ${res.status} ${JSON.stringify(json)}`);
  return json;
}

const sh = (cmd, args, cwd) => execFileSync(cmd, args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** What a zone is worth right now, in minutes from UTC — the same number the daemon works out
 *  from Go's timezone database, arrived at independently here so the test is not the code. */
function tzOffsetMinutes(tz, when = new Date()) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", { timeZone: tz, hour12: false, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" })
      .formatToParts(when)
      .map((p) => [p.type, p.value]),
  );
  const local = Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour % 24, +parts.minute, +parts.second);
  return Math.round((local - Math.floor(when.getTime() / 1000) * 1000) / 60000);
}

async function until(label, probe, ms = 90_000) {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await probe();
    if (value) return value;
    if (Date.now() > deadline) {
      console.log(`      (gave up waiting: ${label})`);
      return null;
    }
    await sleep(500);
  }
}

const events = (log) => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);

async function main() {
  console.log(`DutyBoard runner smoke test → ${API}\n`);
  const work = mkdtempSync(join(tmpdir(), "dutyboard-runner-"));
  const home = join(work, "home");
  // Duties' worktrees are made in the projects root, outside the daemon's home.
  const worktreesRoot = join(work, "projects", "_worktrees");
  const bin = join(work, "dutyboard");
  sh("go", ["build", "-o", bin, "./cmd/dutyboard"], join(root, "cli"));
  check("the binary builds", existsSync(bin));
  // The daemon is asked to sandbox its sessions (docs/design/session-sandbox.md), which it does where the
  // kernel has Landlock. A session tries to write in a folder outside every one it may write, made here
  // in the checkout rather than in the temporary folder, which sessions may write.
  const sandboxed = (() => {
    try {
      execFileSync(bin, ["sandbox-exec", "--write", work, "--", "true"], { stdio: "ignore" });
      return true;
    } catch {
      return false;
    }
  })();
  mkdirSync(join(root, "dist"), { recursive: true });
  const outside = mkdtempSync(join(root, "dist", "smoke-sandbox-"));
  const outsideIsOutside = !outside.startsWith(tmpdir() + sep);
  console.log(`  (sessions ${sandboxed ? "are" : "are not"} sandboxed on this kernel)`);

  // A person, and a board made the way the terminal makes one.
  const email = `runner_${Date.now()}@example.test`;
  const signup = await fetch(`${BASE}/v1/auth/${AUTH}/signup`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email, name: "Runner Tester", password: "correct-horse-battery-staple" }),
  }).then((r) => r.json());
  const human = signup.id_token;
  const boardId = `runner-${Date.now().toString(36)}`;
  const remote = join(work, "remote.git");
  // The board's second repository, "tools".
  const toolsRemote = join(work, "tools.git");
  const created = await call(
    "/projects/create",
    {
      name: "Runner",
      project_id: boardId,
      profile: {
        type: "webapp",
        default_branch: "main",
        repo_url: `file://${remote}`,
        git: { author_name: "Runner Bot", author_email: "runner-bot@example.com" },
        repos: [{ name: "tools", repo_url: `file://${toolsRemote}` }],
        mcp_servers: [
          { name: "helper", command: "node", args: ["-e", "0"], env: { HELPER_MODE: "smoke" }, secrets: ["HELPER_TOKEN"], tools: ["ping"], note: "A helper for the smoke test" },
          { name: "absent", url: "https://mcp.example.com/mcp", secrets: ["Authorization"], note: "Nobody set its secret here" },
        ],
        secrets: [
          { name: "SMOKE_TOKEN", note: "A board secret for the smoke test" },
          { name: "SMOKE_FILE", as: "file" },
          { name: "LEGACY_FILE", as: "file" },
          { name: "BACKSTOP_FILE", as: "file" },
        ],
      },
      runner: { parallel: 1, agent: "claude-code" },
    },
    human,
  );

  // Pair a machine, as `dutyboard` does on first run.
  const started = await call("/connect/start", { name: "runner-smoke", os: "linux", arch: "amd64", cli_version: "smoke" });
  await call("/connect/approve", { user_code: started.user_code }, human);
  const paired = await call("/connect/poll", { device_code: started.device_code });
  execFileSync("mkdir", ["-p", home]);
  // The daemon reaches the board through a stand-in, which does to a request what the network can:
  //   hold     — never forwarded, never answered: the daemon's request times out or dies with it;
  //   late     — the next request to the path is answered 503 at once, and sent on to the board only
  //              when the test releases it (between.release(), which answers what the board did);
  //   refuse   — the next request to the path is answered 409 at once, and never sent on;
  //   delay    — the next MCP call of a duty's duty_complete is held for a while, marker written,
  //              and then sent on, its answer returned;
  //   lose     — the next request to the path is sent on, and the board's answer is lost: the
  //              daemon's connection is dropped once the board has acted.
  // While order names a file, every delivery operation is written to it as it is answered:
  // "<action> <operation_id> <status>", with " lost" when its answer was lost.
  // late and delay name a path, or { duty } for the next MCP call of that duty's duty_complete;
  // refuseTool names a duty whose next duty_complete is answered as the board answers a refusal (an
  // unread note, say): the tool's error, and never sent on.
  //   unavailable — every request to the path is answered 503 at once, until it is cleared.
  const between = { hold: null, held: [], late: null, parked: [], refuse: null, delay: null, refuseTool: null, lose: null, order: null, unavailable: null, unavailableSeen: 0 };
  between.release = async () => {
    const parked = between.parked.splice(0);
    const answers = [];
    for (const send of parked) answers.push(await send());
    return answers;
  };
  const completeOf = (duty, url, body) => url.endsWith("/mcp") && body.includes('"duty_complete"') && body.includes(duty);
  const answerWith = (res, status, code, message) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { code, message } }));
  };
  const standIn = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    if (between.hold && req.url.endsWith(between.hold)) {
      between.held.push(req.url);
      return;
    }
    const body = Buffer.concat(chunks);
    const headers = { ...req.headers };
    delete headers.host;
    delete headers["content-length"];
    const send = () => fetch(API + req.url, { method: req.method, headers, body: req.method === "GET" || req.method === "HEAD" ? undefined : body });
    const note = (status, lost = false) => {
      if (!between.order || !req.url.includes("/duty/delivery/")) return;
      let op = null;
      try { op = JSON.parse(body.toString()).operation_id; } catch {}
      appendFileSync(between.order, `${req.url.split("/").pop()} ${op} ${status}${lost ? " lost" : ""}\n`);
    };
    if (between.lose && req.url.endsWith(between.lose)) {
      between.lose = null;
      const answer = await send();
      await answer.arrayBuffer();
      note(answer.status, true);
      return req.socket.destroy();
    }
    if (between.late && (typeof between.late === "string" ? req.url.endsWith(between.late) : completeOf(between.late.duty, req.url, body))) {
      between.late = null;
      between.parked.push(() => send().then(async (r) => ({ status: r.status, body: await r.json().catch(() => null) })));
      return answerWith(res, 503, "unavailable", "the stand-in answered for the board, which has not seen this request yet");
    }
    if (between.unavailable && req.url.endsWith(between.unavailable)) {
      between.unavailableSeen++;
      return answerWith(res, 503, "unavailable", "the stand-in answered for the board, which never saw this request");
    }
    if (between.refuse && req.url.endsWith(between.refuse)) {
      between.refuse = null;
      return answerWith(res, 409, "conflict", "refused on the way, by the stand-in in front of the board");
    }
    if (between.refuseTool && completeOf(between.refuseTool, req.url, body)) {
      between.refuseTool = null;
      const id = JSON.parse(body.toString()).id;
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: "CONFLICT: not completed yet — a person wrote on this duty while you were working on it (said by the stand-in, as the board says it)" }], isError: true } }));
    }
    if (between.delay && completeOf(between.delay.duty, req.url, body)) {
      const { ms, marker } = between.delay;
      between.delay = null;
      writeFileSync(marker, "");
      await sleep(ms);
    }
    try {
      const answer = await send();
      note(answer.status);
      res.writeHead(answer.status, { "content-type": answer.headers.get("content-type") || "application/json" });
      res.end(Buffer.from(await answer.arrayBuffer()));
    } catch (err) {
      answerWith(res, 502, "stand_in", String(err));
    }
  });
  // The daemon's live connection goes to the same origin: passed through as it is.
  standIn.on("upgrade", (req, socket, head) => {
    const to = new URL(BASE);
    const upstream = connect(Number(to.port) || 80, to.hostname, () => {
      upstream.write(`${req.method} ${req.url} HTTP/1.1\r\n` + Object.entries({ ...req.headers, host: to.host }).map(([k, v]) => `${k}: ${v}\r\n`).join("") + "\r\n");
      upstream.write(head);
      socket.pipe(upstream).pipe(socket);
    });
    upstream.on("error", () => socket.destroy());
    socket.on("error", () => upstream.destroy());
  });
  await new Promise((resolve) => standIn.listen(0, "127.0.0.1", resolve));
  const viaStandIn = `http://127.0.0.1:${standIn.address().port}`;
  writeFileSync(join(home, "config.json"), JSON.stringify({ server: viaStandIn, altengine: BASE, machine_id: paired.machine_id, machine_name: paired.name, agent_prefix: paired.agent_prefix, projects_root: join(work, "projects"), sandbox: "on" }));
  // The emulator takes any altengine key; a stored one is what lets a session deploy through the daemon.
  // So is a secret for one of the board's MCP servers, and one for the board itself — set here as
  // `dutyboard --mcp-secrets` and `dutyboard --secrets` would.
  const boardSecretValue = "smoke-board-value-4f2a9c";
  const boardSecretFile = "smoke file secret, line one\nand its second line\n";
  const helperSecretValue = "smoke-helper-value-4f2a9c";
  writeFileSync(
    join(home, "credentials.json"),
    JSON.stringify({
      "machine-key": paired.machine_key,
      "altengine-key": "dev",
      [`mcp:${boardId}:helper:HELPER_TOKEN`]: helperSecretValue,
      [`secret:${boardId}:SMOKE_TOKEN`]: boardSecretValue,
      [`secret:${boardId}:SMOKE_FILE`]: boardSecretFile,
      [`secret:${boardId}:LEGACY_FILE`]: "old1234\n",
    }),
  );

  // A repository with a remote. `linked` stands for the person's own checkout: the daemon must never
  // work in it or add branches to it — it clones the board's repository for itself.
  const linked = join(work, "linked");
  sh("git", ["init", "--quiet", "--bare", "-b", "main", remote], work);
  sh("git", ["clone", "--quiet", remote, linked], work);
  writeFileSync(join(linked, "README.md"), "# runner smoke\n");
  sh("git", ["add", "."], linked);
  sh("git", ["-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "--quiet", "-m", "start"], linked);
  sh("git", ["push", "--quiet", "origin", "HEAD:main"], linked);
  // The tools repository starts empty, as one made on GitHub for a new board does: the daemon puts its
  // first commit in it.
  sh("git", ["init", "--quiet", "--bare", "-b", "main", toolsRemote], work);
  const link = await call("/machine/link", { project_id: boardId }, paired.machine_key);

  const hello = await call("/duty/enqueue", { project_id: boardId, title: "Add a hello file", brief: "Anything will do." }, human);
  const park = await call("/duty/enqueue", { project_id: boardId, title: "[park] Pick a colour", brief: "Ask which colour, then do it." }, human);

  const fake = join(work, "fake-claude");
  writeFileSync(fake, `#!/bin/sh\nexec node ${JSON.stringify(join(root, "scripts", "fake-claude.mjs"))} "$@"\n`);
  chmodSync(fake, 0o755);
  const log = join(work, "fake-claude.log");
  // Codex is "not installed" until the test puts the same fake at this path.
  const fakeCodex = join(work, "fake-codex");
  const fakeCursor = join(work, "fake-cursor");
  const fakeAntigravity = join(work, "fake-agy");
  // The GitHub CLI the daemon finds: signed out until a test scripts it (scripts/fake-gh.mjs).
  const ghBin = join(work, "gh-bin");
  const ghScript = join(work, "gh-script.json");
  const ghLog = join(work, "gh.log");
  mkdirSync(ghBin);
  writeFileSync(join(ghBin, "gh"), `#!/bin/sh\nexec node ${JSON.stringify(join(root, "scripts", "fake-gh.mjs"))} "$@"\n`);
  chmodSync(join(ghBin, "gh"), 0o755);
  // Renamed into place: the daemon may be asking while the script changes.
  const scriptGH = (script) => {
    writeFileSync(ghScript + ".next", JSON.stringify(script));
    renameSync(ghScript + ".next", ghScript);
  };
  scriptGH({ auth: false });
  const oldSecrets = join(home, "run", "secrets", "old-run");
  mkdirSync(oldSecrets, { recursive: true, mode: 0o700 });
  writeFileSync(join(oldSecrets, "SIGNING_KEY"), "fixture left by an earlier daemon", { mode: 0o600 });
  let daemonOut = "";
  const startDaemon = () => {
    const child = spawn(bin, ["--no-service"], {
    env: { ...process.env, DUTYBOARD_HOME: home, DUTYBOARD_NO_KEYRING: "1", DUTYBOARD_CLAUDE: fake, DUTYBOARD_CODEX: fakeCodex, DUTYBOARD_CURSOR: fakeCursor, DUTYBOARD_ANTIGRAVITY: fakeAntigravity, FAKE_CLAUDE_LOG: log, FAKE_CLAUDE_AUTH: join(work, "claude-auth"), FAKE_SANDBOX_PROBE: outside, DUTYBOARD_RETRY_SECONDS: "1", DUTYBOARD_ACTIVITY_SECONDS: "1",
      // A deploy is followed for seconds, not minutes: three before "nothing started" is said.
      DUTYBOARD_DEPLOY_SECONDS: "1", PATH: ghBin + delimiter + process.env.PATH, FAKE_GH_SCRIPT: ghScript, FAKE_GH_LOG: ghLog },
    stdio: ["ignore", "pipe", "pipe"],
    });
    child.stdout.on("data", (d) => (daemonOut += d));
    child.stderr.on("data", (d) => (daemonOut += d));
    return child;
  };
  let daemon = startDaemon();
  const get = (id) => call("/duty/get", { duty_id: id }, human).then((r) => r.duty);

  try {
    // --- setup and rules, before anything else ---------------------------------
    const setup = await until("setup done", async () => (await get(link.setup_duty_id)).status === "done" && (await get(link.setup_duty_id)));
    check("the daemon runs the machine's setup duty first", !!setup, setup);
    check("daemon startup sweeps the file secrets left by an earlier daemon", !existsSync(oldSecrets));
    // The agent records what it saw after its last call returns, which can be just after the board
    // already says done.
    const setupEvent = await until("setup event", () => events(log).find((e) => e.event === "setup"), 10_000);
    check(
      "setup records the toolchain and registers a tool, over the bridge",
      setupEvent && !setupEvent.proposeError && !setupEvent.registerError && setupEvent.integrate?.no_op && !setupEvent.completeError,
      setupEvent,
    );
    check("a repository holding only a README gets the setup that builds its first version", setupEvent?.fresh === true, setupEvent);
    check(
      "and an empty one is given its first commit, on the board's branch",
      sh("git", ["--git-dir", toolsRemote, "log", "--format=%s", "main"]).trim() === "Start Runner — tools",
    );
    const profile = await call("/board/profile", { project_id: boardId }, human);
    check("and the board now knows the project's test command", profile.profile.test_command === "test -f README.md", profile.profile);
    const registry = JSON.parse(readFileSync(join(home, "tools", "registry.json"), "utf8"));
    check("the machine remembers the tool it registered", registry.tools.some((t) => t.name === "fakenode"), registry);

    const rules = await until("rules drafted", async () => (await get(created.rules_duty_id)).status === "done");
    check("then the rules duty", !!rules);
    const drafted = await call("/board/rules", { project_id: boardId }, human);
    check("which leaves a draft for a person", /README/.test(drafted.draft?.body || ""), drafted);

    // --- a chat (docs/design/chats.md) ---------------------------------------------
    const readChat = async (id) => {
      const r = await fetch(`${BASE}/v1/datastore/${process.env.DUTYBOARD_DATASTORE || "dutyboard"}/ns/_default/col/chats/documents/get`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${human}` },
        body: JSON.stringify({ keys: [id] }),
      }).then((res) => res.json());
      return r.documents?.[0]?.data || null;
    };
    const chatMachine = await until("the machine offers chats", async () => {
      const r = await call("/chats/agents", {}, human);
      return r.machines.find((m) => m.machine_id === paired.machine_id && m.chats && m.options.length);
    }, 60_000);
    check("the daemon says it answers chats, and its agents are offered for them", !!chatMachine, chatMachine);
    const chatOption = chatMachine.options.find((o) => o.agent === "claude-code") || chatMachine.options[0];
    const opened = await call("/chats/send", { machine_id: paired.machine_id, option: chatOption, text: "What is on my boards? [file] [propose] [share]" }, human);
    const chatId = opened.chat.chat_id;
    const answered = await until("the chat answered", async () => {
      const c = await readChat(chatId);
      // The question, the duty's card, the proposal's card, the answer.
      return c && c.status === "idle" && c.count === 4 && c;
    }, 90_000);
    const chatEvent = events(log).find((e) => e.event === "chat");
    check(
      "a chat is answered by the machine's agent, in the chat's own folder",
      answered?.last?.role === "agent" && /^Answered: What is on my boards\? \[file\] \[propose\] \[share\] — 1 board/.test(answered.last.text) && !!chatEvent?.cwd?.endsWith(join("_chats", chatId)),
      { answered, cwd: chatEvent?.cwd },
    );
    check(
      "its tools are the chat's: it reads the board and files a duty, and cannot cancel one",
      chatEvent?.boards?.[0]?.project_id === boardId && !!chatEvent.filed?.duty_id && chatEvent.cancelRefused && !chatEvent.tools.includes("duty_claim"),
      chatEvent,
    );
    // What the agent did on its way, kept on the answer; and the file it made, shared on it.
    const firstAnswer = await fetch(`${BASE}/v1/datastore/${process.env.DUTYBOARD_DATASTORE || "dutyboard"}/ns/_default/col/chat_messages/query`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${human}` },
      body: JSON.stringify({ where: [{ field: "chat_id", op: "=", value: chatId }], order: [{ field: "seq", dir: "desc" }], limit: 10 }),
    }).then((res) => res.json()).then((r) => (r.documents || []).map((d) => d.data).find((m) => m.role === "agent") || {});
    const kinds = (firstAnswer.steps || []).map((st) => st.k);
    check(
      "the answer keeps the steps that led to it: thinking, what it said, the tools it used",
      kinds.includes("thinking") && kinds.includes("text") && kinds.includes("tool") && firstAnswer.steps.some((st) => st.t === "Let me look at the boards."),
      firstAnswer.steps,
    );
    const sharedFile = firstAnswer.files?.find((f) => f.name === "summary.md");
    const sharedUrl = sharedFile ? await call("/chats/file", { file_id: sharedFile.file_id }, human) : null;
    check(
      "a file the agent made in its folder is shared on its answer; one outside is refused",
      !chatEvent?.shared?.error && chatEvent?.shared?.outsideRefused && !!sharedUrl?.url && (await fetch(sharedUrl.url).then((r) => r.text())) === "# Summary\n",
      { shared: chatEvent?.shared, files: firstAnswer.files },
    );
    const chatDuty = chatEvent?.filed?.duty_id ? await get(chatEvent.filed.duty_id) : null;
    check("the duty it filed is the person's, through the chat", /via chat$/.test(chatDuty?.created_by_name || ""), chatDuty);
    check("it proposed cancelling it, and nothing ran yet", !!chatEvent?.proposed?.card_id && answered.open_cards?.[0] === chatEvent.proposed.card_id && chatDuty?.status === "queued", { proposed: chatEvent?.proposed, error: chatEvent?.proposeError });
    const decided = chatEvent?.proposed ? await call("/chats/approve", { chat_id: chatId, card_id: chatEvent.proposed.card_id, approve: true }, human) : null;
    check("approved, the cancel runs as the person", decided?.card?.state === "approved" && (await get(chatEvent.filed.duty_id)).status === "failed", decided);
    if (sandboxed) {
      // Sessions may write the temporary folder, where this test keeps the board's folder: there the probe
      // outside every folder a session may write says it, as it does for a duty above.
      const boardInTmp = (chatEvent?.folder || "").startsWith(tmpdir() + sep);
      check(
        "sandboxed, a chat writes nowhere but its own folder: not outside, not in the board's folder",
        !!chatEvent?.folder && (!outsideIsOutside || chatEvent.sandboxProbe === "EACCES") && (boardInTmp || chatEvent.repoWrite === "EACCES") && readdirSync(outside).length === 0,
        { folder: chatEvent?.folder, write: chatEvent?.repoWrite, probe: chatEvent?.sandboxProbe },
      );
    } else {
      check(
        "without the sandbox, a Claude chat is held to reading tools",
        chatEvent?.permissionMode === "default" && !chatEvent.allowedTools.includes("Bash") && !chatEvent.allowedTools.includes("Edit") && chatEvent.allowedTools.includes("Read"),
        chatEvent,
      );
    }
    const noteBytes = Buffer.from("remember the README\n");
    const staged = await call("/chats/attach", { chat_id: chatId, name: "notes.txt", content_type: "text/plain", size: noteBytes.length }, human);
    await fetch(staged.upload_url, { method: "PUT", headers: staged.required_headers, body: noteBytes });
    await call("/chats/send", { chat_id: chatId, text: "And again?", file_ids: [staged.file_id] }, human);
    await until("the chat's second answer", async () => {
      const c = await readChat(chatId);
      return c && c.status === "idle" && c.count === 6 && c;
    }, 90_000);
    const chatEvents = events(log).filter((e) => e.event === "chat");
    check(
      "the next message resumes the same conversation, with only what is new",
      chatEvents.length === 2 && chatEvents[1].resumed && chatEvents[1].session === chatEvents[0].session && chatEvents[1].prompt.includes("\n\nAnd again?\n\nAttached:"),
      chatEvents.map((e) => ({ resumed: e.resumed, session: e.session, prompt: e.prompt })),
    );
    check("a file sent with a message is in the chat's folder for the agent", JSON.stringify(chatEvents[1]?.files) === JSON.stringify([{ path: "files/notes.txt", text: "remember the README\n" }]), chatEvents[1]?.files);
    check("and it hears what the person decided", JSON.stringify(chatEvents[1]?.decided) === JSON.stringify(["- approved: Cancel the duty I just filed"]), chatEvents[1]?.decided);
    // Steering: what the person writes while the agent answers reaches that answer, not a turn after it.
    await call("/chats/send", { chat_id: chatId, text: "Take your time. [slow]" }, human);
    await until("the slow turn running", async () => (await readChat(chatId))?.status === "running", 60_000);
    const steering = await call("/chats/send", { chat_id: chatId, text: "Mention the README." }, human);
    const steeredAnswer = await until("the steered answer", async () => {
      const c = await readChat(chatId);
      return c && c.status === "idle" && c.count >= 9 && c;
    }, 90_000);
    check(
      "a message sent mid-turn steers the running answer, with no turn after it",
      steering.steered && steeredAnswer?.count === 9 && /steered: - Mention the README\./.test(steeredAnswer.last?.text || ""),
      { steering, last: steeredAnswer?.last, count: steeredAnswer?.count },
    );
    await call("/chats/delete", { chat_id: chatId }, human);
    const chatFolder = chatEvent?.cwd;
    const folderGone = !!chatFolder && (await until("the chat's folder removed", async () => !existsSync(chatFolder), 20_000));
    check("deleting a chat removes its folder on the machine", folderGone, chatFolder);

    // --- a work duty -------------------------------------------------------------
    const done = await until("hello done", async () => {
      const d = await get(hello.duty_id);
      return d.status === "done" && d;
    });
    check("a work duty is finished", !!done, done);
    const doneEvent = await until("done event", () => events(log).find((e) => e.event === "done" && e.dutyId === hello.duty_id), 10_000);
    const startEvent = events(log).find((e) => e.event === "start" && e.dutyId === hello.duty_id);
    check("on its own branch, in its own folder", startEvent?.branch === `duty/${hello.duty_id}` && startEvent.cwd.endsWith(join("_worktrees", boardId, hello.duty_id)), startEvent);
    check("ordinary work receives no report instructions", startEvent?.reportPrompt === false);
    check(
      "outside the daemon's home, which nothing in its environment names: it reaches the daemon at the bridge",
      !startEvent?.cwd.startsWith(home) && startEvent?.homeVar === null && /^127\.0\.0\.1:\d+$/.test(startEvent?.bridge || ""),
      { cwd: startEvent?.cwd, homeVar: startEvent?.homeVar, bridge: startEvent?.bridge },
    );
    check("with the machine's tools first on its PATH", startEvent?.path === dirname(process.execPath), startEvent?.path);
    if (sandboxed) {
      check(
        "sandboxed: it cannot write outside its own folders, and is told where it can",
        (!outsideIsOutside || (startEvent?.sandboxProbe === "EACCES" && readdirSync(outside).length === 0)) && /This machine sandboxes what you write\./.test(startEvent?.instructions || ""),
        { probe: startEvent?.sandboxProbe, outside, left: readdirSync(outside) },
      );
      check(
        "the daemon says its sessions are sandboxed, and that its home in the temporary folder is not kept from them",
        /sessions are sandboxed: they write only in their own folders \(Landlock ABI \d+\)/.test(daemonOut) && daemonOut.includes("the sandbox cannot keep sessions out of dutyboard's own folder"),
      );
    } else {
      check(
        "on a kernel without Landlock, the session runs unsandboxed, as decided, and is not told of a sandbox",
        startEvent?.sandboxProbe === "wrote" && !/sandboxes what you write/.test(startEvent?.instructions || "") && /sessions run without it/.test(daemonOut),
        startEvent?.sandboxProbe,
      );
    }
    check("the session is not offered duty_claim, and is offered duty_integrate", startEvent && !startEvent.tools.includes("duty_claim") && startEvent.tools.includes("duty_integrate"), startEvent?.tools);
    check(
      "it is connected to the board's MCP server, with this machine's secret and the board's settings",
      startEvent?.mcp?.helper?.command === "node" && startEvent.mcp.helper.env?.HELPER_TOKEN === helperSecretValue && startEvent.mcp.helper.env?.HELPER_MODE === "smoke",
      startEvent?.mcp,
    );
    check("and only to the servers the board names", startEvent?.strictMCP === true && !startEvent.mcp.absent, Object.keys(startEvent?.mcp || {}));
    check(
      "may use only the tools the board allows on it",
      startEvent?.allowedTools.includes("mcp__helper__ping") && !startEvent.allowedTools.includes("mcp__helper") && startEvent.allowedTools.includes("Bash"),
      startEvent?.allowedTools,
    );
    check("and is told what the server is for", /\*\*helper\*\* — A helper for the smoke test/.test(startEvent?.instructions || ""));
    const absentNoted = await until("mcp notice", async () => {
      const r = await call("/board/runners", { project_id: boardId }, human);
      return /"absent" needs Authorization/.test(r.runners[0]?.notice || "") && r.runners[0];
    }, 20_000);
    check("a server whose secret this machine lacks is left out, and the Machines page says why", !!absentNoted, absentNoted);
    check("as a notice, not a problem — the machine still works the board", absentNoted && !absentNoted.problem, absentNoted);
    check(
      "and the bridge refused claiming, another duty, and completing before integrating",
      doneEvent && doneEvent.guards.claim && doneEvent.guards.notMine && doneEvent.guards.early,
      doneEvent?.guards,
    );
    check(
      "the session is told the board's secrets and the command that gives one",
      /- `SMOKE_TOKEN` — A board secret for the smoke test\n/.test(startEvent?.instructions || "") && startEvent.instructions.includes(`"${bin}" with-secrets NAME`),
      startEvent?.instructions,
    );
    const given = doneEvent?.secrets?.given;
    check("a command given a board secret through with-secrets prints it masked", given?.code === 0 && given.stdout === "token=[secret:SMOKE_TOKEN]\n", given);
    const fileGiven = doneEvent?.secrets?.file;
    const filePath = (fileGiven?.stdout.match(/^path=(.+)$/m) || [])[1] || "";
    check(
      "a file secret is given as a path in the session's own folder, and its contents print masked",
      fileGiven?.code === 0 && fileGiven.stdout.startsWith("[secret:SMOKE_FILE]\npath=") && filePath.startsWith(join(home, "run", "secrets") + "/"),
      fileGiven,
    );
    check("and the file is gone once the command is", !!filePath && !existsSync(filePath) && !existsSync(dirname(filePath)));
    check(
      "and the value is nowhere in what the session read",
      !JSON.stringify(doneEvent?.secrets || {}).includes(boardSecretValue) && !JSON.stringify(doneEvent?.secrets || {}).includes("line one"),
    );
    const refused = doneEvent?.secrets?.refused;
    check("a name the board does not declare is refused, and the command does not run", refused?.code === 2 && /declares no secret NOPE/.test(refused.stderr) && !refused.stdout.includes("ran"), refused);
    const legacy = doneEvent?.secrets?.legacy;
    check("a previously stored padded value cannot be given to a new command", legacy?.code === 2 && /no value for LEGACY_FILE/.test(legacy.stderr) && legacy.stdout === "", legacy);
    check("the daemon logs the grant by name", /gave SMOKE_TOKEN to a command of "Add a hello file"/.test(daemonOut) && !daemonOut.includes(boardSecretValue));
    check("its work landed on the remote's main branch", sh("git", ["--git-dir", remote, "show", `main:work-${hello.duty_id}.txt`]).includes(hello.duty_id));
    check("and the outcome names the commit", done && done.outcome_summary.includes(doneEvent?.integrate?.commit || "missing"), done?.outcome_summary);
    const worktrees = () => (existsSync(join(worktreesRoot, boardId)) ? readdirSync(join(worktreesRoot, boardId)).filter((n) => !n.startsWith(".")) : []);
    await until("worktree removed", () => !worktrees().includes(hello.duty_id), 10_000);
    const sessionFolderGone = await until("file secrets folder removed", () => !!filePath && !existsSync(dirname(dirname(filePath))), 10_000);
    check("and so is the session's folder for file secrets, once its duty is done", !!sessionFolderGone);
    check("its worktree is gone once it is done", !worktrees().includes(hello.duty_id), worktrees());

    const beforeReport = sh("git", ["--git-dir", remote, "rev-parse", "main"]);
    const report = await call("/duty/enqueue", { project_id: boardId, title: "[report] Check README", brief: "Check whether README exists.", report: true }, human);
    const reportEvent = await until("report finished", () => events(log).find((e) => e.event === "report" && e.dutyId === report.duty_id));
    const reportStart = events(log).find((e) => e.event === "start" && e.dutyId === report.duty_id);
    check("the flag on a claim reaches the agent's report prompt", reportStart?.reportPrompt === true);
    check("a repository report integrates as a no-op", reportEvent?.integrate?.no_op === true && sh("git", ["--git-dir", remote, "rev-parse", "main"]) === beforeReport, reportEvent);
    const completedReport = await get(report.duty_id);
    check("the report finishes with its findings as the outcome", completedReport.status === "done" && completedReport.report === true && completedReport.outcome_summary === "README is present. Verified it in the worktree.", completedReport);

    // The same seal helper as the console, from an owner to a real machine.
    const backstopValue = "wrap1234";
    const backstopFile = backstopValue + "\n";
    const machine = await until("sealing key and secrets readiness", async () => {
      const m = (await call("/machines/list", {}, human)).machines.find((m) => m.machine_id === paired.machine_id);
      return m?.seal_key && m.readiness?.items?.some((it) => it.key === "board_secrets") ? m : null;
    }, 20_000);
    if (!machine) throw new Error("the emulator machine did not report a sealing key");
    const readBackstopFile = () => JSON.parse(readFileSync(join(home, "credentials.json"), "utf8"))[`secret:${boardId}:BACKSTOP_FILE`];
    async function sendBackstopFile(value) {
      const sealed = await sealSecrets(machine.seal_key, [{ board: boardId, name: "BACKSTOP_FILE", value }]);
      const requested = await call("/machine/request", { machine_id: paired.machine_id, kind: "board_secrets", sealed, seal_key: machine.seal_key }, human);
      const request = await until("sealed board secret settled", async () => {
        const { request } = await call("/machine/request/get", { request_id: requested.request.request_id }, human);
        return ["done", "failed"].includes(request.status) ? request : null;
      }, 30_000);
      return { request, sealed };
    }
    const { request: settled, sealed } = await sendBackstopFile(backstopFile);
    check("the sealed eight-character file secret is stored with its newline", settled?.status === "done" && readBackstopFile() === backstopFile && !sealed.includes(backstopValue));
    if (settled?.status !== "done") throw new Error("the sealed secret was not stored");
    for (const [label, value] of [["a padded short file", "qa12345\n"], ["a whitespace-only file", " \t\n \t\n \t"]]) {
      const { request: refused } = await sendBackstopFile(value);
      check(`the daemon refuses ${label} without overwriting the saved file`, refused?.status === "failed" && /shorter than 8/.test(refused.result) && readBackstopFile() === backstopFile);
    }

    const probe = await call("/duty/enqueue", { project_id: boardId, title: "[secret-backstops] Check session redaction", brief: "Exercise the daemon's secret backstops." }, human);
    const probeDuty = await until("redaction probe parked", async () => {
      const duty = await get(probe.duty_id);
      return duty.status === "needs_decision" ? duty : null;
    }, 30_000);
    const probes = events(log).filter((e) => e.event === "secret-backstops" && e.dutyId === probe.duty_id);
    const marker = "[secret:BACKSTOP_FILE]";
    const helperMarker = "[secret:helper/HELPER_TOKEN]";
    const clean = (text) => !text.includes(backstopValue) && !text.includes(helperSecretValue);
    check("the wrapper masks the file value when shell substitution removes the newline", probes.length === 3 && probes.every((e) => e.echoMasked));
    check("the bridge tells the agent about masking and refuses the raw inline attachment", probes.length === 3 && probes.every((e) => e.checkpointMasked && e.attachmentRefused));
    check("integration names the refused commit and file, and main never receives it",
      probes.length === 3 && probes.every((e) => e.integrationRefused) && !sh("git", ["--git-dir", remote, "ls-tree", "--name-only", "main"]).split("\n").includes("secret-probe.txt"));
    const probeThread = JSON.stringify((await call("/duty/thread", { duty_id: probe.duty_id }, human)).entries);
    check("the thread contains masked checkpoint and park text", !!probeDuty && clean(probeThread) && probeThread.includes("probe " + marker + " " + helperMarker) && probeDuty.last_question?.includes(marker));
    const logsDir = join(home, "logs", boardId, probe.duty_id);
    const logs = existsSync(logsDir) ? readdirSync(logsDir).filter((f) => f.endsWith(".jsonl")).map((f) => readFileSync(join(logsDir, f), "utf8")) : [];
    check("each daemon session log masks board and MCP values", logs.length === 3 && logs.every((text) => clean(text) && text.includes(marker) && text.includes(helperMarker)));
    const attachments = (await call("/duty/attachments", { duty_id: probe.duty_id }, human)).attachments;
    const artifact = attachments.find((a) => a.name === "session-log.jsonl");
    const attachment = artifact?.url ? await fetch(artifact.url, { signal: AbortSignal.timeout(10_000) }) : null;
    const attachedLog = attachment?.ok ? await attachment.text() : "";
    check("the only attachment is the same masked session log", attachments.length === 1 && clean(attachedLog) && attachedLog.includes(marker) && attachedLog.includes(helperMarker));
    check("the daemon log masks activity, the last outcome and MCP tool denials", clean(daemonOut) && daemonOut.includes("trace " + marker) && daemonOut.includes("probe " + marker) && daemonOut.includes("trace " + helperMarker));
    if (probeDuty) await call("/duty/delete", { duty_id: probe.duty_id, confirm: probe.duty_id }, human);

    // No change event is published at expiry: the daemon must wake itself, not wait for fallback.
    const retry = await call("/duty/enqueue", { project_id: boardId, title: "One-time delayed retry", brief: "Finish this retry once.", priority: "delayed", delay_seconds: 4 }, human);
    const retryDone = await until("short delayed retry", async () => {
      const duty = await get(retry.duty_id);
      return duty.status === "done" && duty;
    }, 30_000);
    const retryStart = events(log).find(e => e.event === "start" && e.dutyId === retry.duty_id);
    check("delayed retry dispatches without the fallback poll", !!retryDone && Date.now() - retry.eligible_at < 30_000, retryDone);
    check("retry never starts before eligibility", retryStart?.at >= retry.eligible_at, retryStart?.at);
    check("retry keeps its original deadline", retryDone?.eligible_at === retry.eligible_at, retryDone);
    check("retry starts exactly once", !!retryStart && events(log).filter(e => e.event === "start" && e.dutyId === retry.duty_id).length === 1);

    // --- one duty, both of the board's repositories -----------------------------------
    check("setup opened the board's other repository too", events(log).some((e) => e.event === "start" && e.dutyId === link.setup_duty_id && /\*\*tools\*\* — .*open at/.test(e.instructions || "")));
    const multi = await call("/duty/enqueue", { project_id: boardId, title: "[multi] Change both repositories", brief: "One line in each." }, human);
    const multiDone = await until("multi done", async () => (await get(multi.duty_id)).status === "done", 60_000);
    const multiEvent = await until("multi event", () => events(log).find((e) => e.event === "multi" && e.dutyId === multi.duty_id), 10_000);
    check(
      "a duty opens the other repository on its own branch",
      multiEvent && !multiEvent.openError && multiEvent.opened?.path?.endsWith(`${multi.duty_id}@tools`) && multiEvent.otherBranch === `duty/${multi.duty_id}`,
      multiEvent,
    );
    check(
      "and integrating lands both, the main repository first",
      !!multiDone && multiEvent?.integrate?.ok && multiEvent.integrate.repos?.map((r) => r.repo).join(",") === ",tools",
      multiEvent?.integrate || multiEvent?.integrateError,
    );
    check(
      "each on its own main branch",
      sh("git", ["--git-dir", remote, "show", `main:multi-${multi.duty_id}.txt`]).includes("main side") && sh("git", ["--git-dir", toolsRemote, "show", `main:multi-${multi.duty_id}.txt`]).includes("tools side"),
    );
    await until("multi worktrees removed", () => !worktrees().some((n) => n.startsWith(multi.duty_id)), 10_000);
    check("and both of its worktrees are gone once it is done", !worktrees().some((n) => n.startsWith(multi.duty_id)), worktrees());
    const boardFolder = join(work, "projects", boardId);
    const clones = existsSync(boardFolder) ? readdirSync(boardFolder).filter((n) => n.startsWith("remote-")) : [];
    check("the daemon worked from its own clone, in its projects folder", clones.length === 1 && existsSync(join(boardFolder, "local")), readdirSync(boardFolder));
    check("and never touched the person's checkout", !sh("git", ["branch", "--list", "duty/*"], linked), sh("git", ["branch", "--list"], linked));
    check("commits are made as the board's author", sh("git", ["--git-dir", remote, "log", "-1", "--format=%ae", "main"]) === "runner-bot@example.com");

    // --- the clocks a board keeps time by ---------------------------------------
    //
    // A board's function cannot convert a timezone to an offset — the runtime under it has no
    // timezone support — so it stores a number and trusts a machine to keep it right. This
    // machine can: Go carries the timezone database. Set one deliberately wrong and watch the
    // daemon put it back, which is what keeps "9am every Monday" at 9am through a clock change.
    // Adelaide is +9:30 or +10:30, so a wrong answer cannot pass by rounding to the hour.
    const zone = "Australia/Adelaide";
    const right = tzOffsetMinutes(zone);
    const recurring = await call(
      "/schedules/create",
      { project_id: boardId, title: "Weekly sweep", brief: "Look over the board.", cron: "0 9 * * 1", tz: zone, offset_min: 0 },
      human,
    );
    const corrected = await until("zone corrected", async () => {
      const list = await call("/schedules/list", { project_id: boardId }, human);
      const row = list.schedules.find((x) => x.schedule_id === recurring.schedule.schedule_id);
      return row && row.offset_min !== 0 ? row : null;
    }, 30_000);
    check("the daemon corrects the offset a board keeps a recurring duty on", corrected?.offset_min === right, { got: corrected?.offset_min, want: right });
    const due = corrected && new Date(corrected.next_due_at);
    const wantMinute = (9 * 60 - right + 1440) % 1440;
    check(
      "and the run moves, so the hour asked for is the hour it happens",
      due && due.getUTCHours() * 60 + due.getUTCMinutes() === wantMinute,
      { at: due && due.toISOString(), want: `${String(Math.floor(wantMinute / 60)).padStart(2, "0")}:${String(wantMinute % 60).padStart(2, "0")} UTC` },
    );

    // --- parked, answered, resumed ----------------------------------------------
    const parked = await until("parked", async () => {
      const d = await get(park.duty_id);
      return d.status === "needs_decision" && d;
    });
    check("a session parks its duty on a question", !!parked, parked);
    check("and the duty is kept for this machine", parked?.affinity?.machine_id === paired.machine_id, parked?.affinity);
    check("its worktree waits, with the uncommitted file in it", existsSync(join(worktreesRoot, boardId, park.duty_id, "half-done.txt")));
    const firstSession = events(log).find((e) => e.event === "start" && e.dutyId === park.duty_id)?.session;
    await call("/duty/resolve", { duty_id: park.duty_id, resolution_text: "Green." }, human);
    const resumedDone = await until("resumed and done", async () => (await get(park.duty_id)).status === "done", 60_000);
    const resumedStart = events(log).find((e) => e.event === "start" && e.dutyId === park.duty_id && e.resumed);
    check("answered, it is resumed and finished", !!resumedDone);
    check("in the same conversation", resumedStart?.session === firstSession, { first: firstSession, resumed: resumedStart?.session });
    check("and the same folder: the file it left there landed too", sh("git", ["--git-dir", remote, "show", "main:half-done.txt"]).includes("colour"));

    // --- parked behind a duty already on the board (duty_set_blocker) -------------
    const prior = await call("/duty/enqueue", { project_id: boardId, title: "Land the schema", brief: "Not started yet.", priority: "delayed", delay_seconds: 3600 }, human);
    const dependent = await call("/duty/enqueue", { project_id: boardId, title: `[wait-for ${prior.duty_id}] Read the schema`, brief: "Needs the schema first." }, human);
    // The duty is blocked the moment the link lands; the session writes what it saw only once the
    // link's reply reaches it. Wait for both, or the log is read before the session has written it.
    const behind = await until("parked behind the other duty", async () => {
      const d = await get(dependent.duty_id);
      return d.status === "blocked" && events(log).some((e) => e.event === "waiting" && e.dutyId === dependent.duty_id) && d;
    });
    const waitingEvent = events(log).find((e) => e.event === "waiting" && e.dutyId === dependent.duty_id);
    check("a session parks its duty behind one already on the board", behind?.blocked_by === prior.duty_id && waitingEvent?.listed && !waitingEvent.error, { behind, waitingEvent });
    check("signed by the daemon and kept for this machine", behind?.affinity?.machine_id === paired.machine_id &&
      (await call("/duty/thread", { duty_id: dependent.duty_id, limit: 100 }, human)).entries.some((e) => e.metadata?.blocked_by === prior.duty_id && e.author_id !== "someone/else" && e.message.endsWith("It lands the schema this reads.")), behind?.affinity);
    check("but may not link two duties that are not its own", /may only link its own duty/.test(waitingEvent?.others || "") && (await get(prior.duty_id)).status === "queued", waitingEvent?.others);
    check("its worktree waits, with the draft in it", existsSync(join(worktreesRoot, boardId, dependent.duty_id, "waiting-draft.txt")));
    await call("/duty/update", { duty_id: prior.duty_id, status: "done" }, human);
    check("when the other duty is done, it is resumed and finished", !!await until("dependent resumed and done", async () => (await get(dependent.duty_id)).status === "done", 60_000));
    check("in the same folder: the draft landed", sh("git", ["--git-dir", remote, "show", "main:waiting-draft.txt"]).includes("waiting for the other duty"));
    check("as the same conversation", events(log).some((e) => e.event === "start" && e.dutyId === dependent.duty_id && e.resumed));

    await call("/projects/profile", { project_id: boardId, runner: { parallel: 2 } }, human);
    const idleRetry = await call("/duty/enqueue", { project_id: boardId, title: "[idle-retry] Resume unfinished work", brief: "Keep the draft." }, human);
    await until("plain park on an empty board", async () => (await get(idleRetry.duty_id)).status === "blocked");
    const pollBoard = async () => (await call("/machine/poll", {}, paired.machine_key)).boards.find(b => b.project_id === boardId);
    check("the first empty poll leaves a fresh plain park blocked", !(await pollBoard()).runnable.length && (await get(idleRetry.duty_id)).status === "blocked");
    const prerequisite = await call("/duty/enqueue", { project_id: boardId, title: "[hold-for-test] Piece one", brief: "Wait for the fixture." }, human);
    await until("first piece running", () => events(log).some(e => e.event === "holding" && e.dutyId === prerequisite.duty_id));
    const sibling = await call("/duty/enqueue", { project_id: boardId, title: "[idle-retry] Piece two", brief: "Park while piece one runs." }, human);
    check("the sibling parks from the second lane", !!await until("sibling parked", async () => (await get(sibling.duty_id)).status === "blocked"));
    // Seed the sibling chain as rows from before plain parks recorded their timestamp.
    const stamp = Date.now();
    const legacyPieces = [1, 2].map(n => ({
      key: dutyId(),
      data: { project_id: boardId, owner_uid: signup.user.uid,
        title: n === 1 ? "[hold-for-test] Legacy prerequisite" : "Legacy dependent", brief: "Finish this piece.",
        priority: "backlog", prio_rank: 2, status: "blocked", created_at: stamp + n, updated_at: stamp },
    }));
    const seeded = await fetch(`${BASE}/v1/datastore/${process.env.DUTYBOARD_DATASTORE || "dutyboard"}/ns/_default/col/duties/documents`, {
      method: "POST", headers: { authorization: "Bearer dev", "content-type": "application/json" },
      body: JSON.stringify({ documents: legacyPieces }),
    });
    if (!seeded.ok) throw new Error(`seeding legacy sibling chain returned ${seeded.status}`);
    const busy = await pollBoard();
    check("a free second lane leaves legacy parks blocked while a prerequisite is active",
      busy.parallel === 2 && busy.active.some(d => d.duty_id === prerequisite.duty_id) && !busy.runnable.length);
    const release = id => writeFileSync(join(worktreesRoot, boardId, id, "release-fixture"), "continue");
    release(prerequisite.duty_id);
    const retried = await until("plain park resumes on an idle board", async () => (await get(idleRetry.duty_id)).status === "done", 60_000);
    const retryStarts = events(log).filter(e => e.event === "start" && e.dutyId === idleRetry.duty_id);
    check("an idle retry finishes in its original session with its draft intact",
      retried && retryStarts.length === 2 && retryStarts[1].resumed && retryStarts[1].session === retryStarts[0].session &&
      sh("git", ["--git-dir", remote, "show", `main:idle-retry-${idleRetry.duty_id}.txt`]) === idleRetry.duty_id);

    check("the sibling resumes after its prerequisite lands", !!await until("sibling finished", async () => (await get(sibling.duty_id)).status === "done"));
    await until("legacy prerequisite running", () => events(log).some(e => e.event === "holding" && e.dutyId === legacyPieces[0].key));
    check("a chained legacy dependent waits through the first legacy piece's session",
      !(await pollBoard()).runnable.length && (await get(legacyPieces[1].key)).status === "blocked");
    release(legacyPieces[0].key);
    check("the next drain runs the legacy dependent", !!await until("legacy chain finished", async () => (await get(legacyPieces[1].key)).status === "done"));
    await call("/projects/profile", { project_id: boardId, runner: { parallel: 1 } }, human);

    // --- keeps stopping ---------------------------------------------------------
    const crash = await call("/duty/enqueue", { project_id: boardId, title: "[crash] Fall over", brief: "Every session dies." }, human);
    const gaveUp = await until("crash parked", async () => {
      const d = await get(crash.duty_id);
      return d.status === "needs_decision" && d;
    });
    check(`a session that keeps stopping is tried ${3} times`, events(log).filter((e) => e.event === "crash" && e.dutyId === crash.duty_id).length === 3);
    check("then put to a person, with its log attached", !!gaveUp && gaveUp.attachment_count === 1 && /stopped before finishing/.test(gaveUp.last_question || ""), gaveUp);
    await call("/duty/delete", { duty_id: crash.duty_id, confirm: crash.duty_id }, human);

    // --- deleted mid-session ----------------------------------------------------
    const slow = await call("/duty/enqueue", { project_id: boardId, title: "[slow] Take forever", brief: "Sleeps." }, human);
    await until("slow started", () => events(log).some((e) => e.event === "slow-start" && e.dutyId === slow.duty_id));
    const nowLine = await until("activity reported", async () => {
      const r = await call("/board/runners", { project_id: boardId }, human);
      return (r.runners[0]?.runs || []).find((x) => x.duty_id === slow.duty_id && /run_tests/.test(x.detail || ""));
    }, 15_000);
    check("the board shows what a session is doing right now", !!nowLine, nowLine);
    await call("/duty/delete", { duty_id: slow.duty_id, confirm: slow.duty_id }, human);
    const removed = await until("slow worktree removed", () => !worktrees().includes(slow.duty_id), 20_000);
    check("deleting a duty stops its session and removes its worktree", !!removed && !events(log).some((e) => e.event === "slow-end"), worktrees());

    // --- cancelled mid-session, and while parked ---------------------------------
    const thread = async (id) => (await call("/duty/thread", { duty_id: id, limit: 50 }, human)).entries.map((e) => e.message).join("\n");
    const stray = await call("/duty/enqueue", { project_id: boardId, title: "[slow][stray] Start a server and take forever", brief: "Sleeps." }, human);
    const strayStart = await until("stray started", () => events(log).find((e) => e.event === "stray-start" && e.dutyId === stray.duty_id));
    await call("/duty/cancel", { duty_id: stray.duty_id, reason: "changed my mind" }, human);
    const strayGone = await until("cancelled worktree removed", () => !worktrees().includes(stray.duty_id), 20_000);
    const cancelledRow = await get(stray.duty_id);
    check("cancelling a duty fails it, saying who and why", cancelledRow.status === "failed" && /Cancelled by .*changed my mind/.test(cancelledRow.outcome_summary || ""), cancelledRow);
    check("it stops the session and removes its worktree", !!strayGone && !events(log).some((e) => e.event === "slow-end" && e.dutyId === stray.duty_id), worktrees());
    const strayAlive = () => {
      try {
        process.kill(strayStart.pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    check("and ends what the session started outside its process group", !strayAlive(), strayStart.pid);
    if (strayAlive()) process.kill(strayStart.pid, "SIGKILL");
    check("the machine says so on the duty", !!(await until("stop noted", async () => /Stopped this duty's session on .*removed its worktree/.test(await thread(stray.duty_id)), 20_000)));

    const parkedAway = await call("/duty/enqueue", { project_id: boardId, title: "[park] Then never mind", brief: "Ask, then do it." }, human);
    await until("parked before cancelling", async () => (await get(parkedAway.duty_id)).status === "needs_decision");
    check("a parked duty's worktree is kept", worktrees().includes(parkedAway.duty_id), worktrees());
    // The session can still be writing its last word on the duty as it parks: a cancel that meets
    // that write is refused as a concurrent write ("try again"), and a person tries again.
    for (let attempt = 1; ; attempt++) {
      try {
        await call("/duty/cancel", { duty_id: parkedAway.duty_id }, human);
        break;
      } catch (err) {
        if (attempt >= 3 || !/→ 409 .*"concurrent_write":true/.test(err.message)) throw err;
        await sleep(500);
      }
    }
    const parkedGone = await until("parked worktree removed", () => !worktrees().includes(parkedAway.duty_id), 20_000);
    check("cancelling a parked duty removes the worktree it was keeping", !!parkedGone, worktrees());
    // Which note the machine leaves depends on whether the session had ended when the cancel came:
    // it stopped the session and removed the worktree, or it removed the worktree it was keeping.
    check("and says that too", !!(await until("removal noted", async () => /Removed this duty's worktree on |Stopped this duty's session on .*removed its worktree/.test(await thread(parkedAway.duty_id)), 20_000)),
      daemonOut.split("\n").filter((l) => l.includes(parkedAway.duty_id)).slice(-12).join("\n"));

    // --- a board of one-off tasks: files in, files out, no repository ------------
    const errands = `errands-${Date.now().toString(36)}`;
    await call("/projects/create", { name: "Errands", project_id: errands, profile: { workspace: "files", description: "Things to print." }, runner: { parallel: 1, agent: "claude-code" } }, human);
    const putOn = await call("/machine/request", { machine_id: paired.machine_id, project_id: errands }, human);
    const ready = await until("errands ready", async () => {
      const m = (await call("/machines/list", {}, human)).machines[0];
      return m.links.some((l) => l.project_id === errands) && m;
    }, 30_000);
    check("a board with no repository is put on a machine from the console", !!ready, putOn);
    // Filed the way the console files it: the duty first, its file a moment later.
    const task = await call("/duty/enqueue", { project_id: errands, title: "Make the menu printable", brief: "Black on white.", expect_files: 1 }, human);
    await sleep(2000);
    await call("/duty/attach", { duty_id: task.duty_id, name: "menu.txt", content_type: "text/plain", content_base64: Buffer.from("black on white").toString("base64") }, human);
    const taskDone = await until("task done", async () => {
      const d = await get(task.duty_id);
      return d.status === "done" && d;
    }, 60_000);
    const worked = await until("files event", () => events(log).find((e) => e.event === "files" && e.dutyId === task.duty_id), 10_000);
    check("the runner waits for the file still on its way, and hands it to the session in in/", worked && worked.inputs.join() === "menu.txt", worked);
    check("the session is not offered duty_integrate, and completes without it", worked && !worked.offeredIntegrate && !worked.completeError, worked);
    const files = (await call("/duty/attachments", { duty_id: task.duty_id }, human)).attachments;
    const made = files.find((f) => f.name === "menu-printable.txt");
    const madeBody = made && made.url ? await fetch(made.url).then((r) => r.text()) : null;
    check("what it put in out/ is on the duty, made by the agent", made && made.author_type === "agent" && madeBody === "BLACK ON WHITE", { files, madeBody });
    const scan = files.find((f) => f.name === "scan.pdf");
    check("a file too big to send inline is uploaded too, as a PDF", scan && scan.size === 3 * 1024 * 1024 + 9 && scan.content_type === "application/pdf" && !scan.pending, scan);
    check("and the outcome names them", taskDone && /Attached: menu-printable\.txt, scan\.pdf/.test(taskDone.outcome_summary), taskDone?.outcome_summary);
    await until("task folder removed", () => !existsSync(join(worktreesRoot, errands, task.duty_id)), 10_000);
    check("its folder is gone once it is done", !existsSync(join(worktreesRoot, errands, task.duty_id)));

    for (const filedAsReport of [true, false]) {
      const title = filedAsReport ? "[report] Report with evidence" : "[report] [mark-on-complete] Report with evidence";
      const filed = await call("/duty/enqueue", { project_id: errands, title, brief: "Submit the full summary and its evidence.", report: filedAsReport }, human);
      const event = await until("files report finished", () => events(log).find((e) => e.event === "report" && e.dutyId === filed.duty_id), 30_000);
      const saved = await get(filed.duty_id);
      check(`${title} keeps the full 4000-character summary`, event && !event.completeError && saved.status === "done" && saved.report === true && saved.outcome_summary === "a".repeat(4000), { status: saved.status, length: saved.outcome_summary?.length, error: event?.completeError });
      const evidence = (await call("/duty/attachments", { duty_id: filed.duty_id }, human)).attachments;
      const evidenceBody = evidence[0]?.url ? await fetch(evidence[0].url).then((r) => r.text()) : null;
      check(`${title} attaches the evidence once`, evidence.length === 1 && evidence[0].name === "evidence.txt" && evidenceBody === "Evidence for the report.\n", { names: evidence.map((f) => f.name), evidenceBody });
      if (saved.status !== "done") await call("/duty/cancel", { duty_id: filed.duty_id }, human);
    }

    // --- deploying to altengine through the daemon -------------------------------
    await call("/projects/profile", { project_id: boardId, profile: { deploy: { method: "altengine", altengine_instances: ["runner-fns"] } } }, human);
    await sleep(3000); // the daemon reloads the profile from the board event
    const ship = await call("/duty/enqueue", { project_id: boardId, title: "[deploy] Ship a function", brief: "Deploy it." }, human);
    const shipDone = await until("deploy done", async () => (await get(ship.duty_id)).status === "done", 60_000);
    if (!shipDone) {
      console.log("      duty:", JSON.stringify(await get(ship.duty_id)));
      console.log("      poll:", JSON.stringify(await call("/machine/poll", {}, paired.machine_key)));
    }
    const shipped = await until("deploy event", () => events(log).find((e) => e.event === "deploy" && e.dutyId === ship.duty_id), 10_000);
    check("a board that deploys to altengine offers the session the deploy tools", shipped?.offered === true, shipped);
    check("which refuse an instance the board does not allow, and a file outside the worktree", shipped?.refused === true && shipped?.escaped === true, shipped);
    check("and deploy to one it does, with the daemon's key", !!shipped?.deployed?.version && !shipped.deployError, shipped);
    const fns = await fetch(`${BASE}/v1/functions/runner-fns`, { headers: { authorization: "Bearer dev" } }).then((r) => r.json());
    check("the function is live on altengine", (fns.functions || []).some((f) => f.name === "hello"), fns);

    // --- CI that nobody can watch here -------------------------------------------
    // The daemon asks the GitHub CLI, which here is signed out: the duty must say its CI was not seen.
    await call("/projects/profile", { project_id: boardId, profile: { deploy: { method: "ci", workflow: "deploy.yml" } } }, human);
    await sleep(3000);
    const viaCI = await call("/duty/enqueue", { project_id: boardId, title: "Change something CI ships", brief: "Anything." }, human);
    await until("ci duty done", async () => (await get(viaCI.duty_id)).status === "done", 60_000);
    const unwatched = /^CI \(deploy\.yml\) deploys [0-9a-f]{12}; not watched, because the GitHub CLI/;
    const noted = await until("ci note", async () => {
      const t = await call("/duty/thread", { duty_id: viaCI.duty_id, limit: 50 }, human);
      return t.entries.find((e) => unwatched.test(e.message));
    }, 20_000);
    check("a push-to-deploy board says on the duty when its CI could not be watched", !!noted, noted);

    // --- a board that checks each deploy before a duty is done --------------------
    {
      const thread = async (id) => (await call("/duty/thread", { duty_id: id, limit: 100 }, human)).entries.map((e) => e.message);
      const sessions = (id) => events(log).filter((e) => e.event === "start" && e.dutyId === id).length;
      const worktree = (id) => join(worktreesRoot, boardId, id);
      const fixes = async () => (await call("/duty/list", { project_id: boardId, status: "any", limit: 50 }, human)).duties.filter((d) => /^Fix the failed deploy/.test(d.title));
      const checksItem = (await call("/machines/list", {}, human)).machines.find((x) => x.machine_id === paired.machine_id)?.readiness?.items?.find((it) => it.key === "deploy_checks");
      check("the machine says it holds duties for their deploy", checksItem?.state === "ok" && checksItem.needed === false, checksItem);

      // With the GitHub CLI signed in but the box not ticked, nothing is held.
      scriptGH({ auth: true, runs: [{ id: 70, path: ".github/workflows/deploy.yml", status: "completed", conclusion: "success" }] });
      const unticked = await call("/duty/enqueue", { project_id: boardId, title: "[deploy-check] Ship without the box", brief: "Anything." }, human);
      await until("unticked duty done", async () => (await get(unticked.duty_id)).status === "done", 60_000);
      const untickedEvent = await until("unticked event", () => events(log).find((e) => e.event === "deploy-landed" && e.dutyId === unticked.duty_id), 10_000);
      const watched = await until("unticked deploy note", async () => (await thread(unticked.duty_id)).find((m) => /^Deployed: deploy\.yml passed for [0-9a-f]{12} — /.test(m)), 20_000);
      check(
        "until the owner ticks the box, a landing completes at once and its deploy is only noted",
        untickedEvent && !untickedEvent.completeError && !/Not done yet/.test(untickedEvent.reply) && untickedEvent.waits === false && sessions(unticked.duty_id) === 1 && !!watched,
        { untickedEvent, watched },
      );

      // Ticked: the landing is held while its deploy runs.
      scriptGH({ auth: true, runs: [{ id: 71, path: ".github/workflows/deploy.yml", status: "in_progress" }] });
      await call("/projects/profile", { project_id: boardId, profile: { deploy: { method: "ci", workflow: "deploy.yml", check_after: true, check_note: "The smoke page shows the new build." } } }, human);
      await sleep(3000);
      const checked = await call("/duty/enqueue", { project_id: boardId, title: "[deploy-check] Ship and check", brief: "Anything." }, human);
      const held = await until("held for its deploy", async () => {
        const d = await get(checked.duty_id);
        return d.status === "blocked" && d.waiting_on === "deploy" && d;
      }, 60_000);
      const landedEvent = await until("landed event", () => events(log).find((e) => e.event === "deploy-landed" && e.dutyId === checked.duty_id), 10_000);
      const commit = landedEvent?.integrate?.commit || "";
      check(
        "with the box ticked, a landing CI deploys is not done: the duty waits, Blocked, with what its session said",
        held && held.wake_at > Date.now() && held.pending_outcome === `Added work-${checked.duty_id}.txt in ${commit}` && !held.outcome_summary,
        held,
      );
      check(
        "the session was told so before it landed, and told to stop when its complete was held",
        landedEvent?.waits === true && !landedEvent.completeError && landedEvent.again === landedEvent.reply &&
          landedEvent.reply === `Not done yet: this board checks each deploy before a duty is done. The runner is following deploy.yml for ${commit.slice(0, 12)} and will wake this conversation with its outcome. Stop now.`,
        landedEvent,
      );
      const stillHeld = await get(checked.duty_id);
      check("completing again while it waits finishes nothing: the duty still waits", stillHeld.status === "blocked" && stillHeld.waiting_on === "deploy" && !stillHeld.outcome_summary, stillHeld);
      check("the work is on the main branch, and its worktree waits for the wake", sh("git", ["--git-dir", remote, "show", `main:work-${checked.duty_id}.txt`]).includes("done for") && existsSync(worktree(checked.duty_id)));
      const followed = await until("the run listed", () => events(ghLog).find((e) => e.commit === commit), 20_000);
      check("the daemon follows the landed commit's runs", !!followed, events(ghLog).slice(-3));
      // Another duty is worked, and lands, while this one waits: a waiting duty holds no lane.
      const meanwhile = await call("/duty/enqueue", { project_id: boardId, title: "[deploy-check] [long-summary] Work while a deploy is followed", brief: "Anything." }, human);
      const meanwhileLanded = await until("meanwhile duty landed", () => events(log).find((e) => e.event === "deploy-landed" && e.dutyId === meanwhile.duty_id), 60_000);
      check("a duty waiting for its deploy holds no lane: the next one is worked meanwhile", !!meanwhileLanded && (await get(checked.duty_id)).status === "blocked", meanwhileLanded);
      const longHeld = await until("meanwhile duty held", async () => {
        const d = await get(meanwhile.duty_id);
        return d.waiting_on === "deploy" && d;
      }, 20_000);
      check("a summary of 4000 characters is kept whole while its duty waits", longHeld?.pending_outcome === "é".repeat(3999) + "!", longHeld?.pending_outcome?.length);

      // The deploy finishes: the same conversation is woken with how it went.
      scriptGH({ auth: true, runs: [{ id: 71, path: ".github/workflows/deploy.yml", status: "completed", conclusion: "success" }] });
      const wokenEvent = await until("woken event", () => events(log).find((e) => e.event === "deploy-woken" && e.dutyId === checked.duty_id), 60_000);
      const passed71 = `Deployed: deploy.yml passed for ${commit.slice(0, 12)} — https://github.example/smoke/actions/runs/71`;
      check(
        "when the deploy settles the same conversation is resumed, with the report, what to check and its earlier summary",
        wokenEvent?.resumed === true && wokenEvent.session === landedEvent?.session && wokenEvent.deployReport === passed71 && wokenEvent.unlandedRefused === true && wokenEvent.integrate?.no_op === true &&
          wokenEvent.checkNote === "The smoke page shows the new build." && wokenEvent.earlier === `Added work-${checked.duty_id}.txt in ${commit}`,
        wokenEvent,
      );
      const checkedDone = await until("checked duty done", async () => {
        const d = await get(checked.duty_id);
        return d.status === "done" && d;
      }, 30_000);
      check("and its complete, with nothing new landed, finishes the duty", checkedDone?.outcome_summary === "Checked the deployed work: it is live." && !wokenEvent?.completeError && !checkedDone.waiting_on && !checkedDone.pending_outcome, checkedDone);
      await sleep(5000); // long enough for a second watch of the finished duty to have noted the run again
      const checkedThread = await thread(checked.duty_id);
      check(
        "the thread says it waited, how the deploy went, and that it was woken, once each",
        checkedThread.filter((m) => m.startsWith("Landed; waiting for its deploy (deploy.yml for ")).length === 1 &&
          checkedThread.filter((m) => m === passed71).length === 1 &&
          checkedThread.filter((m) => m === `Its deploy has settled; woken to check it. ${passed71}`).length === 1,
        checkedThread,
      );
      check("in two sessions, and its worktree is gone once it is done", sessions(checked.duty_id) === 2 && !existsSync(worktree(checked.duty_id)), sessions(checked.duty_id));
      const meanwhileDone = await until("meanwhile duty done", async () => (await get(meanwhile.duty_id)).status === "done", 60_000);
      // The session writes its event after its complete is answered: the board can say done first.
      const meanwhileWoken = await until("meanwhile duty's woken event", () => events(log).find((e) => e.event === "deploy-woken" && e.dutyId === meanwhile.duty_id), 10_000);
      check("and the duty that landed meanwhile is woken for its own commit, and finished", !!meanwhileDone && meanwhileWoken?.deployReport?.includes(meanwhileLanded?.integrate?.commit?.slice(0, 12)));

      // Nothing deploys: the duty is completed with what its session said, and no second session.
      scriptGH({ auth: true, runs: [{ id: 72, path: ".github/workflows/ci.yml", status: "completed", conclusion: "success" }] });
      const quiet = await call("/duty/enqueue", { project_id: boardId, title: "[deploy-check] Change nothing that ships", brief: "Anything." }, human);
      const quietDone = await until("nothing deployed", async () => {
        const d = await get(quiet.duty_id);
        return d.status === "done" && d;
      }, 60_000);
      const quietEvent = await until("the quiet duty's landed event", () => events(log).find((e) => e.event === "deploy-landed" && e.dutyId === quiet.duty_id), 10_000);
      const quietCommit = quietEvent?.integrate?.commit || "";
      check(
        "a landing no workflow starts for is completed with no second session, saying so",
        quietDone?.outcome_summary === `Added work-${quiet.duty_id}.txt in ${quietCommit}\n\nNothing to deploy for ${quietCommit.slice(0, 12)}: deploy.yml did not start for this commit.` &&
          /^Not done yet/.test(quietEvent?.reply || "") && sessions(quiet.duty_id) === 1 && !events(log).some((e) => e.event === "deploy-woken" && e.dutyId === quiet.duty_id),
        { quietDone, quietEvent },
      );
      const quietGone = await until("quiet worktree removed", () => !existsSync(worktree(quiet.duty_id)), 10_000);
      check("and the machine removes its worktree, as for any finished duty", !!quietGone);
      // That landing is still watched for a late run; the runs scripted from here on are not its.
      const commits = { [quietCommit]: [] };

      // A deploy that fails wakes the duty that broke it, with the log; its fix is held and followed too.
      scriptGH({ auth: true, commits, runs: [{ id: 73, path: ".github/workflows/deploy.yml", status: "in_progress" }] });
      const broken = await call("/duty/enqueue", { project_id: boardId, title: "[deploy-check] [deploy-fix] Ship something that breaks the deploy", brief: "Anything." }, human);
      const brokenCommit = (await until("broken landed", () => events(log).find((e) => e.event === "deploy-landed" && e.dutyId === broken.duty_id), 60_000))?.integrate?.commit || "";
      // Its run fails; whatever lands next is deploying.
      commits[brokenCommit] = [{ id: 73, path: ".github/workflows/deploy.yml", status: "completed", conclusion: "failure" }];
      scriptGH({ auth: true, commits, runs: [{ id: 74, path: ".github/workflows/deploy.yml", status: "in_progress" }], log: "deploy\tUpload\tError: the bucket refused the upload" });
      const fixedEvent = await until("fix landed", () => events(log).find((e) => e.event === "deploy-fixed" && e.dutyId === broken.duty_id), 60_000);
      check(
        "a failed deploy wakes the duty that landed it, with the failing steps",
        fixedEvent?.resumed === true &&
          fixedEvent.deployReport === `deploy.yml failed for ${brokenCommit.slice(0, 12)} (https://github.example/smoke/actions/runs/73). Failing steps (tail):\n\`\`\`\ndeploy\tUpload\tError: the bucket refused the upload\n\`\`\``,
        fixedEvent,
      );
      const fixCommit = fixedEvent?.integrate?.commit || "";
      check(
        "the fix it lands is held and followed again",
        !!fixCommit && fixCommit !== brokenCommit && !!fixedEvent?.reply?.includes(`following deploy.yml for ${fixCommit.slice(0, 12)}`) && (await get(broken.duty_id)).status === "blocked",
        fixedEvent,
      );
      scriptGH({ auth: true, commits, runs: [{ id: 74, path: ".github/workflows/deploy.yml", status: "completed", conclusion: "success" }] });
      const rewoken = await until("woken after the fix", () => events(log).find((e) => e.event === "deploy-woken" && e.dutyId === broken.duty_id), 60_000);
      const brokenDone = await until("broken duty done", async () => (await get(broken.duty_id)).status === "done", 30_000);
      check(
        "and the duty is done once the fixed deploy is checked, in the same conversation throughout",
        !!brokenDone && !!rewoken && rewoken.session === fixedEvent?.session && rewoken.deployReport === `Deployed: deploy.yml passed for ${fixCommit.slice(0, 12)} — https://github.example/smoke/actions/runs/74` && sessions(broken.duty_id) === 3,
        rewoken,
      );
      check("no separate duty was filed to fix the deploy of a duty that was held", (await fixes()).length === 0, await fixes());

      // A session lands again while its complete is being asked for: the GitHub CLI is slow to say
      // it is signed in, and the board refuses that complete. The second landing waits for the
      // answer, and the next complete holds the duty for it — not for the first landing alone.
      scriptGH({ auth: true, auth_wait: log + ".gh-auth", commits, runs: [{ id: 75, path: ".github/workflows/deploy.yml", status: "in_progress" }] });
      const overlap = await call("/duty/enqueue", { project_id: boardId, title: "[deploy-check] [deploy-overlap] Land again while a complete is asked", brief: "Anything." }, human);
      const overlapEvent = await until("landed twice", () => events(log).find((e) => e.event === "deploy-overlap" && e.dutyId === overlap.duty_id), 90_000);
      const laterCommit = overlapEvent?.second?.commit || "";
      check(
        "a landing that arrives while a complete is being asked for waits for the board's answer to it",
        overlapEvent?.entered === true && overlapEvent.refused === true && overlapEvent.order?.join(",") === "complete,integrate" && overlapEvent.second?.ok === true &&
          !!laterCommit && laterCommit !== overlapEvent.first?.commit,
        overlapEvent,
      );
      const overlapHeld = await get(overlap.duty_id);
      check(
        "and the next complete holds the duty for the later landing, which no earlier hold had seen",
        overlapEvent?.reply === `Not done yet: this board checks each deploy before a duty is done. The runner is following deploy.yml for ${laterCommit.slice(0, 12)} and will wake this conversation with its outcome. Stop now.` &&
          overlapHeld.status === "blocked" && overlapHeld.waiting_on === "deploy",
        { reply: overlapEvent?.reply, status: overlapHeld.status },
      );
      scriptGH({ auth: true, commits, runs: [{ id: 75, path: ".github/workflows/deploy.yml", status: "completed", conclusion: "success" }] });
      const overlapWoken = await until("woken for the later landing", () => events(log).find((e) => e.event === "deploy-woken" && e.dutyId === overlap.duty_id), 60_000);
      const overlapDone = await until("twice-landed duty done", async () => (await get(overlap.duty_id)).status === "done", 30_000);
      check(
        "its deploy is followed and the duty woken for it, then done",
        !!overlapDone && overlapWoken?.deployReport === `Deployed: deploy.yml passed for ${laterCommit.slice(0, 12)} — https://github.example/smoke/actions/runs/75`,
        overlapWoken,
      );

      // A held duty's deploy fails, and its report cannot get through; the hold freed the lane, which
      // takes an unrelated duty. A person then cancels the held one: the wait ends, and the failure it
      // gathered — told to nobody — is filed. It goes first in the queue and interrupts nothing: the
      // duty the lane is working stays active.
      scriptGH({ auth: true, commits, runs: [{ id: 81, path: ".github/workflows/deploy.yml", status: "completed", conclusion: "failure" }], log: "deploy\tUpload\tError: the disk is full" });
      between.unavailable = "/duty/deploy-report";
      const fixesBefore = new Set((await fixes()).map((d) => d.id));
      const failing = await call("/duty/enqueue", { project_id: boardId, title: "[deploy-check] Ship something whose deploy fails as the lane moves on", brief: "Anything." }, human);
      await until("the failing duty held", async () => (await get(failing.duty_id)).waiting_on === "deploy", 60_000);
      await until("its report tried and refused on the way", () => between.unavailableSeen > 0, 60_000);
      const laneWork = await call("/duty/enqueue", { project_id: boardId, title: "[slow] Unrelated work on the freed lane", brief: "Sleeps." }, human);
      await until("the unrelated duty's session", () => events(log).find((e) => e.event === "slow-start" && e.dutyId === laneWork.duty_id), 60_000);
      const laneHeld = await get(laneWork.duty_id);
      await call("/duty/cancel", { duty_id: failing.duty_id, reason: "Not needed after all." }, human);
      between.unavailable = null;
      const filed = await until("the gathered failure filed", async () => (await fixes()).find((d) => !fixesBefore.has(d.id)), 60_000);
      const failureFix = filed && await get(filed.id);
      await sleep(2000);
      const laneAfter = await get(laneWork.duty_id);
      check(
        "a failure filed when a wait ends goes first in the queue and parks nothing: the lane's other duty stays active",
        !!failureFix && failureFix.spawned_by === failing.duty_id && failureFix.priority === "immediate_blocker" && failureFix.status === "queued" && laneHeld.status === "active" &&
          laneAfter.status === "active" && laneAfter.assigned_agent_id === laneHeld.assigned_agent_id && !laneAfter.blocked_by,
        { failureFix, lane: { before: laneHeld.status, after: laneAfter.status, blocked_by: laneAfter.blocked_by } },
      );
      if (failureFix) await call("/duty/cancel", { duty_id: failureFix.id, reason: "Smoke: not to be worked." }, human);
      await call("/duty/cancel", { duty_id: laneWork.duty_id, reason: "Smoke: done with it." }, human);
      await until("the unrelated duty called off", async () => (await get(laneWork.duty_id)).status === "failed", 30_000);
      await sleep(3000);

      // --- landing and finishing, with two repositories ----------------------------------------
      // The board's second repository, tools, deploys too: its runs pass, and the main repository's
      // never start.
      const checkedWithTools = (deploy) => call("/projects/profile", { project_id: boardId, profile: { deploy: { method: "ci", workflow: "deploy.yml", check_after: true }, repos: [{ name: "tools", repo_url: `file://${toolsRemote}`, deploy }] } }, human);
      await checkedWithTools({ method: "ci", workflows: ["tools.yml"] });
      scriptGH({ auth: true, runs: [], remotes: { "tools.git": [{ id: 77, path: ".github/workflows/tools.yml", status: "completed", conclusion: "success" }] } });
      await sleep(3000);
      const toolsHead = () => sh("git", ["--git-dir", toolsRemote, "rev-parse", "main"]).trim();
      const lateWokenOk = (woken, landed, tools) => woken?.resumed === true && woken.session === landed?.session &&
        (woken.deployReport || "").includes(`Deployed: tools.yml passed for ${tools.slice(0, 12)} in \`tools\` — https://github.example/smoke/actions/runs/77`);

      // A hold of the main landing is answered 503 by something in front of the board, which sends
      // it on later. The session lands in tools meanwhile: the duty's landing fence is raised first,
      // so the late hold, naming main alone, is refused when it reaches the board, and the session's
      // next complete is held following main and tools. Once as it is, once with the daemon restarted
      // while the hold is on its way: the resumed session lands in tools, and the outcome is the same.
      const stopDaemon = async () => {
        const stopped = new Promise((resolve) => daemon.once("exit", resolve));
        daemon.kill("SIGTERM");
        await stopped;
      };
      const fencedOff = (answer) => answer?.status === 409 && answer.body?.error?.details?.reason === "fenced";
      for (const restart of [false, true]) {
        const label = restart ? "across a restart, " : "";
        between.late = "/duty/deploy-wait";
        const lateHold = await call("/duty/enqueue", { project_id: boardId, title: `[deploy-check] [deploy-late-hold]${restart ? " [restart]" : ""} Land in tools while a hold is on its way`, brief: "Anything." }, human);
        let sent = null;
        if (restart) {
          sent = await until("the hold on its way", () => events(log).find((e) => e.event === "late-hold-sent" && e.dutyId === lateHold.duty_id), 90_000);
          check("a hold answered 503 is on its way when the daemon stops", sent?.lostError === true && /call duty_complete again/.test(sent.lost || "") && between.parked.length === 1, sent);
          await stopDaemon();
          daemon = startDaemon();
        }
        const lateLanded = await until("tools landed while a hold was on its way", () => events(log).find((e) => e.event === "late-hold-landed" && e.dutyId === lateHold.duty_id), 90_000);
        const lost = sent || lateLanded;
        const lateMain = lost?.main || "";
        const lateTools = lateLanded?.tools || "";
        const heldBefore = await get(lateHold.duty_id);
        check(
          `${label}a hold answered 503 leaves the duty's fence to be raised before tools lands, and the landing goes ahead`,
          lost?.lostError === true && /call duty_complete again/.test(lost.lost || "") && !!lateMain && !lateLanded?.toolsError && !!lateTools &&
            toolsHead() === lateTools && between.parked.length === 1 && heldBefore.status === "active" && heldBefore.landing_fence >= 1 &&
            lateLanded.resumed === restart,
          { lateLanded, fence: heldBefore.landing_fence, status: heldBefore.status },
        );
        const [lateAnswer] = await between.release();
        const afterLate = await get(lateHold.duty_id);
        check(`${label}the late hold, of main alone, reaches the board and is refused: it was sent before tools landed`,
          fencedOff(lateAnswer) && afterLate.status === "active" && !afterLate.deploy_wait, { lateAnswer, status: afterLate.status, wait: afterLate.deploy_wait });
        writeFileSync(`${log}.late-hold-${lateHold.duty_id}`, "");
        const lateEvent = await until("completed again", () => events(log).find((e) => e.event === "deploy-late-hold" && e.dutyId === lateHold.duty_id), 30_000);
        check(
          `${label}completed again, the duty is held following main and tools`,
          lateEvent?.released === true && lateEvent.reply === `Not done yet: this board checks each deploy before a duty is done. The runner is following deploy.yml for ${lateMain.slice(0, 12)}; tools.yml for ${lateTools.slice(0, 12)} in \`tools\` and will wake this conversation with its outcome. Stop now.`,
          lateEvent,
        );
        const lateWoken = await until("woken with the tools deploy", () => events(log).find((e) => e.event === "deploy-woken" && e.dutyId === lateHold.duty_id), 60_000);
        const lateDone = await until("the late-hold duty done", async () => {
          const d = await get(lateHold.duty_id);
          return d.status === "done" && d;
        }, 30_000);
        check(
          `${label}tools reached its remote, so the duty is woken to check its deploy, in the same conversation, before it is done`,
          lateWoken?.resumed === true && lateWoken.session === lateLanded?.session && (!restart || sent?.session === lateLanded?.session) &&
            (lateWoken.deployReport || "").includes(`Deployed: tools.yml passed for ${lateTools.slice(0, 12)} in \`tools\` — https://github.example/smoke/actions/runs/77`) &&
            (lateWoken.deployReport || "").includes(`Nothing to deploy for ${lateMain.slice(0, 12)}: deploy.yml did not start for this commit.`) &&
            lateDone?.outcome_summary === "Checked the deployed work: it is live." && sessions(lateHold.duty_id) === (restart ? 3 : 2),
          { lateWoken, lateDone, sessions: sessions(lateHold.duty_id) },
        );
      }

      // A clean tree is integrated — nothing lands, so the complete is passed on — and something in
      // front of the board answers that complete 503, sending it on later. Completed again, the board
      // refuses it (as for an unread note), so the session lands in tools: the fence is raised first,
      // and the late complete, reaching the board after tools landed, cannot finish the duty with
      // tools unchecked.
      const lateComplete = await call("/duty/enqueue", { project_id: boardId, title: "[deploy-check] [deploy-late-complete] Land in tools after a complete went astray", brief: "Anything." }, human);
      between.late = { duty: lateComplete.duty_id };
      between.refuseTool = lateComplete.duty_id;
      const strayLanded = await until("tools landed after a complete went astray", () => events(log).find((e) => e.event === "late-complete-landed" && e.dutyId === lateComplete.duty_id), 90_000);
      const strayTools = strayLanded?.tools || "";
      const strayBefore = await get(lateComplete.duty_id);
      check(
        "a complete answered 503 and one refused leave the fence to be raised, and tools lands",
        !strayLanded?.cleanError && strayLanded?.lostError === true && strayLanded.refusedError === true && /a person wrote on this duty/.test(strayLanded.refused || "") &&
          !strayLanded.toolsError && !!strayTools && toolsHead() === strayTools && between.parked.length === 1 && between.refuseTool === null &&
          strayBefore.status === "active" && strayBefore.landing_fence >= 1,
        { strayLanded, fence: strayBefore.landing_fence, status: strayBefore.status },
      );
      const [strayAnswer] = await between.release();
      const strayAfter = await get(lateComplete.duty_id);
      const strayRefusal = strayAnswer?.body?.result;
      check(
        "the late complete reaches the board and is refused: it was sent before tools landed",
        strayAnswer?.status === 200 && strayRefusal?.isError === true && strayRefusal.structuredContent?.error?.details?.reason === "fenced" &&
          strayAfter.status === "active" && !strayAfter.outcome_summary,
        { strayAnswer, status: strayAfter.status },
      );
      writeFileSync(`${log}.late-complete-${lateComplete.duty_id}`, "");
      const strayEvent = await until("completed after the late complete", () => events(log).find((e) => e.event === "deploy-late-complete" && e.dutyId === lateComplete.duty_id), 30_000);
      check(
        "completed again, the duty is held following tools",
        strayEvent?.released === true && strayEvent.reply === `Not done yet: this board checks each deploy before a duty is done. The runner is following tools.yml for ${strayTools.slice(0, 12)} in \`tools\` and will wake this conversation with its outcome. Stop now.`,
        strayEvent,
      );
      const strayWoken = await until("woken with the tools deploy", () => events(log).find((e) => e.event === "deploy-woken" && e.dutyId === lateComplete.duty_id), 60_000);
      const strayDone = await until("the late-complete duty done", async () => {
        const d = await get(lateComplete.duty_id);
        return d.status === "done" && d;
      }, 30_000);
      check(
        "and is woken to check the tools deploy before it is done",
        lateWokenOk(strayWoken, strayLanded, strayTools) && strayDone?.outcome_summary === "Checked the deployed work: it is live." && sessions(lateComplete.duty_id) === 2,
        { strayWoken, strayDone },
      );

      // A clean tree is integrated — nothing lands, so the complete is passed on — and something in
      // front of the board holds that complete. Meanwhile the session commits in tools and integrates
      // from a second client. The complete finishes the duty: the landing waits for it, and then must
      // leave the tools remote alone. That the landing waited is in its answer — only the board's
      // answer to the complete can make it "complete" — not in which reply reaches the session first:
      // the two go back over separate clients once the board has answered.
      const toolsBefore = toolsHead();
      const race = await call("/duty/enqueue", { project_id: boardId, title: "[deploy-check] [deploy-finish-race] Finish a clean tree while tools lands", brief: "Anything." }, human);
      between.delay = { duty: race.duty_id, ms: 2500, marker: log + ".complete-held" };
      const raceEvent = await until("the finish raced", () => events(log).find((e) => e.event === "deploy-finish-race" && e.dutyId === race.duty_id), 90_000);
      const raceDone = await get(race.duty_id);
      check(
        "a complete passed on for a clean tree finishes the duty, and a landing that waited for it leaves the tools remote alone",
        raceEvent?.entered === true && !raceEvent.cleanError && raceEvent.order?.length === 2 && !raceEvent.completeError &&
          /^nothing was landed: this duty is complete/.test(raceEvent.integrateError || "") && !raceEvent.tools && toolsHead() === toolsBefore &&
          raceDone.status === "done" && raceDone.outcome_summary === "Nothing to land: the tree was clean." && sessions(race.duty_id) === 1,
        { raceEvent, status: raceDone.status, summary: raceDone.outcome_summary },
      );
      await checkedWithTools({});

      // As it was for the checks that follow: the box unticked, the GitHub CLI signed out.
      await call("/projects/profile", { project_id: boardId, profile: { deploy: { method: "ci", workflow: "deploy.yml", check_after: false } } }, human);
      scriptGH({ auth: false });
      await sleep(3000);
    }

    // --- a pull-request board on a machine without the GitHub CLI ---------------
    {
      await call("/projects/profile", { project_id: boardId, profile: { git: { mode: "pr" } } }, human);
      const flagged = await until("problem reported", async () => {
        const r = await call("/board/runners", { project_id: boardId }, human);
        return /GitHub CLI/.test(r.runners[0]?.problem || "") && r.runners[0];
      }, 30_000);
      check("a pull-request board says when this machine has no GitHub CLI", !!flagged, flagged);
      const waiting = await call("/duty/enqueue", { project_id: boardId, title: "Should wait", brief: "No gh here." }, human);
      await sleep(6000);
      check("and takes none of its duties", (await get(waiting.duty_id)).status === "queued");
      await call("/projects/profile", { project_id: boardId, profile: { git: { mode: "push" } } }, human);
    }

    // --- the same board, worked by Codex ------------------------------------------
    await call("/projects/profile", { project_id: boardId, runner: { agent: "codex" } }, human);
    const noCodex = await until("codex missing", async () => {
      const r = await call("/board/runners", { project_id: boardId }, human);
      return /Codex is not installed/.test(r.runners[0]?.problem || "") && r.runners[0];
    }, 30_000);
    check("a board worked by Codex says so on a machine without it", !!noCodex, noCodex);
    writeFileSync(fakeCodex, `#!/bin/sh\nexec node ${JSON.stringify(join(root, "scripts", "fake-claude.mjs"))} "$@"\n`);
    chmodSync(fakeCodex, 0o755);
    const codexPark = await call("/duty/enqueue", { project_id: boardId, title: "[park] Codex picks a colour", brief: "Ask, then do it." }, human);
    const codexParked = await until("codex parked", async () => (await get(codexPark.duty_id)).status === "needs_decision", 60_000);
    const codexStart = events(log).find((e) => e.event === "start" && e.dutyId === codexPark.duty_id);
    check("once it is installed, Codex works the board's duties", !!codexParked && codexStart?.agent === "codex", codexStart?.agent);
    // Its own sandbox runs commands with bwrap, which cannot start inside the machine's; where the
    // machine sandboxes sessions, that one keeps Codex to its folders instead.
    check(
      sandboxed ? "sandboxed by the machine, Codex's own sandbox giving way to it" : "sandboxed to its worktree, with the clone's git folder writable",
      sandboxed
        ? codexStart?.sandbox?.mode === "danger-full-access" && codexStart.sandboxProbe === (outsideIsOutside ? "EACCES" : "wrote")
        : codexStart?.sandbox?.mode === "workspace-write" && codexStart.sandbox.writable?.some((p) => p.endsWith(".git")),
      { sandbox: codexStart?.sandbox, probe: codexStart?.sandboxProbe },
    );
    check(
      "connected to DutyBoard and the board's MCP server, secrets passed through its environment",
      !!codexStart?.mcp?.dutyboard?.env?.DUTYBOARD_RUN_TOKEN && codexStart.mcp.helper?.env?.HELPER_TOKEN === helperSecretValue && codexStart.mcp.helper.enabled_tools?.[0] === "ping",
      codexStart?.mcp,
    );
    check("and given the same instructions", /\*\*helper\*\* — A helper for the smoke test/.test(codexStart?.instructions || ""));
    await call("/duty/resolve", { duty_id: codexPark.duty_id, resolution_text: "Red." }, human);
    const codexDone = await until("codex resumed", async () => (await get(codexPark.duty_id)).status === "done", 60_000);
    const codexResumed = events(log).find((e) => e.event === "start" && e.dutyId === codexPark.duty_id && e.resumed);
    check("answered, Codex resumes its own session and finishes", !!codexDone && codexResumed?.session === codexStart?.session, { first: codexStart?.session, resumed: codexResumed?.session });

    // --- and by Cursor ---------------------------------------------------------------
    await call("/projects/profile", { project_id: boardId, runner: { agent: "cursor" } }, human);
    const noCursor = await until("cursor missing", async () => {
      const r = await call("/board/runners", { project_id: boardId }, human);
      return /Cursor's agent CLI is not installed/.test(r.runners[0]?.problem || "") && r.runners[0];
    }, 30_000);
    check("a board worked by Cursor says so on a machine without it", !!noCursor, noCursor);
    writeFileSync(fakeCursor, `#!/bin/sh\nexec node ${JSON.stringify(join(root, "scripts", "fake-claude.mjs"))} "$@"\n`);
    chmodSync(fakeCursor, 0o755);
    const cursorPark = await call("/duty/enqueue", { project_id: boardId, title: "[park] Cursor picks a colour", brief: "Ask, then do it." }, human);
    const cursorParked = await until("cursor parked", async () => (await get(cursorPark.duty_id)).status === "needs_decision", 60_000);
    const cursorStart = events(log).find((e) => e.event === "start" && e.dutyId === cursorPark.duty_id);
    check("once it is installed, Cursor works the board's duties", !!cursorParked && cursorStart?.agent === "cursor", cursorStart?.agent);
    check(
      "connected to DutyBoard and the board's MCP server, from the worktree's .cursor/mcp.json with secrets by envFile",
      !!cursorStart?.mcp?.dutyboard?.env?.DUTYBOARD_RUN_TOKEN && cursorStart.mcp.helper?.env?.HELPER_TOKEN === helperSecretValue && cursorStart.mcp.helper.enabledTools?.[0] === "ping",
      cursorStart?.mcp,
    );
    check("and given the instructions at the top of its prompt", /\*\*helper\*\* — A helper for the smoke test/.test(cursorStart?.instructions || ""));
    await call("/duty/resolve", { duty_id: cursorPark.duty_id, resolution_text: "Blue." }, human);
    const cursorDone = await until("cursor resumed", async () => (await get(cursorPark.duty_id)).status === "done", 60_000);
    const cursorResumed = events(log).find((e) => e.event === "start" && e.dutyId === cursorPark.duty_id && e.resumed);
    check("answered, Cursor resumes its own session, and its work lands without the MCP file in it", !!cursorDone && cursorResumed?.session === cursorStart?.session && !sh("git", ["--git-dir", remote, "ls-tree", "-r", "--name-only", "main"]).includes(".cursor/mcp.json"), {
      first: cursorStart?.session,
      resumed: cursorResumed?.session,
    });

    // --- and by Antigravity ------------------------------------------------------------
    await call("/projects/profile", { project_id: boardId, runner: { agent: "antigravity" } }, human);
    const noAntigravity = await until("antigravity missing", async () => {
      const r = await call("/board/runners", { project_id: boardId }, human);
      return /Antigravity's CLI is not installed/.test(r.runners[0]?.problem || "") && r.runners[0];
    }, 30_000);
    check("a board worked by Antigravity says so on a machine without it", !!noAntigravity, noAntigravity);
    writeFileSync(fakeAntigravity, `#!/bin/sh\nFAKE_AGENT=antigravity exec node ${JSON.stringify(join(root, "scripts", "fake-claude.mjs"))} "$@"\n`);
    chmodSync(fakeAntigravity, 0o755);
    const agPark = await call("/duty/enqueue", { project_id: boardId, title: "[park] Antigravity picks a colour", brief: "Ask, then do it." }, human);
    const agParked = await until("antigravity parked", async () => (await get(agPark.duty_id)).status === "needs_decision", 60_000);
    const agStart = events(log).find((e) => e.event === "start" && e.dutyId === agPark.duty_id);
    check("once it is installed, Antigravity works the board's duties", !!agParked && agStart?.agent === "antigravity", agStart?.agent);
    check(
      "connected to DutyBoard from the worktree's .agents/mcp_config.json, its run token from the session's environment and never written there",
      !!agStart?.mcp?.dutyboard && !agStart.mcp.dutyboard.env?.DUTYBOARD_RUN_TOKEN && agStart.antigravity?.configHasRunToken === false && agStart.mcpAssigned,
      { mcp: agStart?.mcp, antigravity: agStart?.antigravity },
    );
    const agAllowed = agStart?.antigravity?.settings?.permissions?.allow || [];
    check(
      "allowed to run commands and DutyBoard's tools unattended, without bypassing the user's own rules",
      agStart?.antigravity?.settings?.toolPermission === "request-review" && agAllowed.includes("command(*)") && agAllowed.includes("mcp(dutyboard/*)") && !agStart.antigravity.bypass,
      agStart?.antigravity,
    );
    const agNoted = await until("antigravity mcp notice", async () => {
      const r = await call("/board/runners", { project_id: boardId }, human);
      return /"helper" needs a secret, which Antigravity/.test(r.runners[0]?.notice || "") && r.runners[0];
    }, 20_000);
    check(
      "a server needing a secret is left out of Antigravity sessions, and the Machines page says why",
      !agStart?.mcp?.helper && !agAllowed.some((r) => r.startsWith("mcp(helper")) && !!agNoted && !agNoted.problem,
      { mcp: Object.keys(agStart?.mcp || {}), notice: agNoted?.notice },
    );
    check("and given the instructions at the top of its prompt", /# Where you are working/.test(agStart?.instructions || "") && !/\*\*helper\*\*/.test(agStart?.instructions || ""));
    await call("/duty/resolve", { duty_id: agPark.duty_id, resolution_text: "Green." }, human);
    const agDone = await until("antigravity resumed", async () => (await get(agPark.duty_id)).status === "done", 60_000);
    const agResumed = events(log).find((e) => e.event === "start" && e.dutyId === agPark.duty_id && e.resumed);
    check("answered, Antigravity resumes its own conversation, and its work lands without the MCP file in it", !!agDone && agResumed?.session === agStart?.session && !sh("git", ["--git-dir", remote, "ls-tree", "-r", "--name-only", "main"]).includes(".agents/mcp_config.json"), {
      first: agStart?.session,
      resumed: agResumed?.session,
    });
    await call("/projects/profile", { project_id: boardId, runner: { agent: "claude-code" } }, human);

    const machines = await call("/machines/list", {}, human);
    check("the console sees the machine online", machines.machines[0]?.online === true, machines.machines[0]);
    // What duties need from the machine, from the daemon itself: the stand-in agents all answer that
    // they are signed in, and the board it works names the agent it needs.
    // The board was on Antigravity until a moment ago, and the checklist from then is still there: wait for
    // the one the daemon sends for the agent the board uses now.
    let latest = null;
    const reported = await until("readiness reported", async () => {
      latest = (await call("/machines/list", {}, human)).machines[0];
      const it = ((latest && latest.readiness && latest.readiness.items) || []).find((i) => i.key === "claude-code");
      return it && (it.boards || []).includes(boardId) && latest;
    }, 30_000);
    const claude = (((reported || latest)?.readiness?.items) || []).find((it) => it.key === "claude-code") || {};
    check(
      "the machine reports what duties need from it, and that the agent its board uses is signed in",
      claude.state === "ok" && claude.needed === true && (claude.boards || []).includes(boardId),
      (reported || latest)?.readiness,
    );
    const sandboxItem = (((reported || latest)?.readiness?.items) || []).find((it) => it.key === "sandbox");
    check(
      sandboxed ? "and that its sessions are sandboxed" : "and warns that its sessions run without the sandbox it asks for",
      sandboxItem?.needed === true && sandboxItem.state === (sandboxed ? "ok" : "todo"),
      sandboxItem,
    );

    // Signing in from the console: the machine's agent signs out, the console sees it and asks the
    // machine to sign in, the person is shown the link, pastes the code the page gave them, and the
    // machine is signed in again — with the code reaching nothing but the command waiting for it.
    writeFileSync(join(work, "claude-auth"), "out");
    await call("/machines/retry", { machine_id: paired.machine_id }, human);
    const signedOut = await until("signed out seen", async () => {
      const m = (await call("/machines/list", {}, human)).machines[0];
      const it = ((m.readiness && m.readiness.items) || []).find((i) => i.key === "claude-code");
      return it && it.state === "todo" && it.actions.includes("sign_in") && it;
    }, 30_000);
    check("a signed-out agent is on the machine's checklist, with a way to sign in", !!signedOut, signedOut);
    const signIn = await call("/machine/request", { machine_id: paired.machine_id, kind: "sign_in", tool: "claude-code" }, human);
    const waiting = await until("sign-in prompt", async () => {
      const r = (await call("/machine/request/get", { request_id: signIn.request.request_id }, human)).request;
      return r.prompt && r.prompt.needs_input && r;
    }, 30_000);
    check("the console is shown the sign-in link, and asked for the code", !!waiting && waiting.prompt.url.startsWith("https://claude.com/"), waiting);
    await call("/machine/request/input", { request_id: signIn.request.request_id, value: "smoke-code#state" }, human);
    const signedIn = await until("signed in", async () => {
      const r = (await call("/machine/request/get", { request_id: signIn.request.request_id }, human)).request;
      return (r.status === "done" || r.status === "failed") && r;
    }, 30_000);
    check("the pasted code signs the machine in", signedIn && signedIn.status === "done", signedIn);
    const backIn = await until("signed in seen", async () => {
      const m = (await call("/machines/list", {}, human)).machines[0];
      const it = ((m.readiness && m.readiness.items) || []).find((i) => i.key === "claude-code");
      return it && it.state === "ok" && it;
    }, 30_000);
    check("and its checklist says so", !!backIn, backIn);

    // The source session keeps its own duty and identity while filing work on a linked board.
    const receiving = `receiving-${Date.now().toString(36)}`;
    await call("/projects/create", { project_id: receiving, name: "Receiving board" }, human);
    await call("/board/rules/set", { project_id: receiving, body: "Keep source context with each duty." }, human);
    await call("/board/access/set", { project_id: receiving, source_project_id: boardId, level: "write" }, human);
    const linkedDuty = await call("/duty/enqueue", { project_id: boardId, title: "[linked] Ask the receiving board", brief: "Read target rules and file a duty with input." }, human);
    const linkedDone = await until("source duty used its board link", async () => (await get(linkedDuty.duty_id)).status === "done", 30_000);
    const linkEvent = await until("the linked duty's event", () => events(log).find(e => e.event === "linked" && e.dutyId === linkedDuty.duty_id), 10_000);
    check("the daemon discovers directional grants and reads the receiving board's rules", !!linkedDone && linkEvent?.target?.project_id === receiving && linkEvent?.rules?.body === "Keep source context with each duty.", linkEvent);
    check("WRITE files a duty and its input while refusing completion", linkEvent?.filed?.status === "queued" && !!linkEvent?.attached && linkEvent?.denied && !linkEvent?.errors?.length, linkEvent);
    const crossDuty = linkEvent?.filed?.duty_id ? (await call("/duty/get", { duty_id: linkEvent.filed.duty_id }, human)).duty : null;
    check("cross-board work preserves its source duty and stays on the receiving board", crossDuty?.origin_board_id === boardId && crossDuty?.origin_duty_id === linkedDuty.duty_id && crossDuty?.attachment_count === 1 && crossDuty?.status === "queued", crossDuty);
    await call("/board/access/remove", { project_id: receiving, source_project_id: boardId }, human);
    await call("/projects/delete", { project_id: receiving, confirm: receiving }, human);

    // Notes are inert until asked for suggestions; suggested work needs explicit human approval.
    const note = await call("/note/create", { project_id: boardId, title: "Export idea", brief: "An export would help.", expect_files: 1 }, human);
    await call("/duty/attach", { duty_id: note.duty_id, name: "context.txt", content_type: "text/plain", content_base64: Buffer.from("Export context").toString("base64") }, human);
    check("saving a note leaves it outside the runnable queue", (await get(note.duty_id)).status === "note");
    const secondNote = await call("/note/create", { project_id: boardId, title: "CSV format", brief: "Export should quote commas and include column headers." }, human);
    const mainBeforeReview = sh("git", ["--git-dir", remote, "rev-parse", "main"]);
    const reviews = await Promise.all([call("/note/process", { note_id: note.duty_id }, human), call("/note/process", { note_id: note.duty_id }, human)]);
    check("two review requests track the same review duty", reviews[0].duty_id === reviews[1].duty_id);
    const review = reviews[0];
    const reviewed = await until("note reviewed", async () => (await get(review.duty_id)).status === "done", 30_000);
    // As with setup: the agent records what it saw after its last call returns, just after the board says done.
    const noteEvent = await until("note review event", () => events(log).find(e => e.event === "note-review" && e.dutyId === review.duty_id), 10_000);
    const reviewStart = events(log).find(e => e.event === "start" && e.dutyId === review.duty_id);
    check("MCP initialization describes the assigned duty across all tested agent CLIs", events(log).filter(e => e.event === "start" && e.dutyId).every(e => e.mcpAssigned));
    // The board's only link was removed above, so the review is offered no linked-board tools at all;
    // which board_call operations a review may use on a linked board is covered by the daemon's Go tests.
    check("review MCP instructions and tool discovery enforce review-only work", reviewStart?.mcpReview && reviewStart?.tools.includes("duty_suggest") && !reviewStart.tools.includes("duty_integrate") && !reviewStart.tools.includes("duty_schedule_create") && !reviewStart.tools.includes("board_call") && !reviewStart.tools.includes("board_links"), reviewStart?.tools);
    check("ordinary work is not offered the note-review suggestion tool", !codexStart?.mcpReview && !codexStart?.tools.includes("duty_suggest"));
    check("the board agent reads the source note and its attachment", !!reviewed && noteEvent?.source?.duty?.id === note.duty_id && noteEvent?.attachments?.attachments?.some(a => a.name === "context.txt"), noteEvent);
    check("the reviewer reads all notes together", noteEvent?.sourceIDs?.includes(secondNote.duty_id) && noteEvent?.sources?.length === 2, noteEvent);
    check("a review finishes without landing changes and cannot integrate", !!reviewed && noteEvent?.refused && !noteEvent?.completeError && sh("git", ["--git-dir", remote, "rev-parse", "main"]) === mainBeforeReview, noteEvent);
    check("suggestions and ordinary enqueue during a review both wait for human approval", noteEvent?.first?.status === "needs_decision" && noteEvent?.bypass?.status === "needs_decision", noteEvent);
    check("retrying a suggestion does not duplicate it", noteEvent?.first?.duty_id === noteEvent?.retry?.duty_id);
    const tracked = await call("/duty/get", { duty_id: note.duty_id }, human);
    check("the note tracks its suggested duties and current review", tracked.suggestions?.length === 2 && tracked.duty.review_duty_id === review.duty_id, tracked);
    const secondaryTracked = await call("/duty/get", { duty_id: secondNote.duty_id }, human);
    check("one suggestion is linked from both source notes", secondaryTracked.suggestions?.some(d => d.id === noteEvent?.first?.duty_id), secondaryTracked);
    const suggested = noteEvent?.first?.duty_id;
    if (suggested) {
      await call("/duty/resolve", { duty_id: suggested, resolution_text: "Approved, include column names.", approve: true }, human);
      const worked = await until("approved suggestion worked", async () => (await get(suggested)).status === "done", 30_000);
      check("only after approval does the agent work a suggested duty", !!worked && (await get(suggested)).source_note_id === note.duty_id);
      await call("/duty/cancel", { duty_id: noteEvent.bypass.duty_id, reason: "Reject this suggestion." }, human);
    }
    await call("/note/clear", { note_id: note.duty_id }, human);
    const eligibleNotes = (await call("/note/list", { project_id: boardId }, human)).notes;
    check("clearing one source leaves the other linked", eligibleNotes.find(n => n.id === note.duty_id)?.has_suggestions === false && eligibleNotes.find(n => n.id === secondNote.duty_id)?.has_suggestions === true);
    const anotherReview = await call("/note/process", { note_id: note.duty_id }, human);
    check("the next review includes only the cleared note", JSON.stringify((await get(anotherReview.duty_id)).source_note_ids) === JSON.stringify([note.duty_id]));
    const rereviewed = await until("note reviewed again", async () => (await get(anotherReview.duty_id)).status === "done", 30_000);
    const again = await until("the second review's event", () => events(log).find(e => e.event === "note-review" && e.dutyId === anotherReview.duty_id), 10_000);
    check("clearing allows a fresh review which sees the previous suggestions and their status", !!rereviewed && anotherReview.duty_id !== review.duty_id && again?.source?.suggestions?.some(d => d.id === suggested && d.status === "done") && again?.source?.suggestions?.some(d => d.status === "failed"), again?.source);

    // Model catalogs and an ordered, cross-agent quota fallback on the same worktree.
    await call("/machines/retry", { machine_id: paired.machine_id }, human);
    const catalog = await until("CLI catalogs reported", async () => {
      const m = (await call("/machines/list", {}, human)).machines[0];
      return m?.readiness?.items.some((it) => it.key === "codex" && it.models?.some((model) => model.id === "quota-model")) && m;
    }, 30_000);
    check("model choices and efforts come from the machine CLIs", !!catalog, catalog?.readiness);
    const options = [{ agent: "codex", model: "quota-model", effort: "high" }, { agent: "claude-code", model: "backup-model", effort: "low" }];
    await call("/machines/update", { machine_id: paired.machine_id, agent_options: [...options, { agent: "claude-code", model: "", effort: "" }], max_sessions: 1 }, human);
    await call("/projects/profile", { project_id: boardId, runner: { options } }, human);
    const fallback = await call("/duty/enqueue", { project_id: boardId, title: "[quota] Continue with the next agent", brief: "Keep unfinished work when switching." }, human);
    const fallbackDone = await until("quota fallback completed", async () => (await get(fallback.duty_id)).status === "done", 60_000);
    const history = events(log).filter((e) => e.dutyId === fallback.duty_id);
    const starts = history.filter((e) => e.event === "start");
    const handoff = history.find((e) => e.event === "handoff");
    check("usage limit switches from Codex to Claude in priority order", !!fallbackDone && starts[0]?.agent === "codex" && starts[1]?.agent === "claude", starts.map((e) => e.agent));
    check("fallback keeps uncommitted work, uses the configured model/effort, and starts a fresh native session", handoff?.kept && !handoff.resumed && handoff.model === "backup-model" && handoff.effort === "low" && starts[0]?.cwd === starts[1]?.cwd, handoff);
    check("the finished work includes changes left by the exhausted agent", sh("git", ["--git-dir", remote, "show", "main:quota-progress.txt"]).includes("keep this unfinished work"));
    const afterQuota = await call("/duty/enqueue", { project_id: boardId, title: "After quota", brief: "Use the available option." }, human);
    const afterDone = await until("next duty avoids exhausted model", async () => (await get(afterQuota.duty_id)).status === "done", 60_000);
    const afterStart = events(log).find((e) => e.event === "start" && e.dutyId === afterQuota.duty_id);
    check("later duties skip the cooling model", !!afterDone && afterStart?.agent === "claude", afterStart?.agent);
    const exhausted = await call("/duty/enqueue", { project_id: boardId, title: "[all-quota] Wait for reset", brief: "Both choices exhausted." }, human);
    const cooling = await until("all options cooling", async () => {
      const { runners } = await call("/board/runners", { project_id: boardId }, human);
      return runners.some((r) => /All configured agent options/.test(r.notice || "") && r.runs.some((run) => run.duty_id === exhausted.duty_id && run.state === "limited"));
    }, 30_000);
    check("all exhausted options leave the claim and worktree intact, without using a session slot", cooling && (await get(exhausted.duty_id)).status === "active" && existsSync(join(worktreesRoot, boardId, exhausted.duty_id)));
    const unrelated = await call("/duty/enqueue", { project_id: errands, title: "Other board keeps working", brief: "Make a file with the CLI default model." }, human);
    const unrelatedDone = await until("other board continues", async () => (await get(unrelated.duty_id)).status === "done", 30_000);
    check("an unrelated available model can run even with the machine limited to one session", !!unrelatedDone);

    // The person repairs something on the server, then explicitly retries before the reset time.
    writeFileSync(join(worktreesRoot, boardId, exhausted.duty_id, "quota-recovered.txt"), "account fixed on server\n");
    await call("/machines/retry", { machine_id: paired.machine_id, project_id: boardId, reset_limits: true }, human);
    const retriedQuota = await until("manual quota retry completes", async () => (await get(exhausted.duty_id)).status === "done", 30_000);
    check("Retry now clears the cooldown and resumes held work before the reset time", !!retriedQuota);
    check("the manual retry preserves changes made on the server", !!retriedQuota && sh("git", ["--git-dir", remote, "show", "main:quota-recovered.txt"]).includes("account fixed"));

    // Machine defaults are live, ordered and do not copy the board's saved override.
    const machineDefaults = [{ agent: "codex", model: "", effort: "" }, { agent: "claude-code", model: "", effort: "" }];
    await call("/machines/update", { machine_id: paired.machine_id, agent_options: machineDefaults }, human);
    await call("/projects/profile", { project_id: boardId, runner: { use_machine_defaults: true } }, human);
    const oldPoll = await call("/machine/poll", {}, paired.machine_key, { version: "2.27.0" });
    check("older runners do not work a board using machine defaults", !oldPoll.boards?.some(b => b.project_id === boardId), oldPoll.boards?.map(b => b.project_id));
    async function defaultDuty(title) {
      const duty = await call("/duty/enqueue", { project_id: boardId, title, brief: "Use the configured default or override." }, human);
      await until(title, async () => (await get(duty.duty_id)).status === "done", 30_000);
      return events(log).find(e => e.event === "start" && e.dutyId === duty.duty_id);
    }
    check("machine defaults ignore the saved board override", (await defaultDuty("Inherit machine choices"))?.agent === "codex");
    await call("/machines/update", { machine_id: paired.machine_id, agent_options: [...machineDefaults].reverse() }, human);
    check("changing machine priority updates inheriting boards", (await defaultDuty("Follow reordered machine choices"))?.agent === "claude");
    await call("/projects/profile", { project_id: boardId, runner: { use_machine_defaults: false, options: [machineDefaults[0]] } }, human);
    check("an explicit board override wins over machine order", (await defaultDuty("Use board override"))?.agent === "codex");

    // --- the daemon restarts while a duty waits for its deploy -------------------
    // What it follows afterwards is what was held, whatever the profile says by then.
    scriptGH({ auth: true, runs: [{ id: 91, path: ".github/workflows/deploy.yml", status: "in_progress" }] });
    await call("/projects/profile", { project_id: boardId, profile: { deploy: { method: "ci", workflow: "deploy.yml", check_after: true } } }, human);
    await sleep(3000);
    const across = await call("/duty/enqueue", { project_id: boardId, title: "[deploy-check] Ship across a restart", brief: "Anything." }, human);
    await until("held before the restart", async () => (await get(across.duty_id)).waiting_on === "deploy", 60_000);
    const acrossLanded = await until("landed before the restart", () => events(log).find((e) => e.event === "deploy-landed" && e.dutyId === across.duty_id), 10_000);
    const acrossCommit = acrossLanded?.integrate?.commit || "";
    await until("followed before the restart", () => events(ghLog).find((e) => e.commit === acrossCommit), 20_000);
    await call("/projects/profile", { project_id: boardId, profile: { deploy: { method: "ci", workflow: "replacement.yml", check_after: true } } }, human);
    await sleep(3000);
    const stopped = new Promise((resolve) => daemon.once("exit", resolve));
    daemon.kill("SIGTERM");
    await stopped;
    check("the duty still waits while its machine is stopped", (await get(across.duty_id)).status === "blocked");
    // The deploy it was following finishes; the workflow the profile names now never ran.
    scriptGH({ auth: true, runs: [{ id: 91, path: ".github/workflows/deploy.yml", status: "completed", conclusion: "success" }] });
    daemon = startDaemon();
    const acrossWoken = await until("woken after the restart", () => events(log).find((e) => e.event === "deploy-woken" && e.dutyId === across.duty_id), 60_000);
    const acrossDone = await until("done after the restart", async () => {
      const d = await get(across.duty_id);
      return d.status === "done" && d;
    }, 30_000);
    check(
      "restarted, the daemon follows the workflow it held the duty for, and wakes the same conversation with how it went",
      acrossWoken?.resumed === true && acrossWoken.session === acrossLanded?.session &&
        acrossWoken.deployReport === `Deployed: deploy.yml passed for ${acrossCommit.slice(0, 12)} — https://github.example/smoke/actions/runs/91`,
      acrossWoken,
    );
    check("and the duty is done only once that session has checked it", acrossDone?.outcome_summary === "Checked the deployed work: it is live.", acrossDone);

    // --- the daemon stops before it learns whether the board holds a duty ---------
    // Its request to hold the duty never arrives. Restarted, it must not take the landing for
    // followed: the duty's next session completes again, is held, and the deploy is checked.
    scriptGH({ auth: true, runs: [{ id: 95, path: ".github/workflows/deploy.yml", status: "completed", conclusion: "success" }] });
    await call("/projects/profile", { project_id: boardId, profile: { deploy: { method: "ci", workflow: "deploy.yml", check_after: true } } }, human);
    await sleep(3000);
    between.hold = "/duty/deploy-wait";
    const unknown = await call("/duty/enqueue", { project_id: boardId, title: "[deploy-check] Ship with the answer unknown", brief: "Anything." }, human);
    await until("the hold on its way", () => between.held.length > 0, 60_000);
    check("the hold is on its way, and the board has the duty active", (await get(unknown.duty_id)).status === "active", between.held);
    const stoppedAgain = new Promise((resolve) => daemon.once("exit", resolve));
    daemon.kill("SIGTERM");
    await stoppedAgain;
    between.hold = null;
    const sessionsBefore = events(log).filter((e) => e.event === "start" && e.dutyId === unknown.duty_id).length;
    daemon = startDaemon();
    const unknownWoken = await until("woken after the unknown hold", () => events(log).find((e) => e.event === "deploy-woken" && e.dutyId === unknown.duty_id), 90_000);
    const unknownDone = await until("done after the unknown hold", async () => {
      const d = await get(unknown.duty_id);
      return d.status === "done" && d;
    }, 30_000);
    const unknownLanded = await until("the unknown hold's landed event", () => events(log).find((e) => e.event === "deploy-landed" && e.dutyId === unknown.duty_id), 10_000);
    check(
      "restarted, the daemon holds the retried completion, follows its deploy and wakes the conversation",
      /^Not done yet/.test(unknownLanded?.reply || "") && /^Deployed: deploy\.yml passed for [0-9a-f]{12} — /.test(unknownWoken?.deployReport || "") &&
        events(log).filter((e) => e.event === "start" && e.dutyId === unknown.duty_id).length > sessionsBefore,
      { unknownLanded, unknownWoken },
    );
    check("and the duty is done only after its deploy was checked", unknownDone?.outcome_summary === "Checked the deployed work: it is live.", unknownDone);

    // --- grouped delivery: children never deploy, the parent delivers once ---------
    // docs/design/parent-child-delivery.md. Every push to either repository is counted by a hook on
    // the bare remote; every CI look the daemon makes is in the fake GitHub's log.
    {
      const hook = (repo, name, body) => {
        writeFileSync(join(repo, "hooks", name), `#!/bin/sh\n${body}\n`);
        chmodSync(join(repo, "hooks", name), 0o755);
      };
      for (const repo of [remote, toolsRemote]) hook(repo, "post-receive", `while read old new ref; do echo "$ref $new" >> ${JSON.stringify(repo + ".pushes")}; done`);
      const pushes = (repo, ref = "refs/heads/main") => (existsSync(repo + ".pushes") ? readFileSync(repo + ".pushes", "utf8").trim().split("\n").filter((l) => l.startsWith(ref + " ")) : []);
      const anyPushes = (repo) => (existsSync(repo + ".pushes") ? readFileSync(repo + ".pushes", "utf8").trim().split("\n").filter(Boolean) : []);
      const headOf = (repo) => sh("git", ["--git-dir", repo, "rev-parse", "main"]);
      const thread = async (id) => (await call("/duty/thread", { duty_id: id, limit: 100 }, human)).entries.map((e) => e.message);
      const doneDuty = (label, id, ms = 90_000) => until(label, async () => {
        const d = await get(id);
        return (d.status === "done" || d.status === "failed") && d;
      }, ms);
      const childEvents = (ids) => events(log).filter((e) => (e.event === "child-done" || e.event === "child-failed") && ids.includes(e.dutyId));
      const ghLooks = (commits) => events(ghLog).filter((e) => commits.includes(e.commit));
      const deliveryItem = (await call("/machines/list", {}, human)).machines.find((x) => x.machine_id === paired.machine_id)?.readiness?.items?.find((it) => it.key === "parent_child_delivery_v1");
      check("the machine says it speaks grouped delivery", deliveryItem?.state === "ok" && deliveryItem.needed === false, deliveryItem);

      // 1. Two children, CI that deploys, and the board checking each deploy.
      await call("/projects/profile", { project_id: boardId, runner: { parallel: 1 }, profile: { deploy: { method: "ci", workflow: "deploy.yml", check_after: true } } }, human);
      scriptGH({ auth: true, runs: [{ id: 101, path: ".github/workflows/deploy.yml", status: "in_progress" }] });
      await sleep(3000);
      const mainBefore = headOf(remote), toolsBefore = headOf(toolsRemote), mainPushes = pushes(remote).length, allPushes = anyPushes(remote).length + anyPushes(toolsRemote).length;
      const root = await call("/duty/enqueue", { project_id: boardId, title: "[group] [group-restart] Deliver two pieces", brief: "Change nothing yourself.\nPieces: Piece A {piece-a.txt=alpha} | Piece B {piece-b.txt=beta}" }, human);
      const filed = await until("children filed", () => events(log).find((e) => e.event === "group-filed" && e.dutyId === root.duty_id), 90_000);
      const [childA, childB] = filed?.filed || [];
      check("a parent files its pieces as delivery children, after its group is prepared, and parks waiting for them",
        filed?.told === true && filed.filedErrors.length === 0 && /^duty_/.test(childA) && /^duty_/.test(childB) && filed.waited?.ready === false && filed.waited?.status === "blocked", filed);
      const waitingRoot = await get(root.duty_id);
      check("the parent waits for its children, its group open and bound to this machine",
        waitingRoot.status === "blocked" && waitingRoot.waiting_on === "children" && waitingRoot.delivery_group?.phase === "open" && waitingRoot.delivery_group.machine_id === paired.machine_id && waitingRoot.delivery_group.counts.total === 2, waitingRoot);

      // An old daemon on the same machine, whose readiness still says ok, sends no protocol: it is
      // offered no child and cannot claim one.
      await until("child A started", () => events(log).find((e) => e.event === "start" && e.dutyId === childA), 60_000);
      const oldPoll = (await call("/machine/poll", {}, paired.machine_key)).boards.find((b) => b.project_id === boardId);
      const oldClaim = await call("/duty/claim", { duty_id: childB, agent_id: `${paired.agent_prefix}/9` }, paired.machine_key, { board: boardId }).catch((e) => e);
      check("without the protocol, an old daemon is not offered a child even with stale readiness, and its claim is refused",
        (await get(childB)).status === "queued" && !(oldPoll?.runnable || []).some((r) => r.duty_id === childB) &&
          !(oldPoll?.active || []).some((a) => a.duty_id === childA && a.mine) && /protocol/.test(String(oldClaim?.message || oldClaim)), { oldPoll, oldClaim: String(oldClaim?.message || oldClaim) });

      const doneA = await doneDuty("child A done", childA), doneB = await doneDuty("child B done", childB);
      const [eventA, eventB] = [childA, childB].map((id) => childEvents([id])[0]);
      check("both children are done, recorded as integrated into their parent and not deployed",
        doneA?.status === "done" && doneB?.status === "done" && /^Integrated into parent; not deployed\./.test(doneA.outcome_summary) && /^Integrated into parent; not deployed\./.test(doneB.outcome_summary), { doneA, doneB });
      check("a child is told it never deploys, given no deploy instructions, and not offered a deploy or a wait",
        [eventA, eventB].every((e) => e?.told === true && e.deployLines === false && e.offered.length === 0 && e.enqueueSays === true), [eventA, eventB]);
      check("a child's direct deploy is refused, and its integration goes to the parent with a receipt",
        [eventA, eventB].every((e) => e?.directRefused === true && e.earlyRefused === true && e.integrate?.destination === "parent" && e.integrate.parent_id === root.duty_id && /^c-/.test(e.integrate.contribution_id) && !e.completeError), [eventA, eventB]);
      const receiptA = (await get(childA)).delivery_contribution, receiptB = (await get(childB)).delivery_contribution;
      check("each child's acknowledged receipt is on the board", receiptA?.state === "integrated" && receiptA.repos?.[0]?.name === "_main" && receiptB?.state === "integrated" && receiptB.generation > receiptA.generation, { receiptA, receiptB });
      const childCommits = [receiptA, receiptB].flatMap((r) => (r?.repos || []).map((x) => x.head));
      check("no child reached a remote: main unchanged, no push, no branch, no deploy look, no deploy wait",
        headOf(remote) === mainBefore && headOf(toolsRemote) === toolsBefore && anyPushes(remote).length + anyPushes(toolsRemote).length === allPushes &&
          !sh("git", ["--git-dir", remote, "for-each-ref", "--format=%(refname)"]).includes(childA) && ghLooks(childCommits).length === 0 &&
          !doneA.deploy_wait && !doneB.deploy_wait && !doneA.waiting_on && !doneB.waiting_on, { pushes: anyPushes(remote), looks: ghLooks(childCommits) });

      // The parent comes back with both pieces merged in, lands once, and is stopped before completing.
      const first = await until("the parent landed", () => events(log).find((e) => e.event === "group-landed-first" && e.dutyId === root.duty_id), 90_000);
      const landed = first?.attempts?.at(-1);
      // A fast-forward landing can publish a child's own commit; only the parent's follow of it,
      // after it landed, is allowed.
      const childLooks = () => events(ghLog).filter((e) => childCommits.includes(e.commit) && (e.commit !== landed?.commit || e.at < first.at));
      check("the parent comes back with both children's work in its worktree, and lands it once, to main",
        first?.files.includes("piece-a.txt") && first.files.includes("piece-b.txt") && first.children.length === 2 && first.children.every((c) => c.state === "integrated") &&
          landed?.ok === true && landed.destination === "base" && landed.mode === "push" && /^[0-9a-f]{40}$/.test(landed.commit) &&
          [childA, childB].every((id) => landed.children?.includes(id)) && pushes(remote).length === mainPushes + 1, first);
      check("main has both pieces, from the parent's landing", sh("git", ["--git-dir", remote, "show", "main:piece-a.txt"]) === "alpha" && sh("git", ["--git-dir", remote, "show", "main:piece-b.txt"]) === "beta" && headOf(remote) === landed?.commit);
      // Restarted under it: the retried integration publishes nothing again.
      const stoppedHere = new Promise((resolve) => daemon.once("exit", resolve));
      daemon.kill("SIGTERM");
      await stoppedHere;
      daemon = startDaemon();
      const retried = await until("the parent completed after the restart", () => events(log).find((e) => e.event === "group-landed" && e.dutyId === root.duty_id), 90_000);
      check("across a daemon restart, the parent's retried integration answers the same landing and pushes nothing more",
        retried?.attempts?.at(-1)?.ok === true && retried.attempts.at(-1).commit === landed?.commit && pushes(remote).length === mainPushes + 1, retried);
      check("and its completion waits for the combined deploy", /^Not done yet/.test(retried?.reply || "") && (await get(root.duty_id)).waiting_on === "deploy", retried);
      // The held landing is followed in the background, a moment after the reply.
      const followed = await until("the parent's commit followed", () => ghLooks([landed?.commit]).length > 0, 30_000);
      check("only the parent's commit is followed", followed && childLooks().length === 0, events(ghLog).slice(-3));
      scriptGH({ auth: true, runs: [{ id: 101, path: ".github/workflows/deploy.yml", status: "completed", conclusion: "success" }] });
      const rootWoken = await until("the parent woken by its deploy", () => events(log).find((e) => e.event === "group-deploy-woken" && e.dutyId === root.duty_id), 90_000);
      const rootDone = await doneDuty("the parent done", root.duty_id, 30_000);
      check("one combined post-deploy wake, for the parent alone, and then it is done",
        /^Deployed: deploy\.yml passed for /.test(rootWoken?.deployReport || "") && rootDone?.status === "done" && rootDone.outcome_summary === "Checked the combined deploy." &&
          events(log).filter((e) => e.event === "group-deploy-woken").length === 1 && !(await thread(childA)).some((m) => /^Deployed|deploy\.yml/.test(m)), { rootWoken, rootDone });
      check("in all, one push to main and none to tools for the whole group", pushes(remote).length === mainPushes + 1 && anyPushes(toolsRemote).length + anyPushes(remote).length === allPushes + 1);

      // A standalone duty still lands and deploys as before.
      scriptGH({ auth: true, runs: [{ id: 102, path: ".github/workflows/deploy.yml", status: "completed", conclusion: "success" }] });
      const alone = await call("/duty/enqueue", { project_id: boardId, title: "[deploy-check] Ship on its own after a group", brief: "Anything." }, human);
      const aloneWoken = await until("standalone woken", () => events(log).find((e) => e.event === "deploy-woken" && e.dutyId === alone.duty_id), 90_000);
      const aloneDone = await doneDuty("standalone done", alone.duty_id, 30_000);
      check("a standalone duty after a group still lands, is held for its deploy and checked", aloneWoken && aloneDone?.status === "done" && pushes(remote).length === mainPushes + 2 && !aloneDone.delivery_parent_id, aloneDone);

      // 2. Conflicting children, the base moving under them, and no deploy checks.
      // Both clashing children run at once: the board and the machine allow it.
      await call("/machines/update", { machine_id: paired.machine_id, max_sessions: 3 }, human);
      await call("/projects/profile", { project_id: boardId, runner: { parallel: 3 }, profile: { deploy: { method: "ci", workflow: "deploy.yml", check_after: false } } }, human);
      scriptGH({ auth: true, runs: [{ id: 103, path: ".github/workflows/deploy.yml", status: "completed", conclusion: "success" }] });
      await sleep(3000);
      const conflictPushes = pushes(remote).length;
      const conflicted = await call("/duty/enqueue", { project_id: boardId, title: "[group] Deliver two pieces that clash", brief: "Pieces: [together] Clash one {clash.txt=alpha} | [together] Clash two {clash.txt=beta}" }, human);
      const clashFiled = await until("clashing children filed", () => events(log).find((e) => e.event === "group-filed" && e.dutyId === conflicted.duty_id), 90_000);
      // Someone lands unrelated work on main meanwhile.
      sh("git", ["pull", "--quiet", "--ff-only", "origin", "main"], linked);
      writeFileSync(join(linked, "unrelated.txt"), "meanwhile\n");
      sh("git", ["add", "unrelated.txt"], linked);
      sh("git", ["-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "--quiet", "-m", "unrelated"], linked);
      sh("git", ["push", "--quiet", "origin", "HEAD:main"], linked);
      const clashIds = clashFiled?.filed || [];
      for (const id of clashIds) await doneDuty("clashing child done", id);
      const clashEvents = childEvents(clashIds);
      check("the second clashing child resolves the conflict in its own worktree and still integrates only into the parent",
        clashEvents.length === 2 && clashEvents.some((e) => e.resolved?.join(",") === "alpha,beta") && clashEvents.every((e) => e.integrate?.destination === "parent") &&
          pushes(remote).length === conflictPushes + 1, clashEvents);
      const clashLanded = await until("the clashing group landed", () => events(log).find((e) => e.event === "group-landed" && e.dutyId === conflicted.duty_id), 90_000);
      const clashDone = await doneDuty("the clashing parent done", conflicted.duty_id, 30_000);
      check("with no deploy check the parent completes at once, its single push keeping the child's resolution and the moved base",
        clashLanded?.attempts?.at(-1)?.ok === true && clashDone?.status === "done" && pushes(remote).length === conflictPushes + 2 &&
          sh("git", ["--git-dir", remote, "show", "main:clash.txt"]) === "alpha\nbeta" && sh("git", ["--git-dir", remote, "show", "main:unrelated.txt"]) === "meanwhile", clashLanded);

      // 3. A failed child, excluded by the owner; a piece in the other repository whose first pushes
      // are refused, so the parent's landing is partial and its retry pushes only what is left.
      await call("/machines/update", { machine_id: paired.machine_id, max_sessions: 1 }, human);
      await call("/projects/profile", { project_id: boardId, runner: { parallel: 1 } }, human);
      const failPushes = pushes(remote).length, toolsPushes = pushes(toolsRemote).length;
      writeFileSync(toolsRemote + ".reject", "3");
      hook(toolsRemote, "pre-receive", `f=${JSON.stringify(toolsRemote + ".reject")}; n=$(cat "$f" 2>/dev/null || echo 0); if [ "$n" -gt 0 ]; then echo $((n-1)) > "$f"; echo "refused by the smoke test" >&2; exit 1; fi`);
      const failing = await call("/duty/enqueue", { project_id: boardId, title: "[group] [group-fail] Deliver what can be delivered", brief: "Pieces: [child-fail] Piece that fails | Piece in both {main-piece.txt=delta} {tools:tool-piece.txt=gamma}" }, human);
      const failFiled = await until("failing children filed", () => events(log).find((e) => e.event === "group-filed" && e.dutyId === failing.duty_id), 90_000);
      const [failedChild, toolsChild] = failFiled?.filed || [];
      const failedDone = await doneDuty("the failing child", failedChild), toolsDone = await doneDuty("the tools child", toolsChild);
      const asked = await until("the parent asks about the failed child", async () => {
        const d = await get(failing.duty_id);
        return d.status === "needs_decision" && d;
      }, 90_000);
      check("a failed child wakes the parent to decide, not to deliver; nothing reached a remote",
        failedDone?.status === "failed" && toolsDone?.status === "done" && !!asked && pushes(remote).length === failPushes && pushes(toolsRemote).length === toolsPushes, { failedDone, toolsDone, asked });
      await call("/duty/child-exclude", { duty_id: failedChild, reason: "Not needed for this delivery." }, human);
      await call("/duty/resolve", { duty_id: failing.duty_id, resolution_text: "Excluded it; deliver the rest." }, human);
      const failLanded = await until("the parent delivered without the failed child", () => events(log).find((e) => e.event === "group-landed" && e.dutyId === failing.duty_id), 90_000);
      const failDone = await doneDuty("the parent done", failing.duty_id, 30_000);
      check("the parent's first landing was partial: main pushed, tools refused; its retry pushed only tools",
        failLanded?.attempts?.length === 2 && !!failLanded.attempts[0].error && failLanded.attempts[1].ok === true && pushes(remote).length === failPushes + 1 && pushes(toolsRemote).length === toolsPushes + 1, failLanded);
      check("and the group was delivered, with the excluded child left out", failDone?.status === "done" && sh("git", ["--git-dir", toolsRemote, "show", "main:tool-piece.txt"]) === "gamma" && sh("git", ["--git-dir", remote, "show", "main:main-piece.txt"]) === "delta" &&
        (await get(failedChild)).delivery_contribution?.state === "excluded" && failLanded.attempts[1].children?.length === 1, failDone);
      check("no child of any group was ever held for a deploy or followed", events(log).filter((e) => e.event === "child-done").every((e) => !/Not done yet/.test(e.reply || "")) && childLooks().length === 0);

      // 4. The combined tests fail once, so the parent unseals its group for the fix, and the unseal's
      // answer is lost after the board applied it. The retry seals afresh under a new ID: nothing is
      // published while the group is open, the work is pushed once, and the board records that push.
      {
        const marker = join(work, "fail-combined-tests-once");
        const order = join(work, "delivery-order");
        await call("/projects/profile", { project_id: boardId, profile: { test_command: `test -f README.md && { test ! -e ${marker} || { rm -f ${marker}; exit 1; }; }` } }, human);
        await sleep(3000);
        const lostPushes = pushes(remote).length;
        hook(remote, "pre-receive", `f=${JSON.stringify(order)}; while read old new ref; do if [ -e "$f" ]; then echo "push $ref" >> "$f"; fi; done; exit 0`);
        const lost = await call("/duty/enqueue", { project_id: boardId, title: "[group] [group-fail] Deliver after a lost answer", brief: "Pieces: [child-fail] Piece that fails | Piece after a lost answer {lost-piece.txt=kept}" }, human);
        const lostFiled = await until("the lost-answer children filed", () => events(log).find((e) => e.event === "group-filed" && e.dutyId === lost.duty_id), 90_000);
        const [lostFailed, lostChild] = lostFiled?.filed || [];
        await doneDuty("the lost-answer failing child", lostFailed);
        await doneDuty("the lost-answer child", lostChild);
        await until("the lost-answer parent asks about its failed child", async () => (await get(lost.duty_id)).status === "needs_decision", 90_000);
        await call("/duty/child-exclude", { duty_id: lostFailed, reason: "Not needed for this delivery." }, human);
        writeFileSync(marker, "");
        writeFileSync(order, "");
        between.order = order;
        between.lose = "/duty/delivery/unseal";
        await call("/duty/resolve", { duty_id: lost.duty_id, resolution_text: "Excluded it; deliver the rest." }, human);
        const lostLanded = await until("the parent delivered after the lost answer", () => events(log).find((e) => e.event === "group-landed" && e.dutyId === lost.duty_id), 120_000);
        const lostDone = await doneDuty("the parent done after the lost answer", lost.duty_id, 60_000);
        between.order = null;
        const steps = readFileSync(order, "utf8").trim().split("\n").map((l) => l.split(" "));
        rmSync(order, { force: true });
        const at = (match) => steps.findIndex(match);
        const unsealed = at(([a, , , lostAnswer]) => a === "unseal" && lostAnswer === "lost");
        const seals = steps.filter(([a]) => a === "seal").map(([, op, status]) => ({ op, status }));
        const toMain = ([a, ref]) => a === "push" && ref === "refs/heads/main"; // a session's wip ref is pushed too
        const pushAt = at(toMain);
        const row = await get(lost.duty_id);
        const main = row.delivery_result?.repos?.find((r) => r.name === "_main");
        check("a lost unseal answer: the retry seals under a new ID, and nothing is published while the group is open",
          unsealed >= 0 && seals.length === 2 && seals.every((x) => x.status === "200") && steps[unsealed][1] === seals[0].op && seals[1].op !== seals[0].op &&
          steps.filter(toMain).length === 1 && pushAt > unsealed && pushAt > at(([a, op]) => a === "seal" && op === seals[1].op) &&
          pushAt < at(([a, op]) => a === "result" && op === seals[1].op), steps);
        check("and the work is pushed once, and recorded as that push",
          !!lostLanded && lostLanded.attempts?.at(-1)?.ok === true && lostDone?.status === "done" && pushes(remote).length === lostPushes + 1 &&
          row.delivery_result?.operation_id === seals[1]?.op && main?.mode === "push" && main.head === headOf(remote) &&
          sh("git", ["--git-dir", remote, "show", "main:lost-piece.txt"]) === "kept", { result: row.delivery_result, lostLanded, steps });
        await call("/projects/profile", { project_id: boardId, profile: { test_command: "test -f README.md" } }, human);
      }
    }
  } finally {
    daemon.kill("SIGTERM");
    await sleep(500);
    standIn.closeAllConnections();
    standIn.close();
    rmSync(outside, { recursive: true, force: true });
  }

  if (failures.length) console.log("\n--- daemon output ---\n" + daemonOut.split("\n").slice(-60).join("\n"));
  await call("/machines/revoke", { machine_id: paired.machine_id }, human).catch(() => {});
  await call("/projects/delete", { project_id: boardId, confirm: boardId }, human).catch(() => {});
  console.log(`\n${failures.length ? "✖" : "✔"} ${passed} passed, ${failures.length} failed`);
  if (failures.length) process.exit(1);
}

main().catch((err) => {
  console.error(`\n✖ ${err.message}`);
  process.exit(1);
});
