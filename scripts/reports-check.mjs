#!/usr/bin/env node
// Unread reports (functions/src/reports.js): who a finished report is unread for, every way its rows
// are cleared, and `/reports/read`.
import assert from "node:assert/strict";
import { claimDuty, completeDuty, deleteDuty, enqueueDuty, failDuty, reopenDuty, sweepExpiredDuties, updateDuty } from "../functions/src/duties.js";
import { MEMBER_EXITS, addMember, removeMember, sweepMemberExits } from "../functions/src/members.js";
import { deleteProject } from "../functions/src/projects.js";
import { UNREAD_KEPT_MS, UNREAD_MARKS, UNREAD_SWEEPS, clearUnread, fileUnread, readReports, removeUnread, sweepBoardUnread, sweepDeletedBoardsUnread, sweepStaleUnread } from "../functions/src/reports.js";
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

// --- writes that land late --------------------------------------------------------------------
//
// A report's rows are written after the write that moved the duty, in a transaction with the report's
// mark, and only for a transition newer than the mark's. Each case pauses one writer at that
// transaction, lets what competes with it finish, and lets it go on.

/** Pause the first call of `method` that `matches`, started by `start`, while `meanwhile` commits. */
const paused = (method, matches, start, meanwhile) => interleaveStoreCall(store, method, matches, start, meanwhile);
const touches = (collection) => (ops) => ops.some((op) => op.collection === collection);
const touchesUnread = touches("unread_reports");
const marksUnread = touches(UNREAD_MARKS);
const mark = (id) => table(UNREAD_MARKS).get(id);
assert.equal(mark(first).gen, duty(first).rev, "the mark is at the finish that filed");

// A reopen whose clear is late, after the report was claimed and finished again: the reopen stands, and
// the newer finish stays unread for everyone. Nothing here depends on the clock: all in one millisecond.
const raced = await finished();
const lateClear = await paused("transaction", marksUnread, () => reopen(raced), async () => {
  await claim(raced);
  await finish(raced);
  assert.deepEqual(unreadFor(raced), everyone);
});
assert.equal(lateClear.value.status, "queued");
assert.equal(duty(raced).status, "done");
assert.deepEqual(unreadFor(raced), everyone);
assert.equal(table("unread_reports").get(`ann:${raced}`).finished_at, duty(raced).finished_at);
assert.equal(mark(raced).gen, duty(raced).rev);
// And the next reopen, in its turn, clears them.
await reopen(raced);
assert.deepEqual(unreadFor(raced), []);

// An agent's finish whose filing is late, after the report was reopened, marked done by Ann and read
// by Bob: it neither overwrites the newer finish nor puts back a row that was acknowledged.
const outrun = await file({ report: true });
await claim(outrun);
const lateFiling = await paused("transaction", marksUnread, () => finish(outrun), async () => {
  await reopen(outrun);
  await update(outrun, { status: "done" }, "ann");
  await read("bob", { duty_ids: [outrun] });
  assert.deepEqual(unreadFor(outrun), ["owner"]);
});
assert.equal(lateFiling.value.status, "done");
assert.deepEqual(unreadFor(outrun), ["owner"]);
assert.equal(table("unread_reports").get(`owner:${outrun}`).finished_at, duty(outrun).finished_at);
assert.equal(mark(outrun).gen, duty(outrun).rev);

// The same finish, late after a reopen alone: the report is back in the queue, unread for nobody.
const requeued = await file({ report: true });
await claim(requeued);
await paused("transaction", marksUnread, () => finish(requeued), () => reopen(requeued));
assert.equal(duty(requeued).status, "queued");
assert.deepEqual(unreadFor(requeued), []);

// An edit turning the flag off whose clear is late, after the flag was turned back on and the report
// reopened and finished again: the newer finish stays.
const reflagged = await finished();
await paused("transaction", marksUnread, () => update(reflagged, { report: false, title: "Not a report" }), async () => {
  await update(reflagged, { report: true });
  await reopen(reflagged);
  await claim(reflagged);
  await finish(reflagged);
});
assert.equal(duty(reflagged).report, true);
assert.deepEqual(unreadFor(reflagged), everyone);

