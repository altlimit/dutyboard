#!/usr/bin/env node
// Unread reports (functions/src/reports.js): who a finished report is unread for, every way its rows
// are cleared, and `/reports/read`.
import assert from "node:assert/strict";
import { claimDuty, completeDuty, deleteDuty, enqueueDuty, failDuty, reopenDuty, sweepExpiredDuties, updateDuty } from "../functions/src/duties.js";
import { removeMember } from "../functions/src/members.js";
import { deleteProject } from "../functions/src/projects.js";
import { UNREAD_KEPT_MS, clearUnread, dropUnreadOf, fileUnread, readReports, sweepStaleUnread } from "../functions/src/reports.js";
import { RUN_RESERVE } from "../functions/src/budget.js";
import { interleaveStoreCall, testStore } from "./test-store.mjs";

const { store, table } = testStore();
// What the function logs when a write it may ignore fails, which this makes happen on purpose.
const say = console.log;
console.log = () => {};
// A new caller each time: a person's memberships are remembered on the caller for one request.
const person = (uid) => ({ kind: "human", uid, name: uid });
const worker = { kind: "agent", projectId: "board", ownerUid: "owner" };
/** A run with `left` calls to spare, or one that is not metered. */
function ctx(caller = person("owner"), left) {
  return {
    caller, store, defaultAgentId: "worker", cfg: { authInstance: "auth" },
    env: { auth: { getUser: async () => null, setClaims: async () => {} } },
    publish: async () => {},
    ...(left === undefined ? {} : { budget: { left: () => left } }),
  };
}

for (const board of ["board", "other"]) {
  await store.putOne("projects", board, { owner_uid: "owner", name: board });
  for (const uid of ["ann", "bob"]) await store.putOne("memberships", `${board}:${uid}`, { project_id: board, uid, owner_uid: "owner" });
}

const rows = () => [...table("unread_reports").values()];
/** Who a duty is unread for. */
const unreadFor = (id) => rows().filter((r) => r.duty_id === id).map((r) => r.uid).sort();
const duty = (id) => table("duties").get(id);
const file = async (fields = {}, caller) => (await enqueueDuty(ctx(caller), { project_id: "board", title: "Water levels", brief: "Summarize the readings.", ...fields })).duty_id;
const claim = (id) => claimDuty(ctx(worker), { duty_id: id });
const finish = (id, fields = {}) => completeDuty(ctx(worker), { duty_id: id, outcome_summary: "Levels remained steady.", ...fields });
const update = (id, fields, uid = "owner") => updateDuty(ctx(person(uid)), { duty_id: id, ...fields });
const reopen = (id) => reopenDuty(ctx(), { duty_id: id, note: "Check the north gauge too." });
const read = (uid, body) => readReports(ctx(person(uid)), body);
/** A report an agent claimed and finished. */
async function finished(fields = {}) {
  const id = await file({ report: true, ...fields });
  await claim(id);
  await finish(id);
  return id;
}
/** Unread rows written directly, as an earlier finish left them. */
const seed = (uid, board, ids, finishedAt = Date.now()) =>
  store.put("unread_reports", ids.map((id) => ({ key: `${uid}:${id}`, data: { uid, project_id: board, duty_id: id, finished_at: finishedAt, created_at: finishedAt } })));
const everyone = ["ann", "bob", "owner"];

// --- who it is unread for ---------------------------------------------------------------------

// Finished by an agent: the owner and both members, each with a row of ids and nothing else.
const first = await finished();
assert.deepEqual(unreadFor(first), everyone);
assert.deepEqual(table("unread_reports").get(`ann:${first}`), {
  key: `ann:${first}`, uid: "ann", project_id: "board", duty_id: first,
  finished_at: duty(first).finished_at, created_at: duty(first).finished_at,
});

// The flag added as the agent completes it counts the same.
const added = await file();
await claim(added);
await finish(added, { report: true });
assert.deepEqual(unreadFor(added), everyone);

