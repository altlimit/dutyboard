#!/usr/bin/env node
// Runs of the function, through its real entry point, against the platform's limit on the calls a run
// makes to its services: the clock's busiest minute, the same with long threads to delete, a finish that
// lets fifty notes go with long threads of their own, and a person deleting a duty whose thread is longer
// than one request can delete. Every run must stay within the limit; what does not fit waits for a later
// run, and nothing is lost or left behind on the way.
import assert from "node:assert/strict";
import app from "../functions/src/index.js";
import { createSchedule, updateSchedule } from "../functions/src/schedules.js";
import { createNote, processNote, suggestDuty, claimDuty, completeDuty, resolveDuty, enqueueDuty, cancelDuty, deliveryOperation, waitDeliveryChildren, DUTY_DELETIONS, REMOVAL_CALLS, WAKE_CALLS } from "../functions/src/duties.js";
import { updateProfile } from "../functions/src/profile.js";
import { RUN_CALLS, RUN_RESERVE, meterRun } from "../functions/src/budget.js";
import { sha256Hex } from "../functions/src/ids.js";
import { DUTY_LOCKS } from "../functions/src/duty-write.js";
import { notifyNeedsYou } from "../functions/src/notify.js";
import { MAX_MEMBERS } from "../functions/src/members.js";
import { makeStore } from "../functions/src/store.js";
import { makeVapidKeys } from "../functions/src/webpush.js";
import { interleaveStoreCall, testStore } from "./test-store.mjs";

const owner = { kind: "human", uid: "owner", name: "Owner" };
const OLD = Date.now() - 100 * 24 * 3600e3;

/**
 * The platform's services over a test store, as a run sees them: every call counted, and past the limit
 * refused, as the platform stops a run at its next call. A person's token is any bearer that is not a
 * project token: the auth service vouches for the board's owner.
 */
function platform(t, { occupancy = 0 } = {}) {
  const count = { calls: 0, by: {}, unread: 0 };
  const service = (name, methods) =>
    Object.fromEntries(
      Object.entries(methods).map(([method, fn]) => [
        method,
        async (...args) => {
          count.calls++;
          count.by[name] = (count.by[name] || 0) + 1;
          if (name === "datastore" && (args[1] === "unread_reports" || (Array.isArray(args[1]) && args[1].some((op) => op.collection === "unread_reports")))) count.unread++;
          if (count.calls > RUN_CALLS) throw new Error(`call ${count.calls} is past the run's ${RUN_CALLS}`);
          return fn(...args);
        },
      ]),
    );
  const doc = ({ key, ...data }) => ({ key, data });
  const env = {
    DUTYBOARD_TASKS: "hooks",
    datastore: service("datastore", {
      get: async (_, c, keys) => ({ documents: [...(await t.store.getMany(c, keys)).values()].map(doc) }),
      put: async (_, c, docs) => ({ keys: await Promise.all(docs.map((d) => t.store.putOne(c, d.key, d.data))) }),
      query: async (_, c, req) => {
        const r = await t.store.query(c, req);
        return { documents: r.rows.map(doc), cursor: r.cursor };
      },
      transaction: async (_, ops) => t.store.transaction(ops),
      delete: async (_, c, keys) => ({ deleted: await t.store.delete(c, keys) }),
      createIndex: async (_, c, fields) => t.store.ensureUniqueIndex(c, fields),
    }),
    channel: service("channel", { publish: async () => ({}), token: async () => ({ token: "x" }), presence: async () => ({ occupancy }) }),
    search: service("search", { index: async () => ({}), delete: async () => ({}), search: async () => ({ hits: [] }) }),
    blob: service("blob", { delete: async () => ({}) }),
    tasks: service("tasks", { add: async () => [{}] }),
    auth: service("auth", {
      verifyToken: async () => ({ sub: "owner", profile: { name: "Owner" } }),
      getUser: async (_, uid) => ({ uid, claims: {} }),
      setClaims: async () => ({}),
    }),
  };
  return { t, env, count };
}

/**
 * `env` as a runtime other than the emulator may hand it over. The emulator's is a plain object of plain
 * objects with ordinary methods, and nothing else. site-v2.51.0 and site-v2.52.0 counted calls by copying
 * `env` and wrapping each binding in a Proxy, and answered "internal error" to every request on the
 * hosted runtime. Each shape here is a way a host's env can differ, and each broke that meter.
 */
const HOSTED = {
  // Bindings as stubs to another isolate (JS RPC): any name read from one is a remote method, which is
  // callable but not a Function, so `put.apply` is a call to a remote `put.apply` the service does not have.
  rpc: (env) => mapBindings(env, rpcStub),
  // Bindings frozen before user code sees them: a Proxy may not answer for a frozen method with another function.
  frozen: (env) => mapBindings(env, (service) => Object.freeze({ ...service })),
  // A host object: bindings and secrets are getters on its prototype, neither own nor enumerable, and a
  // binding's methods, like a getter, refuse to run on anything but the object they belong to.
  host: (env) => hostObject(Object.fromEntries(Object.entries(env).map(([name, value]) => [name, typeof value === "object" ? hostObject(value) : value]))),
};

const mapBindings = (env, as) => Object.fromEntries(Object.entries(env).map(([name, value]) => [name, typeof value === "object" ? as(value) : value]));

function rpcStub(service) {
  const remote = (path) =>
    new Proxy(() => {}, {
      apply: (_, __, args) =>
        path.length === 1 && Object.hasOwn(service, path[0])
          ? service[path[0]](...args)
          : Promise.reject(new TypeError(`The RPC receiver does not implement the method "${path.join(".")}".`)),
      get: (_, name) => (typeof name === "string" ? remote([...path, name]) : undefined),
    });
  return new Proxy({}, { get: (_, name) => (typeof name === "string" ? remote([name]) : undefined) });
}

function hostObject(members) {
  const own = new WeakMap();
  const checked = (self) => {
    if (!own.has(self)) throw new TypeError("Illegal invocation");
    return own.get(self);
  };
  const proto = {};
  for (const [name, value] of Object.entries(members)) {
    const property =
      typeof value === "function" ? { value: function (...args) { return checked(this)[name](...args); } } : { get() { return checked(this)[name]; } };
    Object.defineProperty(proto, name, property);
  }
  const object = Object.create(proto);
  own.set(object, members);
  return object;
}