// Two filings built from the same mark: the second is built again, and the later transition's rows win.
const twice = await file({ report: true });
await claim(twice);
await paused("transaction", marksUnread, () => finish(twice), async () => {
  await fileUnread(ctx(), { key: "board", owner_uid: "owner" }, { key: twice }, { gen: 1, now: 3 });
  assert.equal(mark(twice).gen, 1);
});
assert.equal(mark(twice).gen, duty(twice).rev);
assert.ok(rows().filter((r) => r.duty_id === twice).every((r) => r.finished_at === duty(twice).finished_at));

// A filing built before a later transition's was committed is built again, finds it, and answers that
// it filed for nobody.
const overtaken = await paused("transaction", marksUnread,
  () => fileUnread(ctx(), { key: "board", owner_uid: "owner" }, { key: "overtaken" }, { gen: 5, now: 5 }),
  async () => assert.deepEqual((await fileUnread(ctx(), { key: "board", owner_uid: "owner" }, { key: "overtaken" }, { gen: 9, now: 9 })).sort(), everyone));
assert.deepEqual(overtaken.value, []);
assert.ok(rows().filter((r) => r.duty_id === "overtaken").every((r) => r.finished_at === 9));
await removeUnread(ctx(), "overtaken");
assert.deepEqual([unreadFor("overtaken"), mark("overtaken")], [[], undefined]);

// --- unread writes that fail ------------------------------------------------------------------
//
// The duty has moved by the time its rows are written. Whatever fails then, the transition stands:
// the duty, its holder and its outcome are what they would be for a duty that is not a report.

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
/** Run `start` while every transaction that `matches` fails, and no other. */
async function transactionsFail(matches, start) {
  const original = store.transaction;
  store.transaction = async (ops) => {
    if (matches(ops)) throw new Error("that write is unavailable");
    return original(ops);
  };
  try {
    return await start();
  } finally {
    store.transaction = original;
  }
}
/** Run `start` while every transaction that writes an unread row or a mark fails. */
const unreadWritesFail = (start) => transactionsFail((ops) => touchesUnread(ops) || marksUnread(ops), start);
const holder = () => table("agents").get("board:worker").active_duty_id;

const unfiled = await file({ report: true });
await claim(unfiled);
assert.equal(holder(), unfiled);
assert.equal((await unreadWritesFail(() => finish(unfiled))).status, "done");
assert.deepEqual([duty(unfiled).status, duty(unfiled).outcome_summary, duty(unfiled).report, holder()], ["done", "Levels remained steady.", true, null]);
assert.deepEqual(unreadFor(unfiled), []);
assert.equal(mark(unfiled), undefined);

const unfiledByHand = await file({ report: true });
assert.equal((await unreadWritesFail(() => update(unfiledByHand, { status: "done" }, "ann"))).status, "done");
assert.equal(duty(unfiledByHand).status, "done");
assert.ok(duty(unfiledByHand).finished_at);
assert.deepEqual(unreadFor(unfiledByHand), []);

assert.equal((await unreadWritesFail(() => reopen(first))).status, "queued");
assert.deepEqual([duty(first).status, duty(first).outcome_summary, duty(first).reopen_count], ["queued", null, 2]);
assert.deepEqual(unreadFor(first), everyone, "left behind: the duty is no longer done");

const stillFlagged = await finished();
assert.equal((await unreadWritesFail(() => update(stillFlagged, { report: false }))).status, "done");
assert.equal(duty(stillFlagged).report, false);
assert.deepEqual(unreadFor(stillFlagged), everyone);
// Turning the flag back on, for a report already done, does not bring back what that failed clear left.
await update(stillFlagged, { report: true });
assert.deepEqual(unreadFor(stillFlagged), []);

