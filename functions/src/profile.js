// A board's profile, its runner settings, and its rules — what a `dutyboard` daemon needs to know
// about a project before it can work on it.
//
//   profile  what the project IS: its type, repository, toolchain, how it deploys, how a worktree
//            for it is prepared. Set by a person when the board is made; a setup duty fills in
//            what it finds on the machine (`board_profile_propose`).
//   runner   how agents run on it: which agent, model, effort, how many duties at once.
//   rules    the project's own rules — security, reuse, performance, testing — in markdown. A
//            rules duty, or an agent on any other duty a person asked, writes a DRAFT; nothing an
//            agent writes is in force until a person accepts it, because every later session on
//            the board is told to follow it.
//
// EDITING ANY OF IT IS THE OWNER'S. Some of these fields are commands a daemon runs on the
// machines linked to the board — `worktree.prep`, `test_command`, a deploy command — and a member
// who could edit them could run a command on someone else's computer. Members can read it all.
//
// Paths in the profile are checked here and not only in the daemon: a `worktree.copy` entry of
// `../../.ssh/id_ed25519` is a request to copy a private key into a folder an agent works in, and
// the place to refuse it is before it is stored where every linked machine will read it.

import { badRequest, conflict, forbidden, notFound, str, oneOf, intIn } from "./http.js";
import { resolveProject, projectOfDuty, requireHuman, checkAgentId } from "./identity.js";
import { expireDays, loadDuty, stripMeta } from "./duties.js";
import { putOp } from "./store.js";
import { writeBoard } from "./board-write.js";
import { BOARD_SECRET_NAME, holdsCredential, isReservedBoardSecretName, startsLikeCredential } from "./secret-rules.js";

/**
 * Where a board's duties are worked. `repo`: in a worktree of the board's repository, landed with git.
 * `files`: in a plain folder per duty, for one-off tasks — the files a person attached come in, the
 * files the agent makes go back on the duty, and there is no repository at all.
 * `service`: an account run through the board's MCP servers — a shop, a mailbox. No repository
 * either, and a duty is done when the change is made there: nothing has to come back as a file.
 */
export const WORKSPACES = ["repo", "files", "service"];
const workspaceOf = (project) => (project && project.profile && project.profile.workspace) || "repo";
/** A board whose duties are worked in a folder of their own, with no repository to clone. */
export const isFolderBoard = (project) => ["files", "service"].includes(workspaceOf(project));
export const isServiceBoard = (project) => workspaceOf(project) === "service";

/** A board's description is its whole brief when there is no repository, so it has room for one. */
const MAX_DESCRIPTION = 8000;

export const PROJECT_TYPES = ["game", "website", "webapp", "mobile", "desktop", "api", "cli-lib", "other"];
export const DEPLOY_METHODS = ["ci", "ci-dispatch", "altengine", "command", "none"];
/** How one of a board's other repositories ships. Not altengine: the board's targets are one allowlist for all of them. */
export const REPO_DEPLOY_METHODS = ["none", "ci", "ci-dispatch", "command"];
export const GIT_MODES = ["push", "squash", "pr"];
export const ALTENGINE_KINDS = ["static", "functions"];
export const RUNNER_AGENTS = ["claude-code", "codex", "cursor", "antigravity"];
export const PERMISSION_MODES = ["default", "acceptEdits", "plan", "bypassPermissions"];
export const EFFORTS = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];
/** How capable a role's model should be; a machine's combinations are each at one (roster.js). */
export const LEVELS = ["light", "standard", "senior", "principal"];

/** Duties at once on one board. Above this the bottleneck is merges and plan limits, not lanes. */
export const MAX_PARALLEL = 10;

/** Rules are read into every session's system prompt, so they are held to what fits there well. */
const MAX_RULES_CHARS = 32000;

const RUNNER_DEFAULTS = Object.freeze({
  agent: "claude-code",
  model: "",
  effort: "",
  instructions: "",
  permission_mode: "acceptEdits",
  allowed_tools: [],
  session_minutes: 180,
  // Agent session time one duty may use, across every session and role, before a person is asked
  // whether it goes on. 0 is no limit.
  duty_minutes: 600,
  parallel: 1,
});

// --- validation -------------------------------------------------------------------------

function list(v, field, { max, item }) {
  if (v == null) return [];
  if (!Array.isArray(v)) throw badRequest(`'${field}' must be an array`);
  if (v.length > max) throw badRequest(`'${field}' may have at most ${max} entries`);
  return v.map((x, i) => item(x, `${field}[${i}]`));
}

/**
 * A path inside the project, as a daemon will join it onto a worktree.
 *
 * Relative, forward slashes, no `..` segment, nothing that a shell or Windows would read as
 * somewhere else. Refused rather than normalised: a path that needed fixing was not written by
 * someone who meant a folder in this project.
 */
function projectPath(v, field) {
  const p = str(v, field, { required: true, max: 200 });
  const bad =
    p.startsWith("/") ||
    p.startsWith("~") ||
    p.includes("\\") ||
    /^[a-zA-Z]:/.test(p) ||
    p.split("/").some((seg) => seg === ".." || seg === "") ||
    /[\0\n\r]/.test(p);
  if (bad) throw badRequest(`'${field}' must be a relative path inside the project, like 'node_modules' or 'config/.env'`);
  return p;
}

const plain = (max) => (x, f) => str(x, f, { required: true, max });