// Marked done by hand, whether moved there or completed: everyone but the person who did it.
const byHand = await file({ report: true });
await update(byHand, { status: "done" }, "ann");
assert.deepEqual(unreadFor(byHand), ["bob", "owner"]);
const completedByOwner = await file({ report: true });
await completeDuty(ctx(person("owner")), { duty_id: completedByOwner, outcome_summary: "Read the gauges myself." });
assert.deepEqual(unreadFor(completedByOwner), ["ann", "bob"]);
// The flag and the move in one edit.
const bothAtOnce = await file();
await update(bothAtOnce, { status: "done", report: true });
assert.deepEqual(unreadFor(bothAtOnce), ["ann", "bob"]);

// Work that is not a report, and a report that failed, are unread for nobody.
const plain = await file();
await claim(plain);
await finish(plain);
const failed = await file({ report: true });
await claim(failed);
await failDuty(ctx(worker), { duty_id: failed, reason: "No readings were available." });
const failedByHand = await file({ report: true });
await update(failedByHand, { status: "failed" });
const plainByHand = await file();
await update(plainByHand, { status: "done" });
for (const id of [plain, failed, failedByHand, plainByHand]) assert.deepEqual(unreadFor(id), []);
// Nor is one already done whose flag is turned on afterwards.
await update(plain, { report: true });
assert.equal(duty(plain).report, true);
assert.deepEqual(unreadFor(plain), []);

// --- what clears it ---------------------------------------------------------------------------

// An edit that leaves a done report a done report keeps it unread.
await update(first, { title: "Water levels, weekly" });
assert.deepEqual(unreadFor(first), everyone);

// Reopened, it is unread for nobody; finished again, for everyone, as of the new finish.
const firstFinish = duty(first).finished_at;
await reopen(first);
assert.deepEqual(unreadFor(first), []);
assert.deepEqual(unreadFor(added), everyone, "only the reopened report's rows went");
await claim(first);
await new Promise((r) => setTimeout(r, 2));
await finish(first);
assert.deepEqual(unreadFor(first), everyone);
assert.ok(table("unread_reports").get(`bob:${first}`).finished_at > firstFinish);

// The flag turned off on a done report, and a done report moved out of done by hand.
await update(added, { report: false });
assert.deepEqual(unreadFor(added), []);
await update(byHand, { status: "queued" });
assert.deepEqual(unreadFor(byHand), []);
assert.deepEqual(unreadFor(first), everyone);

// Deleted by its owner, and removed by the clock when its time on the board is up.
const doomed = await finished();
await deleteDuty(ctx(), { duty_id: doomed });
assert.equal(duty(doomed), undefined);
assert.deepEqual(unreadFor(doomed), []);
const brief = await finished({ expire_after_days: 1 });
assert.deepEqual(unreadFor(brief), everyone);
assert.equal(await sweepExpiredDuties(ctx(), duty(brief).expires_at + 1), 1);
assert.equal(duty(brief), undefined);
assert.deepEqual(unreadFor(brief), []);
assert.deepEqual(unreadFor(first), everyone, "a removal takes only its own rows");

// --- a late clear, and writes that fail -------------------------------------------------------

// A reopen whose clear runs late, after the report was finished again, leaves the newer finish unread.
const raced = await finished();
await new Promise((r) => setTimeout(r, 2));
const late = await interleaveStoreCall(store, "query",
  (collection) => collection === "unread_reports",
  () => reopen(raced),
  async () => {
    await claim(raced);
    await finish(raced);
  });
assert.equal(late.value.status, "queued");
assert.equal(duty(raced).status, "done");
assert.deepEqual(unreadFor(raced), everyone);
assert.equal(table("unread_reports").get(`ann:${raced}`).finished_at, duty(raced).finished_at);
// And the next reopen, in its turn, clears them.
await reopen(raced);
assert.deepEqual(unreadFor(raced), []);

