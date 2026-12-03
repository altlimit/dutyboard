// MCP server secrets: what a machine has, and giving it what it lacks.
//
// A board names its MCP servers' secrets; each machine that works the board keeps their values in its
// own keyring and says which it has, by name only, in its readiness report (the `mcp_secrets` item:
// `secrets` are missing, `stored` are set). A value typed in the console is encrypted in the browser to
// a key only that machine holds and sent as one `mcp_secrets` request, so the board that carries it
// cannot read it. The Machines page and board settings both set values, through this one path.
import { canSeal, sealSecrets } from "./seal.js";

/** One secret's identity across boards: `board/server/name`. */
export const secretKey = (s) => `${s.board}/${s.server}/${s.name}`;

// An Authorization header is a scheme and a credential, and the scheme is the half people leave out:
// they paste the token, the server answers 401, and nothing on the page said why. So the scheme is a
// choice in front of the field, Bearer unless changed, and what is sent is the two joined.
export const SCHEMES = ["Bearer", "Basic", "Token"];
export const DEFAULT_SCHEME = "Bearer";
export const isAuthHeader = (s) => !!s.header && String(s.name).toLowerCase() === "authorization";

/** What a secret is, as a row says it. */
export const secretKind = (s) => (isAuthHeader(s) ? "header" : s.header ? "header: the whole value" : "environment variable");

/** A value pasted with its scheme already on it, split so the scheme is not sent twice; null when it has none. */
export function splitScheme(text) {
  const m = /^\s*(bearer|basic|token)\s+(.+)$/is.exec(String(text || ""));
  if (!m) return null;
  return { scheme: SCHEMES.find((x) => x.toLowerCase() === m[1].toLowerCase()), value: m[2] };
}

/** What the machine is sent for one secret: the value, with the scheme in front of an Authorization header's. */
export function secretValue(s, value, scheme = DEFAULT_SCHEME) {
  const v = String(value || "").trim();
  return isAuthHeader(s) && scheme ? `${scheme} ${v}` : v;
}

/** A machine's `mcp_secrets` readiness item as `{ missing, stored }`, or null when it has reported none. */
export function machineSecrets(m) {
  const item = m && m.readiness && (m.readiness.items || []).find((it) => it.key === "mcp_secrets");
  if (!item) return null;
  return { missing: item.secrets || [], stored: item.stored || [] };
}

/**
 * The first dutyboard whose report lists the MCP secrets it has as well as those it lacks (2.21.0 began
 * reporting the missing ones). From an older one, a name its report leaves out may be set, or never
 * read, and it will not say which however long the page waits.
 */
export const MCP_SECRETS_REPORTED = "2.37.0";

/** Whether release `a` is older than release `b`, as the function's (functions/src/version.js): a build with no release number (`dev`) is never older. */
function olderRelease(a, b) {
  const parse = (v) => (/^v?(\d+)\.(\d+)\.(\d+)/.exec(String(v || "")) || []).slice(1).map(Number);
  const x = parse(a);
  const y = parse(b);
  if (x.length !== 3 || y.length !== 3) return false;
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] < y[i];
  return false;
}

/**
 * Where one board's secret stands on one machine:
 * - `set` / `missing`, as its last report says;
 * - `unseen`, its report does not list it — a name just saved, which the machine has not read yet
 *   and would refuse a value for;
 * - `old`, its report does not list it and its dutyboard is too old to report what it has stored
 *   (`MCP_SECRETS_REPORTED`), so nothing it says later will tell `set` from `unseen`;
 * - `unknown`, the machine has never reported (offline since pairing, or too old to).
 */
export function secretState(m, board, server, name) {
  if (!m || !m.readiness) return "unknown";
  const have = machineSecrets(m) || { missing: [], stored: [] };
  const same = (s) => s.board === board && s.server === server && s.name === name;
  if (have.stored.some(same)) return "set";
  if (have.missing.some(same)) return "missing";
  return olderRelease(m.cli_version, MCP_SECRETS_REPORTED) ? "old" : "unseen";
}

/** Why values cannot be sent to this machine from here, as `{ reason, fix }`, or null when they can. */
export function sendBlocker(m) {
  if (!canSeal()) return { reason: "This browser cannot encrypt. Use a current one, or set them on the machine with", fix: "dutyboard --mcp-secrets" };
  if (!m.seal_key) return { reason: `${m.name} has no key to encrypt to yet: update dutyboard there, or set them on it with`, fix: "dutyboard --mcp-secrets" };
  if (!m.online) return { reason: `${m.name} is offline. Values can be sent once it is back.`, fix: "" };
  return null;
}

