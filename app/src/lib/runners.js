// What the console shows about projects and the machines that work them.
//
// Values match the function's (functions/src/profile.js, machines.js); labels are what a person
// reads. Kept in one place so the board wizard, the settings page and the runners page cannot
// describe the same thing three ways.

// Putting DutyBoard on a computer. On Windows the desktop app's installer; elsewhere `dutyboard` in a
// terminal, whose wizard asks which DutyBoard to connect to. A machine with no screen pairs headless.
export const DESKTOP_DOWNLOAD = "https://github.com/altlimit/dutyboard/releases/latest/download/DutyBoard-Setup.exe";
export const INSTALL_COMMAND = "alt install altlimit/dutyboard\ndutyboard";
export const headlessCommand = (server) =>
  `alt install altlimit/dutyboard\ndutyboard --server ${server} --root /path/for/projects --service`;
// `alt` itself, which installs `dutyboard` with no sudo and no package manager. Once per computer.
export const ALT_INSTALL = {
  unix: "curl -fsSL https://raw.githubusercontent.com/altlimit/alt/main/scripts/install.sh | sh",
  windows: 'powershell -Command "iwr https://raw.githubusercontent.com/altlimit/alt/main/scripts/install.ps1 -useb | iex"',
};

/** The system this browser runs on, as the install steps name it: a guess at which to show first. */
export function guessOS(nav = typeof navigator === "undefined" ? null : navigator) {
  const s = (nav && ((nav.userAgentData && nav.userAgentData.platform) || nav.platform || nav.userAgent)) || "";
  if (/mac|darwin|iphone|ipad/i.test(s)) return "mac";
  if (/win/i.test(s)) return "windows";
  return /linux|x11|cros|android/i.test(s) ? "linux" : "windows";
}

export const PROJECT_TYPES = [
  { key: "game", label: "Game" },
  { key: "website", label: "Website" },
  { key: "webapp", label: "Web app" },
  { key: "mobile", label: "Mobile app" },
  { key: "desktop", label: "Desktop app" },
  { key: "api", label: "API / backend" },
  { key: "cli-lib", label: "CLI or library" },
  { key: "other", label: "Other" },
];

export const DEPLOY_METHODS = [
  { key: "none", label: "Nothing deploys" },
  { key: "ci", label: "CI deploys on push" },
  { key: "ci-dispatch", label: "CI deploys when triggered" },
  { key: "command", label: "A deploy command" },
  { key: "altengine", label: "Deployed to altengine" },
];

export const GIT_MODES = [
  { key: "push", label: "Push to the main branch", hint: "Rebased, tested with the test command, and pushed with its own commits." },
  {
    key: "squash",
    label: "Squash into one commit on the main branch",
    hint: "Rebased and tested the same way, then landed as a single commit titled with the duty's title.",
  },
  { key: "pr", label: "Open a pull request", hint: "Pushed to its own branch, for a person to merge." },
];

export const EFFORTS = ["", "low", "medium", "high", "xhigh", "max"];
export const AGENTS = [
  { key: "claude-code", label: "Claude Code", install: "Claude Code installed and signed in" },
  { key: "codex", label: "Codex", install: "Codex installed (npm i -g @openai/codex) and signed in with codex login" },
  { key: "cursor", label: "Cursor", install: "Cursor's agent CLI installed (curl https://cursor.com/install -fsS | bash) and signed in with cursor-agent login" },
  {
    key: "antigravity",
    label: "Antigravity",
    install: "Google's Antigravity CLI installed (curl -fsSL https://antigravity.google/cli/install.sh | bash) and signed in by running agy",
  },
];
/** Codex has a sandbox rather than Claude Code's modes: the board keeps one value, read per agent. */
export const CODEX_PERMISSION_MODES = [
  { key: "acceptEdits", label: "Automatic permissions with sandbox (recommended)" },
  { key: "bypassPermissions", label: "No sandbox (sandboxed machines only)" },
];
/** Cursor runs every command unattended either way; the choice is whether its sandbox stays on. */
export const CURSOR_PERMISSION_MODES = [
  { key: "acceptEdits", label: "Runs commands, with its sandbox as configured (recommended)" },
  { key: "bypassPermissions", label: "No sandbox (sandboxed machines only)" },
];
/** A board whose duties are worked in a folder of their own, with no repository: one-off tasks, or an
 * account run through its MCP servers. */