/** A git branch name, loosely: enough to refuse something that is plainly not one. */
function branch(v, field) {
  const b = str(v, field, { max: 100 });
  if (b && !/^[A-Za-z0-9._/-]+$/.test(b)) throw badRequest(`'${field}' is not a branch name`);
  return b;
}

export function repoUrl(v, field) {
  const u = str(v, field, { max: 500 });
  // file:// is for a repository on the machine itself — a local bare repo, or a test.
  if (u && !/^(https:\/\/|ssh:\/\/|git@|file:\/\/)[^\s]+$/.test(u)) {
    throw badRequest(`'${field}' must be an https://, ssh://, git@ or file:// repository URL`);
  }
  return u;
}

const EMAIL = /^[^\s@]+@[^\s@]+$/;

/** Repositories a board has besides its main one. */
export const MAX_REPOS = 8;
export const REPO_NAME = /^[a-z0-9][a-z0-9-]{0,31}$/;

/** Workflows a daemon follows after a duty lands, for one repository. */
export const MAX_WORKFLOWS = 5;

/**
 * A workflow file, like `release.yml`. A daemon compares it with the runs GitHub answers and hands it
 * to `gh` as an argument, never through a shell: so what is refused is what `gh` would read as
 * something else, an option (a leading `-`) or a control character.
 */
function workflowFile(v, field, { required = true } = {}) {
  const w = str(v, field, { required, max: 200 });
  // Check the original input so trimming cannot hide controls. Altengine 0.2.23 needs explicit ranges.
  if (/[\x00-\x1f\x7f-\x9f]/.test(v ?? "")) throw badRequest(`'${field}' must be a workflow file name, without control characters`);
  if (w.startsWith("-")) throw badRequest(`'${field}' cannot start with '-': name the workflow file, like 'deploy.yml'`);
  return w;
}

/** Workflow files to follow, most important first: a daemon from before the list follows only the first. */
function workflowFiles(v, field) {
  const files = list(v, field, { max: MAX_WORKFLOWS, item: workflowFile });
  // A daemon matches a run to an entry by file name, so `deploy.yml` and `.github/workflows/deploy.yml`
  // are one workflow: listed twice, its run would be reported twice.
  const names = new Set();
  for (const file of files) {
    const name = file.slice(file.lastIndexOf("/") + 1);
    if (names.has(name)) throw badRequest(`'${field}' names '${name}' twice`);
    names.add(name);
  }
  return files;
}

/**
 * `deploy.workflows` and `deploy.workflow`, from what a caller sent and the deploy settings stored
 * (docs/design/deploy-watch.md, "Rules in `mergeProfile`"). `workflow` is always the list's first, or
 * "": it is all a daemon from before the list reads.
 */
function deployWorkflows(sent, stored) {
  if (has(sent, "workflows")) {
    const workflows = workflowFiles(sent.workflows, "profile.deploy.workflows");
    return { workflow: workflows[0] || "", workflows };
  }
  const workflow = workflowFile(sent.workflow, "profile.deploy.workflow", { required: false });
  // An older console tab, setup prompt or API caller re-sending the `workflow` it read knows nothing of
  // the list behind it, and must not shrink it to one.
  const kept = (stored && stored.workflows) || [];
  if (workflow && workflow === kept[0]) return { workflow, workflows: [...kept] };
  return { workflow, workflows: workflow ? [workflow] : [] };
}

/** How one of the board's other repositories ships: `{ method, workflows, command }`. */
function repoDeploy(v, field) {
  const d = obj(v, field);
  return {
    method: oneOf(d.method, `${field}.method`, REPO_DEPLOY_METHODS, "none"),
    workflows: workflowFiles(d.workflows, `${field}.workflows`),
    command: str(d.command, `${field}.command`, { max: 500 }),
  };
}

function worktreeSettings(v, field) {
  const w = obj(v, field);
  return {
    prep: str(w.prep, `${field}.prep`, { max: 1000 }),
    prep_inputs: list(w.prep_inputs, `${field}.prep_inputs`, { max: 20, item: projectPath }),
    cache: list(w.cache, `${field}.cache`, { max: 20, item: projectPath }),
    copy: list(w.copy, `${field}.copy`, { max: 50, item: projectPath }),
  };
}

/** MCP servers a board's sessions are connected to, beyond DutyBoard's own. */
export const MAX_MCP_SERVERS = 8;
const MCP_NAME = /^[a-z0-9][a-z0-9-]{0,31}$/;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const HEADER_NAME = /^[A-Za-z0-9-]{1,64}$/;
const TOOL_NAME = /^[A-Za-z0-9_.-]{1,64}$/;

/** Credentials an owner names on a board; each machine that works it keeps the values itself. */
export const MAX_BOARD_SECRETS = 30;
/** `env`: the value in a variable. `file`: the path of a private file holding it. */
export const SECRET_KINDS = ["env", "file"];

/** Validate a reference to a saved name, or a declaration against the previous set of names. */
export function boardSecretName(v, field, previousNames = null) {
  const name = str(v, field, { required: true, max: 64 });
  if (!BOARD_SECRET_NAME.test(name)) {
    throw badRequest(`'${field}' must be capital letters, digits and underscores, starting with a letter, like 'NPM_TOKEN'`);
  }
  if (isReservedBoardSecretName(name, previousNames === null || previousNames.has(name))) {
    throw badRequest(`'${field}' cannot be '${name}' — that name changes how commands run on the machines that work this board`);
  }
  return name;
}