/** An `mcp_secrets` (or `board_secrets`) request still under way on this machine, from its open requests. */
export const storingRequest = (m, kind = "mcp_secrets") =>
  (m.requests || []).find((r) => r.kind === kind && (r.status === "pending" || r.status === "running")) || null;

/**
 * Seal `values` to `machine`'s key and ask it to store them, as one request of `kind`:
 * `mcp_secrets` takes `[{ board, server, name, value }]`, `board_secrets` `[{ board, name, value }]`.
 * `api` is the console's (`lib/altengine.js`). Returns the request, to follow until the machine says
 * they are stored.
 */
export async function sendSecrets(api, machine, values, kind = "mcp_secrets") {
  const sealed = await sealSecrets(machine.seal_key, values);
  const { request } = await api("/machine/request", { machine_id: machine.machine_id, kind, sealed, seal_key: machine.seal_key });
  return request;
}

// Board secrets: credentials a board names for any command its sessions run, through
// `dutyboard with-secrets NAME -- command`. Names, kinds and notes are on the board (`profile.secrets`,
// the owner's to edit); values are on each machine, sealed to it from here like MCP secrets. A machine
// reports them in its `board_secrets` readiness item as `board_secrets: [{ board, name, as, set }]`, and
// that item is also how it says it can keep them at all (docs/design/board-secrets.md).

/** How a machine that cannot keep board secrets yet is brought up to date. */
export const UPDATE_COMMAND = "alt update altlimit/dutyboard && dutyboard --service";

// The function's rules (functions/src/profile.js), checked here only to say so before saving.
export const MAX_BOARD_SECRETS = 30;
export const MAX_SECRET_NOTE = 300;
const BOARD_SECRET_NAME = /^[A-Z][A-Z0-9_]{0,63}$/;
// A board secret becomes a variable on every machine that works the board, so these could change how
// commands are found and loaded on someone else's computer.
const RESERVED_PREFIXES = ["DUTYBOARD_", "LD_", "DYLD_"];
const RESERVED_NAMES = new Set(["PATH", "HOME", "USER", "SHELL", "PWD", "TMPDIR", "TEMP", "TMP", "IFS", "ENV", "BASH_ENV", "NODE_OPTIONS", "PYTHONPATH"]);
const CREDENTIAL_PREFIXES = ["sk-", "ghp_", "github_pat_", "xoxb-", "xoxp-", "ak_", "db_", "dbm_"];
/** A word that starts like a credential and runs on for 8 characters more: "starts with sk-" is a description, "sk-live4f2a9c…" a key. */
const holdsCredential = (text) =>
  text.split(/[^A-Za-z0-9_-]+/).some((word) => {
    const prefix = CREDENTIAL_PREFIXES.find((p) => word.startsWith(p));
    return !!prefix && word.length - prefix.length >= 8;
  });

/** What a board secret is, as a row says it. */
export const boardSecretKind = (as) => (as === "file" ? "file" : "environment variable");

/** `secrets` with one more `{ name, as, note }`, or `{ error }` when the board would refuse it. */
export function addBoardSecret(secrets, { name, as, note }) {
  const n = String(name || "").trim();
  const text = String(note || "").trim();
  if (!BOARD_SECRET_NAME.test(n)) return { error: "Capital letters, digits and _, starting with a letter, like NPM_TOKEN." };
  if (RESERVED_NAMES.has(n) || RESERVED_PREFIXES.some((p) => n.startsWith(p))) {
    return { error: `${n} changes how commands run on the machines that work this board. Choose another name.` };
  }
  if (secrets.some((s) => s.name === n)) return { error: `${n} is already listed.` };
  if (secrets.length >= MAX_BOARD_SECRETS) return { error: `A board takes at most ${MAX_BOARD_SECRETS} secrets.` };
  if ([...text].length > MAX_SECRET_NOTE) return { error: `A note takes at most ${MAX_SECRET_NOTE} characters.` };
  if (holdsCredential(text)) return { error: `The note looks like it holds a credential. Say what ${n} is for, and set its value below instead.` };
  return { secrets: [...secrets, { name: n, as: as === "file" ? "file" : "env", note: text }] };
}

export const removeBoardSecret = (secrets, name) => secrets.filter((s) => s.name !== name);

/** What a machine is sent for a board secret: an environment variable's value trimmed, a file's exactly as given. */
export const boardSecretValue = (as, value) => (as === "file" ? String(value || "") : String(value || "").trim());