/** One run of the function: the clock's (`"cron"`), or a request to `path`. Answers what it said and the calls it made. */
async function run(p, path, { token = "", body = {} } = {}) {
  p.count.calls = 0;
  p.count.by = {};
  p.count.unread = 0;
  const request =
    path === "cron"
      ? new Request("https://local/", { headers: { "x-ae-trigger": "cron" } })
      : new Request(`https://local${path}`, { method: "POST", headers: { authorization: `Bearer ${token}` }, body: JSON.stringify(body) });
  const res = await app.fetch(request, p.env);
  const calls = p.count.calls;
  assert.ok(calls <= RUN_CALLS, `${path} made ${calls} calls: ${JSON.stringify(p.count.by)}`);
  return { status: res.status, body: await res.json(), calls };
}

const threadOf = (t, id) => [...t.table("threads").values()].filter((e) => e.duty_id === id);
const seedThread = async (t, project, id, entries) => {
  for (let n = 0; n < entries; n++) await t.store.putOne("threads", `${id}-entry-${n}`, { project_id: project, duty_id: id, owner_uid: "owner", created_at: n, message: "Progress" });
};

/** A duty its machine held for its deploy, whose report never came: due to be woken by the clock. */
const stalledWait = (t, id, wakeAt) =>
  t.store.putOne("duties", id, {
    project_id: "cleanup", owner_uid: "owner", kind: "work", status: "blocked", title: "Landed", brief: "Deploying",
    waiting_on: "deploy", waiting_for: "deploy.yml for abc123", wake_at: wakeAt, pending_outcome: "Changed it.",
    affinity: { machine_id: "gone", machine_name: "Gone", at: 1 }, assigned_agent_id: "gone/1", filed_by_token: "hooked", created_at: 1,
  });

// WAKE_CALLS is the most one wake costs: a stalled deploy filed by a token with a webhook, woken by the clock
// with a cold lock index and a fresh read of deployment settings. Measured against an idle run.
const wakeBound = await (async () => {
  const t = testStore();
  const p = platform(t);
  await t.store.putOne("projects", "cleanup", { owner_uid: "owner", name: "Cleanup" });
  await t.store.putOne("tokens", "hooked", { project_id: "cleanup", owner_uid: "owner", name: "Hooked" });
  await t.store.putOne("webhooks", "hooked", { url: "https://hooks.example/dutyboard" });
  await run(p, "cron"); // Warm the existing schedule index without waking any duties.
  const idle = (await run(p, "cron")).calls;
  await stalledWait(t, "stalled", 1);
  // A minute on, so the webhook settings read once per isolate are read again in this run.
  const realNow = Date.now;
  const later = realNow() + 61_000;
  Date.now = () => later;
  try {
    const { body, calls } = await run(p, "cron");
    assert.equal(body.woken, 1);
    assert.equal(t.table("duties").get("stalled").status, "queued");
    assert.equal(p.count.by.tasks, 1, "its webhook was queued");
    assert.equal(calls - idle, WAKE_CALLS, "a cold lock index is included in the upper bound");
    return calls - idle;
  } finally {
    Date.now = realNow;
  }
})();

/**
 * Every kind of work the clock does, each at its most: 25 recurring duties due across three boards, two
 * boards due a 50-note automatic review, ten notes waiting for the clock, 25 duties whose deploy was never
 * reported, twenty expired duties (each with `threads` entries) and history past what the boards page keeps.
 */
async function busyMinute(threads) {
  const t = testStore();
  const now = Date.now();
  for (const board of ["review-0", "review-1"]) {
    await t.store.putOne("projects", board, { owner_uid: "owner", name: board, profile: { notes: { auto_suggest_hours: 24 } }, notes_auto_due_at: 1 });
    for (let n = 0; n < 50; n++) await t.store.putOne("duties", `${board}-note-${n}`, { project_id: board, owner_uid: "owner", kind: "note", status: "note", title: `Note ${n}`, brief: "Review me", created_at: 100 + n });
  }
  await t.store.putOne("projects", "cleanup", { owner_uid: "owner", name: "Cleanup", profile: { notes: { delete_when_done: true } } });
  for (let n = 0; n < 10; n++) {
    await t.store.putOne("duties", `cleanup-note-${n}`, { project_id: "cleanup", owner_uid: "owner", kind: "note", status: "note", title: `Note ${n}`, brief: "Done", created_at: 100 + n });
    await t.store.putOne("duties", `cleanup-work-${n}`, { project_id: "cleanup", owner_uid: "owner", kind: "work", status: "done", title: "Done", brief: "Done", source_note_id: `cleanup-note-${n}`, source_note_ids: [`cleanup-note-${n}`], created_at: 200 + n });
    await t.store.putOne("note_cleanups", `cleanup-note-${n}`, { project_id: "cleanup", duty_id: `cleanup-work-${n}`, due_at: 1 });
  }
  for (let n = 0; n < 20; n++) {
    await t.store.putOne("duties", `expired-${n}`, { project_id: "cleanup", owner_uid: "owner", kind: "work", status: "done", title: "Expired", brief: "Done", expires_at: now - 1, created_at: 1 });
    await seedThread(t, "cleanup", `expired-${n}`, threads);
  }
  // Each filed by a token with a webhook, so each wake's event costs what one can.
  await t.store.putOne("tokens", "hooked", { project_id: "cleanup", owner_uid: "owner", name: "Hooked" });
  await t.store.putOne("webhooks", "hooked", { url: "https://hooks.example/dutyboard" });
  for (let n = 0; n < 25; n++) await stalledWait(t, `stalled-${n}`, now - 1000 + n);
  for (let n = 0; n < 201; n++) await t.store.putOne(DUTY_LOCKS, `old-${n}`, { at: OLD });
  for (let n = 0; n < 5; n++) {
    await t.store.putOne("finishes", `old-finish-${n}`, { project_id: "cleanup", owner_uid: "owner", finished_at: OLD, hour: 1 });
    await t.store.putOne("role_events", `old-role-${n}`, { project_id: "cleanup", owner_uid: "owner", at: OLD });
  }
  for (let n = 0; n < 25; n++) {
    const ctx = { caller: owner, store: t.store, cfg: {}, env: {}, publish: async () => {} };
    const made = await createSchedule(ctx, { project_id: ["cleanup", "review-0", "review-1"][Math.floor(n / 10)], title: `Hourly ${n}`, brief: "Scheduled work", cron: "0 * * * *" });
    const row = t.table("schedules").get(made.schedule.schedule_id);
    await t.store.putOne("schedules", row.key, { ...row, next_due_at: now - 100 });
  }
  return { t, now };
}