/**
 * One board secret: `{ name, as, note }`. NEVER A VALUE: every member and agent reads the profile.
 * The values are set on each machine, or sealed to it from the console (docs/design/board-secrets.md).
 */
function boardSecret(v, f, previousNames) {
  const o = obj(v, f);
  const name = boardSecretName(o.name, `${f}.name`, previousNames);
  const note = str(o.note, `${f}.note`, { max: 300 });
  if (holdsCredential(note)) {
    throw badRequest(`'${f}.note' looks like it holds a credential — say what '${name}' is for, and set its value on each machine instead`);
  }
  return { name, as: oneOf(o.as, `${f}.as`, SECRET_KINDS, "env"), note };
}

/**
 * One MCP server: a command each machine starts, or a URL it connects to — never both.
 *
 * NOTHING HERE IS SECRET, and nothing here may be. Every member reads the profile, so a token
 * pasted into `env` would be handed to all of them. A server's credentials are named in `secrets`
 * — environment variables for a command, headers for a URL — and each machine keeps their values
 * itself (`dutyboard --mcp-secrets`). A value that looks like a credential in `env` is refused.
 */
function mcpServer(v, f) {
  const o = obj(v, f);
  const name = str(o.name, `${f}.name`, { required: true, max: 32 });
  if (!MCP_NAME.test(name)) throw badRequest(`'${f}.name' must be lowercase letters, digits and dashes`);
  if (name === "dutyboard") throw badRequest(`'${f}.name' cannot be 'dutyboard' — that server is the runner's own`);
  const command = str(o.command, `${f}.command`, { max: 200 });
  const url = str(o.url, `${f}.url`, { max: 500 });
  if (!!command === !!url) throw badRequest(`'${f}' needs a 'command' to start or a 'url' to connect to, not both`);
  if (command && /[\0\n\r]/.test(command)) throw badRequest(`'${f}.command' must be one line`);
  if (url && !/^(https:\/\/[^\s]+|http:\/\/(localhost|127\.0\.0\.1)(:\d+)?(\/[^\s]*)?)$/.test(url)) {
    throw badRequest(`'${f}.url' must be https://, or http:// on localhost`);
  }
  const env = {};
  for (const [k, val] of Object.entries(obj(o.env, `${f}.env`))) {
    if (!ENV_NAME.test(k)) throw badRequest(`'${f}.env' has a name that is not an environment variable: '${k}'`);
    const s = str(val, `${f}.env.${k}`, { max: 500 });
    if (/(token|secret|password|passwd|api[_-]?key|private[_-]?key)/i.test(k) || startsLikeCredential(s)) {
      throw badRequest(`'${f}.env.${k}' looks like a credential — list it in '${f}.secrets' and set it on each machine instead`);
    }
    env[k] = s;
  }
  if (Object.keys(env).length > 20) throw badRequest(`'${f}.env' may have at most 20 entries`);
  const secrets = list(o.secrets, `${f}.secrets`, {
    max: 10,
    item: (x, g) => {
      const s = str(x, g, { required: true, max: 64 });
      if (!(url ? HEADER_NAME : ENV_NAME).test(s)) {
        throw badRequest(`'${g}' must be ${url ? "a header name, like 'Authorization'" : "an environment variable name, like 'GITHUB_TOKEN'"}`);
      }
      return s;
    },
  });
  return {
    name,
    ...(command ? { command, args: list(o.args, `${f}.args`, { max: 30, item: plain(500) }) } : { url }),
    env: command ? env : {},
    secrets,
    tools: list(o.tools, `${f}.tools`, {
      max: 50,
      item: (x, g) => {
        const t = str(x, g, { required: true, max: 64 });
        if (!TOOL_NAME.test(t)) throw badRequest(`'${g}' is not a tool name`);
        return t;
      },
    }),
    note: str(o.note, `${f}.note`, { max: 300 }),
  };
}

const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
const obj = (v, field) => {
  if (v == null) return {};
  if (typeof v !== "object" || Array.isArray(v)) throw badRequest(`'${field}' must be an object`);
  return v;
};

/** Board secrets one deploy command may name. */
export const MAX_DEPLOY_SECRETS = 10;
/** The `deploy` settings a setup's proposal cannot change. */
const OWNER_DEPLOY_FIELDS = ["check_after", "check_note"];

function checkAfter(v) {
  if (typeof v !== "boolean") throw badRequest("'profile.deploy.check_after' must be true or false");
  return v;
}

/** What to check once a deploy has run. Every member and agent reads it, so it may name a secret, never hold one. */
function checkNote(v) {
  const note = str(v, "profile.deploy.check_note", { max: 1000 });
  if (holdsCredential(note)) {
    throw badRequest("'profile.deploy.check_note' looks like it holds a credential — declare it as a board secret and set its value on each machine instead");
  }
  return note;
}

/**
 * `deploy.secrets` held to the secrets the board declares, once the whole save is merged. Names this save
 * sent must each be declared. Names kept from before whose secret this save removed go with it, so
 * removing a secret never fails because the deploy named it.
 */