// Neither filing nor clearing can fail the write it follows.
async function failing(method, start) {
  const original = store[method];
  store[method] = async (collection, ...args) => {
    if (collection === "unread_reports") throw new Error("the datastore is away");
    return original(collection, ...args);
  };
  try {
    return await start();
  } finally {
    store[method] = original;
  }
}
const unfiled = await file({ report: true });
await claim(unfiled);
assert.equal((await failing("put", () => finish(unfiled))).status, "done");
assert.equal(duty(unfiled).status, "done");
assert.deepEqual(unreadFor(unfiled), []);
const unfiledByHand = await file({ report: true });
assert.equal((await failing("put", () => update(unfiledByHand, { status: "done" }))).status, "done");
assert.deepEqual(unreadFor(unfiledByHand), []);
assert.equal((await failing("query", () => reopen(first))).status, "queued");
assert.equal(duty(first).status, "queued");
assert.deepEqual(unreadFor(first), everyone, "left behind, inert: the duty is no longer done");
assert.equal((await failing("delete", () => update(first, { status: "failed" }))).status, "failed");
assert.deepEqual(await failing("put", () => fileUnread(ctx(), { key: "board", owner_uid: "owner" }, { key: "x" })), []);
assert.equal(await failing("query", () => clearUnread(ctx(), { key: first })), 0);
assert.equal(await failing("query", () => dropUnreadOf(ctx(), "board", "ann")), 0);
assert.equal(await clearUnread(ctx(), duty(first)), 3);

// A run with no calls to spare files nothing, and the finish stands.
const broke = await file({ report: true });
await claimDuty(ctx(worker, RUN_RESERVE + 1), { duty_id: broke });
assert.equal((await completeDuty(ctx(worker, RUN_RESERVE + 1), { duty_id: broke, outcome_summary: "Steady." })).status, "done");
assert.deepEqual(unreadFor(broke), []);
assert.deepEqual((await fileUnread(ctx(worker, RUN_RESERVE + 2), { key: "board", owner_uid: "owner" }, { key: broke })).sort(), everyone);
assert.deepEqual(unreadFor(broke), everyone);

// --- /reports/read ----------------------------------------------------------------------------

table("unread_reports").clear();
const a = await finished();
const b = await finished();
assert.deepEqual(unreadFor(a), everyone);

// By id: the caller's rows and nobody else's, however the id is written.
assert.deepEqual(await read("ann", { duty_ids: [a] }), { ok: true, removed: 1 });
assert.deepEqual(unreadFor(a), ["bob", "owner"]);
assert.deepEqual(unreadFor(b), everyone);
assert.deepEqual(await read("ann", { duty_ids: [a] }), { ok: true, removed: 0 }, "read twice is read once");
assert.deepEqual(await read("ann", { duty_ids: [`owner:${a}`, `bob:${b}`, b, ` ${b} `] }), { ok: true, removed: 1 });
assert.deepEqual(unreadFor(a), ["bob", "owner"]);
assert.deepEqual(unreadFor(b), ["bob", "owner"]);
// Someone who is on no board has only rows of their own to name.
await seed("stranger", "board", [a]);
assert.deepEqual(await read("stranger", { duty_ids: [a, b] }), { ok: true, removed: 1 });
assert.deepEqual(unreadFor(a), ["bob", "owner"]);
// As many as 50 at once.
const fifty = Array.from({ length: 50 }, (_, n) => `duty-${n}`);
await seed("bob", "other", fifty);
assert.deepEqual(await read("bob", { duty_ids: fifty }), { ok: true, removed: 50 });

// Only people, and only a body that says which.
const before = rows().length;
await assert.rejects(readReports(ctx(worker), { duty_ids: [a] }), { status: 403 });
await assert.rejects(readReports(ctx({ kind: "machine", machineId: "m" }), { all: true }), { status: 403 });
const which = { status: 400, message: "send duty_ids, or all: true" };
for (const body of [{}, { all: false }, { all: "true" }, { all: 1 }, { project_id: "board" }, { duty_ids: [a], all: true }, { duty_ids: null }]) {
  await assert.rejects(read("owner", body), which, JSON.stringify(body));
}
const list = { status: 400, message: "'duty_ids' must be a list of 1 to 50 duty ids" };
for (const ids of [[], [...fifty, a], a, { 0: a, length: 1 }]) await assert.rejects(read("owner", { duty_ids: ids }), list, JSON.stringify(ids));
await assert.rejects(read("owner", { duty_ids: [a, 7] }), { status: 400, message: "'duty_ids[1]' must be a string" });
await assert.rejects(read("owner", { duty_ids: [a, ""] }), { status: 400, message: "'duty_ids[1]' is required" });
await assert.rejects(read("owner", { duty_ids: [a, "x".repeat(65)] }), { status: 400, message: "'duty_ids[1]' must be at most 64 characters" });
assert.deepEqual(await read("owner", { duty_ids: ["x".repeat(64)] }), { ok: true, removed: 0 });
assert.equal(rows().length, before, "a refused request removed nothing");
assert.deepEqual(unreadFor(a), ["bob", "owner"]);