/** The busy minute, run by run until nothing is left: every run within its calls, and each one getting further. */
async function clockThrough(threads, most) {
  const { t, now } = await busyMinute(threads);
  const p = platform(t);
  const left = () => ({
    reviews: ["review-0", "review-1"].filter((b) => t.table("projects").get(b).notes_auto_due_at <= now).length,
    expired: [...t.table("duties").keys()].filter((k) => k.startsWith("expired-")).length,
    pendingDeletions: t.table(DUTY_DELETIONS).size,
    expiring: [...t.table("threads").values()].filter((e) => e.duty_id.startsWith("expired-")).length,
    notes: [...t.table("duties").values()].filter((d) => d.project_id === "cleanup" && d.kind === "note").length,
    waits: [...t.table("duties").values()].filter((d) => d.waiting_on === "deploy").length,
    locks: [...t.table(DUTY_LOCKS).keys()].filter((key) => key.startsWith("old-")).length,
  });
  const runs = [];
  let before = left();
  for (let n = 1; Object.values(before).some(Boolean); n++) {
    assert.ok(n <= most, `not done within ${most} runs: ${JSON.stringify(runs)}`);
    const { body, calls } = await run(p, "cron");
    assert.equal(body.ok, true, JSON.stringify(body));
    assert.equal(body.calls, calls, "the run's own count sees every call to every service");
    const after = left();
    runs.push({ calls, ...after });
    // Nothing a run could not afford is lost: each note still there still waits for the clock.
    assert.equal(after.notes, t.table("note_cleanups").size, `run ${n}: every note left still waits`);
    if (n === 1) {
      assert.equal(body.filed, 25, "the recurring duties come first, all of them");
      assert.ok(!t.table("finishes").size && !t.table("role_events").size, "and the history sweeps are reached");
      assert.equal(after.locks, 1, "one page of old duty locks is swept in the busy minute");
      assert.ok(body.woken > 0 && body.woken <= 20, `a run wakes some stalled deploys, at most twenty: ${body.woken}`);
    }
    // What a run could not wake waits for the next, and the next wakes the rest.
    if (n === 2) {
      assert.equal(after.waits, 0, "every stalled deploy is woken by the second run");
      assert.equal(after.locks, 0, "the next run sweeps the rest of the old locks");
    }
    const sum = (o) => Object.values(o).reduce((a, b) => a + b, 0);
    assert.ok(sum(after) < sum(before), `run ${n} got further: ${JSON.stringify(before)} → ${JSON.stringify(after)}`);
    before = after;
  }
  return runs;
}

// The busy minute fits, and is done within three runs.
const busy = await clockThrough(0, 3);
// The same with 2,401 entries in each expired duty's thread: a removal deletes at most five pages of a
// thread and keeps the accepted cleanup due for the next run.
const long = await clockThrough(2401, 12);

// A due queue larger than a tick's batch, with an edit that wins the first filing transaction.
const scheduleRuns = await (async () => {
  const t = testStore();
  const p = platform(t);
  const ctx = { caller: owner, store: t.store, cfg: {}, env: {}, publish: async () => {} };
  const clockTime = Math.floor(Date.now() / 3600_000) * 3600_000 + 30 * 60_000;
  const at = clockTime - 60_000;
  const ids = [];
  for (let i = 0; i < 31; i++) {
    const project_id = `recurring-${Math.floor(i / 10)}`;
    if (i % 10 === 0) await t.store.putOne("projects", project_id, { owner_uid: owner.uid });
    const { schedule } = await createSchedule(ctx, { project_id, title: `Report ${i}`, brief: "Summarize readings.", cron: "0 * * * *" });
    ids.push(schedule.schedule_id);
    const row = t.table("schedules").get(schedule.schedule_id);
    await t.store.putOne("schedules", row.key, { ...row, next_due_at: at + i });
  }
  const schedule_id = ids[0];
  const realNow = Date.now;
  Date.now = () => clockTime;
  try {
    const { value: first } = await interleaveStoreCall(t.store, "transaction",
      ops => ops.some(op => op.collection === "schedules" && op.key === schedule_id),
      () => run(p, "cron"),
      () => updateSchedule(ctx, { schedule_id, report: true }));
    assert.equal(first.status, 200);
    assert.equal(first.body.filed, 25);
    assert.equal([...t.table("duties").values()].find(d => d.schedule_id === schedule_id).report, true);
    const second = await run(p, "cron");
    assert.equal(second.status, 200);
    assert.equal(second.body.filed, 6);
    assert.equal(t.table("duties").size, ids.length);
    assert.equal(new Set([...t.table("duties").values()].map(d => d.fire_key)).size, ids.length);
    assert.ok(ids.every(id => t.table("schedules").get(id).runs === 1));
    return [first.calls, second.calls];
  } finally {
    Date.now = realNow;
  }
})();

