// Telling people a duty needs them, or that a report is ready to read.
//
// Two moments start it. A duty parked on a question (`needs_decision`) is told to everyone who can see
// the board — its owner and its members — except the person who parked it themselves. A report duty
// reaching `done` is told to those of them it is unread for who asked to hear of reports
// (`notify_settings`, off until a person turns it on). Each is told two ways:
//
//   live   an event on the person's own channel, `user.<uid>`. Any console tab they have open, on
//          any board or none, turns it into a browser notification. Nothing to set up.
//   push   Web Push to every device they turned it on for, so it arrives with no tab open, and on a
//          phone. The subscriptions are theirs: stored here by uid, readable by no browser rule.
//
//   notify_settings   key "<uid>"   { reports: boolean, updated_at }
//
// One row per person, theirs alone, with no browser rule: read and written through `/notify/settings`.
// A missing row means reports are off.

import { HttpError, badRequest, str } from "./http.js";
import { requireHuman } from "./identity.js";
import { sha256Hex } from "./ids.js";
import { liveConfigured } from "./live.js";
import { isPushEndpoint, makeVapidKeys, sendPush } from "./webpush.js";
import { affordable, canAfford } from "./budget.js";
import { boardPeople } from "./reports.js";

export const userChannel = (uid) => `user.${uid}`;

/** Devices one person may have push on. A phone, a laptop, a work machine — with room to spare. */
const MAX_DEVICES = 10;
const VAPID_CALLS = 3; // Read, create, and read back the key on a cold start.
const PUSH_CALLS = 2; // One fetch and a possible deletion per device.


/** How long a push waits for its push service before the request that caused it moves on. */
const PUSH_TIMEOUT_MS = 4000;

// --- the VAPID key -------------------------------------------------------------------------

let vapidMemo = null;

/**
 * This deployment's VAPID keys, made on first use. Two first uses at once can each write a pair; both
 * read back what was stored last, so they agree, and a subscription made against the loser's key
 * would fail its first push and be forgotten — the device turns it on again.
 */
export async function vapidKeys(ctx) {
  if (vapidMemo) return vapidMemo;
  let doc = await ctx.store.get("settings", "webpush");
  if (!doc || !doc.public_key) {
    let made;
    try {
      made = await makeVapidKeys();
    } catch (err) {
      // The local emulator implements only digest of Web Crypto; hosted altengine has all of it.
      throw new HttpError(501, "NOT_IMPLEMENTED", `push notifications need Web Crypto, which this altengine does not provide (${err && err.message})`);
    }
    await ctx.store.putOne("settings", "webpush", { ...made, created_at: Date.now() });
    doc = await ctx.store.get("settings", "webpush");
  }
  vapidMemo = { public_key: doc.public_key, private_jwk: doc.private_jwk };
  return vapidMemo;
}

// --- endpoints -----------------------------------------------------------------------------

/** `POST /push/key` — the public key a browser subscribes with. */
export async function pushKey(ctx) {
  requireHuman(ctx.caller);
  return { public_key: (await vapidKeys(ctx)).public_key };
}

/** `POST /push/subscribe` — `{ subscription: { endpoint, keys: { p256dh, auth } }, label? }`. */
export async function pushSubscribe(ctx, body) {
  const caller = requireHuman(ctx.caller);
  const sub = body.subscription && typeof body.subscription === "object" ? body.subscription : {};
  const endpoint = str(sub.endpoint, "subscription.endpoint", { required: true, max: 1000 });
  if (!isPushEndpoint(endpoint)) throw badRequest("that is not a push service this deployment sends to");
  const keys = sub.keys && typeof sub.keys === "object" ? sub.keys : {};
  const p256dh = str(keys.p256dh, "subscription.keys.p256dh", { required: true, max: 200 });
  const auth = str(keys.auth, "subscription.keys.auth", { required: true, max: 100 });

  const key = await sha256Hex(endpoint);
  const existing = await ctx.store.get("push_subscriptions", key);
  if (!existing) {
    const { rows } = await ctx.store.query("push_subscriptions", {
      where: [{ field: "uid", op: "=", value: caller.uid }],
      limit: MAX_DEVICES + 1,
      keys_only: true,
    });
    if (rows.length >= MAX_DEVICES) throw badRequest(`you already get notifications on ${MAX_DEVICES} devices — turn one off first`);
  }
  await ctx.store.putOne("push_subscriptions", key, {
    uid: caller.uid,
    endpoint,
    p256dh,
    auth,
    label: str(body.label, "label", { max: 120 }),
    created_at: (existing && existing.created_at) || Date.now(),
    updated_at: Date.now(),
  });
  return { ok: true };
}

