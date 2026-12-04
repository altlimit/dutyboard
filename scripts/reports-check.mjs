#!/usr/bin/env node
// Unread reports (functions/src/reports.js): who a finished report is unread for, every way its rows
// are cleared, and `/reports/read`.
import assert from "node:assert/strict";
import { claimDuty, completeDuty, deleteDuty, enqueueDuty, failDuty, reopenDuty, sweepExpiredDuties, updateDuty } from "../functions/src/duties.js";
import { addMember, removeMember } from "../functions/src/members.js";
import { deleteProject } from "../functions/src/projects.js";
import { UNREAD_KEPT_MS, UNREAD_SWEEPS, clearUnreadOps, dropUnreadOf, fileUnreadOps, readReports, removeUnread, sweepBoardUnread, sweepDeletedBoardsUnread, sweepStaleUnread } from "../functions/src/reports.js";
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
    env: { auth: { getUser: async () => null, setClaims: async () => {}, listUsers: async () => ({ users: [{ uid: "ann", identifier: "ann@example.test" }] }) } },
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
await finish(first);
assert.deepEqual(unreadFor(first), everyone);
assert.ok(table("unread_reports").get(`bob:${first}`).finished_at >= firstFinish);
assert.equal(table("unread_reports").get(`bob:${first}`).finished_at, duty(first).finished_at);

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

// --- writes that overlap ----------------------------------------------------------------------
//
// A report's rows are written in the transaction that moves the duty, under the duty's revision. Each
// case pauses one writer after its last read, commits what competes with it, and lets it go on.

/** Pause the first call of `method` that `matches`, started by `start`, while `meanwhile` commits. */
const paused = (method, matches, start, meanwhile) => interleaveStoreCall(store, method, matches, start, meanwhile);
const touchesUnread = (ops) => ops.some((op) => op.collection === "unread_reports");
const refused = { status: 409 };

// A reopen about to clear, and the report sent back and finished again by others first: the stale
// reopen is refused whole, and the newer finish stays unread for everyone. In the same millisecond or not.
const raced = await finished();
const lateReopen = await paused("transaction", touchesUnread, () => reopen(raced), async () => {
  await reopen(raced);
  await claim(raced);
  await finish(raced);
  assert.deepEqual(unreadFor(raced), everyone);
});
assert.equal(lateReopen.error?.status, 409);
assert.equal(duty(raced).status, "done");
assert.deepEqual(unreadFor(raced), everyone);
assert.equal(table("unread_reports").get(`ann:${raced}`).finished_at, duty(raced).finished_at);
// And the next reopen, in its turn, clears them.
await reopen(raced);
assert.deepEqual(unreadFor(raced), []);

// An agent's finish about to file, and a person marking the report done first, which another then
// reads: the stale finish is refused, and neither overwrites the newer finish nor puts back a row
// that was acknowledged.
const outrun = await file({ report: true });
await claim(outrun);
const lateFinish = await paused("transaction", touchesUnread, () => finish(outrun), async () => {
  await update(outrun, { status: "done" }, "ann");
  await read("bob", { duty_ids: [outrun] });
  assert.deepEqual(unreadFor(outrun), ["owner"]);
});
assert.equal(lateFinish.error?.status, 409);
assert.deepEqual(unreadFor(outrun), ["owner"]);
assert.equal(table("unread_reports").get(`owner:${outrun}`).finished_at, duty(outrun).finished_at);
assert.ok(!duty(outrun).outcome_summary, "the stale finish wrote nothing");

// An edit turning the flag off, and the report reopened and finished again first: refused the same way.
const reflagged = await finished();
const lateUnflag = await paused("transaction", touchesUnread, () => update(reflagged, { report: false }), async () => {
  await reopen(reflagged);
  await claim(reflagged);
  await finish(reflagged);
});
assert.equal(lateUnflag.error?.status, 409);
assert.equal(duty(reflagged).report, true);
assert.deepEqual(unreadFor(reflagged), everyone);

// --- reads that fail, and runs with nothing to spare ------------------------------------------

/** Run `start` while every `method` on `collection` fails. */
async function failing(method, collection, start) {
  const original = store[method];
  store[method] = async (name, ...args) => {
    if (name === collection) throw new Error("the datastore is away");
    return original(name, ...args);
  };
  try {
    return await start();
  } finally {
    store[method] = original;
  }
}
// The board's people cannot be read: the report is finished, unread for nobody.
const unfiled = await file({ report: true });
await claim(unfiled);
assert.equal((await failing("query", "memberships", () => finish(unfiled))).status, "done");
assert.equal(duty(unfiled).status, "done");
assert.deepEqual(unreadFor(unfiled), []);
const unfiledByHand = await file({ report: true });
assert.equal((await failing("query", "memberships", () => update(unfiledByHand, { status: "done" }))).status, "done");
assert.deepEqual(unreadFor(unfiledByHand), []);
assert.deepEqual(await failing("query", "memberships", () => fileUnreadOps(ctx(), { key: "board", owner_uid: "owner" }, { key: "x" })), { ops: [], uids: [] });