export const noRepo = (workspace) => workspace === "files" || workspace === "service";
export const agentLabel = (key) => (AGENTS.find((a) => a.key === key) || AGENTS[0]).label;
export const optionKey = (o) => JSON.stringify([o.agent, o.model || "", o.effort || ""]);
export const optionLabel = (o) => `${agentLabel(o.agent)} · ${o.model || "CLI default"} · ${o.effort || "default effort"}`;
export function availableOptions(machines = []) {
  const options = new Map();
  for (const m of machines) for (const o of m.agent_options || []) {
    if (o.disabled) continue;
    const key = optionKey(o);
    if (!options.has(key)) options.set(key, { ...o, machines: [] });
    const names = options.get(key).machines;
    const name = m.machine_name || m.name || m.machine_id;
    if (!names.includes(name)) names.push(name);
  }
  return [...options.values()];
}

export const PERMISSION_MODES = [
  { key: "acceptEdits", label: "Accept edits (recommended)" },
  { key: "default", label: "Ask for everything (nothing will run unattended)" },
  { key: "plan", label: "Plan only" },
  { key: "bypassPermissions", label: "Bypass all permission checks (sandboxed machines only)" },
];
/** Antigravity's sandbox is never used: with it among a board's agents, no choice may promise one. */
export const UNSANDBOXED_PERMISSION_MODES = [
  { key: "acceptEdits", label: "Automatic, no sandbox for Antigravity (recommended)" },
  { key: "bypassPermissions", label: "Approve everything (sandboxed machines only)" },
];

/** The choices a board's agents can be given: one value, read by each agent in its own terms. */
export function permissionModes(choices) {
  const agents = new Set((choices || []).map((o) => o.agent));
  if (agents.size && [...agents].every((a) => a === "claude-code")) return PERMISSION_MODES;
  return agents.has("antigravity") ? UNSANDBOXED_PERMISSION_MODES : CODEX_PERMISSION_MODES;
}

// What a permission choice does with each agent. Only Claude Code takes "default" and "plan"; the
// others treat every choice but bypassing as their own automatic permissions.
const PERMISSION_EFFECTS = {
  "claude-code": {
    acceptEdits: "edits files and runs the tools the board allows, and nothing else",
    default: "asks before everything, so nothing runs unattended",
    plan: "plans only",
    bypassPermissions: "skips every permission check",
  },
  codex: {
    acceptEdits: "sandboxed to its worktree, with network; its automatic reviewer approves the rest",
    bypassPermissions: "no sandbox and no approvals",
  },
  cursor: {
    acceptEdits: "runs every command unattended, with its sandbox as you have configured it",
    bypassPermissions: "runs every command unattended, with its sandbox off",
  },
  antigravity: {
    acceptEdits:
      "no sandbox: runs any command, reads the web and uses the board's MCP tools unattended; your own Antigravity deny rules still hold, and what they ask about is refused",
    bypassPermissions: "no sandbox: approves everything, even what your own rules ask about; only your deny rules still hold",
  },
};

/**
 * What `mode` does with each agent among `choices`, one line each, when one of them is Antigravity:
 * the agent whose permissions differ most from what a choice's label can say for all of them.
 */
export function permissionEffects(choices, mode) {
  const agents = [...new Set((choices || []).map((o) => o.agent))];
  if (!agents.includes("antigravity")) return [];
  return agents
    .filter((a) => PERMISSION_EFFECTS[a])
    .map((a) => {
      const effects = PERMISSION_EFFECTS[a];
      return { agent: a, label: agentLabel(a), text: effects[mode] || effects[mode === "bypassPermissions" ? mode : "acceptEdits"] };
    });
}

const RUN_STATES = {
  working: "working",
  integrating: "integrating",
  parked: "parked",
  limited: "waiting for its plan limit",
  waiting: "retrying",
  error: "stuck",
};
export const runStateLabel = (s) => RUN_STATES[s] || s;

