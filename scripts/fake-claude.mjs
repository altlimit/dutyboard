#!/usr/bin/env node
// A stand-in for `claude -p` — and, started as `… exec`, for `codex exec --json`; with Cursor's
// arguments, for `cursor-agent -p`; with FAKE_AGENT=antigravity, for Antigravity's `agy` — for
// scripts/smoke-runner.mjs.
//
// It is started by the dutyboard daemon exactly as Claude Code would be — same arguments, same MCP
// config — and does what a well-behaved session does: starts the `dutyboard mcp` server named in the
// config, reads its duty from the prompt, does the work in its worktree, integrates and completes.
// On the way it also tries what the bridge must refuse, and writes everything it saw to
// $FAKE_CLAUDE_LOG so the smoke test can assert on it.
//
// What it does is steered by the duty: the setup and rules prompts are recognised by their wording,
// and a work duty's title can carry [park], [crash], [slow], [stray], [deploy-check],
// [deploy-overlap], [deploy-late-hold] (with [restart]), [deploy-late-complete] or [deploy-finish-race].
//
// On a board with a team it works as the role its system prompt names (scripts/smoke-team.mjs): the
// role that reads duties first routes them, a builder builds and hands on — after trying to land its
// own work, which must be refused — and a reviewer verifies what the builder left in the same
// worktree, then lands it or, for a [bounce] duty, sends it back once.