// Its rows cannot be read: the report is reopened, and they stay behind, inert.
assert.equal((await failing("query", "unread_reports", () => reopen(first))).status, "queued");
assert.equal(duty(first).status, "queued");
assert.deepEqual(unreadFor(first), everyone, "left behind: the duty is no longer done");
assert.deepEqual(await failing("query", "unread_reports", () => clearUnreadOps(ctx(), { key: first })), []);
assert.equal(await failing("query", "unread_reports", () => removeUnread(ctx(), first)), 0);
assert.equal(await failing("query", "unread_reports", () => dropUnreadOf(ctx(), "board", "ann")), 0);
// The person who then marks it done by hand does not keep the row that was left: they have read it.
await update(first, { status: "done" }, "ann");
assert.deepEqual(unreadFor(first), ["bob", "owner"]);
assert.equal(table("unread_reports").get(`bob:${first}`).finished_at, duty(first).finished_at);
// Nor does turning the flag back on, for a report already done, bring back what a failed clear left.
assert.equal((await failing("query", "unread_reports", () => update(first, { report: false }))).report, undefined);
assert.equal(duty(first).report, false);
assert.deepEqual(unreadFor(first), ["bob", "owner"]);
await update(first, { report: true });
assert.deepEqual(unreadFor(first), []);

// A run with no calls to spare files and clears nothing, and the finish stands.
const broke = await file({ report: true });
await claimDuty(ctx(worker, RUN_RESERVE), { duty_id: broke });
assert.equal((await completeDuty(ctx(worker, RUN_RESERVE), { duty_id: broke, outcome_summary: "Steady." })).status, "done");
assert.deepEqual(unreadFor(broke), []);
assert.deepEqual(await clearUnreadOps(ctx(worker, RUN_RESERVE), { key: outrun }), []);
assert.deepEqual((await clearUnreadOps(ctx(worker, RUN_RESERVE + 1), { key: outrun })).map((op) => [op.op, op.key]), [["delete", `owner:${outrun}`]]);
const affordedFiling = await fileUnreadOps(ctx(worker, RUN_RESERVE + 1), { key: "board", owner_uid: "owner" }, { key: broke }, { except: "bob", now: 7 });
assert.deepEqual(affordedFiling.uids.sort(), ["ann", "owner"]);
assert.deepEqual(affordedFiling.ops.map((op) => [op.op, op.key, op.data?.finished_at]).sort(), [
  ["delete", `bob:${broke}`, undefined], ["put", `ann:${broke}`, 7], ["put", `owner:${broke}`, 7],
]);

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

// Two requests for the same rows: each answers what it deleted itself.
await seed("owner", "board", ["twice-1", "twice-2"]);
const overlapped = {};
overlapped.first = (await paused("delete", (collection) => collection === "unread_reports", () => read("owner", { all: true }), async () => {
  overlapped.second = await read("owner", { all: true });
})).value;
assert.deepEqual(overlapped, { second: { ok: true, removed: 2, more: false }, first: { ok: true, removed: 0, more: false } });

// A body that is not an object, or a board filter that is not a short string, is refused before
// anything is read or resolved.
await seed("owner", "board", ["kept"]);
const reads = { get: 0 };
const countedGet = store.get;
store.get = async (...args) => { reads.get++; return countedGet(...args); };
try {
  for (const body of [null, [], "all", 7]) await assert.rejects(read("owner", body), which, JSON.stringify(body));
  for (const project_id of [{}, [], 7, true]) {
    await assert.rejects(read("owner", { all: true, project_id }), { status: 400, message: "'project_id' must be a string" }, JSON.stringify(project_id));
  }
  await assert.rejects(read("owner", { all: true, project_id: "" }), { status: 400, message: "'project_id' is required" });
  await assert.rejects(read("owner", { all: true, project_id: "b".repeat(65) }), { status: 400, message: "'project_id' must be at most 64 characters" });
  assert.equal(reads.get, 0, "no board was looked up");
} finally {
  store.get = countedGet;
}
assert.deepEqual(unreadFor("kept"), ["owner"]);
assert.deepEqual(await read("owner", { duty_ids: ["kept"] }), { ok: true, removed: 1 });