// A skipped schedule may notify people after its write. Its live events and optional push work
// share the run's budget, including on a full board.
const fanoutCalls = await (async () => {
  const t = testStore();
  const project = { key: "board", owner_uid: owner.uid, name: "Board" };
  const people = [owner.uid, ...Array.from({ length: 25 }, (_, i) => `member-${String(i + 1).padStart(2, "0")}`)];
  const channels = people.map(uid => `user.${uid}`);
  for (const uid of people.slice(1)) await t.store.putOne("memberships", uid, { project_id: project.key, uid });

  async function notify(available, failedLookup) {
    const p = platform(t);
    const sent = [];
    const lookups = [];
    const publish = p.env.channel.publish;
    p.env.channel.publish = async (target, channel, payload) => {
      await publish(target, channel, payload);
      assert.equal(payload.t, "needs_you");
      sent.push(channel);
    };
    const query = p.env.datastore.query;
    p.env.datastore.query = async (target, collection, request) => {
      const result = await query(target, collection, request);
      if (collection === "push_subscriptions") {
        const uid = request.where[0].value;
        lookups.push(uid);
        if (uid === failedLookup) throw new Error("test subscription lookup failed");
      }
      return result;
    };
    const { env, budget } = meterRun(p.env);
    const ctx = { caller: { kind: "agent" }, cfg: { channelInstance: "live" }, env, budget, store: makeStore(env, "test") };
    const alreadySpent = RUN_CALLS - available;
    budget.countFetches(alreadySpent);
    await notifyNeedsYou(ctx, project, { key: "duty", title: "Skipped" }, "Keep running?");
    assert.ok(budget.left() >= RUN_RESERVE);
    return { sent, lookups, calls: budget.used() - alreadySpent };
  }

  const full = await notify(RUN_CALLS);
  assert.deepEqual(full, { sent: channels, lookups: people, calls: 53 });
  assert.deepEqual(await notify(RUN_RESERVE + 1), { sent: [], lookups: [], calls: 0 });
  assert.deepEqual(await notify(RUN_RESERVE + 6), { sent: channels.slice(0, 5), lookups: [], calls: 6 });
  assert.deepEqual(await notify(RUN_RESERVE + 27), { sent: channels, lookups: [], calls: 27 });
  assert.deepEqual(await notify(RUN_RESERVE + 30), { sent: channels, lookups: people.slice(0, 3), calls: 30 });

  const keys = await makeVapidKeys();
  await t.store.putOne("settings", "webpush", keys);
  for (const uid of people.slice(0, 3)) {
    await t.store.putOne("push_subscriptions", uid, {
      uid, endpoint: `https://fcm.googleapis.com/fcm/send/${uid}`, p256dh: keys.public_key,
      auth: Buffer.alloc(16, 1).toString("base64url"),
    });
  }
  const pushes = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, request) => {
    assert.equal(request.method, "POST");
    pushes.push(new URL(url).pathname.split("/").at(-1));
    return new Response(null, { status: 410 });
  };
  try {
    // The live events and lookups leave four calls, too few for a cold key and a push.
    assert.deepEqual(await notify(RUN_RESERVE + 57), { sent: channels, lookups: people, calls: 53 });
    assert.deepEqual(pushes, []);
    // Five calls cover one existing key read and two pushes whose subscriptions are gone.
    assert.deepEqual(await notify(RUN_RESERVE + 58, people[3]), { sent: channels, lookups: people, calls: 58 });
    assert.deepEqual(pushes.sort(), people.slice(0, 2).sort());
    assert.deepEqual([...t.table("push_subscriptions").keys()], [people[2]]);
  } finally {
    globalThis.fetch = realFetch;
  }
  return full.calls;
})();

// A finish that lets fifty notes go, the first ten with 4,001 entries in their threads, through the request
// that ends the duty: it judges what it can afford and leaves the rest to the clock, which removes them
// over the runs that follow, each within its calls. The duty is a report on a board with every member it
// can have, so the same request also leaves it unread for all 26 people, before the notes take what is left.
const fifty = await (async () => {
  const t = testStore();
  const p = platform(t);
  const c = (caller) => ({ caller, defaultAgentId: caller.defaultAgentId, store: t.store, cfg: {}, env: {}, publish: async () => {} });
  const agent = { kind: "agent", projectId: "tidy", defaultAgentId: "reviewer" };
  await t.store.putOne("projects", "tidy", { owner_uid: "owner", name: "Tidy" });
  await updateProfile(c(owner), { project_id: "tidy", profile: { notes: { delete_when_done: true } } });
  for (let n = 0; n < MAX_MEMBERS; n++) await t.store.putOne("memberships", `tidy:member-${n}`, { project_id: "tidy", uid: `member-${n}`, owner_uid: "owner" });
  await t.store.putOne("tokens", sha256Hex("db_budget"), { project_id: "tidy", owner_uid: "owner", name: "Budget", default_agent_id: "reviewer" });
  const ids = [];
  for (let n = 0; n < 50; n++) ids.push((await createNote(c(owner), { project_id: "tidy", title: `Source ${n}`, brief: "Context" })).duty_id);
  const review = await processNote(c(owner), { project_id: "tidy" });
  await claimDuty(c(agent), { duty_id: review.duty_id });
  const { duty_id: work } = await suggestDuty(c(agent), { title: "From fifty", brief: "All of them", source_note_ids: ids });
  await completeDuty(c(agent), { duty_id: review.duty_id, outcome_summary: "Suggested." });
  await resolveDuty(c(owner), { duty_id: work, approve: true, resolution_text: "Approved" });
  await claimDuty(c(agent), { duty_id: work });
  for (const id of ids.slice(0, 10)) await seedThread(t, "tidy", id, 4001);

  const finish = await run(p, "/duty/complete", { token: "db_budget", body: { duty_id: work, outcome_summary: "Done.", report: true } });
  assert.equal(finish.status, 200, JSON.stringify(finish.body));
  assert.equal(finish.body.status, "done");
  assert.equal([...t.table("unread_reports").values()].filter((r) => r.duty_id === work).length, MAX_MEMBERS + 1, "unread for the owner and every member");
  assert.equal(t.table("note_cleanups").size + t.table(DUTY_DELETIONS).size, 50, "each note is waiting for judgment or has accepted cleanup");
  const started = ids.slice(0, 10).filter((id) => threadOf(t, id).length < 4001).length;
  assert.ok(started > 0, "the request removed what it could afford");

  const runs = [];
  for (let n = 1; t.table("note_cleanups").size || t.table(DUTY_DELETIONS).size; n++) {
    assert.ok(n <= 20, `not done within 20 runs: ${runs.join(", ")}`);
    const { body, calls } = await run(p, "cron");
    assert.equal(body.ok, true);
    runs.push(calls);
    for (const id of ids) {
      // A note still there has every link to its work: each run judges it afresh.
      if (t.table("duties").has(id)) assert.ok(id === ids[0] || [...t.table("note_sources").values()].some((r) => r.note_id === id), `${id} kept its link`);
      else if (threadOf(t, id).length) assert.ok(t.table(DUTY_DELETIONS).has(id), `${id} still has a cleanup record`);
    }
  }
  assert.deepEqual(ids.filter((id) => t.table("duties").has(id)), [], "every note went");
  assert.deepEqual(ids.flatMap((id) => threadOf(t, id)), [], "with all of its thread");
  assert.equal(t.table("note_sources").size, 0, "and its links");
  const named = threadOf(t, work).flatMap((e) => (e.metadata && e.metadata.removed_note_ids) || []);
  assert.deepEqual(named.sort(), [...ids].sort(), "each named once, on the done work");
  return { finish: finish.calls, started, runs };
})();