// Nor do the reads behind them fail it: the board's people, the report's rows, its mark.
const unreadable = await file({ report: true });
await claim(unreadable);
assert.equal((await failing("query", "memberships", () => finish(unreadable))).status, "done");
assert.deepEqual([duty(unreadable).status, holder(), unreadFor(unreadable)], ["done", null, []]);
const unmarked = await file({ report: true });
await claim(unmarked);
assert.equal((await failing("get", UNREAD_MARKS, () => finish(unmarked))).status, "done");
assert.deepEqual([duty(unmarked).status, holder(), unreadFor(unmarked)], ["done", null, []]);
const uncleared = await finished();
assert.equal((await failing("query", "unread_reports", () => reopen(uncleared))).status, "queued");
assert.deepEqual(unreadFor(uncleared), everyone);
assert.equal(await failing("query", "unread_reports", () => clearUnread(ctx(), "board", { key: uncleared }, { gen: 99 })), false);
assert.deepEqual(await failing("query", "memberships", () => fileUnread(ctx(), { key: "board", owner_uid: "owner" }, { key: uncleared }, { gen: 99 })), []);
await failing("query", "unread_reports", () => removeUnread(ctx(), uncleared));
assert.deepEqual(unreadFor(uncleared), everyone);
// The person who then marks it done by hand does not keep the row a failed clear left: they have read it.
await update(first, { status: "done" }, "ann");
assert.deepEqual(unreadFor(first), ["bob", "owner"]);
assert.equal(table("unread_reports").get(`bob:${first}`).finished_at, duty(first).finished_at);

// A run without the calls for it files and clears nothing, and the finish stands.
const broke = await file({ report: true });
await claimDuty(ctx(worker, RUN_RESERVE + 3), { duty_id: broke });
assert.equal((await completeDuty(ctx(worker, RUN_RESERVE + 3), { duty_id: broke, outcome_summary: "Steady." })).status, "done");
assert.deepEqual([duty(broke).status, holder(), unreadFor(broke)], ["done", null, []]);
assert.equal(await clearUnread(ctx(worker, RUN_RESERVE + 3), "board", { key: first }, { gen: 99 }), false);
assert.deepEqual(unreadFor(first), ["bob", "owner"]);
assert.deepEqual((await fileUnread(ctx(worker, RUN_RESERVE + 4), { key: "board", owner_uid: "owner" }, { key: broke }, { gen: 99, except: "bob", now: 7 })).sort(), ["ann", "owner"]);
assert.deepEqual(rows().filter((r) => r.duty_id === broke).map((r) => [r.uid, r.finished_at]).sort(), [["ann", 7], ["owner", 7]]);
assert.equal(mark(broke).gen, 99);
// A filing or clearing for an older transition than the mark's does nothing.
assert.deepEqual(await fileUnread(ctx(), { key: "board", owner_uid: "owner" }, { key: broke }, { gen: 99 }), []);
assert.equal(await clearUnread(ctx(), "board", { key: broke }, { gen: 98 }), false);
assert.equal(unreadFor(broke).length, 2);
assert.equal(await clearUnread(ctx(), "board", { key: broke }, { gen: 100 }), true);
assert.deepEqual(unreadFor(broke), []);

// A removed duty takes its mark with it, report or not.
const markedThenGone = await finished();
await update(markedThenGone, { report: false });
assert.ok(mark(markedThenGone));
await deleteDuty(ctx(), { duty_id: markedThenGone });
assert.equal(mark(markedThenGone), undefined);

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

const exits = () => [...table(MEMBER_EXITS).values()];
const isMember = (uid) => table("memberships").has(`board:${uid}`);
const annRows = () => rows().filter((r) => r.uid === "ann" && r.project_id === "board").map((r) => r.duty_id);
const addAnn = () => addMember(ctx(), { project_id: "board", email: "ann@example.test" });
const removeAnn = (left) => removeMember(ctx(undefined, left), { project_id: "board", uid: "ann" });
const links = () => [...table("machine_links").values()].filter((l) => l.owner_uid === "ann").length;
const linkAnn = (n) => Promise.all(Array.from({ length: n }, (_, i) => store.putOne("machine_links", `ann-machine-${i}:board`, { project_id: "board", owner_uid: "ann", machine_id: `ann-machine-${i}` })));