// --- a member leaving -------------------------------------------------------------------------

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

// A removal still deleting rows cannot take the rows of the same person added again: until its rows
// are gone the membership is still there, so adding them again adds nothing, and what a report
// finished meanwhile left them goes with the membership that ends.
const addAnn = () => addMember(ctx(), { project_id: "board", email: "ann@example.test" });
assert.equal((await addAnn()).already, undefined);
await seed("ann", "board", Array.from({ length: 250 }, (_, n) => `again-${n}`));
for (const pauseAt of ["query", "delete"]) {
  let during;
  const leaving = await paused(pauseAt, (collection) => collection === "unread_reports",
    () => removeMember(ctx(), { project_id: "board", uid: "ann" }),
    async () => {
      assert.equal((await addAnn()).already, true, "still a member: nothing to add");
      during = await finished();
      assert.deepEqual(unreadFor(during), everyone);
    });
  assert.equal(leaving.value.removed, true);
  assert.equal(table("memberships").has("board:ann"), false);
  // Rejoined once the removal is over, they keep every row filed from then on.
  assert.equal((await addAnn()).already, undefined);
  const since = await finished();
  assert.deepEqual(unreadFor(since), everyone);
  assert.deepEqual(rows().filter((r) => r.uid === "ann" && r.project_id === "board").map((r) => r.duty_id).filter((id) => id !== since && id !== during), [], "the membership that ended left nothing");
  await seed("ann", "board", Array.from({ length: 250 }, (_, n) => `again-${n}`));
}
// The membership row outlives a cleanup that fails, and goes all the same.
assert.equal((await failing("delete", "unread_reports", () => removeMember(ctx(), { project_id: "board", uid: "ann" }))).removed, true);
assert.equal(table("memberships").has("board:ann"), false);

// --- the clock --------------------------------------------------------------------------------

// Rows of reports finished more than 90 days ago are forgotten, a bounded number each run: those of
// duties that are gone, and those of duties still on the board.
table("unread_reports").clear();
// Ann has left the board.
const remaining = ["bob", "owner"];
const now = Date.now();
const old = now - UNREAD_KEPT_MS - 1;
await seed("owner", "other", ["old-1", "old-2", "old-3"], old);
await seed("owner", "other", ["at-the-line"], now - UNREAD_KEPT_MS);
await seed("owner", "other", ["recent"], now);
assert.equal(await sweepStaleUnread(ctx(person("owner"), RUN_RESERVE + 6), now), 0, "a run without the calls for a whole sweep waits");
assert.equal(rows().length, 5);
assert.equal(await sweepStaleUnread(ctx(), now, 2), 2);
assert.equal(await sweepStaleUnread(ctx(), now, 2), 1);
assert.equal(await sweepStaleUnread(ctx(), now, 2), 0);
assert.deepEqual(rows().map((r) => r.duty_id).sort(), ["at-the-line", "recent"]);

/** A done report whose rows say it was finished long ago. */
async function longUnread() {
  const id = await finished();
  await store.putOne("duties", id, { ...duty(id), key: undefined, finished_at: old });
  await Promise.all(remaining.map((uid) => seed(uid, "board", [id], old)));
  return id;
}
const forgotten = await longUnread();
const revBefore = duty(forgotten).rev;
assert.equal(await sweepStaleUnread(ctx(), now), 2);
assert.deepEqual(unreadFor(forgotten), []);
assert.equal(duty(forgotten).status, "done");
assert.equal(duty(forgotten).rev, revBefore + 1, "under the duty's revision");

// A sweep that has chosen old rows, and the report reopened and finished again before it deletes them:
// the fresh rows stay. Whether the finish lands before the sweep reads the duty, or after.
for (const [method, matches] of [
  ["getMany", (collection) => collection === "duties"],
  ["getMany", (collection) => collection === "unread_reports"],
  ["transaction", touchesUnread],
]) {
  const revived = await longUnread();
  const swept = await paused(method, matches, () => sweepStaleUnread(ctx(), now), async () => {
    await reopen(revived);
    await claim(revived);
    await finish(revived);
    assert.deepEqual(unreadFor(revived), remaining);
  });
  assert.equal(swept.value, 0, `paused at ${method}`);
  assert.deepEqual(unreadFor(revived), remaining, `paused at ${method}`);
  assert.ok(rows().filter((r) => r.duty_id === revived).every((r) => r.finished_at === duty(revived).finished_at));
  assert.equal(await sweepStaleUnread(ctx(), now), 0, "and the next run finds nothing old");
}
// A row acknowledged while the sweep runs is not put back.
const acknowledged = await longUnread();
await paused("transaction", touchesUnread, () => sweepStaleUnread(ctx(), now), () => read("bob", { all: true }));
assert.deepEqual(unreadFor(acknowledged), []);