// A report finished on a full board where everyone asked to be told and each has every device a person
// can have: 26 people with ten devices each is more pushes than a run has. Everyone is told in their open
// tabs (one call each), and the pushes go to as many devices as the run affords; the report is unread for
// all of them either way. Run once with every push delivered, and once with every device gone, when each
// push also costs the delete of its subscription.
const reportTold = await (async () => {
  const DEVICES = 10;
  const keys = await makeVapidKeys();
  const realFetch = globalThis.fetch;
  const outcomes = [];
  try {
    for (const answer of [201, 410]) {
      const t = testStore();
      const p = platform(t);
      const people = ["owner", ...Array.from({ length: MAX_MEMBERS }, (_, n) => `member-${n}`)];
      await t.store.putOne("projects", "loud", { owner_uid: "owner", name: "Loud", created_at: 1 });
      await t.store.putOne("tokens", sha256Hex("db_loud"), { project_id: "loud", owner_uid: "owner", name: "Loud", default_agent_id: "reporter" });
      await t.store.putOne("settings", "webpush", keys);
      for (const uid of people) {
        if (uid !== "owner") await t.store.putOne("memberships", `loud:${uid}`, { project_id: "loud", uid, owner_uid: "owner" });
        await t.store.putOne("notify_settings", uid, { reports: true, updated_at: 1 });
        for (let n = 0; n < DEVICES; n++) {
          await t.store.putOne("push_subscriptions", `${uid}-device-${n}`, {
            uid, endpoint: `https://fcm.googleapis.com/fcm/send/${uid}-device-${n}`, p256dh: keys.public_key, auth: Buffer.alloc(16, 1).toString("base64url"),
          });
        }
      }
      const told = [];
      const publish = p.env.channel.publish;
      p.env.channel.publish = async (target, channel, payload) => {
        if (payload.t === "report") told.push(channel.replace(/^user\./, ""));
        return publish(target, channel, payload);
      };
      const pushed = [];
      globalThis.fetch = async (url) => {
        pushed.push(new URL(url).pathname.split("/").at(-1));
        return new Response(null, { status: answer });
      };
      const c = { caller: { kind: "agent", projectId: "loud", defaultAgentId: "reporter" }, defaultAgentId: "reporter", store: t.store, cfg: {}, env: {}, publish: async () => {} };
      const { duty_id } = await enqueueDuty(c, { project_id: "loud", title: "Levels", brief: "Read the gauges.", report: true });
      await claimDuty(c, { duty_id });

      const finish = await run(p, "/duty/complete", { token: "db_loud", body: { duty_id, outcome_summary: "Steady." } });
      assert.equal(finish.status, 200, JSON.stringify(finish.body));
      assert.equal(t.table("duties").get(duty_id).status, "done");
      assert.equal([...t.table("unread_reports").values()].filter((r) => r.duty_id === duty_id).length, people.length, "unread for everyone, told or not");
      assert.deepEqual([...told].sort(), [...people].sort(), "everyone who asked is told in their tabs, once");
      const devices = new Set(people.flatMap((uid) => Array.from({ length: DEVICES }, (_, n) => `${uid}-device-${n}`)));
      assert.ok(pushed.length > 0 && pushed.length < devices.size, `${pushed.length} pushes: some, and not all`);
      assert.ok(new Set(pushed).size === pushed.length && pushed.every((d) => devices.has(d)), "each device pushed once at most, and only the devices of people told");
      assert.equal(t.table("push_subscriptions").size, answer === 410 ? devices.size - pushed.length : devices.size);
      // A push is a request out of the run, counted against it with the calls to its services.
      assert.ok(finish.calls + pushed.length <= RUN_CALLS - RUN_RESERVE, `${finish.calls} calls and ${pushed.length} pushes leave the reserve alone`);
      outcomes.push({ answer, told: told.length, calls: finish.calls, pushes: pushed.length });
    }
  } finally {
    globalThis.fetch = realFetch;
  }
  return outcomes;
})();

// A person deleting a duty with 50,000 entries in its thread: one request deletes what it can afford and
// says so; the first request removes the duty from the board, and retries finish the cleanup.
const deleted = await (async () => {
  const t = testStore();
  const p = platform(t);
  await t.store.putOne("projects", "tidy", { owner_uid: "owner", name: "Tidy" });
  await t.store.putOne("duties", "chatty", { project_id: "tidy", owner_uid: "owner", kind: "work", status: "done", title: "Chatty", brief: "Long", created_at: 1 });
  await seedThread(t, "tidy", "chatty", 50000);
  const answers = [];
  for (let n = 1; t.table("duties").has("chatty") || t.table(DUTY_DELETIONS).has("chatty"); n++) {
    assert.ok(n <= 5, `not deleted within 5 requests: ${JSON.stringify(answers)}`);
    const { status, body, calls } = await run(p, "/duty/delete", { token: "person", body: { duty_id: "chatty" } });
    answers.push({ status, calls, left: threadOf(t, "chatty").length });
    assert.ok(!t.table("duties").has("chatty"), "an accepted deletion cannot be reopened");
    if (t.table(DUTY_DELETIONS).has("chatty")) {
      assert.equal(status, 409, JSON.stringify(body));
      assert.match(JSON.stringify(body), /delete the duty again/);
    } else {
      assert.equal(status, 200, JSON.stringify(body));
    }
  }
  assert.ok(answers.length > 1, "more than one request was needed");
  assert.deepEqual(threadOf(t, "chatty"), []);
  return answers;
})();