function deploySecrets(deploy, secrets, sent, previousSecrets) {
  const declared = new Set((secrets || []).map((s) => s.name));
  const removed = new Set((previousSecrets || []).map((s) => s.name).filter((name) => !declared.has(name)));
  const names = (deploy.secrets || []).filter((name) => !removed.has(name));
  if (!sent) return { ...deploy, secrets: names.filter((n) => declared.has(n)) };
  if (new Set(names).size !== names.length) throw badRequest("'profile.deploy.secrets' names a secret twice");
  const missing = names.find((n) => !declared.has(n));
  if (missing) throw badRequest(`'profile.deploy.secrets' names '${missing}', which is not one of this board's secrets — declare it first`);
  return { ...deploy, secrets: names };
}

/** The longest an owner may have the board wait between automatic note reviews: a month. */
const MAX_NOTES_AUTO_HOURS = 720;

/**
 * The board's Notes settings, merged key by key like `git`. `auto_suggest_hours`: how often the board
 * starts a review of new notes by itself, 0 for only when a person asks (duties.js, `runDueNoteReviews`).
 * `delete_when_done`: whether a note is deleted once the work from it is done (`removeFinishedSourceNotes`).
 * Refused rather than clamped when out of range: a number the owner did not ask for would spend sessions.
 */
function notesSettings(v, stored) {
  const o = obj(v, "profile.notes");
  const notes = { auto_suggest_hours: 0, delete_when_done: false, ...(stored || {}) };
  if (has(o, "auto_suggest_hours")) {
    const hours = o.auto_suggest_hours;
    if (!Number.isInteger(hours) || hours < 0 || hours > MAX_NOTES_AUTO_HOURS) {
      throw badRequest(`'profile.notes.auto_suggest_hours' must be a whole number of hours from 0 to ${MAX_NOTES_AUTO_HOURS}`);
    }
    notes.auto_suggest_hours = hours;
  }
  if (has(o, "delete_when_done")) {
    if (typeof o.delete_when_done !== "boolean") throw badRequest("'profile.notes.delete_when_done' must be true or false");
    notes.delete_when_done = o.delete_when_done;
  }
  return notes;
}

export const autoSuggestHours = (profile) => (profile && profile.notes && profile.notes.auto_suggest_hours) || 0;

/** When the profile last changed, as `profile.updated_at`; 0 for one written before it was stamped, or none. */
export const profileStamp = (profile) => (profile && profile.updated_at) || 0;

/**
 * `profile` as it is about to be stored, stamped with when it changed. Every write of a profile stamps
 * it, so a reader can send the stamp back and have a write based on an older read refused
 * (`updateProfile`). Always later than the stamp it replaces, so two writes in one millisecond differ.
 */
export const stampProfile = (profile, before, now) => ({ ...profile, updated_at: Math.max(now, profileStamp(before) + 1) });

/**
 * Merge a partial profile onto the one stored. Only the fields present are touched, so the console
 * can save one section and a setup duty can propose one part without either erasing the rest.
 */