/** `POST /push/unsubscribe` — `{ endpoint }`. Only the caller's own. */
export async function pushUnsubscribe(ctx, body) {
  const caller = requireHuman(ctx.caller);
  const endpoint = str(body.endpoint, "endpoint", { required: true, max: 1000 });
  const key = await sha256Hex(endpoint);
  const existing = await ctx.store.get("push_subscriptions", key);
  if (existing && existing.uid === caller.uid) await ctx.store.delete("push_subscriptions", [key]);
  return { ok: true, removed: !!(existing && existing.uid === caller.uid) };
}

/** `POST /push/test` — a notification to every device the caller has push on, and their open tabs. */
export async function pushTest(ctx) {
  const caller = requireHuman(ctx.caller);
  const payload = { t: "test", title: "DutyBoard", body: "Notifications work on this device.", url: "#/" };
  const push = pushSubscriptions(ctx, caller.uid).then(rows => pushTo(ctx, rows, payload, "test"));
  const [pushed] = await Promise.all([push, liveTo(ctx, caller.uid, payload)]);
  return { ok: true, ...pushed };
}

/**
 * `POST /notify/settings` — `{ reports?: boolean }`. What the caller is told about, beyond questions:
 * written when `reports` is sent, and answered either way. Only ever the caller's own row.
 */
export async function notifySettings(ctx, body) {
  const caller = requireHuman(ctx.caller);
  if (body.reports == null) {
    const saved = await ctx.store.get("notify_settings", caller.uid);
    return { reports: !!saved && saved.reports === true };
  }
  if (typeof body.reports !== "boolean") throw badRequest("'reports' must be true or false");
  await ctx.store.putOne("notify_settings", caller.uid, { reports: body.reports, updated_at: Date.now() });
  return { reports: body.reports };
}

/** `POST /live/me` — a subscribe-only token for the caller's own channel. */
export async function liveMe(ctx) {
  const caller = requireHuman(ctx.caller);
  if (!liveConfigured(ctx)) throw badRequest("live updates are not configured for this deployment");
  const channels = [userChannel(caller.uid)];
  const minted = await ctx.env.channel.token({ instance: ctx.cfg.channelInstance }, { channels, ttlSeconds: 3600, presenceId: caller.uid });
  return { ...minted, channels };
}

// --- sending -------------------------------------------------------------------------------

/** Publish to one person's own channel: what their open tabs should hear. Best-effort. */
export const publishUser = (ctx, uid, payload) => liveTo(ctx, uid, payload);

async function liveTo(ctx, uid, payload) {
  if (!liveConfigured(ctx)) return;
  try {
    await ctx.env.channel.publish({ instance: ctx.cfg.channelInstance }, userChannel(uid), { ...payload, ts: Date.now() });
  } catch (err) {
    console.log("user publish failed (ignored):", err && err.message);
  }
}

async function pushSubscriptions(ctx, uid) {
  const { rows } = await ctx.store.query("push_subscriptions", {
    where: [{ field: "uid", op: "=", value: uid }],
    limit: MAX_DEVICES,
  });
  return rows;
}

/** Send what fits and forget any subscriptions their push service says are gone. */
async function pushTo(ctx, rows, payload, topic) {
  if (!rows.length || !canAfford(ctx, VAPID_CALLS + PUSH_CALLS)) return { devices: rows.length, delivered: 0 };
  let keys;
  try {
    keys = await vapidKeys(ctx);
  } catch (err) {
    console.log("push unavailable (ignored):", err && err.message);
    return { devices: rows.length, delivered: 0 };
  }
  const count = affordable(ctx, PUSH_CALLS, rows.length);
  ctx.budget?.countFetches(count);
  const subject = ctx.cfg.consoleUrl || "https://github.com/altlimit/dutyboard";
  let delivered = 0;
  await Promise.all(
    rows.slice(0, count).map(async (sub) => {
      try {
        const res = await withTimeout(sendPush(sub, payload, keys, { subject, topic }), PUSH_TIMEOUT_MS);
        if (res.ok) delivered++;
        else if (res.gone) await ctx.store.delete("push_subscriptions", [sub.key]);
        else console.log(`push service answered ${res.status}`);
      } catch (err) {
        // A push service being slow, or this function not being allowed to reach it, must not fail the
        // write that parked the duty.
        console.log("push failed (ignored):", err && err.message);
      }
    }),
  );
  return { devices: rows.length, delivered };
}