// REMOVAL_CALLS is the most one removal costs: an expired duty with five pages of thread (the last one
// short, so this removal goes all the way), the most files a duty can have, 49 links to notes, usage, a
// search entry, a webhook and, as a report nobody read, a row for each of 26 people, removed by the clock. Measured against the same run with nothing to remove.
const bound = await (async () => {
  const t = testStore();
  const p = platform(t);
  await t.store.putOne("projects", "tidy", { owner_uid: "owner", name: "Tidy" });
  const idle = (await run(p, "cron")).calls;
  // Finished a day ago: too recently for the clock to forget its unread rows by their age.
  const RECENT = Date.now() - 24 * 3600e3;
  await t.store.putOne("tokens", "hooked", { project_id: "tidy", owner_uid: "owner", name: "Hooked" });
  await t.store.putOne("webhooks", "hooked", { url: "https://hooks.example/dutyboard" });
  await t.store.putOne("duties", "full", { project_id: "tidy", owner_uid: "owner", kind: "work", status: "done", report: true, report_id: "finish", title: "Full", brief: "All of it", filed_by_token: "hooked", expires_at: 1, finished_at: RECENT, created_at: 1 });
  for (let n = 0; n <= MAX_MEMBERS; n++) await t.store.putOne("unread_reports", `person-${n}:finish`, { uid: `person-${n}`, project_id: "tidy", board_at: 1, duty_id: "full", report_id: "finish", finished_at: RECENT });
  await seedThread(t, "tidy", "full", 999);
  for (let n = 0; n < 20; n++) await t.store.putOne("attachments", `file-${n}`, { duty_id: "full", project_id: "tidy", blob_id: `blob-${n}` });
  for (let n = 0; n < 49; n++) await t.store.putOne("note_sources", `note-${n}:full`, { note_id: `note-${n}`, duty_id: "full", project_id: "tidy", created_at: n });
  await t.store.putOne("duty_usage", "full", { project_id: "tidy", seconds: 1 });
  const { body, calls } = await run(p, "cron");
  assert.equal(body.expired, 1);
  assert.ok(!t.table("duties").has("full") && !t.table("attachments").size && !t.table("note_sources").size && !t.table("threads").size);
  assert.equal(t.table("unread_reports").size, 0, "unread for nobody once it is gone");
  assert.ok(calls - idle <= REMOVAL_CALLS, `one removal made ${calls - idle} calls, more than REMOVAL_CALLS (${REMOVAL_CALLS})`);
  return calls - idle;
})();

// Unread rows of reports nobody opened in 90 days, more than one run of the clock forgets: each run takes
// a bounded page beside its other work, and the runs after it take the rest.
const staleUnread = await (async () => {
  const t = testStore();
  const p = platform(t);
  await t.store.putOne("projects", "tidy", { owner_uid: "owner", name: "Tidy" });
  const idle = (await run(p, "cron")).calls;
  for (let n = 0; n < 250; n++) await t.store.putOne("unread_reports", `owner:old-${n}`, { uid: "owner", project_id: "tidy", board_at: 1, duty_id: `duty-${n}`, report_id: `old-${n}`, finished_at: OLD });
  await t.store.putOne("unread_reports", "owner:recent", { uid: "owner", project_id: "tidy", board_at: 1, duty_id: "duty", report_id: "recent", finished_at: Date.now() });
  const left = [];
  for (let n = 1; t.table("unread_reports").size > 1; n++) {
    assert.ok(n <= 2, `stale unread rows not forgotten within 2 runs: ${left.join(", ")}`);
    const { body, calls } = await run(p, "cron");
    assert.equal(body.ok, true);
    assert.equal(calls - idle, 1, "forgetting unread rows costs the clock one delete more than looking for them");
    left.push(t.table("unread_reports").size - 1);
  }
  assert.deepEqual(left, [50, 0]);
  assert.ok(t.table("unread_reports").has("owner:recent"));
  return left.length;
})();

// Unread rows are nobody's business but their reader's, their duty's and the clock's. A board deleted
// with 2,000 reports nobody opened, and a member removed who has every machine a board can have, cost
// exactly what they cost with no unread rows at all, and leave every row where it was.
const untouched = await (async () => {
  const at = Date.now() - 3600e3;
  async function boardDeleted(unread) {
    const t = testStore();
    const p = platform(t);
    await t.store.putOne("projects", "busy", { owner_uid: "owner", name: "Busy", created_at: 1 });
    for (let n = 0; n < 2000; n++) {
      await t.store.putOne("duties", `report-${n}`, { project_id: "busy", owner_uid: "owner", kind: "work", status: "done", report: true, report_id: `finish-${n}`, title: "Report", brief: "Read", finished_at: at, created_at: n });
      for (let person = 0; unread && person <= MAX_MEMBERS; person++) {
        const key = `person-${person}:finish-${n}`;
        t.table("unread_reports").set(key, { key, uid: `person-${person}`, project_id: "busy", board_at: 1, duty_id: `report-${n}`, report_id: `finish-${n}`, finished_at: at });
      }
    }
    const request = await run(p, "/projects/delete", { token: "person", body: { project_id: "busy", confirm: "busy" } });
    assert.equal(request.status, 200, JSON.stringify(request.body));
    assert.equal(request.body.removed.duties, 2000);
    assert.ok(!t.table("projects").has("busy") && !t.table("duties").size, "the board and its duties are gone");
    assert.equal(t.table("unread_reports").size, unread ? 2000 * (MAX_MEMBERS + 1) : 0);
    assert.equal(p.count.unread, 0, "no call names unread_reports");
    return request.calls;
  }
  async function memberRemoved(unread) {
    const t = testStore();
    const p = platform(t);
    await t.store.putOne("projects", "busy", { owner_uid: "owner", name: "Busy", created_at: 1 });
    await t.store.putOne("memberships", "busy:ann", { project_id: "busy", uid: "ann", owner_uid: "owner", created_at: 1 });
    for (let n = 0; n < 20; n++) await t.store.putOne("machine_links", `machine-${n}:busy`, { project_id: "busy", owner_uid: "ann", machine_id: `machine-${n}` });
    for (let n = 0; unread && n < 50000; n++) {
      t.table("unread_reports").set(`ann:finish-${n}`, { key: `ann:finish-${n}`, uid: "ann", project_id: "busy", board_at: 1, duty_id: `report-${n}`, report_id: `finish-${n}`, finished_at: at });
    }
    const request = await run(p, "/board/members/remove", { token: "person", body: { project_id: "busy", uid: "ann" } });
    assert.equal(request.status, 200, JSON.stringify(request.body));
    assert.deepEqual(request.body, { ok: true, removed: true, uid: "ann" });
    assert.ok(!t.table("memberships").size && !t.table("machine_links").size, "the membership and every link are gone");
    assert.equal(t.table("unread_reports").size, unread ? 50000 : 0);
    assert.equal(p.count.unread, 0, "no call names unread_reports");
    return request.calls;
  }
  const board = [await boardDeleted(false), await boardDeleted(true)];
  const member = [await memberRemoved(false), await memberRemoved(true)];
  assert.equal(board[0], board[1], `deleting a board cost ${board[0]} calls with no unread rows and ${board[1]} with 52,000`);
  assert.equal(member[0], member[1], `removing a member cost ${member[0]} calls with no unread rows and ${member[1]} with 50,000`);
  return { board: board[0], member: member[0] };
})();