export function mergeProfile(stored, input) {
  const next = { ...(stored || {}) };
  const p = obj(input, "profile");
  if (has(p, "workspace")) next.workspace = oneOf(p.workspace, "profile.workspace", WORKSPACES, "repo");
  if (has(p, "type")) next.type = oneOf(p.type, "profile.type", PROJECT_TYPES);
  if (has(p, "type_other")) next.type_other = str(p.type_other, "profile.type_other", { max: 60 });
  if (has(p, "description")) next.description = str(p.description, "profile.description", { max: MAX_DESCRIPTION });
  if (has(p, "repo_url")) next.repo_url = repoUrl(p.repo_url, "profile.repo_url");
  if (has(p, "default_branch")) next.default_branch = branch(p.default_branch, "profile.default_branch");
  if (has(p, "stack")) next.stack = list(p.stack, "profile.stack", { max: 30, item: plain(40) });
  if (has(p, "test_command")) next.test_command = str(p.test_command, "profile.test_command", { max: 500 });
  // How long a finished duty stays on the board when whoever files it does not say. 0 keeps it.
  if (has(p, "expire_after_days")) next.expire_after_days = expireDays(p.expire_after_days, "profile.expire_after_days");
  if (has(p, "toolchain")) {
    next.toolchain = list(p.toolchain, "profile.toolchain", {
      max: 30,
      item: (t, f) => {
        const o = obj(t, f);
        return {
          name: str(o.name, `${f}.name`, { required: true, max: 60 }),
          version: str(o.version, `${f}.version`, { max: 40 }),
          why: str(o.why, `${f}.why`, { max: 300 }),
        };
      },
    });
  }
  if (has(p, "deploy")) {
    const d = obj(p.deploy, "profile.deploy");
    const kept = next.deploy || {};
    next.deploy = {
      method: oneOf(d.method, "profile.deploy.method", DEPLOY_METHODS, "none"),
      ...deployWorkflows(d, next.deploy),
      branch: branch(d.branch, "profile.deploy.branch"),
      command: str(d.command, "profile.deploy.command", { max: 500 }),
      // Plain names allow either kind of deploy; boards made before targets had a kind keep them.
      // Both lists are the owner's: a setup duty recording how the project deploys leaves them as they
      // were unless it names them.
      altengine_instances: has(d, "altengine_instances")
        ? list(d.altengine_instances, "profile.deploy.altengine_instances", { max: 10, item: plain(60) })
        : kept.altengine_instances || [],
      // What a session may deploy to, and as what: a static site, or a functions instance. A name can
      // be both on altengine, and allowing one should not allow the other.
      altengine_targets: has(d, "altengine_targets")
        ? list(d.altengine_targets, "profile.deploy.altengine_targets", {
            max: 10,
            item: (t, f) => {
              const o = obj(t, f);
              return { kind: oneOf(o.kind, `${f}.kind`, ALTENGINE_KINDS), instance: str(o.instance, `${f}.instance`, { required: true, max: 60 }) };
            },
          })
        : kept.altengine_targets || [],
      // Whether a duty that lands and deploys waits for its deploy to be checked before it is done
      // (docs/design/post-deploy.md), and what to check. Kept unless sent, like the lists above: a console
      // tab or a setup that saves how the project deploys knows nothing of them.
      check_after: has(d, "check_after") ? checkAfter(d.check_after) : kept.check_after === true,
      check_note: has(d, "check_note") ? checkNote(d.check_note) : kept.check_note || "",
      // The board secrets the deploy command needs, by name. Checked against the declared secrets once
      // the whole profile is merged (`deploySecrets`), so one save can declare a secret and name it here.
      secrets: has(d, "secrets") ? list(d.secrets, "profile.deploy.secrets", { max: MAX_DEPLOY_SECRETS, item: boardSecretName }) : kept.secrets || [],
    };
  }
  if (has(p, "git")) {
    // Merged field by field: the console saves the mode without re-sending the author, and neither
    // should erase the other.
    const g = obj(p.git, "profile.git");
    const git = { mode: "push", ...(next.git || {}) };
    if (has(g, "mode")) git.mode = oneOf(g.mode, "profile.git.mode", GIT_MODES, "push");
    // Who commits are made as, in the machine's clone of this board — not in anyone's global git
    // config. Empty means the machine user's own identity.
    if (has(g, "author_name")) git.author_name = str(g.author_name, "profile.git.author_name", { max: 80 });
    if (has(g, "author_email")) {
      git.author_email = str(g.author_email, "profile.git.author_email", { max: 254 });
      if (git.author_email && !EMAIL.test(git.author_email)) throw badRequest("'profile.git.author_email' is not an email address");
    }
    // How the clone reaches the remote, for a board that needs a different key or account than the
    // machine user's default — e.g. `ssh -i ~/.ssh/work_ed25519`. A command a machine runs, which is
    // why the profile is the owner's to edit.
    if (has(g, "ssh_command")) git.ssh_command = str(g.ssh_command, "profile.git.ssh_command", { max: 300 });
    next.git = git;
  }
  if (has(p, "mcp_servers")) {
    // Replaced whole: a list edited in one form, where a merge could not tell removed from unsent.
    const servers = list(p.mcp_servers, "profile.mcp_servers", { max: MAX_MCP_SERVERS, item: mcpServer });
    const names = new Set();
    for (const s of servers) {
      if (names.has(s.name)) throw badRequest(`two MCP servers are named '${s.name}'`);
      names.add(s.name);
    }
    next.mcp_servers = servers;
  }
  if (has(p, "secrets")) {
    // Replaced whole, like the MCP servers, and only when sent: a machine forgets the value of a name
    // the board stops declaring, so a save that dropped them by accident would erase credentials.
    // Only the persisted list can grandfather a reservation, including after a write races and retries.
    const previousNames = new Set((stored?.secrets || []).map((s) => s.name));
    const secrets = list(p.secrets, "profile.secrets", {
      max: MAX_BOARD_SECRETS,
      item: (v, f) => boardSecret(v, f, previousNames),
    });
    const names = new Set();
    for (const s of secrets) {
      if (names.has(s.name)) throw badRequest(`two board secrets are named '${s.name}'`);
      names.add(s.name);
    }
    next.secrets = secrets;
  }
  if (has(p, "worktree")) next.worktree = worktreeSettings(p.worktree, "profile.worktree");
  if (has(p, "notes")) next.notes = notesSettings(p.notes, next.notes);
  if (has(p, "repos")) {
    // The board's other repositories, beside the main one above. Replaced as a list — the console
    // edits it in one form — but each keeps the test command, worktree preparation and deploy settings
    // recorded for it unless the edit names them. Kept by name: a renamed repository starts afresh.
    const before = new Map(((next.repos || [])).map((r) => [r.name, r]));
    const repos = list(p.repos, "profile.repos", {
      max: MAX_REPOS,
      item: (v, f) => {
        const o = obj(v, f);
        const name = str(o.name, `${f}.name`, { required: true, max: 32 });
        if (!REPO_NAME.test(name)) throw badRequest(`'${f}.name' must be lowercase letters, digits and dashes`);
        const url = repoUrl(o.repo_url, `${f}.repo_url`);
        if (!url) throw badRequest(`'${f}.repo_url' is required`);
        const kept = before.get(name) || {};
        return {
          name,
          repo_url: url,
          default_branch: branch(o.default_branch, `${f}.default_branch`),
          test_command: has(o, "test_command") ? str(o.test_command, `${f}.test_command`, { max: 500 }) : kept.test_command || "",
          worktree: has(o, "worktree") ? worktreeSettings(o.worktree, `${f}.worktree`) : kept.worktree || worktreeSettings({}, `${f}.worktree`),
          deploy: has(o, "deploy") ? repoDeploy(o.deploy, `${f}.deploy`) : kept.deploy || repoDeploy({}, `${f}.deploy`),
        };
      },
    });
    const names = new Set();
    for (const r of repos) {
      if (names.has(r.name)) throw badRequest(`two repositories are named '${r.name}'`);
      names.add(r.name);
    }
    next.repos = repos;
  }
  if (next.deploy && (has(p, "deploy") || has(p, "secrets"))) {
    next.deploy = deploySecrets(next.deploy, next.secrets, has(p, "deploy") && has(obj(p.deploy, "profile.deploy"), "secrets"), stored?.secrets);
  }
  if (next.workspace === "service" && !(next.mcp_servers || []).length) {
    throw badRequest("a board run through its MCP servers needs at least one — add the server for the account it runs");
  }
  return next;
}