// A member removed from a board loses their rows on it: not the rows of others, nor theirs elsewhere.
table("unread_reports").clear();
await seed("ann", "board", Array.from({ length: 450 }, (_, n) => `report-${n}`));
await seed("ann", "other", ["elsewhere-1"]);
await seed("bob", "board", ["report-1"]);
assert.deepEqual(await removeAnn(), { ok: true, removed: true, uid: "ann" });
assert.deepEqual(rows().map((r) => r.key).sort(), ["ann:elsewhere-1", "bob:report-1"]);
assert.deepEqual([isMember("ann"), exits().length], [false, 0]);
assert.deepEqual(await removeAnn(), { ok: true, removed: false });
// And is no longer among the people a report is unread for.
const afterLeaving = await finished();
assert.deepEqual(unreadFor(afterLeaving), ["bob", "owner"]);

// A removal that fails to commit leaves the member on the board with every report still unread.
assert.equal((await addAnn()).already, undefined);
assert.ok(table("memberships").get("board:ann").joined_id, "each membership has an id of its own");
const keptUnread = await finished();
await assert.rejects(transactionsFail(touches("memberships"), () => removeAnn()), /that write is unavailable/);
assert.deepEqual([isMember("ann"), exits().length, unreadFor(keptUnread)], [true, 0, everyone]);

// A removal out of calls after it commits has unlinked their machines and rewritten their claim first,
// and left the unread rows to an exit record. Until that is settled they cannot be added again; the
// owner removing them again, or the clock, settles it.
for (const settle of [() => removeAnn(), () => sweepMemberExits(ctx())]) {
  await seed("ann", "board", Array.from({ length: 450 }, (_, n) => `report-${n}`));
  await linkAnn(3);
  assert.deepEqual(await removeAnn(RUN_RESERVE + 3), { ok: true, removed: true, uid: "ann" });
  assert.deepEqual([isMember("ann"), links(), exits().length], [false, 0, 1]);
  assert.ok(annRows().length >= 450, "no page of unread rows was afforded");
  await assert.rejects(addAnn(), { status: 409, message: /still being removed/ });
  assert.equal(isMember("ann"), false);
  assert.equal(await sweepMemberExits(ctx(person("owner"), RUN_RESERVE + 60)), 0, "a clock without the calls to settle one waits");
  await settle();
  assert.deepEqual([annRows(), exits().length], [[], 0]);
  assert.equal((await addAnn()).already, undefined);
}

// Two removals of one membership in flight: the second cannot delete the membership they were given
// since, nor that membership's rows.
const first1 = table("memberships").get("board:ann").joined_id;
const duplicate = await paused("transaction", touches("memberships"), () => removeAnn(), async () => {
  assert.deepEqual(await removeAnn(), { ok: true, removed: true, uid: "ann" });
  assert.equal((await addAnn()).already, undefined);
});
assert.deepEqual(duplicate.value, { ok: true, removed: false });
assert.notEqual(table("memberships").get("board:ann").joined_id, first1);
const rejoined = await finished();
assert.deepEqual(unreadFor(rejoined), everyone);