// All of one board: that board's rows, the caller's only. A board the caller cannot see is refused.
await seed("owner", "other", ["elsewhere-1", "elsewhere-2"]);
await seed("bob", "other", ["elsewhere-1"]);
await assert.rejects(read("stranger", { all: true, project_id: "board" }), { status: 403 });
await assert.rejects(read("owner", { all: true, project_id: "no-such-board" }), { status: 404 });
assert.equal(rows().length, before + 3);
assert.deepEqual(await read("owner", { all: true, project_id: "board" }), { ok: true, removed: 2, more: false });
assert.deepEqual([unreadFor(a), unreadFor(b)], [["bob"], ["bob"]]);
assert.deepEqual(unreadFor("elsewhere-1"), ["bob", "owner"]);
// All of them: every board's, and still only the caller's.
await seed("owner", "board", [a]);
assert.deepEqual(await read("owner", { all: true }), { ok: true, removed: 3, more: false });
assert.deepEqual(rows().map((r) => r.uid), ["bob", "bob", "bob"]);
assert.deepEqual(await read("owner", { all: true }), { ok: true, removed: 0, more: false });
// More than a page says so, and the next request goes on.
await seed("owner", "board", Array.from({ length: 201 }, (_, n) => `many-${n}`));
assert.deepEqual(await read("owner", { all: true, project_id: "board" }), { ok: true, removed: 200, more: true });
assert.deepEqual(await read("owner", { all: true }), { ok: true, removed: 1, more: false });
assert.deepEqual(rows().map((r) => r.uid), ["bob", "bob", "bob"]);

// --- a member leaving, a board deleted, and the clock -----------------------------------------

// A member removed from a board loses their rows on it: not the rows of others, nor theirs elsewhere.
table("unread_reports").clear();
await seed("ann", "board", Array.from({ length: 450 }, (_, n) => `report-${n}`));
await seed("ann", "other", ["elsewhere-1"]);
await seed("bob", "board", ["report-1"]);
// A run that cannot afford a page leaves them, and does not fail.
assert.equal(await dropUnreadOf(ctx(person("owner"), RUN_RESERVE + 1), "board", "ann"), 0);
assert.equal(rows().length, 452);
assert.deepEqual(await removeMember(ctx(), { project_id: "board", uid: "ann" }), { ok: true, removed: true, uid: "ann" });
assert.deepEqual(rows().map((r) => r.key).sort(), ["ann:elsewhere-1", "bob:report-1"]);
// And is no longer among the people a report is unread for.
const afterLeaving = await finished();
assert.deepEqual(unreadFor(afterLeaving), ["bob", "owner"]);

// A board deleted takes its rows with it, and no other board's.
await deleteProject(ctx(), { project_id: "board", confirm: "board" });
assert.deepEqual(rows().map((r) => r.key), ["ann:elsewhere-1"]);

// The clock forgets rows of reports finished more than 90 days ago, a bounded number each run.
table("unread_reports").clear();
const now = Date.now();
await seed("owner", "other", ["old-1", "old-2", "old-3"], now - UNREAD_KEPT_MS - 1);
await seed("owner", "other", ["at-the-line"], now - UNREAD_KEPT_MS);
await seed("owner", "other", ["recent"], now);
assert.equal(await sweepStaleUnread(ctx(person("owner"), RUN_RESERVE + 1), now), 0, "a run with no calls to spare waits");
assert.equal(rows().length, 5);
assert.equal(await sweepStaleUnread(ctx(), now, 2), 2);
assert.equal(await sweepStaleUnread(ctx(), now, 2), 1);
assert.equal(await sweepStaleUnread(ctx(), now, 2), 0);
assert.deepEqual(rows().map((r) => r.duty_id).sort(), ["at-the-line", "recent"]);

say("Unread reports passed: filed for everyone but the person who finished it, cleared by reopen, unflag, removal, leaving and board deletion, read only by their own person, and forgotten after 90 days.");