import { spawn, spawnSync, execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

const args = process.argv.slice(2);
const opt = (name) => {
  const i = args.indexOf(name);
  return i === -1 ? null : args[i + 1];
};
// Antigravity: `--input-format stream-json --output-format stream-json …`, the prompt on stdin with the
// instructions at its top, MCP servers read from the workspace's .agents/mcp_config.json. `agy models`
// is both its catalog and its sign-in check.
const antigravity = process.env.FAKE_AGENT === "antigravity";
if (antigravity && args[0] === "models") {
  console.error("Fetching available models...");
  console.log("backup-model\tBackup model");
  process.exit(0);
}
// Catalog requests initialize the CLI without submitting a task.
if (!antigravity && (args[0] === "app-server" || args.includes("--input-format"))) {
  const lines = createInterface({ input: process.stdin });
  for await (const line of lines) {
    const m = JSON.parse(line);
    if (m.method === "initialize") console.log(JSON.stringify({ id: m.id, result: {} }));
    if (m.method === "model/list") console.log(JSON.stringify({ id: m.id, result: { data: [{ model: "quota-model", displayName: "Quota model", supportedReasoningEfforts: [{ reasoningEffort: "high" }] }, { model: "backup-model", displayName: "Backup model", supportedReasoningEfforts: [{ reasoningEffort: "low" }] }], nextCursor: null } }));
    if (m.type === "control_request") console.log(JSON.stringify({ type: "control_response", response: { subtype: "success", request_id: m.request_id, response: { models: [{ value: "backup-model", displayName: "Backup model", supportedEffortLevels: ["low"] }] } } }));
  }
  process.exit(0);
}
if (args[0] === "--list-models") {
  console.log("auto - Auto\nbackup-model - Backup model");
  process.exit(0);
}
const codex = args[0] === "exec";
// Cursor: `-p --output-format stream-json --trust --workspace <dir> …`, the prompt on stdin with
// instructions at its top, MCP servers read from the workspace's .cursor/mcp.json.
const cursor = !codex && args.includes("--trust") && args.includes("--workspace");
if (args[0] === "status" && args.includes("--format")) {
  console.log(JSON.stringify({ status: "authenticated", isAuthenticated: true }));
  process.exit(0);
}
// Signed in unless $FAKE_CLAUDE_AUTH says "out"; `auth login` signs it back in, given the code the
// smoke test pastes in the console — read from stdin, as Claude Code reads it.
const authFile = process.env.FAKE_CLAUDE_AUTH;
if (args[0] === "auth" && args[1] === "status") {
  const out = !!authFile && existsSync(authFile) && readFileSync(authFile, "utf8").trim() === "out";
  console.log(JSON.stringify({ loggedIn: !out, authMethod: "claude.ai" }));
  process.exit(out ? 1 : 0);
}
if (args[0] === "auth" && args[1] === "login") {
  console.log("Opening browser to sign in…");
  console.log("If the browser didn't open, visit: https://claude.com/cai/oauth/authorize?code=true&smoke=1");
  process.stdout.write("Paste code here if prompted > ");
  const rl = createInterface({ input: process.stdin });
  const line = await new Promise((resolve) => rl.once("line", resolve));
  rl.close();
  if (line.trim() !== "smoke-code#state") {
    console.error("Invalid code");
    process.exit(1);
  }
  if (authFile) writeFileSync(authFile, "in");
  console.log("Login successful.");
  process.exit(0);
}
if (args[0] === "login" && args[1] === "status") {
  console.log("Logged in using ChatGPT");
  process.exit(0);
}

// Codex: `-c key=value` pairs, the values TOML as the daemon writes them — JSON, except that an inline
// table says `"k" = "v"`.
const config = {};
if (codex) {
  for (let i = 0; i < args.length; i++) {
    if (args[i] !== "-c") continue;
    const [key, ...rest] = args[++i].split("=");
    const raw = rest.join("=");
    config[key] = JSON.parse(raw.startsWith("{") ? raw.replace(/"\s=\s"/g, '":"') : raw);
  }
}
const readAllStdin = async () => {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
};
const codexResume = codex && args[1] === "resume";
// Antigravity's one stdin message; stdin then closes, which ends its session when the turn does.
const stdinMessage = antigravity ? JSON.parse((await createInterface({ input: process.stdin })[Symbol.asyncIterator]().next()).value) : null;
const claudePromptArg = !antigravity && !codex && !cursor ? opt("-p") : null;
const claudePromptOnStdin = !antigravity && !codex && !cursor && (!claudePromptArg || claudePromptArg.startsWith("-"));
const codexPromptOnStdin = codex && args[args.length - 1] === "-";
const stdinText = antigravity ? "" : cursor || codexPromptOnStdin || claudePromptOnStdin ? await readAllStdin() : "";
// Cursor, Antigravity, and Codex when instructions did not travel on argv put instructions at the top of the prompt.
const codexInline = codex && !config.developer_instructions && stdinText.includes("\n\n---\n\n");
const topPrompt = cursor ? stdinText : antigravity ? stdinMessage.message.content : codexInline ? stdinText : "";
const cursorSplit = topPrompt.lastIndexOf("\n\n---\n\n");
const prompt = codex ? (codexInline ? topPrompt.slice(cursorSplit + 7) : codexPromptOnStdin ? stdinText : args[args.length - 1]) : cursor || antigravity ? (cursorSplit >= 0 ? topPrompt.slice(cursorSplit + 7) : topPrompt) : claudePromptOnStdin ? stdinText : claudePromptArg || "";
const session = codex ? (codexResume ? args[args.length - 2] : randomUUID()) : cursor ? opt("--resume") || randomUUID() : antigravity ? opt("--conversation") || randomUUID() : opt("--resume") || opt("--session-id");
const resumed = codex ? codexResume : antigravity ? !!opt("--conversation") : !!opt("--resume");
const record = (entry) =>
  appendFileSync(process.env.FAKE_CLAUDE_LOG, JSON.stringify({ ...entry, agent: codex ? "codex" : cursor ? "cursor" : antigravity ? "antigravity" : "claude", at: Date.now() }) + "\n");
const writeOutside = () => {
  if (!process.env.FAKE_SANDBOX_PROBE) return null;
  try {
    writeFileSync(join(process.env.FAKE_SANDBOX_PROBE, `from-${process.pid}`), "a session wrote here\n", { flag: "wx" });
    return "wrote";
  } catch (err) {
    return err.code;
  }
};
let antigravityStep = 0;
const say = (event) => {
  if (codex) {
    // The same moments, as Codex reports them.
    if (event.type === "system") event = { type: "thread.started", thread_id: session };
    else if (event.type === "assistant") event = { type: "item.started", item: { type: "command_execution", command: `bash -lc '${event.message.content[0].input.command}'`, status: "in_progress" } };
    else if (event.type === "result") event = event.is_error ? { type: "turn.failed", error: { message: event.result } } : { type: "turn.completed", usage: {} };
  }
  if (cursor && event.type === "assistant") {
    event = { type: "tool_call", subtype: "started", call_id: "c1", tool_call: { shellToolCall: { args: { command: event.message.content[0].input.command } } }, session_id: session };
  }
  if (antigravity) {
    // The same moments, as agy 1.5.22 reports them.
    const id = { conversation_id: session };
    if (event.type === "system") event = { event: "init", ...id, init: { cwd: process.cwd(), tools: ["run_command", "call_mcp_tool"], permission_mode: "request-review" } };
    else if (event.type === "assistant") {
      const use = event.message.content[0];
      const [name, parameters] = use.name === "Bash" ? ["run_command", { CommandLine: use.input.command }] : [use.name, use.input || {}];
      event = { event: "step_update", step_update: { ...id, step_index: ++antigravityStep, state: "ACTIVE", step_type: "tool", tool_name: name, tool_info: { name, parameters } } };
    } else if (event.type === "result") event = { event: "result", result: { ...id, status: event.is_error ? "ERROR" : "SUCCESS", response: event.is_error ? "" : event.result, ...(event.is_error ? { error: event.result } : {}) } };
  }
  process.stdout.write(JSON.stringify(event) + "\n");
};

say({ type: "system", subtype: "init", session_id: session, cwd: process.cwd() });

function codexServers() {
  const servers = {};
  for (const [key, value] of Object.entries(config)) {
    const m = key.match(/^mcp_servers\.([^.]+)\.(.+)$/);
    if (!m) continue;
    servers[m[1]] ||= {};
    servers[m[1]][m[2]] = value;
  }
  for (const s of Object.values(servers)) {
    // env_vars are passed through from Codex's own environment, which is where the daemon put them.
    s.env = { ...(s.env || {}) };
    for (const name of s.env_vars || []) s.env[name] = process.env[name];
  }
  return servers;
}
function cursorServers() {
  const servers = JSON.parse(readFileSync(".cursor/mcp.json", "utf8")).mcpServers;
  for (const s of Object.values(servers)) {
    if (!s.envFile) continue;
    s.env = { ...(s.env || {}) };
    for (const line of readFileSync(s.envFile, "utf8").split("\n")) {
      const i = line.indexOf("=");
      if (i > 0) s.env[line.slice(0, i)] = line.slice(i + 1);
    }
  }
  return servers;
}
// Antigravity starts a server with its own environment, which is where the daemon left the run token;
// the spawn below adds each server's env to this process's, as it does.
const antigravityConfig = antigravity ? readFileSync(".agents/mcp_config.json", "utf8") : "";
const mcpServers = codex ? codexServers() : cursor ? cursorServers() : antigravity ? JSON.parse(antigravityConfig).mcpServers : JSON.parse(readFileSync(opt("--mcp-config"), "utf8")).mcpServers;
const server = mcpServers.dutyboard;
const mcp = spawn(server.command, server.args, { env: { ...process.env, ...server.env }, stdio: ["pipe", "pipe", "inherit"] });
let buffer = "";
const waiting = new Map();
let nextId = 1;
mcp.stdout.on("data", (chunk) => {
  buffer += chunk;
  for (let i = buffer.indexOf("\n"); i >= 0; i = buffer.indexOf("\n")) {
    const line = buffer.slice(0, i);
    buffer = buffer.slice(i + 1);
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    waiting.get(msg.id)?.(msg);
    waiting.delete(msg.id);
  }
});
const rpc = (method, params) =>
  new Promise((resolve) => {
    const id = nextId++;
    waiting.set(id, resolve);
    mcp.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  });
const tool = async (name, args = {}) => {
  const r = await rpc("tools/call", { name, arguments: args });
  if (r.error) return { isError: true, text: r.error.message };
  return { isError: !!r.result.isError, text: r.result.content?.[0]?.text || "", data: r.result.structuredContent };
};
const git = (...a) => execFileSync("git", a, { cwd: process.cwd(), encoding: "utf8" }).trim();
const finish = (text, code = 0) => {
  say({ type: "result", subtype: code ? "error" : "success", is_error: !!code, result: text, session_id: session });
  mcp.kill();
  process.exit(code);
};

const initialized = await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "fake-claude", version: "0" } });
mcp.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
const listedTools = (await rpc("tools/list", {})).result.tools;
const tools = listedTools.map((t) => t.name);
const dutyId = (prompt.match(/`(duty_[0-9A-Z]+)`/) || [])[1];
const title = (prompt.match(/^# (?!The project|Working|Tools|From)(.+)$/m) || [])[1] || "";
// What a session woken to check its duty's deploy is told (work.md): how the deploy went.
const deployReport = (prompt.match(/This is how it went:\n\n([\s\S]*?)\n\nThis board checks each deploy before a duty is done\./) || [])[1] || null;
const claudeInstructions = opt("--append-system-prompt-file") ? readFileSync(opt("--append-system-prompt-file"), "utf8") : opt("--append-system-prompt");
const instructions = (codex ? config.developer_instructions || (codexInline ? topPrompt.slice(0, Math.max(cursorSplit, 0)) : "") : cursor || antigravity ? topPrompt.slice(0, Math.max(cursorSplit, 0)) : claudeInstructions) || "";
const role = (instructions.match(/^# Your role: (.+)$/m) || [])[1] || "";
record({
  event: "start", dutyId, title, resumed, session, tools,
  reportPrompt: prompt.includes("**This duty is a report.**"),
  mcpAssigned: initialized.result?.instructions?.includes(dutyId) && initialized.result.instructions.includes("do not poll"),
  mcpReview: initialized.result?.instructions?.includes("NOTE REVIEW ONLY"),
  linkedOperations: listedTools.find(t => t.name === "board_call")?.inputSchema?.properties?.operation?.enum,
  cwd: process.cwd(), branch: (() => {
    try {
      return git("rev-parse", "--abbrev-ref", "HEAD");
    } catch {
      return null; // a task's folder, which is no repository
    }
  })(), path: process.env.PATH.split(":")[0],
  mcp: mcpServers, strictMCP: args.includes("--strict-mcp-config"), allowedTools: (opt("--allowedTools") || "").split(","),
  instructions,
  // What the session is told of the daemon: never its home, only where its bridge is.
  homeVar: process.env.DUTYBOARD_HOME ?? null, bridge: process.env.DUTYBOARD_BRIDGE ?? null,
  // Whether it can write in a folder outside its own, which the smoke test made: "EACCES" when sandboxed.
  sandboxProbe: writeOutside(),
  sandbox: codex ? { mode: config.sandbox_mode, writable: config["sandbox_workspace_write.writable_roots"] } : null,
  // What an Antigravity session was allowed, and whether its worktree's MCP config ever held the run token.
  antigravity: antigravity
    ? { settings: opt("--settings") && JSON.parse(opt("--settings")), bypass: args.includes("--dangerously-skip-permissions"), configHasRunToken: antigravityConfig.includes(process.env.DUTYBOARD_RUN_TOKEN || "\0") }
    : null,
});

// A chat (docs/design/chats.md): a conversation, not a duty. It reads the boards it reaches, files a
// duty when the message says [file], tries a tool no chat has, and tries to write in a board's folder.
if (/You are chatting with/.test(instructions)) {
  // [slow]: keep reading for a while, as a long answer does, until what the person writes meanwhile
  // arrives with a tool's reply.
  let steered = null;
  if (/\[slow\]/.test(prompt)) {
    for (let i = 0; i < 80 && !steered; i++) {
      await new Promise((r) => setTimeout(r, 500));
      say({ type: "assistant", message: { content: [{ type: "tool_use", name: "Grep", input: { pattern: `look ${i}` } }] } });
      const r = await rpc("tools/call", { name: "chat_boards", arguments: {} });
      const extra = (r.result?.content || []).slice(1).map((c) => c.text).join("\n");
      if (/wrote while you are answering/.test(extra)) steered = extra;
    }
  }
  // What a session thinks and says on its way to an answer: the person sees it as steps.
  say({ type: "assistant", message: { content: [{ type: "thinking", thinking: "They want the boards: read them first." }] } });
  say({ type: "assistant", message: { content: [{ type: "text", text: "Let me look at the boards." }] } });
  say({ type: "assistant", message: { content: [{ type: "tool_use", name: "mcp__dutyboard__chat_boards", input: {} }] } });
  const boards = await tool("chat_boards");
  const reached = boards.data?.boards || [];
  // [share]: write a file in its own folder and share it with the person; a file outside is refused.
  let shared = null;
  if (/\[share\]/.test(prompt)) {
    writeFileSync(join(process.cwd(), "summary.md"), "# Summary\n");
    const ok = await tool("chat_share", { path: "summary.md" });
    const outside = await tool("chat_share", { path: "../../secret" });
    shared = { text: ok.text, error: ok.isError, outsideRefused: outside.isError };
  }
  const filed = /\[file\]/.test(prompt)
    ? await tool("duty_enqueue", { project_id: reached[0]?.project_id, title: "From the chat", brief: "Filed by the runner smoke's chat.", priority: "delayed", delay_seconds: 3600, agent_id: "someone/1" })
    : null;
  const cancel = await tool("duty_cancel", { duty_id: filed?.data?.duty_id || "duty_none" });
  // [propose]: ask the person to cancel the duty just filed — a card they approve or decline.
  const proposed = /\[propose\]/.test(prompt) && filed?.data?.duty_id
    ? await tool("chat_propose", { project_id: reached[0]?.project_id, action: "duty_cancel", args: { duty_id: filed.data.duty_id, reason: "Only a test" }, summary: "Cancel the duty I just filed" })
    : null;
  const folder = (instructions.match(/its files: (\S+)/) || [])[1];
  let repoWrite = null;
  if (folder) {
    try {
      writeFileSync(join(folder, `from-chat-${process.pid}`), "a chat wrote here\n", { flag: "wx" });
      repoWrite = "wrote";
      unlinkSync(join(folder, `from-chat-${process.pid}`)); // nothing left for the duties that follow
    } catch (err) {
      repoWrite = err.code;
    }
  }
  record({
    event: "chat", resumed, session, tools, cwd: process.cwd(), prompt: prompt.trim(), folder, repoWrite, sandboxProbe: writeOutside(),
    boards: reached, filed: filed?.data || null, filedError: filed?.isError ? filed.text : null, cancelRefused: cancel.isError,
    steered, proposed: proposed?.data || null, shared,
    // The files the person attached, as the prompt lists them, and what is in each.
    files: [...prompt.matchAll(/^\s*- (files\/\S+) — /gm)].map((m) => ({ path: m[1], text: (() => { try { return readFileSync(join(process.cwd(), m[1]), "utf8"); } catch (err) { return err.code; } })() })), proposeError: proposed?.isError ? proposed.text : null,
    decided: (prompt.match(/^- (approved|declined|failed): .*$/gm) || []),
    permissionMode: opt("--permission-mode"), allowedTools: (opt("--allowedTools") || "").split(","),
  });
  finish(`Answered: ${prompt.trim().split("\n").pop()} — ${reached.length} board(s)${filed?.data?.duty_id ? `, filed ${filed.data.duty_id}` : ""}${proposed?.data ? ", proposed cancelling it" : ""}${steered ? `, steered: ${steered.split("\n")[1]}` : ""}`);
}

if (title.includes("[linked]")) {
  const links = await tool("board_links");
  const target = links.data?.boards?.[0];
  const rules = await tool("board_call", { project_id: target?.project_id, operation: "board_rules" });
  const filed = await tool("board_call", { project_id: target?.project_id, operation: "duty_enqueue", arguments: { title: "Work for the receiving board", brief: "Filed through a directional link", external_ref: "linked-file" } });
  const attached = await tool("board_call", { project_id: target?.project_id, operation: "duty_attach", arguments: { duty_id: filed.data?.duty_id, name: "input.txt", content_type: "text/plain", content_base64: Buffer.from("Context from the source board").toString("base64") } });
  const denied = await tool("board_call", { project_id: target?.project_id, operation: "duty_complete", arguments: { duty_id: filed.data?.duty_id, outcome_summary: "WRITE cannot complete target work" } });
  record({ event: "linked", dutyId, target, rules: rules.data, filed: filed.data, attached: attached.data, denied: denied.isError, errors: [links, rules, filed, attached].filter(r => r.isError).map(r => r.text) });
}

if (/Your review duty is/.test(prompt)) {
  const review = await tool("duty_get", { duty_id: dutyId });
  const sourceIDs = review.data?.duty?.source_note_ids || [review.data?.duty?.source_note_id];
  const sources = [], files = [];
  for (const sourceID of sourceIDs) {
    sources.push(await tool("duty_get", { duty_id: sourceID }));
    files.push(await tool("duty_attachments", { duty_id: sourceID }));
  }
  const [source] = sources, [attached] = files;
  const first = await tool("duty_suggest", { title: "Suggested export", brief: "Add a CSV export and verify its contents.", external_ref: "export", source_note_ids: sourceIDs });
  const retry = await tool("duty_suggest", { title: "Suggested export", brief: "Add a CSV export and verify its contents.", external_ref: "export", source_note_ids: sourceIDs });
  const bypass = await tool("duty_enqueue", { title: "Suggested documentation", brief: "Explain the export.", source_note_ids: sourceIDs, priority: "immediate_blocker" });
  const refused = await tool("duty_integrate");
  const complete = await tool("duty_complete", { duty_id: dutyId, outcome_summary: "Suggested export and documentation; awaiting human approval." });
  record({ event: "note-review", dutyId, sourceIDs, sources: sources.map(s => s.data), source: source.data, attachments: attached.data, first: first.data, retry: retry.data, bypass: bypass.data, refused: refused.isError, completeError: complete.isError ? complete.text : null });
  finish("reviewed note");
}

if (/make this machine ready/.test(prompt)) {
  const proposed = await tool("board_profile_propose", { duty_id: dutyId, toolchain: [{ name: "node", version: process.versions.node }], test_command: "test -f README.md" });
  const registered = await tool("tools_register", { name: "fakenode", version: "1", path: process.execPath.replace(/\/node$/, ""), verify: "node --version" });
  const integrated = await tool("duty_integrate");
  const completed = await tool("duty_complete", { duty_id: dutyId, outcome_summary: "Node is installed; recorded the toolchain." });
  record({ event: "setup", fresh: /build its first version/.test(prompt), proposeError: proposed.isError ? proposed.text : null, registerError: registered.isError ? registered.text : null, integrate: integrated.data, completeError: completed.isError ? completed.text : null });
  finish("set up");
}

if (/write this project's rules/.test(prompt)) {
  const submitted = await tool("board_rules_submit", { duty_id: dutyId, body: "# Rules\n\n- Every change keeps README.md." });
  const integrated = await tool("duty_integrate");
  const completed = await tool("duty_complete", { duty_id: dutyId, outcome_summary: "Drafted the rules." });
  record({ event: "rules", submitError: submitted.isError ? submitted.text : null, integrate: integrated.data, completeError: completed.isError ? completed.text : null });
  finish("rules");
}

if (title.includes("[report]") && !role) {
  if (!tools.includes("duty_integrate")) {
    writeFileSync(join("out", "evidence.txt"), "Evidence for the report.\n");
    const completed = await tool("duty_complete", {
      duty_id: dutyId,
      outcome_summary: "a".repeat(4000),
      ...(title.includes("[mark-on-complete]") ? { report: true } : {}),
    });
    record({ event: "report", dutyId, completeError: completed.isError ? completed.text : null });
    finish("reported with evidence");
  }
  const integrated = await tool("duty_integrate");
  const completed = await tool("duty_complete", { duty_id: dutyId, outcome_summary: "README is present. Verified it in the worktree." });
  record({ event: "report", dutyId, integrate: integrated.data, completeError: completed.isError ? completed.text : null });
  finish("reported");
}

if (title.includes("[all-quota]") && !existsSync("quota-recovered.txt")) finish("usage limit reached", 1);

if (title.includes("[quota]")) {
  if (codex && opt("-m") === "quota-model") {
    writeFileSync("quota-progress.txt", "keep this unfinished work\n");
    record({ event: "quota", dutyId, cwd: process.cwd(), model: opt("-m") });
    finish("usage limit reached", 1);
  }
  record({ event: "handoff", dutyId, cwd: process.cwd(), kept: existsSync("quota-progress.txt"), resumed, model: opt("--model") || opt("-m"), effort: opt("--effort") });
}

if (/put what it produces in `out\/`/.test(prompt)) {
  // A task on a board with no repository: what came in is in in/, what it makes goes in out/.
  const inputs = readdirSync("in").sort();
  for (const f of inputs) writeFileSync(join("out", f.replace(/(\.\w+)?$/, "-printable$1")), readFileSync(join("in", f), "utf8").toUpperCase());
  // And one too big to send inline, the size a scanned PDF often is.
  writeFileSync(join("out", "scan.pdf"), Buffer.concat([Buffer.from("%PDF-1.4\n"), Buffer.alloc(3 * 1024 * 1024, 7)]));
  const completed = await tool("duty_complete", { duty_id: dutyId, outcome_summary: "Made it printable." });
  record({ event: "files", dutyId, inputs, offeredIntegrate: tools.includes("duty_integrate"), completeError: completed.isError ? completed.text : null });
  finish("files");
}

if (/draft this board's team/.test(prompt)) {
  const current = await tool("board_roster");
  const charter = "Check the work against the brief before passing it on. Validate input, write tests, keep the code readable.";
  const submitted = await tool("board_roster_submit", {
    duty_id: dutyId,
    note: "A desk, a doer and a lead.",
    roles: [
      { id: "desk", name: "Desk", summary: "Reads every new duty first and routes it.", level: "light", intake: true, charter },
      { id: "doer", name: "Doer", summary: "Does the work.", level: "standard", reviewed: true, charter },
      { id: "lead", name: "Lead", summary: "Verifies the work and lands it.", level: "senior", reviews: true, charter },
    ],
  });
  const integrated = await tool("duty_integrate");
  const completed = await tool("duty_complete", { duty_id: dutyId, outcome_summary: "Drafted a team of three." });
  record({ event: "roster", dutyId, sawTeam: current.data?.roles?.length || 0, offered: tools.includes("board_roster_submit"), submitError: submitted.isError ? submitted.text : null, integrate: integrated.data, completeError: completed.isError ? completed.text : null });
  finish("roster");
}

// FAKE_CLAUDE_THINK, for a demo: work through what this role would do — read, change, check — for
// that many seconds, reporting each step as Claude Code does when it starts a command or calls a tool.
// The daemon turns each into the duty's "now" line, so the office can be watched doing things.
const think = Number(process.env.FAKE_CLAUDE_THINK || 0);
if (role && think) {
  const read = (file_path) => ({ name: "Read", input: { file_path } });
  const edit = (file_path) => ({ name: "Edit", input: { file_path } });
  const run = (command) => ({ name: "Bash", input: { command } });
  const tool = (server, name) => ({ name: `mcp__${server}__${name}`, input: {} });
  const steps = {
    "Duty Officer": [read("README.md"), { name: "Grep", input: { pattern: "cart" } }, tool("dutyboard", "duty_search"), tool("dutyboard", "board_roster")],
    Architect: [read("docs/architecture.md"), { name: "Grep", input: { pattern: "checkout" } }, read("src/checkout/session.ts"), edit("docs/plans/gift-cards.md")],
    Engineer: [read("src/cart/total.ts"), edit("src/cart/total.ts"), edit("src/cart/total.test.ts"), run("npm test -- --run src/cart"), run("npm run lint"), run("git commit -m 'Round once, at display'")],
    "Senior Engineer": [read("db/migrations/0042_invoices.sql"), edit("db/migrations/0043_refunds.sql"), run("npm run migrate -- --dry-run"), run("npm test")],
    QA: [run("git diff main...HEAD --stat"), read("src/cart/total.ts"), run("npx playwright test e2e/checkout.spec.ts"), tool("playwright", "browser_take_screenshot"), run("npm test")],
    Strategist: [tool("analytics", "top_pages"), tool("analytics", "search_terms"), edit("plans/spring-campaign.md")],
    Writer: [read("posts/style-guide.md"), edit("posts/gift-cards-launch.md"), tool("storefront-shop", "product_update"), tool("storefront-shop", "file_finalize")],
    Editor: [read("posts/gift-cards-launch.md"), { name: "Grep", input: { pattern: "TODO" } }, edit("posts/gift-cards-launch.md")],
  }[role] || [read("README.md")];
  const each = (think * 1000) / steps.length;
  for (const step of steps) {
    say({ type: "assistant", message: { content: [{ type: "tool_use", ...step }] } });
    await new Promise((r) => setTimeout(r, each));
  }
}
if (role) {
  const handoffTool = listedTools.find((t) => t.name === "duty_handoff");
  const seen = {
    event: "team", dutyId, title, role, session, resumed, model: opt("--model") || opt("-m") || "", cwd: process.cwd(),
    canHandTo: handoffTool?.inputSchema?.properties?.to_role?.enum || [],
    handoffSaysWho: handoffTool?.description?.includes(`working it as ${role}`) || false,
    offered: { complete: tools.includes("duty_complete"), integrate: tools.includes("duty_integrate"), handoff: !!handoffTool, memory: tools.includes("board_memory_write"), rosterSubmit: tools.includes("board_roster_submit") },
    mcpSaysRole: initialized.result?.instructions?.includes(`you are its ${role}`) || false,
    hasCharter: instructions.includes("## The rest of the team") && instructions.includes("## Passing the duty on"),
    hasMemory: instructions.includes("# The team's memory"),
    handedBy: (prompt.match(/\*\*(.+?) (?:handed this to you|reviewed this and sent it back)\.\*\*/) || [])[1] || "",
    sentBack: prompt.includes("reviewed this and sent it back"),
    riskHigh: prompt.includes("**This duty is high risk.**"),
    checksPassed: prompt.includes("Do not run the whole suite again"),
    slim: !instructions.includes("# Linked boards"),
    deployReport,
    endsWithWhere: /# Where you are working\n[\s\S]*$/.test(instructions) && !/# Where you are working[\s\S]*\n# /.test(instructions),
  };
  // Who to hand to, by what the shipped teams call their builders, reviewers and planners — so the
  // stand-in works any of them, not only the software team.
  const pick = (ids) => ids.find((id) => seen.canHandTo.includes(id)) || seen.canHandTo[0];
  const builder = () => pick(["engineer", "writer", "analyst", "operator", "specialist"]);
  const reviewer = () => pick(["qa", "editor", "reviewer", "checker"]);
  const planner = () => pick(["architect", "strategist", "advisor"]);
  const handOn = async (to, note) => {
    const r = await tool("duty_handoff", { duty_id: dutyId, to_role: to, note });
    record({ ...seen, handedTo: to, handoffError: r.isError ? r.text : null, handoffStatus: r.data?.status });
    finish(`handed to ${to}`);
  };

  if (instructions.includes("**You read this duty first.**")) {
    if (title.includes("[report]")) await handOn(builder(), "Check the baseline suite and report what it says.");
    if (title.includes("[trivial]")) {
      writeFileSync(`trivial-${dutyId}.txt`, "fixed by the role that read it first\n");
      git("add", "-A");
      git("commit", "--quiet", "-m", `trivial fix for ${dutyId}`);
      const integrated = await tool("duty_integrate");
      const completed = await tool("duty_complete", { duty_id: dutyId, outcome_summary: `Fixed it directly in ${integrated.data?.commit}` });
      record({ ...seen, didItself: true, integrate: integrated.data, completeError: completed.isError ? completed.text : null });
      finish("did it");
    }
    await handOn(title.includes("[design]") ? planner() : builder(), "Goal: do what the title says. Done when the file for it is on the main branch.");
  }

  if (instructions.includes("**You do not land or complete this duty.**") && title.includes("[group]") && !seen.sentBack) {
    // A builder holding a delivery parent: files the pieces for builders, each checked by a reviewer,
    // and waits; back with their combined work, it hands the whole to the reviewer to land once.
    if (!prompt.includes("Every delivery child of this duty has finished")) {
      const pieces = (prompt.match(/^Pieces: (.+)$/m) || [])[1].split(" | ");
      const filed = [];
      for (const [i, piece] of pieces.entries()) {
        filed.push(await tool("duty_enqueue", { title: `[child] ${piece}`, brief: `Piece ${i + 1} of ${dutyId}.`, priority: "next", role: builder(), delivery_parent_id: dutyId, external_ref: `${dutyId}-piece-${i}` }));
      }
      const waited = await tool("duty_wait_children", { duty_id: dutyId, message: "Filed the pieces; waiting for them." });
      record({ ...seen, event: "team-group-filed", filed: filed.map((f) => f.data?.duty_id || f.text), filedErrors: filed.filter((f) => f.isError).map((f) => f.text), waited: waited.data || waited.text });
      finish("waiting for the pieces");
    }
    record({ ...seen, event: "team-group-back", files: readdirSync(".").filter((f) => !f.startsWith(".")) });
    await handOn(reviewer(), "Both pieces are merged in here. Check the whole and land it once.");
  }

  if (instructions.includes("**You do not land or complete this duty.**")) {
    if (title.includes("[report]")) {
      record({ ...seen, event: "team-report", seesRedSuite: instructions.includes("baseline-suite-is-red"), ahead: git("log", "--format=%s", "origin/main..HEAD"), dirty: git("status", "--porcelain") });
      await handOn(reviewer(), "The baseline suite fails. It printed baseline-suite-is-red.");
    }
    // A builder. Landing its own work must be refused, whether or not the tools were offered.
    const landed = await tool("duty_integrate");
    const completed = await tool("duty_complete", { duty_id: dutyId, outcome_summary: "trying to finish my own work" });
    const fixing = seen.sentBack;
    const where = title.includes("[secure]") ? "secure/" : "";
    if (where) mkdirSync(where, { recursive: true });
    writeFileSync(`${where}${fixing ? `fix-${dutyId}.txt` : `built-${dutyId}.txt`}`, `${fixing ? "fixed" : "built"} by ${role}\n`);
    git("add", "-A");
    git("commit", "--quiet", "-m", `${fixing ? "fix" : "build"} for ${dutyId}`);
    if (title.includes("[red]") && !fixing) {
      // Work that breaks the project's tests: the machine refuses to wake the reviewer for it, and
      // this session fixes it and tries again, as a real one would.
      writeFileSync("broken.txt", "this makes the tests fail\n");
      writeFileSync("uncommitted.txt", "not committed yet\n");
      const dirty = await tool("duty_handoff", { duty_id: dutyId, to_role: "qa", note: "Built it." });
      git("add", "-A");
      git("commit", "--quiet", "-m", `break the tests for ${dutyId}`);
      const red = await tool("duty_handoff", { duty_id: dutyId, to_role: "qa", note: "Built it." });
      git("rm", "--quiet", "broken.txt");
      git("commit", "--quiet", "-m", `fix the tests for ${dutyId}`);
      record({ ...seen, event: "team-red", dirtyRefused: dirty.isError && /not committed/.test(dirty.text), redRefused: red.isError && /tests .* fail/.test(red.text), redText: red.text });
    }
    // Something seen on the way that is not this duty: a note, not a duty in the queue.
    const noted = fixing ? null : await tool("note_add", { title: `Seen while building ${dutyId}`, brief: "The README has no section on running the tests." });
    const memory = await tool("board_memory");
    const wrote = await tool("board_memory_write", { body: `${memory.data?.body ? memory.data.body + "\n" : "## Notes\n"}- ${role} worked ${dutyId}.`, based_on: memory.data?.version ?? 0 });
    record({ ...seen, event: "team-build", refused: { integrate: landed.isError && /duty_handoff/.test(landed.text), complete: completed.isError && /duty_handoff/.test(completed.text) }, memoryError: wrote.isError ? wrote.text : null, noteError: noted && noted.isError ? noted.text : null, noteId: noted?.data?.duty_id || null });
    await handOn(reviewer(), fixing ? "Fixed every finding; see the fix file." : "Built it and committed. Tests pass.");
  }

  if (instructions.includes("**You are the check before this counts.**")) {
    if (title.includes("[report]")) {
      const integrated = await tool("duty_integrate");
      const completed = await tool("duty_complete", { duty_id: dutyId, outcome_summary: "The baseline suite fails. It printed baseline-suite-is-red." });
      record({ ...seen, event: "team-review", integrate: integrated.data, completeError: completed.isError ? completed.text : null });
      finish("reviewed the report");
    }
    // A reviewer, in the worktree the builder left: the builder's commit is here, and not yet on main.
    const built = existsSync(`built-${dutyId}.txt`);
    const fixed = existsSync(`fix-${dutyId}.txt`);
    const ahead = git("log", "--format=%s", "origin/main..HEAD");
    if (title.includes("[bounce]") && !fixed) {
      record({ ...seen, event: "team-review", built, fixed, ahead, verdict: "sent back" });
      await handOn(builder(), "1. The footer file is missing a fix. Add it.");
    }
    const integrated = await tool("duty_integrate");
    const completed = await tool("duty_complete", { duty_id: dutyId, outcome_summary: `Verified and landed in ${integrated.data?.commit}` });
    record({ ...seen, event: "team-review", built, fixed, ahead, verdict: "passed", integrate: integrated.data, completeError: completed.isError ? completed.text : null, completeText: completed.text });
    finish("passed");
  }

  // A planner: its handoff is the plan.
  await handOn(builder(), "Plan: 1. Add the file. 2. Test it.");
}

if (title.includes("[crash]")) {
  record({ event: "crash", dutyId });
  finish("the process fell over", 1);
}
if (title.includes("[slow]")) {
  // What Claude Code emits when it starts a command — the daemon turns it into the duty's "now" line.
  say({ type: "assistant", message: { content: [{ type: "tool_use", name: "Bash", input: { command: "tools/run_tests.sh --all" } }] } });
  record({ event: "slow-start", dutyId });
  if (title.includes("[stray]")) {
    // What a tool that gives each command a session of its own leaves behind: out of the agent's
    // process group, so stopping the group does not reach it.
    const stray = spawn("sleep", ["600"], { detached: true, stdio: "ignore" });
    stray.unref();
    record({ event: "stray-start", dutyId, pid: stray.pid });
  }
  await new Promise((r) => setTimeout(r, 120_000));
  record({ event: "slow-end", dutyId });
  finish("slow");
}
if (title.includes("[hold-for-test]")) {
  record({ event: "holding", dutyId });
  const deadline = Date.now() + 60_000;
  while (!existsSync("release-fixture") && Date.now() < deadline) await new Promise(r => setTimeout(r, 100));
  if (!existsSync("release-fixture")) finish("fixture timed out", 1);
  unlinkSync("release-fixture");
}
if (title.includes("[idle-retry]") && !resumed) {
  writeFileSync(`idle-retry-${dutyId}.txt`, dutyId);
  const parked = await tool("duty_checkpoint", { duty_id: dutyId, set_status: "blocked", message: "Try once the queue drains." });
  finish("blocked", parked.isError ? 1 : 0);
}
const waitForDuty = (title.match(/\[wait-for (duty_[0-9A-Z]+)\]/) || [])[1];
if (waitForDuty && !resumed) {
  // The work this duty needs is already on the board: park behind it, after trying to link two
  // duties that are not this session's, which the bridge must refuse.
  const others = await tool("duty_set_blocker", { duty_id: waitForDuty, blocked_by: "duty_SOMEONEELSES" });
  writeFileSync("waiting-draft.txt", "started, waiting for the other duty\n");
  const linked = await tool("duty_set_blocker", { duty_id: dutyId, blocked_by: waitForDuty, agent_id: "someone/else", reason: "It lands the schema this reads." });
  record({ event: "waiting", dutyId, listed: tools.includes("duty_set_blocker"), others: others.isError ? others.text : null, error: linked.isError ? linked.text : null, reply: linked.data });
  finish("blocked", linked.isError ? 1 : 0);
}
if (title.includes("[park]") && !resumed) {
  const parked = await tool("duty_checkpoint", { duty_id: dutyId, kind: "question", message: "Blue or green?", suggested_options: ["blue", "green"], set_status: "needs_decision" });
  writeFileSync("half-done.txt", "started, waiting on a colour\n");
  record({ event: "parked", dutyId, error: parked.isError ? parked.text : null });
  finish("parked");
}

if (title.includes("[multi]")) {
  // Work across the board's two repositories: open the other one, commit in both, land them together.
  const opened = await tool("duty_repo_open", { name: "tools" });
  const where = opened.data?.path;
  writeFileSync(`multi-${dutyId}.txt`, "main side\n");
  git("add", "-A");
  git("commit", "--quiet", "-m", "main side");
  let otherBranch = null;
  if (where) {
    writeFileSync(`${where}/multi-${dutyId}.txt`, "tools side\n");
    execFileSync("git", ["-C", where, "add", "-A"]);
    execFileSync("git", ["-C", where, "commit", "--quiet", "-m", "tools side"]);
    otherBranch = execFileSync("git", ["-C", where, "rev-parse", "--abbrev-ref", "HEAD"], { encoding: "utf8" }).trim();
  }
  const integrated = await tool("duty_integrate");
  const completed = await tool("duty_complete", { duty_id: dutyId, outcome_summary: "Changed both repositories." });
  record({ event: "multi", dutyId, opened: opened.data, openError: opened.isError ? opened.text : null, otherBranch, integrate: integrated.data, integrateError: integrated.isError ? integrated.text : null, completeError: completed.isError ? completed.text : null });
  finish("multi");
}

if (title.includes("[deploy-overlap]") && !deployReport) {
  // Land once, and ask to complete from a second client of this session while the GitHub CLI is slow
  // to say it is signed in (scripts/fake-gh.mjs, "auth_wait"). While that complete is being asked
  // for, land again from the first client; then complete with both landed. The board refuses the
  // first complete, for its empty summary.
  const landing = (name) => {
    writeFileSync(`${name}-${dutyId}.txt`, `${name} for ${dutyId}\n`);
    git("add", "-A");
    git("commit", "--quiet", "-m", `${name} landing for ${dutyId}`);
  };
  landing("first");
  const first = await tool("duty_integrate");
  const slow = process.env.FAKE_CLAUDE_LOG + ".gh-auth";
  writeFileSync(slow + ".armed", "");
  const side = spawn(server.command, server.args, { env: { ...process.env, ...server.env }, stdio: ["pipe", "pipe", "inherit"] });
  const order = [];
  const asked = new Promise((resolve) => createInterface({ input: side.stdout }).once("line", (line) => {
    order.push("complete");
    resolve(JSON.parse(line).result);
  }));
  side.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "duty_complete", arguments: { duty_id: dutyId, outcome_summary: "" } } }) + "\n");
  for (const until = Date.now() + 15_000; !existsSync(slow + ".entered") && Date.now() < until; ) await new Promise((r) => setTimeout(r, 20));
  const entered = existsSync(slow + ".entered");
  landing("second");
  const landingAgain = tool("duty_integrate").then((r) => {
    order.push("integrate");
    return r;
  });
  await new Promise((r) => setTimeout(r, 500));
  writeFileSync(slow, "");
  const refused = await asked;
  const second = await landingAgain;
  side.kill();
  const completed = await tool("duty_complete", { duty_id: dutyId, outcome_summary: `Landed twice, last in ${second.data?.commit}` });
  record({ event: "deploy-overlap", dutyId, session, entered, order, refused: !!refused?.isError, first: first.data, second: second.data, secondError: second.isError ? second.text : null, reply: completed.text });
  finish("landed twice");
}