/** An ordered board policy or a machine's explicitly enabled combinations. */
export function agentOptions(value, field = "agent_options", { toggles = false } = {}) {
  if (!Array.isArray(value)) throw badRequest(`'${field}' must be an array`);
  const options = list(value, field, {
    max: 30,
    item: (v, f) => {
      const o = obj(v, f);
      const option = {
        agent: oneOf(o.agent, `${f}.agent`, RUNNER_AGENTS),
        model: str(o.model, `${f}.model`, { max: 160 }),
        effort: o.effort ? oneOf(o.effort, `${f}.effort`, EFFORTS) : "",
      };
      // Cursor's and Antigravity's models carry their effort in their names; Antigravity refuses a whole
      // session given an effort its model does not take.
      if (option.agent === "cursor" && option.effort) throw badRequest("Cursor chooses effort through its model; leave effort at default");
      if (option.agent === "antigravity" && option.effort) throw badRequest("Antigravity chooses effort through its model; leave effort at default");
      if (toggles && Object.hasOwn(o, "disabled")) {
        if (typeof o.disabled !== "boolean") throw badRequest(`'${f}.disabled' must be a boolean`);
        if (o.disabled) option.disabled = true;
      }
      // The level a machine's owner says this combination works at, for boards with a team. Left out,
      // it is read from the model and effort (roster.js).
      if (toggles && o.level) option.level = oneOf(o.level, `${f}.level`, LEVELS);
      return option;
    },
  });
  const keys = options.map((o) => JSON.stringify([o.agent, o.model, o.effort]));
  if (new Set(keys).size !== keys.length) throw badRequest(`'${field}' contains duplicate combinations`);
  return options;
}

/** Null inherits the board; an override must have at least one fallback choice. */
export function dutyAgentOptions(value) {
  if (value == null) return null;
  const options = agentOptions(value);
  if (!options.length) throw badRequest("'agent_options' must contain at least one combination, or be null to use board defaults");
  return options;
}

/** Preserve null (legacy availability) versus an explicitly empty enabled list. */
export const enabledAgentOptions = (options) => options == null ? null : options.filter((o) => !o.disabled).map(({ agent, model, effort }) => ({ agent, model, effort }));

export function mergeRunner(stored, input) {
  const next = { ...RUNNER_DEFAULTS, ...(stored || {}) };
  const r = obj(input, "runner");
  // Keep saved single-agent settings and explicit lists; new boards inherit unless
  // their caller supplied a selection. A partial settings update preserves the mode.
  if (!stored) next.use_machine_defaults = !["agent", "model", "effort", "options"].some(k => has(r, k));
  if (["agent", "model", "effort", "options"].some(k => has(r, k)) && !has(r, "use_machine_defaults")) next.use_machine_defaults = false;
  if (has(r, "use_machine_defaults")) {
    if (typeof r.use_machine_defaults !== "boolean") throw badRequest("'runner.use_machine_defaults' must be a boolean");
    next.use_machine_defaults = r.use_machine_defaults;
  }
  if (has(r, "agent")) next.agent = oneOf(r.agent, "runner.agent", RUNNER_AGENTS);
  if (has(r, "model")) next.model = str(r.model, "runner.model", { max: 80 });
  if (has(r, "effort")) next.effort = r.effort ? oneOf(r.effort, "runner.effort", EFFORTS) : "";
  if (has(r, "options")) next.options = agentOptions(r.options, "runner.options");
  if (has(r, "instructions")) next.instructions = str(r.instructions, "runner.instructions", { max: 4000 });
  if (has(r, "permission_mode")) next.permission_mode = oneOf(r.permission_mode, "runner.permission_mode", PERMISSION_MODES);
  if (has(r, "allowed_tools")) next.allowed_tools = list(r.allowed_tools, "runner.allowed_tools", { max: 50, item: plain(200) });
  if (has(r, "session_minutes")) next.session_minutes = intIn(r.session_minutes, "runner.session_minutes", 5, 600, 180);
  if (has(r, "duty_minutes")) next.duty_minutes = intIn(r.duty_minutes, "runner.duty_minutes", 0, 6000, 600);
  if (has(r, "parallel")) next.parallel = intIn(r.parallel, "runner.parallel", 1, MAX_PARALLEL, 1);
  return next;
}

export const profileView = (project) => ({
  project_id: project.key,
  name: project.name,
  profile: project.profile || null,
  runner: project.runner || null,
  rules_version: project.rules_version || 0,
  // Whether the board has a team (roster.js): its version, and which role reads new duties first.
  roster: project.roster || null,
});

// --- profile -----------------------------------------------------------------------------