/** Why a machine would refuse this value, or "" when it would take it. Characters are counted, not bytes. */
export function boardSecretValueError(as, value) {
  const v = boardSecretValue(as, value);
  const max = as === "file" ? 16384 : 8192;
  const length = [...v].length;
  if (v.includes("\0")) return "Remove NUL characters.";
  // Match Go's strings.TrimSpace in the masker. Keep these characters in the file we send.
  const trimmed = v.match(/\P{White_Space}(?:.*\P{White_Space})?/su)?.[0] ?? "";
  if ([...trimmed].length < 8) return "At least 8 characters after trimming surrounding whitespace.";
  if (length > max) return `At most ${max} characters; this is ${length}.`;
  if (as !== "file" && /[\r\n]/.test(v)) return "One line. For a value of several lines, make the secret a file.";
  // A lone surrogate is not text: the machine would store something other than what was typed.
  if (typeof v.isWellFormed === "function" && !v.isWellFormed()) return "Only text can be kept.";
  return "";
}

/** A machine's `board_secrets` readiness entries, or null when its report has no such item. */
export function boardSecretEntries(m) {
  const item = m && m.readiness && (m.readiness.items || []).find((it) => it.key === "board_secrets");
  return item ? item.board_secrets || [] : null;
}

/**
 * Whether a report with no `board_secrets` item is all the machine has said since this page saved a
 * name. `reportedBefore` is the machine's own `reported_at` when the name was saved, undefined when this
 * page saved none. Its report against its report: both are the board's clock, never this browser's.
 */
const unreportedSince = (m, reportedBefore) => reportedBefore !== undefined && (m.readiness.reported_at || 0) <= reportedBefore;

/**
 * Where one board secret stands on one machine:
 * - `set` / `missing`, as its last report says;
 * - `unseen`, its report does not list it: a name just saved, which the machine has not read yet and
 *   would refuse a value for;
 * - `old`, its report has no `board_secrets` item at all, though the board names one: a dutyboard too
 *   old to keep them — unless it has not reported since this page saved a name (`reportedBefore`, its
 *   `reported_at` then), which is `unseen`: a board's first secret has no item until it is read;
 * - `unknown`, the machine has never reported.
 */
export function boardSecretState(m, board, name, { reportedBefore } = {}) {
  if (!m || !m.readiness) return "unknown";
  const entries = boardSecretEntries(m);
  if (!entries) return unreportedSince(m, reportedBefore) ? "unseen" : "old";
  const entry = entries.find((e) => e.board === board && e.name === name);
  if (!entry) return "unseen";
  return entry.set ? "set" : "missing";
}

/**
 * Why board secrets cannot be sent to this machine, as `{ reason, fix }`, or null when they can.
 * `reportedBefore`: as for `boardSecretState`.
 */
export function boardSendBlocker(m, { reportedBefore } = {}) {
  if (!canSeal()) return { reason: "This browser cannot encrypt. Use a current one, or set them on the machine with", fix: "dutyboard --secrets" };
  if (!m.online) return { reason: `${m.name} is offline. Values can be sent once it is back.`, fix: "" };
  if (m.readiness && !boardSecretEntries(m) && !unreportedSince(m, reportedBefore)) {
    return { reason: `Update dutyboard on ${m.name} before it can keep board secrets: run`, fix: UPDATE_COMMAND };
  }
  if (!m.seal_key) return { reason: `${m.name} has no key to encrypt to yet: update dutyboard there, or set them on it with`, fix: "dutyboard --secrets" };
  return null;
}

// A server's secret names, as the board form keeps them: one per line in the draft's `secrets`. The
// rules are the function's (functions/src/profile.js), checked here only to say so before saving.
export const MAX_SECRET_NAMES = 10;
const HEADER_NAME = /^[A-Za-z0-9-]{1,64}$/;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
export const secretNames = (text) =>
  String(text || "")
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);

/** The draft's `secrets` with `name` added, or `{ error }` when it cannot be. `header`: a URL server's. */
export function addSecretName(text, name, { header = false } = {}) {
  const n = String(name || "").trim();
  const names = secretNames(text);
  if (!(header ? HEADER_NAME : ENV_NAME).test(n)) {
    return { error: header ? "A header name: letters, digits and -, like Authorization." : "An environment variable name: letters, digits and _, like GITHUB_TOKEN." };
  }
  if (names.includes(n)) return { error: `${n} is already listed.` };
  if (names.length >= MAX_SECRET_NAMES) return { error: `A server takes at most ${MAX_SECRET_NAMES} secrets.` };
  return { text: [...names, n].join("\n") };
}

export const removeSecretName = (text, name) => secretNames(text).filter((n) => n !== name).join("\n");