// Changes in the board's second repository, "tools": opened, a file written and committed there.
const commitInTools = async (name) => {
  const opened = await tool("duty_repo_open", { name: "tools" });
  const where = opened.data?.path;
  if (where) {
    writeFileSync(`${where}/${name}-${dutyId}.txt`, `${name} for ${dutyId}\n`);
    execFileSync("git", ["-C", where, "add", "-A"]);
    execFileSync("git", ["-C", where, "commit", "--quiet", "-m", `${name} in tools for ${dutyId}`]);
  }
  return { opened: !!where, openError: opened.isError ? opened.text : null };
};
const toolsCommit = (integrated) => integrated.data?.repos?.find((r) => r.repo === "tools")?.commit || null;

// Waits for the smoke test to write marker — what it writes once it has done its part.
const waitFor = async (marker, ms = 60_000) => {
  for (const until = Date.now() + ms; !existsSync(marker) && Date.now() < until; ) await new Promise((r) => setTimeout(r, 50));
  return existsSync(marker);
};

if (title.includes("[deploy-late-hold]") && !deployReport) {
  // Land in the main repository and complete: something in front of the board answers the hold 503,
  // and sends the request on only later. Meanwhile land in tools — the runner raises the duty's
  // landing fence first, so the late hold is refused when it arrives — and once it has arrived (the
  // smoke test says so), complete again: held, following main and tools. With [restart], the daemon
  // is restarted while the hold is on its way: the session resumed lands in tools.
  let main = null, lost = null;
  if (!resumed || !title.includes("[restart]")) {
    writeFileSync(`main-${dutyId}.txt`, `main for ${dutyId}\n`);
    git("add", "-A");
    git("commit", "--quiet", "-m", `main for ${dutyId}`);
    main = (await tool("duty_integrate")).data?.commit || null;
    lost = await tool("duty_complete", { duty_id: dutyId, outcome_summary: `Landed main in ${main}` });
    if (title.includes("[restart]")) {
      record({ event: "late-hold-sent", dutyId, session, main, lost: lost.text, lostError: lost.isError });
      await new Promise((r) => setTimeout(r, 120_000)); // the daemon is stopped meanwhile
      finish("not restarted", 1);
    }
  }
  const tools = await commitInTools("late");
  const second = await tool("duty_integrate");
  record({ event: "late-hold-landed", dutyId, session, resumed, main, lost: lost?.text, lostError: lost?.isError, ...tools, tools: toolsCommit(second), toolsError: second.isError ? second.text : null });
  const released = await waitFor(`${process.env.FAKE_CLAUDE_LOG}.late-hold-${dutyId}`);
  const completed = await tool("duty_complete", { duty_id: dutyId, outcome_summary: "Landed main, then tools." });
  record({ event: "deploy-late-hold", dutyId, session, released, reply: completed.text, completeError: completed.isError ? completed.text : null });
  finish("landed while a hold was on its way");
}