// --- a board deleted --------------------------------------------------------------------------

// Its rows go with it, and no other board's. More than one request deletes are left to the clock,
// from a record written before the board row goes.
table("unread_reports").clear();
await seed("ann", "other", ["elsewhere-1"]);
await seed("owner", "board", Array.from({ length: 4300 }, (_, n) => `gone-${n}`), now - 5);
const deletion = await deleteProject(ctx(), { project_id: "board", confirm: "board" });
assert.equal(deletion.removed.unread_reports, 4000);
assert.equal(table("projects").has("board"), false);
assert.equal(rows().length, 301);
const record = table(UNREAD_SWEEPS).get("board");
assert.equal(record.project_id, "board");
assert.ok(record.before > now - 5 && record.before <= Date.now());
// A board made again under the same id, and a report finished on it, before the clock gets there: even
// in the millisecond the old board went, its row is not one of the old board's.
const reborn = "reborn";
await seed("owner", "board", [reborn], record.before);
assert.equal(await sweepDeletedBoardsUnread(ctx(person("owner"), RUN_RESERVE + 3)), 0, "a run with no calls to spare waits");
assert.deepEqual(await sweepBoardUnread(ctx(person("owner"), RUN_RESERVE + 2), "board", record.before), { removed: 0, pages: 0 });
assert.equal(table(UNREAD_SWEEPS).size, 1);
assert.equal(rows().length, 302);
assert.equal(await sweepDeletedBoardsUnread(ctx()), 300);
assert.equal(table(UNREAD_SWEEPS).size, 0, "the record goes with the last page");
assert.deepEqual(rows().map((r) => r.key).sort(), ["ann:elsewhere-1", `owner:${reborn}`].sort());
assert.equal(await sweepDeletedBoardsUnread(ctx()), 0);

// Unread rows that cannot be read or deleted do not stop a board being deleted: the record stays for
// the clock, which finishes it.
await seed("owner", "board", ["stuck-1", "stuck-2"], Date.now() - 5);
for (const method of ["query", "delete"]) {
  await store.putOne("projects", "board", { owner_uid: "owner", name: "board once more" });
  const stuck = await failing(method, "unread_reports", () => deleteProject(ctx(), { project_id: "board", confirm: "board" }));
  assert.deepEqual([stuck.ok, stuck.removed.unread_reports], [true, 0]);
  assert.equal(table("projects").has("board"), false);
  assert.equal(table(UNREAD_SWEEPS).has("board"), true);
  assert.equal(unreadFor("stuck-1").length, 1);
}
// Nor does a record that cannot be written: the rows then age out.
await store.putOne("projects", "board", { owner_uid: "owner", name: "board once more" });
table(UNREAD_SWEEPS).clear();
assert.equal((await failing("putOne", UNREAD_SWEEPS, () => deleteProject(ctx(), { project_id: "board", confirm: "board" }))).removed.unread_reports, 3);
await seed("owner", "board", ["stuck-1", "stuck-2"], Date.now() - 5);
await store.putOne(UNREAD_SWEEPS, "board", { project_id: "board", before: Date.now() });
assert.equal(await failing("delete", "unread_reports", () => sweepDeletedBoardsUnread(ctx())), 0);
assert.equal(table(UNREAD_SWEEPS).size, 1);
assert.equal(await sweepDeletedBoardsUnread(ctx()), 2);
assert.equal(table(UNREAD_SWEEPS).size, 0);
assert.deepEqual(rows().map((r) => r.key), ["ann:elsewhere-1"]);

// Several deleted boards share one run's pages: twenty in all, not twenty each.
for (const board of ["gone-a", "gone-b"]) {
  await seed("owner", board, Array.from({ length: 3000 }, (_, n) => `${board}-${n}`), Date.now() - 5);
  await store.putOne(UNREAD_SWEEPS, board, { project_id: board, before: Date.now() });
}
// The first takes sixteen, its last one empty, and the second the four that are left.
assert.equal(await sweepDeletedBoardsUnread(ctx()), 3800);
assert.equal(table(UNREAD_SWEEPS).size, 1);
assert.equal(await sweepDeletedBoardsUnread(ctx()), 2200);
assert.equal(table(UNREAD_SWEEPS).size, 0);
assert.deepEqual(rows().map((r) => r.key), ["ann:elsewhere-1"]);

say("Unread reports passed: filed and cleared with the write that moves the duty, so overlapping finishes, reopens, sweeps and removals keep the newest finish; read only by their own person; forgotten after 90 days, and with their board.");
