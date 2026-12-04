#!/usr/bin/env node
// Report notifications (functions/src/notify.js): a person's own setting, `/notify/settings`, and who
// `notifyReport` tells when a report is done. The cases are piece 4's row of "Tests" in
// docs/design/report-duties.md.
//
// The real handlers run against the test store. What is sent is read where it leaves the function: the
// channel's `publish` for open tabs, and `fetch` for push.
import assert from "node:assert/strict";
import { claimDuty, completeDuty, enqueueDuty, failDuty, reopenDuty, updateDuty } from "../functions/src/duties.js";
import { notifyReport, notifySettings } from "../functions/src/notify.js";
import { RUN_RESERVE } from "../functions/src/budget.js";
import { makeVapidKeys } from "../functions/src/webpush.js";
import { testStore } from "./test-store.mjs";

// What the function logs when something it may ignore fails, which this makes happen on purpose.
const say = console.log;
const logged = [];
console.log = (...args) => logged.push(args.join(" "));

const { store, table } = testStore();
const person = (uid) => ({ kind: "human", uid, name: uid });
const worker = { kind: "agent", projectId: "board", ownerUid: "owner" };

/** Every event published to a person's channel, as `[uid, payload]`. */
const told = [];
let publishFails = false;
const channel = {
  publish: async (_, name, payload) => {
    if (publishFails) throw new Error("test publish failed");
    told.push([name.replace(/^user\./, ""), payload]);
  },
};
/** A run with `left` calls to spare, or one that is not metered. */
function ctx(caller = person("owner"), left) {
  return {
    caller, store, defaultAgentId: "worker", cfg: { channelInstance: "live" }, env: { channel },
    publish: async () => {},
    ...(left === undefined ? {} : { budget: { left: () => left, countFetches: () => {} } }),
  };
}
/** Who was told while `start` ran, in the order they were. */
async function toldBy(start) {
  told.length = 0;
  await start();
  return told.map(([uid]) => uid);
}
/** `start` with every call of `method` on `collection` failing. */
async function failing(method, collection, start) {
  const original = store[method];
  store[method] = (c, ...args) => (c === collection ? Promise.reject(new Error(`test ${method} of ${collection} failed`)) : original(c, ...args));
  try {
    return await start();
  } finally {
    store[method] = original;
  }
}
/** How many times `method` is called on `collection` while `start` runs. */
async function calls(method, collection, start) {
  const original = store[method];
  let n = 0;
  store[method] = (c, ...args) => {
    if (c === collection) n++;
    return original(c, ...args);
  };
  try {
    await start();
  } finally {
    store[method] = original;
  }
  return n;
}
const refused = (status, message) => (err) => err.status === status && message.test(err.message);

await store.putOne("projects", "board", { owner_uid: "owner", name: "Gauges", created_at: 1 });
for (const uid of ["ann", "bob", "cal"]) await store.putOne("memberships", `board:${uid}`, { project_id: "board", uid, owner_uid: "owner" });

// --- the setting ------------------------------------------------------------------------------

const settings = (uid, body = {}) => notifySettings(ctx(person(uid)), body);
const row = (uid) => table("notify_settings").get(uid);

// Off until a person turns it on, and asking writes nothing.
assert.deepEqual(await settings("ann"), { reports: false });
assert.deepEqual(await settings("ann", { reports: null }), { reports: false });
assert.equal(table("notify_settings").size, 0);

assert.deepEqual(await settings("ann", { reports: true }), { reports: true });
assert.deepEqual(Object.keys(row("ann")).sort(), ["key", "reports", "updated_at"]);
assert.equal(row("ann").reports, true);
assert.equal(typeof row("ann").updated_at, "number");
assert.deepEqual(await settings("ann"), { reports: true });

// Only true or false is a setting. A refusal leaves what was saved.
for (const reports of ["true", "false", 1, 0, {}, [], [true]]) {
  await assert.rejects(settings("ann", { reports }), refused(400, /'reports' must be true or false/), JSON.stringify(reports));
}
assert.equal(row("ann").reports, true);

// The caller's own row, whoever the body names.
assert.deepEqual(await settings("bob", { reports: false, uid: "ann", key: "ann" }), { reports: false });
assert.equal(row("ann").reports, true);
assert.equal(row("bob").reports, false);
assert.deepEqual(await settings("ann", { reports: false }), { reports: false });
assert.deepEqual(await settings("ann"), { reports: false });