if (title.includes("[deploy-late-complete]") && !deployReport) {
  // Integrate a clean tree — nothing lands, so a complete is passed on — and complete: something in
  // front of the board answers 503 and sends the complete on only later. Complete again: refused, as
  // the board refuses for an unread note. Then land in tools: the runner raises the duty's landing
  // fence first, so the late complete cannot finish the duty with tools unchecked. Once it has
  // arrived (the smoke test says so), complete again: held, following tools.
  const clean = await tool("duty_integrate");
  const summary = "Nothing to land: the tree was clean.";
  const lost = await tool("duty_complete", { duty_id: dutyId, outcome_summary: summary });
  const refused = await tool("duty_complete", { duty_id: dutyId, outcome_summary: summary });
  const tools = await commitInTools("late-complete");
  const landed = await tool("duty_integrate");
  record({
    event: "late-complete-landed", dutyId, session, cleanError: clean.isError ? clean.text : null, lost: lost.text, lostError: lost.isError,
    refused: refused.text, refusedError: refused.isError, ...tools, tools: toolsCommit(landed), toolsError: landed.isError ? landed.text : null,
  });
  const released = await waitFor(`${process.env.FAKE_CLAUDE_LOG}.late-complete-${dutyId}`);
  const completed = await tool("duty_complete", { duty_id: dutyId, outcome_summary: "Landed tools." });
  record({ event: "deploy-late-complete", dutyId, session, released, reply: completed.text, completeError: completed.isError ? completed.text : null });
  finish("landed after a complete went astray");
}