export const typeLabel = (key) => (PROJECT_TYPES.find((t) => t.key === key) || { label: key || "—" }).label;

/**
 * What each machine says it is doing, by duty: `{ [duty_id]: { machine, state, detail, fallback } }`. Built
 * from `/board/runners`, which a runner event says to re-read.
 */
export const runnerLimited = (r) => (r.runs || []).some((x) => x.state === "limited") || /All configured agent options are at their usage limit/.test(r.notice || "");

export function activityByDuty(runners) {
  const out = {};
  for (const r of runners || []) {
    for (const x of r.runs || []) out[x.duty_id] = { machine: r.machine_name, machineId: r.machine_id, machineOwnerUid: r.owner_uid, online: r.online, state: x.state, detail: x.detail || "", fallback: x.fallback || "" };
  }
  return out;
}

/** The line a card or a duty page shows: the detail when there is one, else the state. */
export const activityLine = (a) => (a ? a.detail || runStateLabel(a.state) : "");

/** A one-line summary of a board's runners, for its header. */
export function runnerSummary(runners) {
  if (!runners || !runners.length) return { tone: "off", text: "No runner" };
  const online = runners.filter((r) => r.online !== false);
  const working = runners.reduce((n, r) => n + (r.runs || []).filter((x) => x.state === "working" || x.state === "integrating").length, 0);
  const limited = runners.some((r) => (r.runs || []).some((x) => x.state === "limited"));
  if (!online.length) return { tone: "off", text: runners.length === 1 ? "Runner offline" : `${runners.length} runners offline` };
  if (online.every((r) => r.problem)) return { tone: "warn", text: "Runner needs attention" };
  if (limited) return { tone: "warn", text: "Runner at its plan limit" };
  if (working) return { tone: "live", text: `${working} ${working === 1 ? "duty" : "duties"} running` };
  const ready = online.filter((r) => !r.problem);
  return { tone: "live", text: ready.length === 1 ? "Runner idle" : `${ready.length} runners idle` };
}

/** Optional installation/sign-in choices are visible without looking broken. */
export function readinessStatus(item) {
  if (item.state === "ok") return { tone: "ok", mark: "✓", label: "Ready" };
  if (item.state === "todo" && item.needed) return { tone: "todo", mark: "!", label: "Needs attention" };
  if (item.state === "todo") return { tone: "optional", mark: "—", label: item.actions?.includes("install") ? "Not installed" : item.actions?.includes("sign_in") ? "Not signed in" : "Optional setup" };
  return { tone: "unknown", mark: "?", label: "Unknown" };
}

/** A profile as the form edits it, from what the function stores. */
/** One MCP server as the form edits it: lists as one entry per line, env as KEY=value lines. */
export function mcpServerDraft(s = {}) {
  return {
    name: s.name || "",
    kind: s.url ? "url" : "command",
    command: s.command || "",
    args: (s.args || []).join("\n"),
    url: s.url || "",
    env: Object.entries(s.env || {})
      .map(([k, v]) => `${k}=${v}`)
      .join("\n"),
    secrets: (s.secrets || []).join("\n"),
    tools: (s.tools || []).join("\n"),
    note: s.note || "",
  };
}

const lines = (text) =>
  String(text || "")
    .split("\n")
    .map((s) => s.trim())
    .filter(Boolean);