// A worker deleting a page of a removal's rows, and the removal settled and the person added again
// before it commits: the page is refused, and the rows of the new membership stay.
await seed("ann", "board", Array.from({ length: 250 }, (_, n) => `again-${n}`));
await removeAnn(RUN_RESERVE + 3);
assert.equal(exits().length, 1);
let since;
let readsAfter = null;
const countedQuery = store.query;
store.query = async (collection, ...args) => {
  if (readsAfter !== null && collection === "unread_reports") readsAfter++;
  return countedQuery(collection, ...args);
};
const zombie = await paused("transaction", touchesUnread, () => sweepMemberExits(ctx()), async () => {
  assert.deepEqual(await removeAnn(), { ok: true, removed: true, uid: "ann" });
  assert.deepEqual([annRows(), exits().length], [[], 0]);
  assert.equal((await addAnn()).already, undefined);
  since = await finished();
  await seed("ann", "board", ["again-0"]);
  readsAfter = 0;
});
store.query = countedQuery;
assert.equal(zombie.value, 1);
assert.equal(readsAfter, 0, "refused, it stops");
assert.deepEqual(annRows().sort(), ["again-0", since].sort(), "what the new membership has is untouched");
assert.equal(isMember("ann"), true);
assert.equal(exits().length, 0);

// Unread rows that cannot be deleted do not fail a removal: the exit stays for the clock.
assert.equal((await failing("query", "unread_reports", () => removeAnn())).removed, true);
assert.deepEqual([isMember("ann"), exits().length], [false, 1]);
assert.equal(await sweepMemberExits(ctx()), 1);
assert.deepEqual([annRows(), exits().length], [[], 0]);

// --- the clock --------------------------------------------------------------------------------

// Rows of reports finished more than 90 days ago are forgotten, a bounded number each run: those of
// duties that are gone, with their marks, and those of duties still on the board.
table("unread_reports").clear();
// Ann has left the board.
const remaining = ["bob", "owner"];
const now = Date.now();
const old = now - UNREAD_KEPT_MS - 1;
await seed("owner", "other", ["old-1", "old-2", "old-3"], old);
await store.putOne(UNREAD_MARKS, "old-1", { project_id: "other", gen: 4 });
await seed("owner", "other", ["at-the-line"], now - UNREAD_KEPT_MS);
await seed("owner", "other", ["recent"], now);
assert.equal(await sweepStaleUnread(ctx(person("owner"), RUN_RESERVE + 7), now), 0, "a run without the calls for a whole sweep waits");
assert.equal(rows().length, 5);
assert.equal(await sweepStaleUnread(ctx(), now, 2), 2);
assert.equal(await sweepStaleUnread(ctx(), now, 2), 1);
assert.equal(await sweepStaleUnread(ctx(), now, 2), 0);
assert.deepEqual(rows().map((r) => r.duty_id).sort(), ["at-the-line", "recent"]);
assert.equal(mark("old-1"), undefined);

/** A done report whose rows say it was finished long ago. */
async function longUnread() {
  const id = await finished();
  await Promise.all(remaining.map((uid) => seed(uid, "board", [id], old)));
  return id;
}
const forgotten = await longUnread();
const dutyBefore = structuredClone(duty(forgotten));
assert.equal(await sweepStaleUnread(ctx(), now), 2);
assert.deepEqual(unreadFor(forgotten), []);
assert.deepEqual(duty(forgotten), dutyBefore, "the duty row is not written");
assert.equal(mark(forgotten).gen, dutyBefore.rev, "and the mark keeps its place");