// A body that is not a JSON object is refused at the door, before a handler reads a field of it.
{
  const p = platform(testStore());
  for (const body of [null, [], 7, "all"]) {
    const refusal = await run(p, "/reports/read", { token: "person", body });
    assert.equal(refusal.status, 400, JSON.stringify(refusal.body));
    assert.match(refusal.body.error.message, /JSON object/);
  }
}

// The meter on each hosted shape: every call counted, made on the binding itself, and secrets, absent
// bindings and the checks for an optional method read as they do on `env`.
for (const [shape, host] of Object.entries(HOSTED)) {
  const p = platform(testStore());
  const metered = meterRun(host(p.env));
  assert.equal(metered.env.DUTYBOARD_TASKS, "hooks", `${shape}: a secret reads through`);
  assert.equal(metered.env.missing, undefined, `${shape}: a service without a grant is absent`);
  assert.equal(metered.env.datastore, metered.env.datastore, `${shape}: a binding is the same object each time it is read`);
  assert.equal(typeof metered.env.channel.presence, "function", `${shape}: a method reads as a function`);
  await metered.env.channel.publish({ instance: "live" }, "board:x", {});
  await metered.env.search.search({ instance: "find" }, "duties", {});
  assert.equal(metered.budget.used(), 2, `${shape}: each call is counted`);
  assert.equal(p.count.calls, 2, `${shape}: and reaches the service once`);
}

// The function on each hosted shape: an agent files, claims and finishes a duty with its token, a person
// lists the board, and the clock removes an expired duty with files, counting every call it makes.
const hosted = [];
for (const [shape, host] of Object.entries(HOSTED)) {
  const t = testStore();
  const p = platform(t);
  p.env = host(p.env);
  await t.store.putOne("projects", "host", { owner_uid: "owner", name: "Host" });
  await t.store.putOne("tokens", sha256Hex("db_host"), { project_id: "host", owner_uid: "owner", name: "Host", default_agent_id: "worker" });
  const ok = async (path, token, body) => {
    const res = await run(p, path, { token, body });
    assert.equal(res.status, 200, `${shape}: ${path} answered ${res.status} ${JSON.stringify(res.body)}`);
    return res.body;
  };
  const { duty_id } = await ok("/duty/enqueue", "db_host", { title: "On the host", brief: "Work" });
  await ok("/duty/claim", "db_host", { duty_id });
  assert.equal((await ok("/duty/complete", "db_host", { duty_id, outcome_summary: "Done." })).status, "done");
  assert.equal((await ok("/duty/list", "person", { project_id: "host" })).duties.length, 1);

  await t.store.putOne("duties", "expired", { project_id: "host", owner_uid: "owner", kind: "work", status: "done", title: "Old", brief: "Done", expires_at: 1, created_at: 1 });
  await t.store.putOne("attachments", "file", { duty_id: "expired", project_id: "host", blob_id: "blob" });
  const clock = await run(p, "cron");
  assert.equal(clock.status, 200, `${shape}: the clock answered ${JSON.stringify(clock.body)}`);
  assert.equal(clock.body.expired, 1, `${shape}: the clock removed the expired duty`);
  assert.equal(clock.body.calls, clock.calls, `${shape}: the clock's own count sees every call to every service`);
  assert.ok(p.count.by.blob, `${shape}: including the files' service`);
  hosted.push(shape);
}

console.log(
  `Run budget passed: every run within ${RUN_CALLS} calls, metered on env as the emulator and as hosts (${hosted.join(", ")}) hand it over. ` +
    `A busy minute in ${busy.length} runs (${busy.map((r) => r.calls).join(", ")}); ` +
    `with long threads to delete, ${long.length} runs (${long.map((r) => r.calls).join(", ")}). ` +
    `31 due schedules and one conflicting edit: ${scheduleRuns.join(", ")} calls across two ticks. ` +
    `Needs you reached all 26 people with zero push devices in ${fanoutCalls} calls. ` +
    `A finish from fifty notes, ten with long threads: ${fifty.finish} calls, ${fifty.started} notes started, the rest in ${fifty.runs.length} clock runs (${fifty.runs.join(", ")}). ` +
    `A report finished with 26 people asking to be told on 10 devices each: ${reportTold.map((r) => `${r.told} told in ${r.calls} calls and ${r.pushes} pushes${r.answer === 410 ? " to devices that are gone" : ""}`).join("; ")}. ` +
    `A person deleting a 50,000-entry thread: ${deleted.map((a) => `${a.status} in ${a.calls} calls`).join(", ")}. ` +
    `One removal at its most: ${bound} calls, against REMOVAL_CALLS ${REMOVAL_CALLS}. ` +
    `250 stale unread rows forgotten in ${staleUnread} clock runs. ` +
    `A board of 2,000 reports deleted in ${untouched.board} calls and a member with 20 machines removed in ${untouched.member}, each the same with 50,000 unread rows as with none. ` +
    `One wake of a stalled deploy at its most: ${wakeBound} calls, against WAKE_CALLS ${WAKE_CALLS}.`,
);

