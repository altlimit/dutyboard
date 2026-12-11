// Which email domains may use this deployment — the rule, and the gate every person passes.
//
// altengine's auth instance has a domain list of its own (allowedEmailDomains), but it checks only
// public sign-up — not sign-in, not a token refresh, not an account made in the altengine console —
// and a function cannot set it. So the function is where the rule holds for DutyBoard, and the
// owner's list lives here. It can be, because nothing a person does here goes around the
// function: every write is a call to it, and read access to a board is the `boards` claim, which
// only it grants (members.js). An account made at the auth instance from outside the list can
// create nothing, join nothing and read nothing.
//
// The list lives in `settings/sign_in`, written by its owner from the console (signin-policy.js).
// No list, or an empty one, means anyone who can sign in may use this deployment.

import { HttpError } from "./http.js";

export const POLICY_KEY = "sign_in";

/** Domains a list may hold. Enough for a company and its acquisitions; a short list stays readable. */
export const MAX_DOMAINS = 20;

// One or more dot-separated DNS labels. Lower-case only: a domain is case-insensitive, and the list
// is compared against lower-cased addresses.
const DOMAIN_RE = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

/** The domain of an address, lower-cased; "" when it has none. */
export function domainOf(email) {
  const s = String(email || "").trim().toLowerCase();
  const at = s.lastIndexOf("@");
  return at > 0 ? s.slice(at + 1) : "";
}

/**
 * A list as the owner typed it — "acme.com, @acme.co.uk" — as the list it is stored as: lower-cased,
 * without a leading "@", without repeats. Throws a readable 400 naming the first bad entry.
 */
export function normalizeDomains(input) {
  const raw = Array.isArray(input) ? input : typeof input === "string" ? input.split(/[\s,;]+/) : null;
  if (!raw) throw new HttpError(400, "INVALID_ARGUMENT", "allowed_domains must be a list of domains");
  const out = [];
  for (const entry of raw) {
    if (typeof entry !== "string") throw new HttpError(400, "INVALID_ARGUMENT", "allowed_domains must be a list of domains");
    const d = entry.trim().toLowerCase().replace(/^@/, "");
    if (!d) continue;
    if (!DOMAIN_RE.test(d)) throw new HttpError(400, "INVALID_ARGUMENT", `'${entry.trim()}' is not a domain — write it like acme.com`);
    if (!out.includes(d)) out.push(d);
  }
  if (out.length > MAX_DOMAINS) throw new HttpError(400, "INVALID_ARGUMENT", `at most ${MAX_DOMAINS} domains`);
  return out;
}

/** Whether an address may use a deployment with this list. Exact domains: a list naming acme.com
 *  does not admit eu.acme.com, which is a different mail system as often as not. */
export function allowedEmail(email, domains) {
  if (!domains || !domains.length) return true;
  return domains.includes(domainOf(email));
}

// The policy as last read, for this isolate. A person's every request passes the gate, and the
// list changes about never, so a read every few seconds per isolate is plenty; the isolate that
// saves a change sees it at once, and the rest within POLICY_TTL_MS.
const POLICY_TTL_MS = 15_000;
let cached = null; // { policy, at }

/** The stored policy, `{ owner_uid, allowed_domains }` with an empty list when unset. */
export async function readPolicy(store, { fresh = false } = {}) {
  if (!fresh && cached && Date.now() - cached.at < POLICY_TTL_MS) return cached.policy;
  const doc = (await store.get("settings", POLICY_KEY)) || {};
  const policy = {
    owner_uid: typeof doc.owner_uid === "string" ? doc.owner_uid : "",
    allowed_domains: Array.isArray(doc.allowed_domains) ? doc.allowed_domains.filter((d) => typeof d === "string") : [],
  };
  cached = { policy, at: Date.now() };
  return policy;
}

/** What this isolate now knows the policy to be: the one it just wrote. */
export function rememberPolicy(policy) {
  cached = { policy, at: Date.now() };
}

/** Forget the cached policy — for tests, which change the store under it. */
export function forgetPolicy() {
  cached = null;
}

/** The refusal an address outside the list gets: a code the console acts on, and words for a person. */
export function domainRefusal(email, domains) {
  const list = domains.length === 1 ? domains[0] : `${domains.slice(0, -1).join(", ")} or ${domains[domains.length - 1]}`;
  return new HttpError(
    403,
    "DOMAIN_NOT_ALLOWED",
    `This DutyBoard only lets in addresses at ${list} — ${email || "this account"} is not one. Sign in with your ${list} address.`
  );
}

/** The gate: throws for a person whose address is outside the list. Agent tokens and machine keys
 *  are not people signing in and pass; one an outsider made before the list was set works, on their
 *  own boards, until it is revoked. */
export async function admitPerson(caller, store) {
  if (!caller || caller.kind !== "human") return;
  const { allowed_domains } = await readPolicy(store);
  if (!allowedEmail(caller.email, allowed_domains)) throw domainRefusal(caller.email, allowed_domains);
}