/** `POST /board/profile` — what the board is and how it is run. Anyone on it, and its agents. */
export async function getProfile(ctx, body) {
  const project = await resolveProject(ctx.caller, body.project_id, ctx.store);
  return profileView(project);
}

/**
 * `POST /projects/profile` — owner only. `{ project_id, profile?, runner?, updated_at? }`, each partial.
 *
 * `updated_at` is the profile's, as the caller last read it (0 for a board whose profile has none), and
 * works like HTTP's If-Match: when it is sent and the profile has changed since, the write is refused
 * with a 409 and nothing is stored. A caller replacing a list — `secrets`, `mcp_servers` — should send
 * it: a list read before someone else's change would otherwise undo it, and a board secret dropped that
 * way is a value every machine deletes. Left out, the write is unconditional, as it always was.
 *
 * The check and the write are one step (board-write.js): two writes sent with the same `updated_at` at
 * the same moment cannot both be stored — one is, and the other is refused with the 409. A write without
 * it is merged onto the profile as it is when it commits, so it keeps whatever another write stored.
 */
export async function updateProfile(ctx, body) {
  requireHuman(ctx.caller);
  const project = await resolveProject(ctx.caller, body.project_id, ctx.store, { ownerOnly: true });
  if (body.profile == null && body.runner == null) throw badRequest("send 'profile', 'runner', or both");
  const seen = intIn(body.updated_at, "updated_at", 0, Number.MAX_SAFE_INTEGER, null);
  const written = await writeBoard(ctx, project.key, (row) => {
    if (seen !== null && seen !== profileStamp(row.profile)) {
      throw conflict("the board's settings were changed since you read them — read them again, and make your change to what is there now");
    }
    const now = Date.now();
    const set = {
      profile: body.profile != null ? stampProfile(mergeProfile(row.profile, body.profile), row.profile, now) : row.profile || null,
      runner: body.runner != null ? mergeRunner(row.runner, body.runner) : row.runner || null,
      updated_at: now,
    };
    // The function's clock reads only boards with a due time (duties.js, `runDueNoteReviews`). A new
    // interval is due now, so turning it on reviews what is waiting within a minute; off clears it. A
    // save that leaves the interval as it was leaves the clock alone.
    const hours = autoSuggestHours(set.profile);
    if (hours !== autoSuggestHours(row.profile)) set.notes_auto_due_at = hours ? now : null;
    return { set };
  });
  if (!written) throw notFound(`board '${project.key}' not found`);
  await ctx.publish(project.key, null, { t: "board", what: "profile" });
  return profileView(written);
}

/**
 * `POST /board/profile/propose` — a setup duty writes down what it found.
 *
 * Only the parts a machine can discover — the toolchain, how the project deploys, how a worktree
 * is prepared, the test command — and only by the agent holding an active setup duty on this
 * board. What it writes is in effect immediately; the owner sees it and can change any of it.
 */
export async function proposeProfile(ctx, body) {
  const { duty, project } = await heldDutyOfKind(ctx, body, "setup");
  const input = {};
  // Never `secrets` or `mcp_servers`: which credentials a session is given is the owner's to say.
  for (const k of ["toolchain", "deploy", "worktree", "test_command"]) if (has(body, k)) input[k] = body[k];
  // Whether each deploy is checked before a duty is done, and what to check, are the owner's too: a setup
  // records how the project deploys, and the stored choice stays. It may name the secrets the command needs.
  if (has(input, "deploy")) {
    input.deploy = Object.fromEntries(Object.entries(obj(input.deploy, "deploy")).filter(([k]) => !OWNER_DEPLOY_FIELDS.includes(k)));
  }
  const found = has(body, "repos") ? list(body.repos, "repos", { max: MAX_REPOS, item: (v, f) => obj(v, f) }) : null;
  if (!Object.keys(input).length && !found) throw badRequest("send at least one of 'toolchain', 'deploy', 'worktree', 'test_command', 'repos'");

  const written = await writeBoard(ctx, project.key, (board) => {
    const proposed = { ...input };
    if (found) {
      // For the board's other repositories, a setup records only what it found — a test command, how a
      // worktree is prepared, how it ships — for repositories the owner already named. It adds and
      // removes none.
      const known = new Map(((board.profile && board.profile.repos) || []).map((r) => [r.name, r]));
      proposed.repos = [...known.values()].map((r) => {
        const update = found.find((u) => u.name === r.name) || {};
        const recorded = ["test_command", "worktree", "deploy"].filter((k) => has(update, k)).map((k) => [k, update[k]]);
        return { ...r, ...Object.fromEntries(recorded) };
      });
      for (const u of found) if (!known.has(u.name)) throw badRequest(`this board has no repository named '${u.name}'`);
    }
    const now = Date.now();
    const proposedBy = { duty_id: duty.key, agent_id: duty.assigned_agent_id, at: now };
    return { set: { profile: stampProfile({ ...mergeProfile(board.profile, proposed), proposed_by: proposedBy }, board.profile, now), updated_at: now } };
  });
  if (!written) throw notFound(`board '${project.key}' not found`);
  await ctx.publish(project.key, null, { t: "board", what: "profile" });
  return profileView(written);
}

// --- rules -------------------------------------------------------------------------------