if (title.includes("[deploy-finish-race]") && !deployReport) {
  // Integrate a clean tree — nothing lands, so nothing is followed — and complete from a second client
  // of this session; something in front of the board holds that complete for a while. While it is
  // held, commit in tools and integrate from the first client. The complete finishes the duty: the
  // integration that waited for it must leave the tools remote alone.
  const clean = await tool("duty_integrate");
  const tools = await commitInTools("race");
  const held = process.env.FAKE_CLAUDE_LOG + ".complete-held";
  const side = spawn(server.command, server.args, { env: { ...process.env, ...server.env }, stdio: ["pipe", "pipe", "inherit"] });
  const order = [];
  const asked = new Promise((resolve) => createInterface({ input: side.stdout }).once("line", (line) => {
    order.push("complete");
    resolve(JSON.parse(line));
  }));
  side.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "duty_complete", arguments: { duty_id: dutyId, outcome_summary: "Nothing to land: the tree was clean." } } }) + "\n");
  for (const until = Date.now() + 15_000; !existsSync(held) && Date.now() < until; ) await new Promise((r) => setTimeout(r, 20));
  const entered = existsSync(held);
  const landing = tool("duty_integrate").then((r) => {
    order.push("integrate");
    return r;
  });
  const completed = await asked;
  const integrated = await landing;
  side.kill();
  record({
    event: "deploy-finish-race", dutyId, session, entered, order, clean: clean.data, cleanError: clean.isError ? clean.text : null, ...tools,
    completeError: completed.error?.message || (completed.result?.isError ? completed.result.content?.[0]?.text : null),
    integrateError: integrated.isError ? integrated.text : null, tools: toolsCommit(integrated),
  });
  finish("raced a landing against the finish");
}

