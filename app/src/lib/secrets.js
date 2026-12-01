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
 * Where one board's secret stands on one machine:
 * - `set` / `missing`, as its last report says;
 * - `unseen`, its report does not list it — a name just saved, which the machine has not read yet
 *   and would refuse a value for;
 * - `unknown`, the machine has never reported (offline since pairing, or too old to).
 */
export function secretState(m, board, server, name) {
  if (!m || !m.readiness) return "unknown";
  const have = machineSecrets(m) || { missing: [], stored: [] };
  const same = (s) => s.board === board && s.server === server && s.name === name;
  if (have.stored.some(same)) return "set";
  if (have.missing.some(same)) return "missing";
  return "unseen";
}

/** Why values cannot be sent to this machine from here, as `{ reason, fix }`, or null when they can. */
export function sendBlocker(m) {
  if (!canSeal()) return { reason: "This browser cannot encrypt. Use a current one, or set them on the machine with", fix: "dutyboard --mcp-secrets" };
  if (!m.seal_key) return { reason: `${m.name} has no key to encrypt to yet: update dutyboard there, or set them on it with`, fix: "dutyboard --mcp-secrets" };
  if (!m.online) return { reason: `${m.name} is offline. Values can be sent once it is back.`, fix: "" };
  return null;
}

/** An `mcp_secrets` request still under way on this machine, from its open requests. */
export const storingRequest = (m) => (m.requests || []).find((r) => r.kind === "mcp_secrets" && (r.status === "pending" || r.status === "running")) || null;

/**
 * Seal `values` (`[{ board, server, name, value }]`) to `machine`'s key and ask it to store them.
 * `api` is the console's (`lib/altengine.js`). Returns the request, to follow until the machine says
 * they are stored.
 */
export async function sendSecrets(api, machine, values) {
  const sealed = await sealSecrets(machine.seal_key, values);
  const { request } = await api("/machine/request", { machine_id: machine.machine_id, kind: "mcp_secrets", sealed, seal_key: machine.seal_key });
  return request;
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
