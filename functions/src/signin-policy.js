// Who may sign in to this deployment, as its owner sets it from the console.
//
// A deployment's OWNER is its first account: whoever signed up first when it was new, which is
// the person who deployed it. The auth instance lists accounts newest first, so finding the first
// means paging to the end; it is done once and recorded with the policy, so later reads are one
// point read. A deployment has no other owner today — a board's owner owns only that board.
//
// The rule itself, and the gate every request passes, are in domains.js.

import { canAfford } from "./budget.js";
import { HttpError, forbidden } from "./http.js";
import { requireHuman } from "./identity.js";
import { clearBoardsClaim } from "./members.js";
import { POLICY_KEY, allowedEmail, domainOf, normalizeDomains, readPolicy, rememberPolicy } from "./domains.js";

const authTarget = (ctx) => ({ instance: ctx.cfg.authInstance });
const USER_PAGE = 200;
/** Accounts a lookup or a sweep pages through before it gives up: ample for a team's deployment. */
const MAX_PAGES = 25;
/** People named back to the owner when a change shuts them out; the rest are counted. */
const NAMED = 10;

function needAuthAdmin(ctx) {
  if (!ctx.env.auth || typeof ctx.env.auth.listUsers !== "function" || typeof ctx.env.auth.setClaims !== "function") {
    throw new HttpError(400, "INVALID_ARGUMENT", "this deployment cannot manage sign-in: the function needs `write` on its auth instance");
  }
}

/**
 * Every account, newest first, a page at a time, each handed to `visit`; `visit` returning false
 * stops the walk. Stops too at the page cap or when the run cannot afford another call, and says
 * so: a walk that returns `cut` has not seen everyone. (A loop, not an async generator: the local
 * emulator's engine cannot compile those.)
 */
async function eachAccount(ctx, visit) {
  let cursor = "";
  for (let i = 0; i < MAX_PAGES; i++) {
    if (!canAfford(ctx, 1)) return { cut: true };
    const page = await ctx.env.auth.listUsers(authTarget(ctx), { limit: USER_PAGE, ...(cursor ? { cursor } : {}) });
    for (const u of (page && page.users) || []) {
      if ((await visit(u)) === false) return { cut: true };
    }
    if (!page || !page.has_more || !page.cursor) return { cut: false };
    cursor = page.cursor;
  }
  return { cut: true };
}

/** The first account, or null when the walk could not reach it. */
async function firstAccount(ctx) {
  let last = null;
  const { cut } = await eachAccount(ctx, (u) => {
    last = u;
  });
  return cut ? null : last;
}

/** The policy, with its owner found and recorded the first time anyone asks. */
async function policyWithOwner(ctx) {
  const policy = await readPolicy(ctx.store, { fresh: true });
  if (policy.owner_uid) return policy;
  needAuthAdmin(ctx);
  const first = await firstAccount(ctx);
  if (!first) throw new HttpError(409, "CONFLICT", "could not tell which account came first on this deployment");
  const recorded = { ...policy, owner_uid: first.uid };
  await ctx.store.putOne("settings", POLICY_KEY, { ...recorded, updated_at: Date.now() });
  rememberPolicy(recorded);
  return recorded;
}

async function ownerEmail(ctx, uid) {
  const user = await ctx.env.auth.getUser(authTarget(ctx), uid).catch(() => null);
  return (user && user.identifier) || "";
}

/**
 * `POST /deployment/signin` — who may sign in here, and whether the caller may change it.
 * Any signed-in person may read it: they are on the list already, or they would not be here.
 */
export async function getSignInPolicy(ctx) {
  const caller = requireHuman(ctx.caller);
  const policy = await policyWithOwner(ctx);
  return {
    allowed_domains: policy.allowed_domains,
    owner: caller.uid === policy.owner_uid,
    owner_email: await ownerEmail(ctx, policy.owner_uid),
  };
}

/**
 * `POST /deployment/signin/set` — the owner only. `{ allowed_domains: ["acme.com"] }`; an empty
 * list lets in anyone who can sign in.
 *
 * The list must take in the owner's own address: a list that shut them out could not be changed
 * back by anyone. People already here who fall outside it are refused from their next request, and
 * the board reads their claim grants are taken back here, so they cannot keep reading shared boards
 * on a token the auth instance will still refresh. What they own themselves stays readable to
 * them; deleting those boards is the owner's call, not this.
 */
export async function setSignInPolicy(ctx, body) {
  const caller = requireHuman(ctx.caller);
  const policy = await policyWithOwner(ctx);
  if (caller.uid !== policy.owner_uid) {
    throw forbidden(`only ${(await ownerEmail(ctx, policy.owner_uid)) || "this DutyBoard's first account"} can change who signs in`);
  }
  const domains = normalizeDomains(body.allowed_domains);
  if (domains.length && !allowedEmail(caller.email, domains)) {
    throw new HttpError(400, "INVALID_ARGUMENT", `add your own domain, ${domainOf(caller.email) || "your address's"}, or this would shut you out`);
  }
  const next = { owner_uid: policy.owner_uid, allowed_domains: domains };
  await ctx.store.putOne("settings", POLICY_KEY, { ...next, updated_at: Date.now(), updated_by: caller.uid });
  rememberPolicy(next);

  const outside = [];
  let cleared = 0;
  let cut = false;
  if (domains.length) {
    needAuthAdmin(ctx);
    ({ cut } = await eachAccount(ctx, async (user) => {
      if (allowedEmail(user.identifier, domains)) return true;
      outside.push(user.identifier);
      if (!canAfford(ctx, 1)) return false;
      if (await clearBoardsClaim(ctx, user)) cleared++;
      return true;
    }));
  }
  return {
    allowed_domains: domains,
    outside: outside.length,
    outside_named: outside.slice(0, NAMED),
    cleared,
    // Cut short by the run's budget: saving again finishes the rest.
    complete: !cut,
  };
}