const withTimeout = (p, ms) => Promise.race([p, new Promise((_, reject) => setTimeout(() => reject(new Error(`no answer in ${ms}ms`)), ms))]);

/** `payload` to each of `people`, in their open tabs and on their devices, as far as the run affords. */
async function tell(ctx, people, payload, topic) {
  // Finish the live sends first so optional push work cannot consume their budget.
  const liveCount = affordable(ctx, 1, people.length);
  if (liveCount < people.length) console.log(`${topic}: ${people.length - liveCount} of ${people.length} people not told: the run has no calls left`);
  await Promise.all(people.slice(0, liveCount).map(uid => liveTo(ctx, uid, payload)));
  const lookupCount = affordable(ctx, 1, people.length);
  const subscriptions = await Promise.allSettled(people.slice(0, lookupCount).map(uid => pushSubscriptions(ctx, uid)));
  const devices = subscriptions.flatMap(result => {
    if (result.status === "fulfilled") return result.value;
    console.log("reading push subscriptions failed (ignored):", result.reason?.message);
    return [];
  });
  await pushTo(ctx, devices, payload, topic);
}

/** The board's name. The project a duty write resolves carries only its key and owner: the name is one
 *  read more, paid only when someone is about to be told. */
const boardName = async (ctx, project) => project.name || ((await ctx.store.get("projects", project.key)) || {}).name || project.key;

const boardDutyUrl = (project, duty) => `#/b/${encodeURIComponent(project.key)}/d/${encodeURIComponent(duty.key)}`;

/**
 * A duty on `project` is waiting on a person: tell everyone who can see the board, but the caller.
 * Never throws — being told is a courtesy; the duty is already parked.
 */
export async function notifyNeedsYou(ctx, project, duty, question) {
  try {
    if (!canAfford(ctx, 2)) return;
    const uids = await boardPeople(ctx, project);
    if (ctx.caller.kind === "human") uids.delete(ctx.caller.uid);
    if (!uids.size) return;
    const name = await boardName(ctx, project);
    const payload = {
      t: "needs_you",
      title: `Needs you · ${name}`,
      body: clip(`${duty.title}: ${question}`, 240),
      project_id: project.key,
      duty_id: duty.key,
      url: boardDutyUrl(project, duty),
    };
    await tell(ctx, [...uids], payload, duty.key);
  } catch (err) {
    console.log("notifying failed (ignored):", err && err.message);
  }
}

/**
 * A report on `project` is done and unread for `uids` (what `fileUnread` answered): tell those of them
 * who asked to hear of reports. `duty` carries the outcome it finished with. Never throws — the report
 * is already waiting in each person's unread list, told or not.
 */
export async function notifyReport(ctx, project, duty, uids) {
  try {
    // The settings and the board's name.
    if (!uids.length || !canAfford(ctx, 2)) return;
    const settings = await ctx.store.getMany("notify_settings", uids);
    const asked = uids.filter(uid => settings.get(uid)?.reports === true);
    if (!asked.length) return;
    const name = await boardName(ctx, project);

    const outcome = firstLine(duty.outcome_summary);
    const payload = {
      t: "report",
      title: `Report ready · ${name}`,
      body: clip(outcome ? `${duty.title}: ${outcome}` : duty.title, 240),
      project_id: project.key,
      duty_id: duty.key,
      url: boardDutyUrl(project, duty),
    };
    // Everyone who asked, as far as the run goes: `tell` pays for each step as it takes it (a live
    // send each, then the devices people actually have), rather than setting aside ten devices'
    // worth for every person before knowing whether they have any.
    await tell(ctx, asked, payload, duty.key);
  } catch (err) {
    console.log("notifying of a report failed (ignored):", err && err.message);
  }
}

// A letter or a digit: a rule (`---`) or a fence says nothing. Explicit ranges, because the local
// emulator's runtime reads `\p{L}` as the letters p and L.
const SAYS_SOMETHING = /[0-9A-Za-z\u00C0-\uFFFF]/;

/** The first line of markdown that says something, without its markup: a notification shows plain text. */
function firstLine(markdown) {
  for (const line of String(markdown || "").split("\n")) {
    const text = line
      .replace(/^\s*(?:#{1,6}|>+|[-*+]|\d+[.)])\s+/, "")
      .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
      .replace(/[*_`~]/g, "")
      .trim();
    if (SAYS_SOMETHING.test(text)) return text;
  }
  return "";
}

const clip = (s, n) => (s.length > n ? s.slice(0, n - 1) + "…" : s);