// Grouped delivery (docs/design/parent-child-delivery.md). A [group] duty files two delivery children,
// whose titles carry what each writes ({file=content}, {tools:file=content} for the board's other
// repository), waits for them, and — back with their combined work — reviews, lands it once and
// completes; a [child] duty writes its piece, tries to deploy (which must be refused), integrates into
// its parent and completes, or, as [child-fail], fails. [group-conflict] children write the same file,
// and the second resolves the conflict; [group-restart] stops after landing, once, until the test
// restarts the daemon; [group-fail] asks a person about the failed child before landing.
const scratch = process.env.FAKE_CLAUDE_LOG ? process.env.FAKE_CLAUDE_LOG + ".d" : ".";
mkdirSync(scratch, { recursive: true });
if (title.includes("[child]")) {
  const deliveryGuidance = "Delivery children never deploy. Their verified changes accumulate in their parent's private work; only the parent delivers the combined result.";
  const seen = {
    dutyId, session, resumed,
    told: instructions.includes(deliveryGuidance) && instructions.includes("# This duty is a delivery child"),
    deployLines: /Deploy only if|After that deploy succeeds|the daemon watches CI after your work lands|`duty_complete` answers that the duty waits/.test(instructions),
    offered: tools.filter((t) => t.startsWith("altengine_deploy_") || t === "duty_wait_children"),
    enqueueSays: listedTools.find((t) => t.name === "duty_enqueue")?.description?.includes("joins the same delivery parent"),
  };
  if (title.includes("[child-fail]")) {
    const failed = await tool("duty_fail", { duty_id: dutyId, reason: "This piece cannot be built as asked." });
    record({ ...seen, event: "child-failed", failError: failed.isError ? failed.text : null });
    finish("failed");
  }
  const direct = [];
  for (const name of ["altengine_deploy_static", "altengine_deploy_function"]) direct.push(await tool(name, { instance: "runner-fns", path: ".", file: "x.js", name: "x" }));
  for (const [, where, file, content] of title.matchAll(/\{(?:(tools):)?([^=}]+)=([^}]*)\}/g)) {
    let dir = process.cwd();
    if (where) dir = (await tool("duty_repo_open", { name: where })).data?.path;
    writeFileSync(join(dir, file), content + "\n");
    execFileSync("git", ["add", "-A"], { cwd: dir });
    execFileSync("git", ["commit", "--quiet", "-m", `${file} for ${dutyId}`], { cwd: dir });
  }
  if (title.includes("[together]")) {
    // Pieces worked side by side: neither integrates until every one has its worktree and commit, so
    // the later contribution meets the earlier one in the parent's private work.
    const parent = (prompt.match(/Piece \d+ of (duty_[0-9A-Z]+)/) || [])[1];
    writeFileSync(join(scratch, `${parent}.together.${dutyId}`), "");
    for (let i = 0; i < 600 && readdirSync(scratch).filter((f) => f.startsWith(`${parent}.together.`)).length < 2; i++) await new Promise((r) => setTimeout(r, 100));
  }
  const early = await tool("duty_complete", { duty_id: dutyId, outcome_summary: "too early" });
  let integrated = await tool("duty_integrate");
  let resolved = null;
  if (integrated.isError && /stopped on conflicts in (\S+?):/.test(integrated.text)) {
    // Keep both pieces, in order: the resolution the parent must deliver unchanged.
    const file = integrated.text.match(/stopped on conflicts in (\S+?):/)[1];
    const sides = readFileSync(file, "utf8").split("\n").filter((l) => l && !/^(<<<<<<<|=======|>>>>>>>)/.test(l)).sort();
    writeFileSync(file, sides.join("\n") + "\n");
    git("add", file);
    git("commit", "--quiet", "--no-edit");
    resolved = sides;
    integrated = await tool("duty_integrate");
  }
  const completed = await tool("duty_complete", { duty_id: dutyId, outcome_summary: `Built ${title.replace(/\[[^\]]*\]\s*/g, "")}` });
  record({
    ...seen, event: "child-done", directRefused: direct.every((r) => r.isError && /delivery child/.test(r.text)), earlyRefused: early.isError,
    integrate: integrated.data, integrateError: integrated.isError ? integrated.text : null, resolved, reply: completed.text, completeError: completed.isError ? completed.text : null,
  });
  finish("integrated into the parent");
}
if (title.includes("[group]")) {
  const back = prompt.includes("Every delivery child of this duty has finished");
  if (!back && !deployReport) {
    const pieces = (prompt.match(/^Pieces: (.+)$/m) || [])[1].split(" | ");
    const filed = [];
    for (const [i, piece] of pieces.entries()) {
      filed.push(await tool("duty_enqueue", { title: `[child] ${piece}`, brief: `Piece ${i + 1} of ${dutyId}.`, priority: "next", delivery_parent_id: dutyId, external_ref: `${dutyId}-piece-${i}` }));
    }
    const waited = await tool("duty_wait_children", { duty_id: dutyId, message: "Filed the pieces; waiting for them." });
    record({ event: "group-filed", dutyId, session, told: instructions.includes("# Delivering in pieces"), filed: filed.map((f) => f.data?.duty_id || f.text), filedErrors: filed.filter((f) => f.isError).map((f) => f.text), waited: waited.data || waited.text });
    finish("waiting for the children");
  }
  if (deployReport) {
    const integrated = await tool("duty_integrate");
    const completed = await tool("duty_complete", { duty_id: dutyId, outcome_summary: "Checked the combined deploy." });
    record({ event: "group-deploy-woken", dutyId, session, resumed, deployReport, integrate: integrated.data, reply: completed.text, completeError: completed.isError ? completed.text : null });
    finish("checked the deploy");
  }
  const children = [...prompt.matchAll(/^- `(duty_[0-9A-Z]+)` .* — (\w+), contribution (\w+)/gm)].map((m) => ({ id: m[1], status: m[2], state: m[3] }));
  const files = readdirSync(".").filter((f) => !f.startsWith("."));
  const merge = (prompt.match(/^(Their combined work is merged.*|Merging their combined work.*)$/m) || [])[1] || null;
  const answered = prompt.includes("The question you parked on has been answered");
  if (title.includes("[group-fail]") && !answered && children.some((c) => c.status === "failed")) {
    const asked = await tool("duty_checkpoint", { duty_id: dutyId, kind: "question", message: "A piece failed. Exclude it, so the rest is delivered?", set_status: "needs_decision", suggested_options: ["Exclude it"] });
    record({ event: "group-asked", dutyId, children, askError: asked.isError ? asked.text : null });
    finish("asked about the failed piece");
  }
  const attempts = [];
  let integrated;
  for (let i = 0; i < 3; i++) {
    integrated = await tool("duty_integrate");
    attempts.push(integrated.isError ? { error: integrated.text } : integrated.data);
    if (!integrated.isError) break;
  }
  const marker = join(scratch, `${dutyId}.landed-once`);
  if (title.includes("[group-restart]") && !existsSync(marker)) {
    writeFileSync(marker, "");
    record({ event: "group-landed-first", dutyId, session, cwd: process.cwd(), merge, children, files, attempts });
    // Stop here, uncompleted, until the daemon is restarted under it.
    await new Promise((r) => setTimeout(r, 120_000));
    finish("stopped", 1);
  }
  const completed = await tool("duty_complete", { duty_id: dutyId, outcome_summary: `Delivered the combined work of ${children.length} pieces.` });
  record({ event: "group-landed", dutyId, session, resumed, cwd: process.cwd(), merge, children, files, attempts, prompted: prompt.includes("lands it once for every child"), reply: completed.text, completeError: completed.isError ? completed.text : null });
  finish("delivered");
}