// People only: a token or a machine has nobody to tell.
for (const caller of [worker, { kind: "agent", projectId: "board", scope: "submit" }, { kind: "machine", machineId: "m1", ownerUid: "owner" }]) {
  for (const body of [{}, { reports: true }]) {
    await assert.rejects(notifySettings(ctx(caller), body), refused(403, /signed-in people/), JSON.stringify(caller));
  }
}
assert.deepEqual([...table("notify_settings").keys()].sort(), ["ann", "bob"]);

// A row that says anything but `true` is off.
await store.putOne("notify_settings", "cal", { reports: "yes", updated_at: 1 });
assert.deepEqual(await settings("cal"), { reports: false });

// --- who is told ------------------------------------------------------------------------------

const project = { key: "board", owner_uid: "owner" };
const report = { key: "duty-1", title: "Water levels", outcome_summary: "Levels remained steady." };
await settings("ann", { reports: true });
await settings("bob", { reports: true });
// Ann and Bob asked. Cal's row is not `true`, and the owner has none.

// Only those it is unread for, and of those only who asked.
assert.deepEqual(await toldBy(() => notifyReport(ctx(worker), project, report, ["owner", "ann", "cal"])), ["ann"]);
const { ts, ...payload } = told[0][1];
assert.equal(typeof ts, "number");
assert.deepEqual(payload, {
  t: "report", title: "Report ready · Gauges", body: "Water levels: Levels remained steady.",
  project_id: "board", duty_id: "duty-1", url: "#/b/board/d/duty-1",
});
assert.deepEqual(await toldBy(() => notifyReport(ctx(worker), project, report, ["owner", "ann", "bob", "cal"])), ["ann", "bob"]);
assert.deepEqual(await toldBy(() => notifyReport(ctx(worker), project, report, ["owner", "cal"])), []);

// Nobody it is unread for: nothing is read at all.
for (const collection of ["notify_settings", "projects"]) {
  const method = collection === "projects" ? "get" : "getMany";
  assert.equal(await calls(method, collection, () => notifyReport(ctx(worker), project, report, [])), 0);
}
// Nobody who asked: the board's name is not read.
assert.equal(await calls("get", "projects", () => notifyReport(ctx(worker), project, report, ["owner", "cal"])), 0);
// A project that carries its name is not read again; a board that is gone is called by its id.
assert.equal(await calls("get", "projects", () => notifyReport(ctx(worker), { ...project, name: "Named" }, report, ["ann"])), 0);
assert.equal(told[0][1].title, "Report ready · Named");
await toldBy(() => notifyReport(ctx(worker), { key: "gone", owner_uid: "owner" }, { ...report, key: "a b" }, ["ann"]));
assert.equal(told[0][1].title, "Report ready · gone");
assert.equal(told[0][1].url, "#/b/gone/d/a%20b");

// The body is the title and the outcome's first line that says something, as plain text, within 240.
const bodyOf = async (outcome_summary, title = "Water levels") => {
  await toldBy(() => notifyReport(ctx(worker), project, { key: "duty-1", title, outcome_summary }, ["ann"]));
  return told[0][1].body;
};
assert.equal(await bodyOf("## Steady\n\nNo gauge moved."), "Water levels: Steady");
assert.equal(await bodyOf("\n\n---\n- **North** is [fine](https://example.test/north), `south` too\n- more"), "Water levels: North is fine, south too");
assert.equal(await bodyOf("> 1. _Quoted_ ~~first~~"), "Water levels: 1. Quoted first");
assert.equal(await bodyOf("3) Third reading\nrest"), "Water levels: Third reading");
assert.equal(await bodyOf("***\n\nÉlan 水位 steady"), "Water levels: Élan 水位 steady");
for (const empty of [undefined, null, "", "  \n\n", "---\n***"]) assert.equal(await bodyOf(empty), "Water levels", JSON.stringify(empty));
const long = await bodyOf("x".repeat(4000));
assert.equal(long.length, 240);
assert.ok(long.startsWith("Water levels: xxx") && long.endsWith("x…"));

// --- within what the run can afford -------------------------------------------------------------