// A sweep and a reopen of the same report, in either order: the reopen is never refused.
const expiring = await longUnread();
const reopened = await paused("transaction", touches("duties"), () => reopen(expiring), async () => {
  assert.equal(await sweepStaleUnread(ctx(), now), 2);
});
assert.equal(reopened.value.status, "queued");
assert.deepEqual([duty(expiring).status, unreadFor(expiring)], ["queued", []]);
// A sweep that has chosen old rows, and the report reopened and finished again before it deletes them:
// the fresh rows stay, wherever the sweep was when the finish landed.
for (const [method, matches] of [
  ["getMany", (collection) => collection === "duties"],
  ["getMany", (collection) => collection === UNREAD_MARKS],
  ["getMany", (collection) => collection === "unread_reports"],
  ["transaction", touchesUnread],
]) {
  const revived = await longUnread();
  const swept = await paused(method, matches, () => sweepStaleUnread(ctx(), now), async () => {
    assert.equal((await reopen(revived)).status, "queued");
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

const sweeps = () => [...table(UNREAD_SWEEPS).values()];
const remake = () => store.putOne("projects", "board", { owner_uid: "owner", name: "board again" });
const deleteBoard = (left) => deleteProject(ctx(undefined, left), { project_id: "board", confirm: "board" });

// Its rows go with it, and no other board's. More than one request deletes are left to the clock,
// from a record written before the board row goes.
table("unread_reports").clear();
await seed("ann", "other", ["elsewhere-1"]);
await seed("owner", "board", Array.from({ length: 4300 }, (_, n) => `gone-${n}`), now - 5);
const live = await finished();
const deletion = await deleteBoard();
assert.equal(deletion.removed.unread_reports, 4000);
assert.equal(table("projects").has("board"), false);
assert.equal(table(UNREAD_MARKS).size, 0, "its marks went with it");
assert.equal(rows().length, 301 + remaining.length);
const [record] = sweeps();
assert.equal(record.project_id, "board");
assert.ok(record.before > now - 5 && record.before <= Date.now());
// A board made again under the same id with a report finished on it in the very millisecond the old one
// went: its row is not the old board's, because its duty exists.
await remake();
await store.putOne("duties", "reborn", { project_id: "board", owner_uid: "owner", kind: "work", status: "done", report: true, title: "Reborn", brief: "Report", finished_at: record.before, created_at: record.before });
await seed("owner", "board", ["reborn"], record.before);
assert.equal(await sweepDeletedBoardsUnread(ctx(person("owner"), RUN_RESERVE + 4)), 0, "a run with no calls to spare waits");
assert.deepEqual(await sweepBoardUnread(ctx(person("owner"), RUN_RESERVE + 3), record), { removed: 0, pages: 0 });
assert.equal(sweeps().length, 1);
assert.equal(await sweepDeletedBoardsUnread(ctx()), 300 + remaining.length);
assert.equal(sweeps().length, 0, "the record goes after the last page");
assert.deepEqual(rows().map((r) => r.key).sort(), ["ann:elsewhere-1", "owner:reborn"]);
assert.equal(await sweepDeletedBoardsUnread(ctx()), 0);

// A report finished in the millisecond its board is deleted goes with the board all the same.
await seed("owner", "board", ["same-ms"], Date.now() + 60_000);
const realNow = Date.now;
const frozen = Date.now() + 60_000;
Date.now = () => frozen;
try {
  assert.equal((await deleteBoard()).removed.unread_reports, 2);
} finally {
  Date.now = realNow;
}
assert.deepEqual([rows().map((r) => r.key), sweeps().length], [["ann:elsewhere-1"], 0]);

// An earlier deletion's sweep about to retire its record, and a board of the same id deleted meanwhile
// with more rows than its request takes: the later deletion's record stays, and the clock finishes it.
await remake();
await seed("owner", "board", ["early"], Date.now() - 5);
const early = await deleteBoard(RUN_RESERVE + 3);
assert.deepEqual([early.removed.unread_reports, sweeps().length], [0, 1]);
const retiring = await paused("delete", (collection) => collection === UNREAD_SWEEPS, () => sweepDeletedBoardsUnread(ctx()), async () => {
  await remake();
  await seed("owner", "board", Array.from({ length: 4150 }, (_, n) => `later-${n}`), Date.now() - 5);
  assert.equal((await deleteBoard()).removed.unread_reports, 4000);
  assert.equal(sweeps().length, 2);
});
assert.equal(retiring.value, 1);
assert.equal(sweeps().length, 1, "only the earlier deletion's record was retired");
assert.equal(rows().length, 151);
assert.equal(await sweepDeletedBoardsUnread(ctx()), 150);
assert.deepEqual([rows().map((r) => r.key), sweeps().length], [["ann:elsewhere-1"], 0]);

// A board made again under the same id may have any number of unread rows of its own by the time the
// clock gets to the old one's: from before the deletion's millisecond ended they are read and passed,
// and later ones are not read, so the sweep reaches the old rows and its end in one run.
await remake();
const stamp = Date.now() - 5;
await seed("owner", "board", ["old-life-1", "old-life-2"], stamp);
await store.putOne(UNREAD_SWEEPS, "board:earlier", { project_id: "board", before: stamp });
await store.putOne("duties", "alive", { project_id: "board", owner_uid: "owner", kind: "work", status: "done", report: true, title: "Alive", brief: "Report", finished_at: stamp, created_at: stamp });
await store.put("unread_reports", Array.from({ length: 250 }, (_, n) => ({ key: `tied-${n}:alive`, data: { uid: `tied-${n}`, project_id: "board", duty_id: "alive", finished_at: stamp - 1, created_at: stamp } })));
await store.put("unread_reports", Array.from({ length: 4200 }, (_, n) => ({ key: `later-${n}:alive`, data: { uid: `later-${n}`, project_id: "board", duty_id: "alive", finished_at: stamp + 1, created_at: stamp } })));
assert.equal(await sweepDeletedBoardsUnread(ctx()), 2);
assert.equal(sweeps().length, 0);
assert.equal(rows().length, 1 + 250 + 4200);
assert.equal((await deleteBoard()).removed.unread_reports, 4000);
assert.equal(await sweepDeletedBoardsUnread(ctx()), 450);
assert.deepEqual([rows().map((r) => r.key), sweeps().length], [["ann:elsewhere-1"], 0]);

// Unread rows that cannot be read or deleted do not stop a board being deleted: the record stays for
// the clock, which finishes it.
for (const method of ["query", "delete"]) {
  await remake();
  await seed("owner", "board", ["stuck-1", "stuck-2"], Date.now() - 5);
  const stuck = await failing(method, "unread_reports", () => deleteBoard());
  assert.deepEqual([stuck.ok, stuck.removed.unread_reports], [true, 0]);
  assert.equal(table("projects").has("board"), false);
  assert.equal(sweeps().length, 1);
  assert.equal(unreadFor("stuck-1").length, 1);
  assert.equal(await failing("delete", "unread_reports", () => sweepDeletedBoardsUnread(ctx())), 0);
  assert.equal(sweeps().length, 1);
  assert.equal(await sweepDeletedBoardsUnread(ctx()), 2);
  assert.equal(sweeps().length, 0);
}
// Nor does a record that cannot be written: the request takes what it can, and the rest ages out.
await remake();
await seed("owner", "board", ["stuck-1", "stuck-2"], Date.now() - 5);
assert.equal((await failing("putOne", UNREAD_SWEEPS, () => deleteBoard())).removed.unread_reports, 2);
assert.deepEqual([rows().map((r) => r.key), sweeps().length], [["ann:elsewhere-1"], 0]);

// Several deleted boards share one run's pages: twenty in all, not twenty each.
for (const board of ["gone-a", "gone-b"]) {
  await seed("owner", board, Array.from({ length: 3000 }, (_, n) => `${board}-${n}`), Date.now() - 5);
  await store.putOne(UNREAD_SWEEPS, `${board}:one`, { project_id: board, before: Date.now() });
}
// The first takes fifteen, and the second the five that are left.
assert.equal(await sweepDeletedBoardsUnread(ctx()), 4000);
assert.equal(table(UNREAD_SWEEPS).size, 1);
assert.equal(await sweepDeletedBoardsUnread(ctx()), 2000);
assert.equal(table(UNREAD_SWEEPS).size, 0);
assert.deepEqual(rows().map((r) => r.key), ["ann:elsewhere-1"]);

say("Unread reports passed: filed and cleared after the write that moves the duty and unable to fail it, in the order of the duty's transitions however late they land; a removal settled from its exit record; read only by their own person; forgotten after 90 days, and with their board.");