function mcpServerPayload(d) {
  const out = { name: d.name.trim(), secrets: lines(d.secrets), tools: lines(d.tools), note: d.note.trim() };
  if (d.kind === "url") return { ...out, url: d.url.trim() };
  const env = {};
  for (const line of lines(d.env)) {
    const i = line.indexOf("=");
    if (i > 0) env[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  }
  return { ...out, command: d.command.trim(), args: lines(d.args), env };
}

/** The form's MCP servers as the function takes them. */
export const mcpServersPayload = (drafts) => (drafts || []).map(mcpServerPayload);

/** One server as the form would send it, with its settings in name order: the datastore keeps no key order. */
function serverText(s) {
  const p = mcpServerPayload(mcpServerDraft(s));
  return JSON.stringify(p.env ? { ...p, env: Object.fromEntries(Object.entries(p.env).sort(([a], [b]) => (a < b ? -1 : 1))) } : p);
}
export const sameServer = (a, b) => (a && b ? serverText(a) === serverText(b) : a === b);

/** The profile's `updated_at` in a board's profile view: what a save sends back, 0 when it has none. */
export const stampOf = (view) => (view && view.profile && view.profile.updated_at) || 0;

const names = (list) => (list.length === 1 ? list[0] : `${list.slice(0, -1).join(", ")} and ${list.at(-1)}`);
const were = (list, what) => `${names(list)} ${list.length === 1 ? "was" : "were"} ${what}`;

/**
 * What someone else did to a list of named things (board secrets, MCP servers) between this page
 * reading it (`read`) and the board's list now, said in a sentence; "" when nothing. `same` compares two
 * entries of one name.
 */
export function changedElsewhere(read, now, same) {
  const before = new Map(read.map((s) => [s.name, s]));
  const after = new Set(now.map((s) => s.name));
  const added = now.filter((s) => !before.has(s.name)).map((s) => s.name);
  const removed = read.filter((s) => !after.has(s.name)).map((s) => s.name);
  const changed = now.filter((s) => before.has(s.name) && !same(before.get(s.name), s)).map((s) => s.name);
  const parts = [added.length && were(added, "added"), removed.length && were(removed, "removed"), changed.length && were(changed, "changed")].filter(Boolean);
  return parts.length ? `This page was out of date: ${parts.join(", ")} elsewhere, and the list shows that now.` : "";
}

/** The names more than one entry of `list` has, each once, in the order they first repeat. */
export function duplicateNames(list) {
  const seen = new Set();
  const twice = new Set();
  for (const { name } of list || []) (seen.has(name) ? twice : seen).add(name);
  return [...twice];
}

/**
 * This page's MCP server edits, made to the board's list as it is now rather than to the copy the page
 * read. `base`: the list as the page read it; `mine`: the form's, as `mcpServersPayload` makes it; `fresh`:
 * the board's now. Each server this page added, removed or changed is matched by name and applied to
 * `fresh`; every other server is kept as `fresh` has it, so one added elsewhere meanwhile stays.
 * `conflicts` names the servers someone else changed too — unless into exactly what this page has — and
 * then nothing should be saved: either change would undo the other.
 *
 * Servers are matched by name, so `mine` must name each once (`duplicateNames`): two of one name would
 * fold into one here and replace the saved server without a word.
 */
export function mergeMcpServers(base, mine, fresh) {
  const twice = duplicateNames(mine);
  if (twice.length) throw new Error(`two MCP servers are named '${twice[0]}'`);
  const byName = (list) => new Map((list || []).map((s) => [s.name, s]));
  const was = byName(base);
  const want = byName(mine);
  const now = byName(fresh);
  const touched = [...new Set([...was.keys(), ...want.keys()])].filter((name) => !sameServer(was.get(name), want.get(name)));
  const conflicts = touched.filter((name) => !sameServer(now.get(name), was.get(name)) && !sameServer(now.get(name), want.get(name)));
  const ours = new Set(touched);
  const servers = [
    ...(fresh || []).filter((s) => !ours.has(s.name) || want.has(s.name)).map((s) => (ours.has(s.name) ? want.get(s.name) : s)),
    ...(mine || []).filter((s) => ours.has(s.name) && !now.has(s.name)),
  ];
  return { servers, conflicts };
}

/** Board secrets one deploy command may name, as the function allows (functions/src/profile.js). */
export const MAX_DEPLOY_SECRETS = 10;

/**
 * Machines whose readiness report has no `deploy_checks` item: they run a dutyboard that completes a
 * duty as soon as it lands, whatever the board says about checking deploys. One that has not reported
 * yet is not named — it may be a new one about to.
 */
export const withoutDeployChecks = (machines) =>
  (machines || []).filter((m) => m.readiness && !(m.readiness.items || []).some((it) => it.key === "deploy_checks"));

function deployDraft(deploy) {
  const { method, workflows, workflow, command } = deploy || {};
  const files = workflows ?? (workflow ? [workflow] : []);
  return {
    deploy_method: method || "none",
    deploy_workflows: files.map((file) => file.replace(/[\\,]/g, (char) => `\\${char}`)).join(", "),
    deploy_command: command || "",
  };
}

function readWorkflowFiles(text) {
  const files = [];
  let file = "";
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    const next = text[i + 1];
    if (char === "\\" && (next === "," || next === "\\")) {
      file += next;
      i++;
    } else if (char === ",") {
      files.push(file);
      file = "";
    } else {
      file += char;
    }
  }
  files.push(file);
  return files.map((entry) => entry.trim()).filter(Boolean);
}

