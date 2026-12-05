#!/usr/bin/env node
// Unread reports (functions/src/reports.js): which finish of a report is unread for whom, what ends
// that, and `/reports/read`. The cases are the table "Piece 2's tests" in docs/design/report-duties.md.
//
// The real handlers run against the test store, with a barrier or a fault at a named datastore call.
// Everything runs twice: once with a clock that moves on at every reading, and once with a clock that
// never moves, since nothing here may depend on two things happening at different times.
import assert from "node:assert/strict";
import { claimDuty, completeDuty, deleteDuty, enqueueDuty, failDuty, getDuty, reopenDuty, sweepExpiredDuties, updateDuty } from "../functions/src/duties.js";
import { addMember, removeMember, setMemberAgents } from "../functions/src/members.js";
import { deleteProject } from "../functions/src/projects.js";
import { UNREAD_KEPT_MS, clearUnread, fileUnread, readReports, removeUnread, reportIdFor, sweepStaleUnread } from "../functions/src/reports.js";
import { RUN_RESERVE } from "../functions/src/budget.js";
import { interleaveStoreCall, testStore } from "./test-store.mjs";

// What the function logs when a write it may ignore fails, which this makes happen on purpose.
const say = console.log;
let logged = 0;
console.log = () => {
  logged++;
};
const realNow = Date.now;
const ULID = /^[0-9A-HJKMNP-TV-Z]{26}$/;

// --- which finish a duty row names ------------------------------------------------------------

const doneReport = { status: "done", report: true };
assert.match(reportIdFor({ status: "active", report: true }, doneReport, 5), ULID);
assert.notEqual(reportIdFor({ status: "queued" }, doneReport, 5), reportIdFor({ status: "queued" }, doneReport, 5), "never the same id twice, even at one time");
assert.equal(reportIdFor({ ...doneReport, report_id: "kept" }, { ...doneReport, title: "Edited" }, 5), "kept");
assert.equal(reportIdFor(doneReport, doneReport, 5), null, "a report done before this existed stays without one");
assert.equal(reportIdFor({ status: "done", report: false }, doneReport, 5), null, "the flag turned on for a duty already done");
assert.equal(reportIdFor({ status: "done", report: false, report_id: "stray" }, doneReport, 5), null);
for (const after of [{ status: "queued", report: true }, { status: "failed", report: true }, { status: "done", report: false }, { status: "done" }]) {
  assert.equal(reportIdFor({ ...doneReport, report_id: "over" }, after, 5), null, JSON.stringify(after));
  assert.equal(reportIdFor({ status: "active", report: true }, after, 5), null, JSON.stringify(after));
}