const rulesView = (row, { withDraft }) => ({
  version: (row && row.version) || 0,
  body: (row && row.body) || "",
  updated_at: (row && row.updated_at) || null,
  // An agent is told what is in force, and only whether something is waiting — a draft nobody has
  // accepted is not a rule, and a session that followed one would be following an agent.
  ...(withDraft ? { draft: (row && row.draft) || null } : { has_draft: !!(row && row.draft) }),
});

/** `POST /board/rules` — the rules in force; people also see a pending draft. */
export async function getRules(ctx, body) {
  const project = await resolveProject(ctx.caller, body.project_id, ctx.store);
  const row = await ctx.store.get("rules", project.key);
  return { project_id: project.key, ...rulesView(row, { withDraft: ctx.caller.kind === "human" }) };
}

/** `POST /board/rules/set` — owner writes the rules by hand. The draft, if any, is left alone. */
export async function setRules(ctx, body) {
  requireHuman(ctx.caller);
  const project = await resolveProject(ctx.caller, body.project_id, ctx.store, { ownerOnly: true });
  const text = str(body.body, "body", { required: true, max: MAX_RULES_CHARS });
  const row = await ctx.store.get("rules", project.key);
  return writeRules(ctx, project, row, { body: text, draft: row ? row.draft || null : null, source: "owner" });
}

/** `POST /board/rules/accept` — owner puts the draft in force. */
export async function acceptRules(ctx, body) {
  requireHuman(ctx.caller);
  const project = await resolveProject(ctx.caller, body.project_id, ctx.store, { ownerOnly: true });
  const row = await ctx.store.get("rules", project.key);
  if (!row || !row.draft) throw conflict("there is no draft to accept");
  return writeRules(ctx, project, row, { body: row.draft.body, draft: null, source: "draft" });
}

/**
 * `POST /board/rules/submit` — the agent holding an active duty on this board hands in proposed
 * rules: a rules duty its draft, a retro the changes it proposes, any other duty a change a person
 * asked it for. It is only ever a draft; the rules in force change when the owner accepts it. A
 * board keeps one draft, so a submission replaces whatever was waiting, whichever duty handed it in.
 */
export async function submitRules(ctx, body) {
  const { duty, project } = await heldDuty(ctx, body);
  // The daemon keeps the tool from a note review too; this holds for any other caller.
  if (duty.kind === "note_review") throw forbidden("a note review reads notes and suggests duties from them; it does not propose rules");
  const text = str(body.body, "body", { required: true, max: MAX_RULES_CHARS });
  const row = await ctx.store.get("rules", project.key);
  const now = Date.now();
  const draft = { body: text, duty_id: duty.key, agent_id: duty.assigned_agent_id, based_on: (row && row.version) || 0, created_at: now };
  await ctx.store.putOne("rules", project.key, {
    ...(row ? stripMeta(row) : { project_id: project.key, owner_uid: project.owner_uid, version: 0, body: "" }),
    draft,
    updated_at: now,
  });
  await ctx.publish(project.key, null, { t: "board", what: "rules" });
  return { ok: true, project_id: project.key, draft_for_version: draft.based_on + 1 };
}

/** The rules row and the board's `rules_version` move together, so a claim — which reads only the
 *  board — always names the version that is actually in force. */
async function writeRules(ctx, project, row, { body, draft, source }) {
  const now = Date.now();
  const version = ((row && row.version) || 0) + 1;
  const rules = putOp("rules", project.key, {
    project_id: project.key,
    owner_uid: project.owner_uid,
    version,
    body,
    draft,
    source,
    updated_by: ctx.caller.uid,
    updated_at: now,
  });
  await writeBoard(ctx, project.key, () => ({ set: { rules_version: version, updated_at: now }, ops: [rules] }));
  await ctx.publish(project.key, null, { t: "board", what: "rules" });
  return { ok: true, project_id: project.key, version };
}

/** The duty in `body.duty_id`, which must be an active duty of `kind` held by the calling agent. */
export function heldDutyOfKind(ctx, body, kind) {
  return heldDuty(ctx, body, [].concat(kind));
}

/** The duty in `body.duty_id`, which must be active and held by the calling agent — and, when
 *  `kinds` is given, of one of those kinds. */
async function heldDuty(ctx, body, kinds = null) {
  const named = kinds ? `${kinds.join(" or ")} duty` : "duty";
  if (ctx.caller.kind !== "agent") throw forbidden(`only the agent holding a ${named} can do this`);
  const duty = await loadDuty(ctx, body.duty_id);
  const project = await projectOfDuty(ctx.caller, duty, ctx.store);
  const kind = duty.kind || "work";
  if ((kinds && !kinds.includes(kind)) || duty.status !== "active") {
    throw conflict(`duty '${duty.key}' is not an active ${named}`, { kind, status: duty.status });
  }
  // A machine's session names its own lane; a call that names none is the machine, and any of its
  // lanes holding the duty will do. A project token is held to the id it names or defaults to.
  const holder = duty.assigned_agent_id || "";
  const lane = checkAgentId(ctx.caller, str(body.agent_id, "agent_id", { max: 64 }));
  const heldByCaller = lane
    ? holder === lane
    : ctx.caller.machineId
      ? holder === ctx.caller.agentPrefix || holder.startsWith(ctx.caller.agentPrefix + "/")
      : !ctx.defaultAgentId || holder === ctx.defaultAgentId;
  if (!heldByCaller) throw forbidden(`duty '${duty.key}' is held by '${holder}', not by you`);
  return { duty, project };
}