// Each step is paid for as it is taken: a live send for each person who asked, then the devices they
// actually have. Nobody here has a device, so five people cost five calls, not ten devices' worth each.
const five = ["ann", "bob", "dee", "eve", "fay"];
for (const uid of ["dee", "eve", "fay"]) await settings(uid, { reports: true });
logged.length = 0;
assert.deepEqual(await toldBy(() => notifyReport(ctx(worker, RUN_RESERVE + 5), project, report, five)), five);
assert.deepEqual(logged, [], "everyone who asked was told: nothing to say");
// Three fit: the rest are skipped, and the skip is logged. They still have the report unread.
assert.deepEqual(await toldBy(() => notifyReport(ctx(worker, RUN_RESERVE + 3), project, report, five)), ["ann", "bob", "dee"]);
assert.equal(logged.length, 1);
assert.match(logged[0], /duty-1: 2 of 5 people not told/);
// A run that cannot afford to look reads no setting, and tells nobody.
told.length = 0;
assert.equal(await calls("getMany", "notify_settings", () => notifyReport(ctx(worker, RUN_RESERVE + 1), project, report, five)), 0);
assert.deepEqual(told, []);
// One that can afford the look and two sends tells two people.
assert.equal(await calls("getMany", "notify_settings", () => notifyReport(ctx(worker, RUN_RESERVE + 2), project, report, five)), 1);
assert.deepEqual(told.map(([uid]) => uid), ["ann", "bob"]);

// --- push ---------------------------------------------------------------------------------------

// Ann has two devices, Bob one, and Cal, who did not ask, one. Each device of a person told gets one
// push, about the duty.
const keys = await makeVapidKeys();
await store.putOne("settings", "webpush", keys);
for (const [uid, device] of [["ann", "ann-phone"], ["ann", "ann-laptop"], ["bob", "bob-phone"], ["cal", "cal-phone"]]) {
  await store.putOne("push_subscriptions", device, { uid, endpoint: `https://fcm.googleapis.com/fcm/send/${device}`, p256dh: keys.public_key, auth: Buffer.alloc(16, 1).toString("base64url") });
}
const pushes = [];
let pushFails = false;
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, request) => {
  if (pushFails) throw new Error("test push failed");
  pushes.push([new URL(url).pathname.split("/").at(-1), request.headers.topic ?? request.headers.Topic]);
  return new Response(null, { status: 201 });
};
try {
  await notifyReport(ctx(worker), project, report, ["owner", "ann", "bob", "cal"]);
  assert.deepEqual(pushes.map(([device]) => device).sort(), ["ann-laptop", "ann-phone", "bob-phone"]);
  assert.ok(pushes.every(([, topic]) => topic === "duty-1"), JSON.stringify(pushes));

  // --- it never throws --------------------------------------------------------------------------

  // Whatever fails, the report is already waiting in the unread list: the caller hears nothing.
  const everyone = ["owner", "ann", "bob", "cal"];
  logged.length = 0;
  assert.deepEqual(await toldBy(() => failing("getMany", "notify_settings", () => notifyReport(ctx(worker), project, report, everyone))), []);
  assert.match(logged.at(-1), /notifying of a report failed \(ignored\)/);
  assert.deepEqual(await toldBy(() => failing("get", "projects", () => notifyReport(ctx(worker), project, report, everyone))), []);
  assert.match(logged.at(-1), /notifying of a report failed \(ignored\)/);
  // A person whose devices cannot be read is still told in their tabs, and the others' devices are pushed to.
  pushes.length = 0;
  assert.deepEqual(await toldBy(() => failing("query", "push_subscriptions", () => notifyReport(ctx(worker), project, report, everyone))), ["ann", "bob"]);
  assert.deepEqual(pushes, []);
  // The channel down: push still goes. Push down: tabs are still told.
  publishFails = true;
  assert.deepEqual(await toldBy(() => notifyReport(ctx(worker), project, report, everyone)), []);
  assert.equal(pushes.length, 3);
  publishFails = false;
  pushFails = true;
  assert.deepEqual(await toldBy(() => notifyReport(ctx(worker), project, report, everyone)), ["ann", "bob"]);
  pushFails = false;
  // Nonsense where a duty or the uids should be is swallowed too.
  await notifyReport(ctx(worker), project, null, everyone);
  await notifyReport(ctx(worker), project, report, null);
  await notifyReport(ctx(worker), null, report, everyone);
} finally {
  globalThis.fetch = realFetch;
}
table("push_subscriptions").clear();

// --- where a report reaches done ----------------------------------------------------------------

// Through the handlers that finish a duty: the people `fileUnread` filed it for are the people asked.
const duty = (id) => table("duties").get(id);
const unreadFor = (id) => [...table("unread_reports").values()].filter((r) => r.duty_id === id).map((r) => r.uid).sort();
const file = async (fields = {}) => (await enqueueDuty(ctx(), { project_id: "board", title: "Water levels", brief: "Summarize the readings.", ...fields })).duty_id;
const claim = (id) => claimDuty(ctx(worker), { duty_id: id });
const finish = (id, fields = {}) => completeDuty(ctx(worker), { duty_id: id, outcome_summary: "## Steady\n\nNo gauge moved.", ...fields });
const update = (id, fields, uid = "owner") => updateDuty(ctx(person(uid)), { duty_id: id, ...fields });
for (const uid of ["dee", "eve", "fay"]) await settings(uid, { reports: false });
// Ann and Bob asked; the owner and Cal did not.