export function repoDraft(repo = {}) {
  const deploy = deployDraft(repo.deploy);
  return {
    name: repo.name || "",
    repo_url: repo.repo_url || "",
    default_branch: repo.default_branch || "",
    test_command: repo.test_command || "",
    ...deploy,
    savedDeployMethod: deploy.deploy_method,
  };
}

export function repoNameFromUrl(url, taken) {
  const path = url.trim().replace(/^(?:[a-z]+:\/\/[^/]*|git@(?:\[[^\]]+\]|[^/:]+):)/i, "");
  const segment = path.split(/[?#]/, 1)[0].replace(/\/+$/, "").split("/").at(-1);
  if (!segment) return "";
  const base = segment.replace(/\.git$/i, "").toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "") || "repo";
  let name = base.slice(0, 32);
  for (let i = 2; taken.has(name); i++) {
    const suffix = `-${i}`;
    name = base.slice(0, 32 - suffix.length) + suffix;
  }
  return name;
}

export function profileDraft(profile, runner) {
  const p = profile || {};
  const r = runner || {};
  return {
    mcp_servers: (p.mcp_servers || []).map(mcpServerDraft),
    repos: (p.repos || []).map(repoDraft),
    workspace: p.workspace || "repo",
    type: p.type || "webapp",
    type_other: p.type_other || "",
    description: p.description || "",
    repo_url: p.repo_url || "",
    default_branch: p.default_branch || "",
    stack: (p.stack || []).join(", "),
    test_command: p.test_command || "",
    expire_after_days: p.expire_after_days || 0,
    // The Notes tab: how often the board reviews new notes by itself (0: only when someone asks), and
    // whether a note goes once the work from it is done.
    notes_auto_hours: (p.notes && p.notes.auto_suggest_hours) || 0,
    notes_delete_done: !!(p.notes && p.notes.delete_when_done),
    ...deployDraft(p.deploy),
    // One list in the form: targets with a kind, then plain names from before targets had one ("any").
    deploy_targets: [
      ...((p.deploy && p.deploy.altengine_targets) || []).map((t) => ({ kind: t.kind, instance: t.instance })),
      ...((p.deploy && p.deploy.altengine_instances) || []).map((instance) => ({ kind: "any", instance })),
    ],
    // Board-wide, though they sit with the main deploy (docs/design/post-deploy.md): whether a duty is done
    // only once its deploy is checked, what to check, and which board secrets the deploy command needs.
    deploy_check_after: !!(p.deploy && p.deploy.check_after),
    deploy_check_note: (p.deploy && p.deploy.check_note) || "",
    deploy_secrets: [...((p.deploy && p.deploy.secrets) || [])],
    git_mode: (p.git && p.git.mode) || "push",
    git_author_name: (p.git && p.git.author_name) || "",
    git_author_email: (p.git && p.git.author_email) || "",
    git_ssh_command: (p.git && p.git.ssh_command) || "",
    use_machine_defaults: runner ? r.use_machine_defaults === true : true,
    options: Array.isArray(r.options) ? r.options.map((o) => ({ ...o })) : runner ? null : [],
    agent: r.agent || "claude-code",
    parallel: r.parallel || 1,
    model: r.model || "",
    effort: r.effort || "",
    permission_mode: r.permission_mode || "acceptEdits",
    session_minutes: r.session_minutes || 180,
    // Hours, as the form asks: a person thinks of a duty's allowance in hours, a session's in minutes.
    duty_hours: r.duty_minutes === 0 ? 0 : (r.duty_minutes || 600) / 60,
    instructions: r.instructions || "",
  };
}