// Expired ordinary duties pass a retained delivery child over more than one
// full cron run. Closure starts the child's normal retention deadline.
{
  const t = testStore();
  const p = platform(t);
  const machine = {
    kind: "agent", projectId: "group", machineId: "machine", agentPrefix: "machine", machineRow: { name: "Machine" },
  };
  const c = (caller) => ({ caller, store: t.store, cfg: {}, env: {}, publish: async () => {} });
  const file = (caller, fields) => enqueueDuty(c(caller), { project_id: "group", title: "Group", brief: "Work.", ...fields });
  const request = (duty_id, agent_id) => ({ duty_id, agent_id, delivery_protocol: 1 });
  await t.store.putOne("projects", "group", { owner_uid: "owner", profile: { repo_url: "https://example.org/repo" } });
  await t.store.putOne("machine_readiness", "machine", { items: [{ key: "parent_child_delivery_v1", state: "ok" }] });
  const { duty_id: root } = await file(owner, {});
  const parent = request(root, "machine/1");
  await claimDuty(c(machine), parent);
  await deliveryOperation(c(machine), {
    ...parent, generation: 0, operation_id: "prep", unpublished: true, repos: [{ name: "_main", head: "1".repeat(40) }],
  }, "prepare");

  const { duty_id: child } = await file(machine, { ...parent, delivery_parent_id: root, expire_after_days: 1 });
  await waitDeliveryChildren(c(machine), { ...parent, message: "Waiting." });
  await claimDuty(c(machine), request(child, "machine/2"));
  const receipt = { ...request(child, "machine/2"), generation: 0, operation_id: "change" };
  await deliveryOperation(c(machine), receipt, "begin");
  await deliveryOperation(c(machine), { ...receipt, no_changes: true, repos: [] }, "ack");
  await completeDuty(c(machine), { ...receipt, outcome_summary: "Verified." });
  const epoch = Date.now();
  for (let i = 0; i < 60; i++) {
    await t.store.putOne("duties", `expired-${i}`, {
      project_id: "group", owner_uid: "owner", status: "done", kind: "work", expires_at: epoch - 60 + i,
    });
  }
  const clock = Date.now;
  try {
    Date.now = () => epoch + 2 * 86400_000;
    for (let i = 0; t.table("duties").size > 2; i++) {
      assert.ok(i < 12, "the expired queue did not drain");
      const count = t.table("duties").size;
      const tick = await run(p, "cron");
      assert.equal(tick.body.ok, true);
      assert.ok(t.table("duties").size < count, "each run removed expired work");
      if (i === 0) assert.ok(t.table("duties").size > 2, "there is more than one run's work");
      assert.equal(t.table("duties").get(child)?.delivery_retained, true);
      assert.equal(t.table("duties").get(child)?.expires_at, null);
    }
    await cancelDuty(c(owner), { duty_id: root, reason: "Keep the private work for recovery." });
    assert.equal(t.table("duties").get(child).expires_at, Date.now() + 86400_000);
    Date.now = () => epoch + 4 * 86400_000;
    assert.equal((await run(p, "cron")).body.ok, true);
    assert.equal(t.table("duties").has(child), false);
    assert.equal(t.table("duties").get(root).delivery_group.phase, "cancelled");
  } finally {
    Date.now = clock;
  }
  console.log("Delivery retention passed at the 500-call cron boundary with an expiry backlog and eventual cleanup.");
}

// The complete machine request shares one budget and presence cache across all linked boards.
async function busyMachinePoll(boards, parked, affinityCount, legacyTail = false) {
  const t = testStore();
  const p = platform(t, { occupancy: 1 });
  const token = "dbm_busy_poll";
  await t.store.putOne("machines", sha256Hex(token), { machine_id: "mine", owner_uid: "owner", agent_prefix: "mine", cli_version: "2.39.0" });
  for (let n = 0; n < boards; n++) {
    const project_id = `board-${n}`;
    await t.store.putOne("projects", project_id, { owner_uid: "owner" });
    await t.store.putOne("machine_links", project_id + ":mine", { project_id, machine_id: "mine", owner_uid: "owner" });
    for (let i = 0; i < parked; i++) {
      await t.store.putOne("duties", `${n}-park-${i}`, {
        project_id, status: "blocked", prio_rank: 1, created_at: i,
        ...(legacyTail && i === parked - 1 ? {} : affinityCount ? { affinity: { machine_id: `foreign-${i % affinityCount}` } } : { blocked_by: `block-${n}-${i}` }),
      });
    }
  }
  const result = await run(p, "/machine/poll", { token });
  assert.equal(result.status, 200);
  assert.equal(result.body.boards.length, boards);
  if (legacyTail) {
    const remaining = () => [...t.table("duties").values()].filter(d => !d.affinity && d.status === "blocked").length;
    assert.ok(remaining() < boards && remaining() > 0, "one poll makes partial progress");
    for (let n = 0; remaining() && n < boards; n++) {
      const before = remaining();
      const next = await run(p, "/machine/poll", { token });
      assert.equal(next.status, 200);
      assert.ok(next.calls <= RUN_CALLS - RUN_RESERVE);
      assert.ok(remaining() < before, "an earlier board's queued retry leaves room for the next board");
    }
    assert.equal(remaining(), 0);
  } else {
    assert.ok(result.body.boards.every(board => !board.runnable.length));
  }
  assert.ok(result.calls <= RUN_CALLS - RUN_RESERVE, `poll used ${result.calls}`);
  // Five 100-row blocked pages per board, one batched blocker lookup per page,
  // plus the ordinary board snapshot and queue reads.
  if (!affinityCount) assert.ok(result.calls <= 20 * boards, "bounded blocker pages for every board");
  if (!legacyTail && affinityCount && affinityCount <= 20) assert.equal(p.count.by.channel, affinityCount);
  console.log(`Machine poll: ${boards} boards × ${parked} parks, ${affinityCount} foreign machines, ${result.calls} calls.`);
}
await busyMachinePoll(12, 450, 0);
await busyMachinePoll(4, 498, 20);
await busyMachinePoll(4, 498, 498);
await busyMachinePoll(25, 498, 20, true);