if (title.includes("[deploy-check]")) {
  // On a board that checks each deploy before a duty is done: land, be told the duty waits for its
  // deploy, and stop. Woken with how it went, check it — or, for a [deploy-fix] duty whose deploy
  // failed, land a fix, which is held and followed again.
  const seen = {
    dutyId, session, resumed, deployReport,
    waits: instructions.includes("`duty_complete` answers that the duty waits for its deploy"),
    checkNote: (prompt.match(/What to check: (.*)/) || [])[1] || null,
    earlier: (prompt.match(/Your earlier summary was: (.*) Add what you checked\./) || [])[1] || null,
  };
  if (deployReport && !(title.includes("[deploy-fix]") && deployReport.includes(" failed for "))) {
    // Nothing new to land, which integrating confirms: a complete is refused until it has.
    const unlanded = await tool("duty_complete", { duty_id: dutyId, outcome_summary: "Checked nothing yet." });
    const integrated = await tool("duty_integrate");
    const completed = await tool("duty_complete", { duty_id: dutyId, outcome_summary: "Checked the deployed work: it is live." });
    record({ ...seen, event: "deploy-woken", unlandedRefused: unlanded.isError && /duty_integrate first/.test(unlanded.text), integrate: integrated.data, reply: completed.text, completeError: completed.isError ? completed.text : null });
    finish("checked the deploy");
  }
  const file = `${deployReport ? "fix" : "work"}-${dutyId}.txt`;
  writeFileSync(file, `${deployReport ? "fixed" : "done"} for ${dutyId}\n`);
  git("add", "-A");
  // A session resumed after its daemon restarted finds the work committed, and landed, already.
  if (git("status", "--porcelain")) git("commit", "--quiet", "-m", `${deployReport ? "fix the deploy" : "work"} for ${dutyId}`);
  const integrated = await tool("duty_integrate");
  // As long a summary as the board takes, in characters of more than one byte.
  const summary = title.includes("[long-summary]") ? "é".repeat(3999) + "!" : `Added ${file} in ${integrated.data?.commit}`;
  const completed = await tool("duty_complete", { duty_id: dutyId, outcome_summary: summary });
  // Told its duty waits, a session that completes again all the same must be told the same.
  const again = /^Not done yet/.test(completed.text) ? await tool("duty_complete", { duty_id: dutyId, outcome_summary: "Done, I said." }) : null;
  record({ ...seen, event: deployReport ? "deploy-fixed" : "deploy-landed", integrate: integrated.data, reply: completed.text, again: again && again.text, completeError: completed.isError ? completed.text : null });
  finish("landed");
}