/** A repository for a machine to make on GitHub — see NewRepoFields.vue. */
export function newRepoDraft(name = "", machines = []) {
  const first = machines.find((m) => m.online !== false) || machines[0];
  return { name, owner: "", private: true, machine_id: first ? first.machine_id : "" };
}

/** Ask a machine to make a board's repository; the board takes its URL once it is made. */
export function requestNewRepo(api, projectId, d) {
  return api("/machine/request", {
    machine_id: d.machine_id,
    project_id: projectId,
    kind: "create_repo",
    repo: { name: d.name.trim(), owner: d.owner.trim(), private: !!d.private },
  });
}

function deployPayload(d, keepInactive = false) {
  const method = d.deploy_method;
  const workflows = keepInactive || method === "ci" || method === "ci-dispatch" ? readWorkflowFiles(d.deploy_workflows) : [];
  const command = keepInactive || method === "command" ? d.deploy_command.trim() : "";
  return { method, workflows, command };
}

/** What the function takes back. Only fields the form edits — setup's discoveries are left alone. */
export function profilePayload(d) {
  const deploy = deployPayload(d);
  deploy.workflow = deploy.workflows[0] || "";
  // Sent whatever the method, because the function replaces `deploy` whole: leaving a field out
  // would erase what setup recorded there.
  const targets = (d.deploy_targets || []).map((t) => ({ kind: t.kind, instance: String(t.instance || "").trim() })).filter((t) => t.instance);
  deploy.altengine_targets = targets.filter((t) => t.kind !== "any");
  deploy.altengine_instances = targets.filter((t) => t.kind === "any").map((t) => t.instance);
  deploy.check_after = !!d.deploy_check_after;
  deploy.check_note = (d.deploy_check_note || "").trim();
  // Only a deploy command is run with board secrets; like the command itself, they go with that method.
  deploy.secrets = d.deploy_method === "command" ? [...(d.deploy_secrets || [])] : [];
  return {
    profile: {
      workspace: d.workspace || "repo",
      type: d.type,
      type_other: d.type === "other" ? d.type_other.trim() : "",
      description: d.description.trim(),
      repo_url: d.repo_url.trim(),
      default_branch: d.default_branch.trim(),
      stack: d.stack
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean),
      test_command: d.test_command.trim(),
      expire_after_days: Number(d.expire_after_days) || 0,
      notes: { auto_suggest_hours: Number(d.notes_auto_hours) || 0, delete_when_done: !!d.notes_delete_done },
      deploy,
      // Replaced whole on the function, so always the complete list.
      mcp_servers: (d.mcp_servers || []).map(mcpServerPayload),
      // The server keeps preparation by name unless it is supplied. A new row starts fresh even
      // when it reuses a name whose removal is being saved in the same request.
      repos: (d.repos || [])
        .filter((r) => !r.pending || !noRepo(d.workspace))
        .map((r) => ({
          name: r.name.trim(),
          repo_url: r.repo_url.trim(),
          default_branch: r.default_branch.trim(),
          test_command: r.test_command.trim(),
          deploy: deployPayload(r, r.deploy_method === r.savedDeployMethod),
          ...(r.pending ? { worktree: {} } : {}),
        })),
      git: {
        mode: d.git_mode,
        author_name: d.git_author_name.trim(),
        author_email: d.git_author_email.trim(),
        ssh_command: d.git_ssh_command.trim(),
      },
    },
    runner: {
      use_machine_defaults: d.use_machine_defaults === true,
      ...(d.options != null ? { options: d.options.map((o) => ({ agent: o.agent, model: o.model || "", effort: o.effort || "" })) } : {}),
      agent: d.agent || "claude-code",
      parallel: Number(d.parallel) || 1,
      model: d.model.trim(),
      effort: d.effort,
      permission_mode: d.permission_mode,
      session_minutes: Number(d.session_minutes) || 180,
      duty_minutes: d.duty_hours === "" || d.duty_hours == null ? 600 : Math.round(Number(d.duty_hours) * 60) || 0,
      instructions: d.instructions.trim(),
    },
  };
}