async function suite(clock) {
  const base = realNow();
  let ticks = 0;
  Date.now = clock === "still" ? () => base : () => base + ++ticks;

  const { store, table } = testStore();
  /** Each duty event, with who the duty was unread for when it was published. */
  const published = [];
  // A new caller each time: a person's memberships are remembered on the caller for one request.
  const person = (uid) => ({ kind: "human", uid, name: uid });
  const worker = { kind: "agent", projectId: "board", ownerUid: "owner" };
  const users = [{ uid: "ann", identifier: "ann@example.test" }];
  /** A run with `left` calls to spare, or one that is not metered. */
  function ctx(caller = person("owner"), left) {
    return {
      caller, store, defaultAgentId: "worker", cfg: { authInstance: "auth" },
      env: { auth: { getUser: async () => null, setClaims: async () => {}, listUsers: async () => ({ users }) } },
      publish: async (_board, _id, event) => {
        if (event?.t === "duty") published.push({ id: event.id, status: event.status, unread: unreadFor(event.id) });
      },
      ...(left === undefined ? {} : { budget: { left: () => left } }),
    };
  }
  const BOARD_AT = base - 1000;
  for (const board of ["board", "other"]) {
    await store.putOne("projects", board, { owner_uid: "owner", name: board, created_at: BOARD_AT });
    for (const uid of ["ann", "bob"]) await store.putOne("memberships", `${board}:${uid}`, { project_id: board, uid, owner_uid: "owner", created_at: BOARD_AT });
  }

  const rows = () => [...table("unread_reports").values()];
  const duty = (id) => table("duties").get(id);
  /** Who one finish is unread for. */
  const unreadOf = (reportId) => rows().filter((r) => r.report_id === reportId).map((r) => r.uid).sort();
  /** Who a duty is unread for, whichever finish. */
  const unreadFor = (id) => rows().filter((r) => r.duty_id === id).map((r) => r.uid).sort();
  const file = async (fields = {}, caller) => (await enqueueDuty(ctx(caller), { project_id: "board", title: "Water levels", brief: "Summarize the readings.", ...fields })).duty_id;
  const claim = (id) => claimDuty(ctx(worker), { duty_id: id });
  const finish = (id, fields = {}) => completeDuty(ctx(worker), { duty_id: id, outcome_summary: "Levels remained steady.", ...fields });
  const update = (id, fields, uid = "owner") => updateDuty(ctx(person(uid)), { duty_id: id, ...fields });
  const reopen = (id) => reopenDuty(ctx(), { duty_id: id, note: "Check the north gauge too." });
  const remove = (id) => deleteDuty(ctx(), { duty_id: id });
  const read = (uid, body) => readReports(ctx(person(uid)), body);
  const holder = () => table("agents").get("board:worker")?.active_duty_id ?? null;
  /** A report an agent claimed and finished. Answers the duty's id. */
  async function finished(fields = {}) {
    const id = await file({ report: true, ...fields });
    await claim(id);
    await finish(id);
    return id;
  }
  /** Finish a reopened report again. Answers the new finish's id. */
  async function again(id) {
    await claim(id);
    await finish(id);
    return duty(id).report_id;
  }
  /** Unread rows written directly, as finishes left them. */
  const seed = (uid, board, ids, finishedAt = Date.now(), dutyOf = (id) => `duty-of-${id}`) =>
    store.put("unread_reports", ids.map((id) => ({ key: `${uid}:${id}`, data: { uid, project_id: board, board_at: BOARD_AT, duty_id: dutyOf(id), report_id: id, finished_at: finishedAt } })));
  /** A finish's rows made to say it was long ago. */
  const age = (reportId, finishedAt) =>
    store.put("unread_reports", rows().filter((r) => r.report_id === reportId).map(({ key, ...data }) => ({ key, data: { ...data, finished_at: finishedAt } })));
  const everyone = ["ann", "bob", "owner"];

  /** Pause the first call of `method` that `matches`, started by `start`, while `meanwhile` commits. */
  const paused = (method, matches, start, meanwhile) => interleaveStoreCall(store, method, matches, start, meanwhile);
  const onUnread = (collection) => collection === "unread_reports";
  /** Every datastore call that names `unread_reports`, counted while `start` runs. */
  async function unreadCalls(start) {
    let calls = 0;
    const originals = {};
    for (const method of ["query", "get", "getMany", "put", "putOne", "delete", "countAtMost"]) {
      originals[method] = store[method];
      store[method] = (collection, ...args) => {
        if (onUnread(collection)) calls++;
        return originals[method](collection, ...args);
      };
    }
    originals.transaction = store.transaction;
    store.transaction = (ops) => {
      if (ops.some((op) => onUnread(op.collection))) calls++;
      return originals.transaction(ops);
    };
    try {
      await start();
    } finally {
      Object.assign(store, originals);
    }
    return calls;
  }

  // --- who it is unread for -------------------------------------------------------------------

  // Finished by an agent: the owner and both members, each with a row of ids keyed by the finish.
  const first = await finished();
  const firstId = duty(first).report_id;
  assert.match(firstId, ULID);
  assert.deepEqual(unreadOf(firstId), everyone);
  assert.deepEqual(table("unread_reports").get(`ann:${firstId}`), {
    key: `ann:${firstId}`, uid: "ann", project_id: "board", board_at: BOARD_AT, duty_id: first, report_id: firstId, finished_at: duty(first).finished_at,
  });
  // The id is the board's own business: nobody is shown it, and nobody can send it.
  assert.equal(Object.hasOwn((await getDuty(ctx(), { duty_id: first })).duty, "report_id"), false);
  const sent = await file({ report: true, report_id: "sent-on-enqueue" });
  assert.equal(Object.hasOwn(duty(sent), "report_id"), false);
  await update(sent, { title: "Renamed", report_id: "sent-on-update" });
  assert.equal(Object.hasOwn(duty(sent), "report_id"), false);
  await claim(sent);
  await finish(sent, { report_id: "sent-on-complete" });
  const sentId = duty(sent).report_id;
  assert.match(sentId, ULID);
  // An edit that leaves it a done report leaves it the same finish, and files nothing again: someone
  // who has read it has read it.
  await read("bob", { report_ids: [sentId] });
  await update(sent, { title: "Renamed again", report_id: "sent-on-update" });
  assert.equal(duty(sent).report_id, sentId);
  assert.deepEqual(unreadOf(sentId), ["ann", "owner"]);

  // The flag added as the agent completes it counts the same.
  const added = await file();
  await claim(added);
  await finish(added, { report: true });
  assert.deepEqual(unreadOf(duty(added).report_id), everyone);

  // Marked done by hand, whether moved there or completed: everyone but the person who did it.
  const byHand = await file({ report: true });
  await update(byHand, { status: "done" }, "ann");
  assert.deepEqual(unreadOf(duty(byHand).report_id), ["bob", "owner"]);
  const completedByOwner = await file({ report: true });
  await completeDuty(ctx(person("owner")), { duty_id: completedByOwner, outcome_summary: "Read the gauges myself." });
  assert.deepEqual(unreadOf(duty(completedByOwner).report_id), ["ann", "bob"]);
  // The flag and the move in one edit.
  const bothAtOnce = await file();
  await update(bothAtOnce, { status: "done", report: true });
  assert.deepEqual(unreadOf(duty(bothAtOnce).report_id), ["ann", "bob"]);

  // Work that is not a report, and a report that failed: no finish to read, no rows, no unread call.
  const plain = await file();
  const failed = await file({ report: true });
  const failedByHand = await file({ report: true });
  const plainByHand = await file();
  assert.equal(await unreadCalls(async () => {
    await claim(plain);
    await finish(plain);
    await claim(failed);
    await failDuty(ctx(worker), { duty_id: failed, reason: "No readings were available." });
    await update(failedByHand, { status: "failed" });
    await update(plainByHand, { status: "done" });
    await reopen(plain);
    await update(plainByHand, { status: "queued" });
    await remove(plainByHand);
    // Nor is one already done whose flag is turned on afterwards, however it then leaves done.
    await claim(plain);
    await finish(plain);
    await update(plain, { report: true });
    await update(plain, { title: "Now called a report" });
    await reopen(plain);
  }), 0);
  for (const id of [plain, failed, failedByHand]) {
    assert.equal(Object.hasOwn(duty(id), "report_id"), false, "no field on a duty that never was a finished report");
    assert.deepEqual(unreadFor(id), []);
  }
  assert.equal(duty(plain).report, true);

  // --- its event comes after its rows -----------------------------------------------------------
  {
    // A console reads its unread reports when a duty's event arrives: the rows are there by then.
    published.length = 0;
    const byAgent = await finished();
    const byHand = await file({ report: true });
    await update(byHand, { status: "done" }, "ann");
    const at = (id) => published.find((e) => e.id === id && e.status === "done")?.unread;
    assert.deepEqual(at(byAgent), ["ann", "bob", "owner"], "finished by an agent");
    assert.deepEqual(at(byHand), ["bob", "owner"], "marked done by hand");
  }

  // --- what ends a finish ---------------------------------------------------------------------

  // Reopened: the finish is over, and unread for nobody. Finished again: a new finish, unread for
  // everyone, including someone who read the first.
  await read("bob", { report_ids: [firstId] });
  assert.deepEqual(unreadOf(firstId), ["ann", "owner"]);
  await reopen(first);
  assert.equal(duty(first).report_id, null);
  assert.deepEqual(unreadFor(first), []);
  assert.deepEqual(unreadOf(duty(added).report_id), everyone, "only the reopened report's rows went");
  const secondId = await again(first);
  assert.notEqual(secondId, firstId);
  assert.deepEqual(unreadOf(secondId), everyone);
  assert.equal(table("unread_reports").get(`bob:${secondId}`).finished_at, duty(first).finished_at);

  // The flag turned off on a done report, and a done report moved out of done by hand.
  await update(added, { report: false });
  assert.deepEqual([duty(added).report_id, unreadFor(added)], [null, []]);
  await update(byHand, { status: "queued" });
  assert.deepEqual([duty(byHand).report_id, unreadFor(byHand)], [null, []]);
  assert.deepEqual(unreadOf(secondId), everyone);
  // Turned back on for a duty already done: no finish to read.
  await update(added, { report: true });
  assert.deepEqual([duty(added).report_id, unreadFor(added)], [null, []]);

  // Deleted by its owner, and removed by the clock when its time on the board is up.
  const doomed = await finished();
  await remove(doomed);
  assert.deepEqual([duty(doomed), unreadFor(doomed)], [undefined, []]);
  const brief = await finished({ expire_after_days: 1 });
  assert.deepEqual(unreadFor(brief), everyone);
  assert.equal(await sweepExpiredDuties(ctx(), duty(brief).expires_at + 1), 1);
  assert.deepEqual([duty(brief), unreadFor(brief)], [undefined, []]);
  assert.deepEqual(unreadOf(secondId), everyone, "a removal takes only its own duty's rows");

  // A done report from before finishes had ids: reopened or removed, nothing of anyone's is deleted.
  for (const end of [reopen, remove]) {
    const legacy = await finished();
    const { key: _key, report_id: legacyId, ...row } = duty(legacy);
    await store.delete("unread_reports", everyone.map((uid) => `${uid}:${legacyId}`));
    await store.putOne("duties", legacy, row);
    const before = rows().length;
    let deletes = 0;
    const original = store.delete;
    store.delete = (collection, ...args) => {
      if (onUnread(collection)) deletes++;
      return original(collection, ...args);
    };
    await end(legacy);
    store.delete = original;
    assert.deepEqual([deletes, rows().length], [0, before]);
  }

  // --- writes that land late ------------------------------------------------------------------

  // A clear that is late, before its query and again before its delete, while the report is finished
  // again: every row of the new finish remains.
  for (const method of ["query", "delete"]) {
    for (const end of [reopen, (id) => update(id, { status: "queued" })]) {
      const id = await finished();
      const over = duty(id).report_id;
      let fresh;
      const late = await paused(method, onUnread, () => end(id), async () => {
        fresh = await again(id);
        assert.deepEqual(unreadOf(fresh), everyone);
      });
      assert.equal(late.value.status, "queued", "the reopen stood");
      assert.deepEqual([unreadOf(fresh), unreadOf(over)], [everyone, []], `clear paused at its ${method}`);
      assert.equal(duty(id).report_id, fresh);
    }
  }
  // The same for an edit that turned the flag off, late after it was turned back on and finished again.
  const reflagged = await finished();
  let reflaggedId;
  await paused("delete", onUnread, () => update(reflagged, { report: false }), async () => {
    await update(reflagged, { status: "queued", report: true });
    reflaggedId = await again(reflagged);
  });
  assert.deepEqual(unreadOf(reflaggedId), everyone);

  // A filing that is late, paused before its put while its finish ends. Released, it leaves no row of
  // its finish, changes no row of a later one, and the finish it belonged to stands.
  const endings = {
    reopened: async (id) => {
      await reopen(id);
      return { rows: [] };
    },
    "reopened, marked done by Ann and read by Bob": async (id) => {
      await reopen(id);
      await update(id, { status: "done" }, "ann");
      await read("bob", { report_ids: [duty(id).report_id] });
      return { rows: ["owner"], later: duty(id).report_id };
    },
    unflagged: async (id) => {
      await update(id, { report: false });
      return { rows: [] };
    },
    "the duty removed": async (id) => {
      await remove(id);
      return { rows: [] };
    },
  };
  for (const [name, end] of Object.entries(endings)) {
    const id = await file({ report: true });
    await claim(id);
    let expected;
    let lateId;
    const late = await paused("put", onUnread, () => finish(id), async () => {
      lateId = duty(id).report_id;
      expected = await end(id);
    });
    assert.equal(late.value.status, "done", name);
    assert.deepEqual(unreadOf(lateId), [], `a filing late after: ${name}`);
    assert.deepEqual(unreadFor(id), expected.rows, name);
    if (expected.later) assert.equal(table("unread_reports").get(`owner:${expected.later}`).finished_at, duty(id).finished_at);
  }
  // And it answers that it filed for nobody.
  const moved = await finished();
  const movedId = duty(moved).report_id;
  assert.deepEqual(await fileUnread(ctx(), { key: "board", owner_uid: "owner" }, { key: moved }, { reportId: "an-earlier-finish" }), []);
  assert.deepEqual(await fileUnread(ctx(), { key: "board", owner_uid: "owner" }, { key: "no-such-duty" }, { reportId: "of-a-removed-duty" }), []);
  assert.deepEqual([unreadOf("an-earlier-finish"), unreadOf("of-a-removed-duty"), unreadOf(movedId)], [[], [], everyone]);
  assert.deepEqual((await fileUnread(ctx(), { key: "board", owner_uid: "owner" }, { key: moved }, { reportId: movedId, except: "bob" })).sort(), ["ann", "owner"]);

  // A filing paused between its put and its read of the duty, while the duty is reopened or removed:
  // the reopen's or the removal's own clear deletes the rows, whatever the filing then does.
  for (const end of [reopen, remove]) {
    const id = await file({ report: true });
    await claim(id);
    let put = false;
    const originalPut = store.put;
    store.put = async (collection, ...args) => {
      const keys = await originalPut(collection, ...args);
      if (onUnread(collection)) put = true;
      return keys;
    };
    let lateId;
    const late = await paused("get", (collection) => put && collection === "duties", () => finish(id), async () => {
      lateId = duty(id).report_id;
      assert.deepEqual(unreadOf(lateId), everyone);
      await end(id);
      assert.deepEqual(unreadOf(lateId), [], "cleared by what ended the finish");
    });
    store.put = originalPut;
    assert.equal(late.value.status, "done");
    assert.deepEqual(unreadFor(id), []);
  }

  // The 90-day sweep, paused between its query and its delete while the report is reopened and
  // finished again: the old finish's rows go and the new one's remain.
  const old = Date.now() - UNREAD_KEPT_MS - 10;
  const aged = await finished();
  const agedId = duty(aged).report_id;
  await age(agedId, old);
  let renewed;
  await paused("delete", onUnread, () => sweepStaleUnread(ctx(), Date.now()), async () => {
    assert.equal((await reopen(aged)).status, "queued");
    renewed = await again(aged);
  });
  assert.deepEqual([unreadOf(agedId), unreadOf(renewed)], [[], everyone]);
  // It writes no duty, so a reopen that overlaps it is not refused, whichever commits first.
  const expiring = await finished();
  const expiringId = duty(expiring).report_id;
  await age(expiringId, old);
  const dutyRow = structuredClone(duty(expiring));
  const reopenedLate = await paused("transaction", (ops) => ops.some((op) => op.collection === "duties"), () => reopen(expiring), async () => {
    assert.equal(await sweepStaleUnread(ctx(), Date.now()), 3);
    assert.deepEqual(duty(expiring), dutyRow, "the sweep writes no duty");
  });
  assert.equal(reopenedLate.value.status, "queued");
  assert.deepEqual([duty(expiring).status, unreadFor(expiring)], ["queued", []]);

  // --- unread calls that fail -----------------------------------------------------------------
  //
  // The duty has moved by the time anything here runs. Whatever fails then, the transition stands:
  // the duty, its holder and its outcome are what they would be for a duty that is not a report.

  /**
   * Run `start` while `method` on `collection` fails, from the moment the transition's own write of
   * the duty has committed (or from the start, with `always`): the calls behind the unread rows, and
   * not those the transition itself needs.
   */
  async function failing(method, collection, start, { always = false } = {}) {
    let armed = always;
    const original = store[method];
    const transaction = store.transaction;
    store[method] = async (name, ...args) => {
      if (armed && name === collection) throw new Error("the datastore is away");
      return original(name, ...args);
    };
    store.transaction = async (ops) => {
      const result = await transaction(ops);
      if (ops.some((op) => op.collection === "duties" || op.collection === "duty_deletions")) armed = true;
      return result;
    };
    try {
      return await start();
    } finally {
      store[method] = original;
      store.transaction = transaction;
    }
  }
  const faults = [["query", "unread_reports"], ["put", "unread_reports"], ["delete", "unread_reports"], ["get", "projects"], ["query", "memberships"], ["get", "duties"]];
  for (const [method, collection] of faults) {
    const what = `${method} on ${collection}`;
    // An agent's finish.
    const byAgent = await file({ report: true });
    await claim(byAgent);
    assert.equal(holder(), byAgent);
    assert.equal((await failing(method, collection, () => finish(byAgent))).status, "done", what);
    assert.deepEqual([duty(byAgent).status, duty(byAgent).outcome_summary, duty(byAgent).report, holder()], ["done", "Levels remained steady.", true, null], what);
    assert.match(duty(byAgent).report_id, ULID);
    // Marked done by hand.
    const manual = await file({ report: true });
    assert.equal((await failing(method, collection, () => update(manual, { status: "done" }, "ann"))).status, "done", what);
    assert.ok(duty(manual).status === "done" && duty(manual).finished_at && duty(manual).report_id, what);
    // Reopened.
    const back = await finished();
    assert.equal((await failing(method, collection, () => reopen(back))).status, "queued", what);
    assert.deepEqual([duty(back).status, duty(back).outcome_summary, duty(back).reopen_count, duty(back).report_id], ["queued", null, 1, null], what);
    // Unflagged.
    const unflagged = await finished();
    assert.equal((await failing(method, collection, () => update(unflagged, { report: false }))).status, "done", what);
    assert.deepEqual([duty(unflagged).report, duty(unflagged).report_id], [false, null], what);
    // Removed.
    const gone = await finished();
    assert.deepEqual(await failing(method, collection, () => remove(gone)), { ok: true, deleted: gone }, what);
    assert.deepEqual([duty(gone), table("duty_deletions").has(gone)], [undefined, false], what);
  }
  // A filing whose put failed is not tried again, and neither it nor a clear or a removal ever throws.
  let puts = 0;
  const countedPut = store.put;
  store.put = (...args) => {
    puts++;
    return Promise.reject(new Error("the datastore is away"));
  };
  assert.deepEqual(await fileUnread(ctx(), { key: "board", owner_uid: "owner" }, { key: moved }, { reportId: movedId }), []);
  store.put = countedPut;
  assert.equal(puts, 1);
  assert.deepEqual(await failing("get", "projects", () => fileUnread(ctx(), { key: "board", owner_uid: "owner" }, { key: moved }, { reportId: movedId }), { always: true }), []);
  assert.equal(await failing("query", "unread_reports", () => clearUnread(ctx(), duty(moved)), { always: true }), 0);
  assert.equal(await failing("delete", "unread_reports", () => clearUnread(ctx(), duty(moved)), { always: true }), 0);
  assert.equal(await failing("query", "unread_reports", () => removeUnread(ctx(), duty(moved)), { always: true }), 0);
  assert.equal(await failing("delete", "unread_reports", () => removeUnread(ctx(), duty(moved)), { always: true }), 0);
  assert.deepEqual(unreadOf(movedId), everyone);

  // A clear whose delete failed, and the duty then finished again by a person: the old rows remain
  // under the old finish, which no list shows, and the new finish has its own.
  const stuck = await finished();
  const stuckId = duty(stuck).report_id;
  await failing("delete", "unread_reports", () => reopen(stuck));
  assert.deepEqual([duty(stuck).report_id, unreadOf(stuckId)], [null, everyone]);
  await update(stuck, { status: "done" }, "ann");
  assert.notEqual(duty(stuck).report_id, stuckId);
  assert.deepEqual([unreadOf(stuckId), unreadOf(duty(stuck).report_id)], [everyone, ["bob", "owner"]]);
  // Its removal takes every finish's rows with it.
  await remove(stuck);
  assert.deepEqual(unreadFor(stuck), []);

  // A filing does nothing on a board that is gone or going.
  await store.putOne("projects", "going", { owner_uid: "owner", name: "Going", created_at: BOARD_AT, removing: true });
  const loggedBefore = logged;
  assert.equal(await unreadCalls(async () => {
    assert.deepEqual(await fileUnread(ctx(), { key: "going", owner_uid: "owner" }, { key: moved }, { reportId: movedId }), []);
    assert.deepEqual(await fileUnread(ctx(), { key: "no-such-board", owner_uid: "owner" }, { key: moved }, { reportId: movedId }), []);
  }), 0);
  assert.equal(logged, loggedBefore, "and that is no failure to log");
  await store.delete("projects", ["going"]);

  // A run with no calls to spare files, clears and sweeps nothing, and the transition stands.
  const broke = await file({ report: true });
  await claimDuty(ctx(worker, RUN_RESERVE + 4), { duty_id: broke });
  assert.equal(await unreadCalls(async () => {
    assert.equal((await completeDuty(ctx(worker, RUN_RESERVE + 4), { duty_id: broke, outcome_summary: "Steady." })).status, "done");
    assert.equal(await clearUnread(ctx(worker, RUN_RESERVE + 1), duty(moved)), 0);
    assert.equal(await sweepStaleUnread(ctx(worker, RUN_RESERVE + 1), Date.now() + 2 * UNREAD_KEPT_MS), 0);
  }), 0);
  assert.deepEqual([duty(broke).status, holder(), unreadFor(broke)], ["done", null, []]);
  assert.match(duty(broke).report_id, ULID);
  assert.deepEqual((await fileUnread(ctx(worker, RUN_RESERVE + 5), { key: "board", owner_uid: "owner" }, { key: broke }, { reportId: duty(broke).report_id })).sort(), everyone);
  assert.equal(await clearUnread(ctx(worker, RUN_RESERVE + 2), { key: broke, report_id: duty(broke).report_id }), 3);

  // --- /reports/read --------------------------------------------------------------------------

  table("unread_reports").clear();
  const a = await finished();
  const b = await finished();
  const aId = duty(a).report_id;
  const bId = duty(b).report_id;

  // By id: the caller's rows and nobody else's, however the id is written.
  assert.deepEqual(await read("ann", { report_ids: [aId] }), { ok: true, removed: 1 });
  assert.deepEqual([unreadOf(aId), unreadOf(bId)], [["bob", "owner"], everyone]);
  assert.deepEqual(await read("ann", { report_ids: [aId] }), { ok: true, removed: 0 }, "read twice is read once");
  assert.deepEqual(await read("ann", { report_ids: [`owner:${aId}`, `bob:${bId}`, bId, ` ${bId} `, a, b] }), { ok: true, removed: 1 });
  assert.deepEqual([unreadOf(aId), unreadOf(bId)], [["bob", "owner"], ["bob", "owner"]]);
  // Reading one finish leaves a later finish of the same duty unread.
  await reopen(a);
  const aAgain = await again(a);
  assert.deepEqual(await read("bob", { report_ids: [aId] }), { ok: true, removed: 0 });
  assert.deepEqual(unreadOf(aAgain), everyone);
  // Someone who is on no board has only rows of their own to name.
  await seed("stranger", "board", [aAgain], Date.now(), () => a);
  assert.deepEqual(await read("stranger", { report_ids: [aAgain, bId] }), { ok: true, removed: 1 });
  assert.deepEqual(unreadOf(aAgain), everyone);
  // As many as 50 at once.
  const fifty = Array.from({ length: 50 }, (_, n) => `finish-${n}`);
  await seed("bob", "other", fifty);
  assert.deepEqual(await read("bob", { report_ids: fifty }), { ok: true, removed: 50 });

  // Only people, and only a body that says which.
  const before = rows().length;
  const submit = { ...worker, scope: "submit", tokenKey: "intake" };
  for (const caller of [worker, submit, { kind: "machine", machineId: "m" }]) {
    await assert.rejects(readReports(ctx(caller), { report_ids: [aAgain] }), { status: 403 });
    await assert.rejects(readReports(ctx(caller), { all: true }), { status: 403 });
  }
  const which = { status: 400, message: "send report_ids, or all: true" };
  for (const body of [{}, { all: false }, { all: "true" }, { all: 1 }, { project_id: "board" }, { report_ids: [aAgain], all: true }, { report_ids: null }, { duty_ids: [a] }, null, [], "all", 7]) {
    await assert.rejects(read("owner", body), which, JSON.stringify(body));
  }
  const list = { status: 400, message: "'report_ids' must be a list of 1 to 50 report ids" };
  for (const ids of [[], [...fifty, aAgain], aAgain, { 0: aAgain, length: 1 }]) await assert.rejects(read("owner", { report_ids: ids }), list, JSON.stringify(ids));
  await assert.rejects(read("owner", { report_ids: [aAgain, 7] }), { status: 400, message: "'report_ids[1]' must be a string" });
  await assert.rejects(read("owner", { report_ids: [aAgain, ""] }), { status: 400, message: "'report_ids[1]' is required" });
  await assert.rejects(read("owner", { report_ids: [aAgain, "x".repeat(65)] }), { status: 400, message: "'report_ids[1]' must be at most 64 characters" });
  assert.deepEqual(await read("owner", { report_ids: ["x".repeat(64)] }), { ok: true, removed: 0 });
  // A board filter that is not a short string is refused before any board is looked up.
  let lookups = 0;
  const originalGet = store.get;
  store.get = (...args) => {
    lookups++;
    return originalGet(...args);
  };
  for (const project_id of [{}, [], 7, true]) {
    await assert.rejects(read("owner", { all: true, project_id }), { status: 400, message: "'project_id' must be a string" }, JSON.stringify(project_id));
  }
  await assert.rejects(read("owner", { all: true, project_id: "" }), { status: 400, message: "'project_id' is required" });
  await assert.rejects(read("owner", { all: true, project_id: "b".repeat(65) }), { status: 400, message: "'project_id' must be at most 64 characters" });
  store.get = originalGet;
  assert.equal(lookups, 0);
  // A board the caller is not on.
  await assert.rejects(read("stranger", { all: true, project_id: "board" }), { status: 403 });
  await assert.rejects(read("owner", { all: true, project_id: "no-such-board" }), { status: 404 });
  assert.equal(rows().length, before, "a refused request removed nothing");

  // All of one board: that board's rows, the caller's only.
  await seed("owner", "other", ["elsewhere-1", "elsewhere-2"]);
  await seed("bob", "other", ["elsewhere-1"]);
  assert.deepEqual(await read("owner", { all: true, project_id: "board" }), { ok: true, removed: 2, more: false });
  assert.deepEqual([unreadOf(aAgain), unreadOf(bId)], [["ann", "bob"], ["bob"]]);
  assert.deepEqual(unreadOf("elsewhere-1"), ["bob", "owner"]);
  // All of them: every board's, and still only the caller's.
  await seed("owner", "board", ["one-more"]);
  assert.deepEqual(await read("owner", { all: true }), { ok: true, removed: 3, more: false });
  assert.ok(rows().every((r) => r.uid !== "owner"));
  assert.deepEqual(await read("owner", { all: true }), { ok: true, removed: 0, more: false });
  // More than a page says so, and the next request goes on.
  const others = rows().length;
  await seed("owner", "board", Array.from({ length: 201 }, (_, n) => `many-${n}`));
  assert.deepEqual(await read("owner", { all: true, project_id: "board" }), { ok: true, removed: 200, more: true });
  assert.deepEqual(await read("owner", { all: true }), { ok: true, removed: 1, more: false });
  assert.equal(rows().length, others, "everyone else's rows stayed");
  // Two requests for the same rows: each answers what it deleted itself.
  await seed("owner", "board", ["twice-1", "twice-2"]);
  const overlapped = {};
  overlapped.first = (await paused("delete", onUnread, () => read("owner", { all: true }), async () => {
    overlapped.second = await read("owner", { all: true });
  })).value;
  assert.deepEqual(overlapped, { second: { ok: true, removed: 2, more: false }, first: { ok: true, removed: 0, more: false } });

  // --- members and boards: nothing here is theirs ---------------------------------------------

  // A member removed, added again, given machines, and removed by two requests at once: no call to
  // `unread_reports`, and the person's rows are as they were.
  await seed("ann", "board", ["held-1", "held-2"]);
  const annRows = () => rows().filter((r) => r.uid === "ann").map((r) => r.key).sort();
  const annBefore = annRows();
  assert.ok(annBefore.length >= 3);
  assert.equal(await unreadCalls(async () => {
    assert.equal((await removeMember(ctx(), { project_id: "board", uid: "ann" })).removed, true);
    assert.equal((await addMember(ctx(), { project_id: "board", email: "ann@example.test" })).ok, true);
    assert.equal((await setMemberAgents(ctx(), { project_id: "board", uid: "ann", can_run_agents: true })).ok, true);
    await Promise.all([removeMember(ctx(), { project_id: "board", uid: "ann" }), removeMember(ctx(), { project_id: "board", uid: "ann" })]);
  }), 0);
  assert.deepEqual(annRows(), annBefore);
  // And is no longer among the people a report is unread for.
  const afterLeaving = await finished();
  assert.deepEqual(unreadFor(afterLeaving), ["bob", "owner"]);

  // A board deleted with unread rows: no call to `unread_reports`, and its rows are as they were. One
  // made again under the same id is another board: its rows say so.
  const boardRows = () => rows().filter((r) => r.project_id === "board").length;
  const left = boardRows();
  assert.ok(left >= 5);
  assert.equal(await unreadCalls(() => deleteProject(ctx(), { project_id: "board", confirm: "board" })), 0);
  assert.deepEqual([table("projects").has("board"), boardRows()], [false, left]);
  const AGAIN_AT = BOARD_AT + 1;
  await store.putOne("projects", "board", { owner_uid: "owner", name: "board again", created_at: AGAIN_AT });
  await store.putOne("memberships", "board:bob", { project_id: "board", uid: "bob", owner_uid: "owner", created_at: AGAIN_AT });
  const reborn = await file({ report: true });
  await update(reborn, { status: "done" });
  assert.deepEqual(rows().filter((r) => r.duty_id === reborn).map((r) => [r.uid, r.board_at]), [["bob", AGAIN_AT]]);
  assert.equal(boardRows(), left + 1);
  // A filing paused before its put while its board is deleted leaves nothing of its finish.
  const orphaned = await file({ report: true });
  let orphanedId;
  const lateOnGoneBoard = await paused("put", onUnread, () => update(orphaned, { status: "done" }), async () => {
    orphanedId = duty(orphaned).report_id;
    await deleteProject(ctx(), { project_id: "board", confirm: "board" });
  });
  assert.equal(lateOnGoneBoard.value.status, "done");
  assert.deepEqual([unreadOf(orphanedId), table("duties").has(orphaned)], [[], false]);

  // --- the clock ------------------------------------------------------------------------------

  // Rows finished more than 90 days ago are forgotten, a bounded number each run, whatever they are
  // of: a report still waiting, a removed member's, a deleted board's.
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
  assert.deepEqual(rows().map((r) => r.report_id).sort(), ["at-the-line", "recent"]);
  // 200 a run when nobody says otherwise.
  await seed("owner", "other", Array.from({ length: 201 }, (_, n) => `ancient-${n}`), now - UNREAD_KEPT_MS - 1);
  assert.equal(await sweepStaleUnread(ctx(), now), 200);
  assert.equal(await sweepStaleUnread(ctx(), now), 1);
}

try {
  await suite("moving");
  await suite("still");
} finally {
  Date.now = realNow;
}

say("Unread reports passed, on a clock that moves and on one that does not: a row is keyed by the finish it belongs to, never changes, and is deleted only by its reader, the end of its finish or its age, so no write that lands late touches a later finish; nothing unread can fail a transition; members and boards come and go without a call.");