// Finished by an agent: unread for all four, told to the two who asked, with the outcome it finished with.
const first = await file({ report: true });
await claim(first);
assert.deepEqual((await toldBy(() => finish(first))).sort(), ["ann", "bob"]);
assert.deepEqual(unreadFor(first), ["ann", "bob", "cal", "owner"]);
assert.ok(told.every(([, p]) => p.t === "report" && p.duty_id === first && p.body === "Water levels: Steady" && p.url === `#/b/board/d/${first}`), JSON.stringify(told));

// An agent that finds its duty was a report says so as it finishes: the same.
const found = await file();
await claim(found);
assert.deepEqual((await toldBy(() => finish(found, { report: true }))).sort(), ["ann", "bob"]);

// Marked done by hand, by someone who asked: it is not unread for them, and they are not told.
const byHand = await file({ report: true, title: "By hand" });
assert.deepEqual(await toldBy(() => update(byHand, { status: "done" }, "ann")), ["bob"]);
assert.equal(told[0][1].body, "By hand", "no outcome: the title alone");
assert.deepEqual(unreadFor(byHand), ["bob", "cal", "owner"]);
// Made a report and done in one edit.
const both = await file();
assert.deepEqual(await toldBy(() => update(both, { status: "done", report: true }, "bob")), ["ann"]);

// Told once for a finish: an edit to a done report tells nobody, nor does turning the flag on for a
// duty already done, a reopen, a failure, or anything that is not a report.
assert.deepEqual(await toldBy(() => update(first, { title: "Water levels, north" })), []);
assert.deepEqual(await toldBy(() => update(first, { report: false })), []);
assert.deepEqual(await toldBy(() => update(first, { report: true })), []);
assert.deepEqual(await toldBy(() => reopenDuty(ctx(), { duty_id: found, note: "Check the north gauge too." })), []);
const failed = await file({ report: true });
await claim(failed);
assert.deepEqual(await toldBy(() => failDuty(ctx(worker), { duty_id: failed, reason: "No readings." })), []);
const plain = await file();
await claim(plain);
const plainByHand = await file();
assert.equal(await calls("getMany", "notify_settings", async () => {
  assert.deepEqual(await toldBy(() => finish(plain)), []);
  assert.deepEqual(await toldBy(() => update(plainByHand, { status: "done" })), []);
}), 0, "a duty that is not a report asks nobody's setting");

// Finished again, it is a new finish: told again.
await claim(found);
assert.deepEqual((await toldBy(() => finish(found))).sort(), ["ann", "bob"]);

// A finish whose rows were not filed is unread for nobody, so nobody is told of it.
const unfiled = await file({ report: true });
await claim(unfiled);
assert.deepEqual(await toldBy(() => failing("put", "unread_reports", () => finish(unfiled))), []);
assert.deepEqual([duty(unfiled).status, unreadFor(unfiled)], ["done", []]);

// Nothing about telling people can fail the finish: the duty, its holder and its outcome stand.
const holder = () => table("agents").get("board:worker")?.active_duty_id ?? null;
for (const [method, collection] of [["getMany", "notify_settings"], ["query", "push_subscriptions"]]) {
  const id = await file({ report: true });
  await claim(id);
  assert.equal(holder(), id);
  const done = await failing(method, collection, () => finish(id));
  assert.deepEqual([done.status, duty(id).status, duty(id).outcome_summary, holder()], ["done", "done", "## Steady\n\nNo gauge moved.", null], `${method} ${collection}`);
  assert.deepEqual(unreadFor(id), ["ann", "bob", "cal", "owner"]);
  const hand = await file({ report: true });
  assert.equal((await failing(method, collection, () => update(hand, { status: "done" }))).status, "done");
  assert.deepEqual([duty(hand).status, unreadFor(hand)], ["done", ["ann", "bob", "cal"]]);
}
publishFails = true;
const quiet = await file({ report: true });
await claim(quiet);
assert.equal((await finish(quiet)).status, "done");
publishFails = false;

console.log = say;
say("Report notifications passed: the setting is the caller's own, off until turned on and only ever true or false; a finished report is told to the people it is unread for who asked, once for each finish, within what the run can afford; and nothing about telling them can fail the finish.");