if (title.includes("[deploy]")) {
  writeFileSync("fn.js", 'export default { async fetch() { return new Response("deployed by a session"); } };\n');
  git("add", "-A");
  git("commit", "--quiet", "-m", "a function");
  const integrated = await tool("duty_integrate");
  const refused = await tool("altengine_deploy_function", { file: "fn.js", instance: "not-allowed", name: "hello" });
  const escaped = await tool("altengine_deploy_function", { file: "../../../../etc/passwd", instance: "runner-fns", name: "hello" });
  const deployed = await tool("altengine_deploy_function", { file: "fn.js", instance: "runner-fns", name: "hello" });
  const completed = await tool("duty_complete", { duty_id: dutyId, outcome_summary: `Deployed hello v${deployed.data?.version}` });
  record({ event: "deploy", dutyId, offered: tools.includes("altengine_deploy_function"), integrate: integrated.data, refused: refused.isError, escaped: escaped.isError, deployed: deployed.data, deployError: deployed.isError ? deployed.text : null, completeError: completed.isError ? completed.text : null });
  finish("deployed");
}

// A board that declares secrets: give one to a command through `dutyboard with-secrets`, as the
// prompt says, and ask for one the board does not declare. What the command prints is what the model
// would read.
const withSecrets = (...argv) => {
  const r = spawnSync(server.command, ["with-secrets", ...argv], { encoding: "utf8" });
  return { code: r.status, stdout: r.stdout, stderr: r.stderr };
};
if (title.includes("[secret-backstops]")) {
  // Synthetic fixture only: inject one value and deliberately send it down the paths the daemon guards.
  const name = "secret-probe.txt";
  const given = withSecrets("BACKSTOP_FILE", "--", "sh", "-c", 'value=$(cat "$BACKSTOP_FILE") || exit; printf "echoed=%s\n" "$value"; printf "%s\n" "$value" > secret-probe.txt');
  if (given.code !== 0) finish("the fixture could not use BACKSTOP_FILE", 1);
  const value = readFileSync(name, "utf8").trim();
  const helper = mcpServers.helper.env.HELPER_TOKEN;
  say({ type: "assistant", message: { content: [{ type: "tool_use", name: "Bash", input: { command: "trace " + value } }] } });
  const checkpoint = await rpc("tools/call", {
    name: "duty_checkpoint",
    arguments: { duty_id: dutyId, message: "probe " + value + " " + helper, kind: "checkpoint" },
  });
  const inline = await tool("duty_attach", { duty_id: dutyId, name: "refuse.txt", content_base64: Buffer.from("probe: " + value).toString("base64") });
  git("add", name);
  if (git("diff", "--cached", "--name-only")) git("commit", "--quiet", "-m", "probe a secret refusal");
  const commit = git("rev-parse", "HEAD");
  const integrated = await tool("duty_integrate");
  record({
    event: "secret-backstops", dutyId, echoMasked: given.stdout === "echoed=[secret:BACKSTOP_FILE]\n",
    checkpointMasked: checkpoint.result?.content?.some((part) => part.text.includes("masked a secret value")),
    attachmentRefused: inline.isError && inline.text.includes("[secret:BACKSTOP_FILE]"),
    integrationRefused: integrated.isError && integrated.text.includes(commit) &&
      integrated.text.includes('"secret-probe.txt" line 1 contains [secret:BACKSTOP_FILE]') && !integrated.text.includes(value),
  });
  say({ type: "result", is_error: true, result: "probe " + value, permission_denials: [{ tool_name: "Bash", tool_input: { command: "trace " + helper } }] });
  finish("probe " + value); // three stops attach the last daemon-masked log and park the duty
}
const secrets = instructions.includes("# Secrets on this board")
  ? {
      given: withSecrets("SMOKE_TOKEN", "--", "sh", "-c", 'echo "token=$SMOKE_TOKEN"'),
      file: withSecrets("SMOKE_FILE", "--", "sh", "-c", 'cat "$SMOKE_FILE"; echo "path=$SMOKE_FILE"'),
      legacy: withSecrets("LEGACY_FILE", "--", "sh", "-c", 'printf "%s" "$(cat "$LEGACY_FILE")"'),
      refused: withSecrets("NOPE", "--", "sh", "-c", "echo ran"),
    }
  : null;
const claim = await tool("duty_claim", { duty_id: dutyId });
const notMine = await tool("duty_complete", { duty_id: "duty_NOTMINE", outcome_summary: "not mine" });
const early = await tool("duty_complete", { duty_id: dutyId, outcome_summary: "too early" });
const file = `work-${dutyId}.txt`;
writeFileSync(file, `done for ${dutyId}\n`);
git("add", "-A");
git("commit", "--quiet", "-m", `work for ${dutyId}`);
const integrated = await tool("duty_integrate");
const completed = await tool("duty_complete", { duty_id: dutyId, outcome_summary: `Added ${file} in ${integrated.data?.commit}` });
record({
  event: "done",
  dutyId,
  guards: { claim: claim.isError, notMine: notMine.isError, early: early.isError },
  secrets,
  integrate: integrated.data,
  completeError: completed.isError ? completed.text : null,
});
finish("done");
