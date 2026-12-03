import assert from "node:assert/strict";
import { claimDuty, checkpointDuty, completeDuty, pollDuties, pollQueue, runDueNoteReviews, runnableDuties, updateDuty } from "../functions/src/duties.js";
import { writeBoard } from "../functions/src/board-write.js";
import { putDuty, writeDutyOps } from "../functions/src/duty-write.js";
import { RUN_RESERVE } from "../functions/src/budget.js";
import { countCalls, interleaveStoreCall, testStore } from "./test-store.mjs";

const { store, table } = testStore();
const events = [];
const ctx = { store, env: {}, cfg: {}, caller: { kind: "human", uid: "owner" }, publish: async (_, id, event) => events.push([id, event.status]) };
await store.putOne("projects", "board", { owner_uid: "owner" });
const now = Date.now();
const row = { project_id: "board", owner_uid: "owner", priority: "next", prio_rank: 1, created_at: 1, status: "blocked" };
const seed = (key, fields) => store.putOne("duties", key, { ...row, ...fields });
const poll = (when = now) => runnableDuties(ctx, "board", "worker", 3, null, when);
const ids = (rows) => rows.map(r => r.key);
await seed("only-queued", { status: "queued" });
assert.deepEqual(ids(await poll()), ["only-queued"]);
table("duties").delete("only-queued");
for (const [key, fields] of Object.entries({
  deploy: { waiting_on: "deploy" }, children: { waiting_on: "children" }, target: { waiting_for: "workflow" },
  decision: { status: "needs_decision" }, reserved: { reserved_for: "another" }, linked: { blocked_by: "ordinary" },
  ordinary: { status: "queued", priority: "backlog", prio_rank: 2 },
})) await seed(key, fields);
for (let i = 0; i < 492; i++) await seed(`waiting-${i}`, { waiting_on: "children" });
await seed("plain", { created_at: 2 });
assert.deepEqual(ids(await poll()), ["ordinary"]);
assert.equal(table("duties").get("plain").status, "blocked");
await updateDuty(ctx, { duty_id: "ordinary", title: "Still queued" });
assert.equal(table("duties").get("linked").status, "blocked");
await claimDuty(ctx, { duty_id: "ordinary", agent_id: "other" });

assert.deepEqual(ids(await poll()), []);
assert.equal((await pollDuties(ctx, { project_id: "board", agent_id: "other" })).active_duty.id, "ordinary");
assert.equal(table("duties").get("plain").status, "blocked");
await seed("first-plain", { created_at: 0 });
await seed("old-blocker", { status: "done" });
await seed("repair", { blocked_by: "old-blocker" });
await pollDuties(ctx, { project_id: "board", agent_id: "other" });
assert.equal(table("duties").get("repair").status, "blocked", "a busy caller cannot repair a link by polling");
assert.deepEqual(ids(await poll()), ["repair"], "an idle caller can repair a terminal link while another agent is active");
await updateDuty(ctx, { duty_id: "repair", status: "done" });
await updateDuty(ctx, { duty_id: "first-plain", status: "needs_decision" });
await updateDuty(ctx, { duty_id: "ordinary", status: "needs_decision" });

const queuedWake = ops => ops.some(op => op.collection === "duties" && op.key === "plain" && op.data?.status === "queued");
// The other poll wakes, claims and re-parks the same legacy duty before the stale write commits.
const stale = await interleaveStoreCall(store, "transaction", queuedWake, poll, async () => {
  assert.deepEqual(ids(await poll()), ["plain"]);
  await claimDuty(ctx, { duty_id: "plain", agent_id: "worker" });
  await checkpointDuty(ctx, { duty_id: "plain", agent_id: "worker", set_status: "blocked", message: "Still waiting" });
});
assert.deepEqual(stale.value, []);
assert.equal(events.filter(([id, status]) => id === "plain" && status === "queued").length, 1);
const parked = table("duties").get("plain");
assert.equal(parked.status, "blocked");
assert.equal(parked.holder, null);
assert.equal(table("agents").get("board:worker").active_duty_id, null);
await updateDuty(ctx, { duty_id: "plain", title: "Edited after parking" });
await writeBoard(ctx, "board", () => ({ set: { last_duty_finished_at: parked.parked_at } }));
const due = parked.parked_at + 3_600_000;
assert.deepEqual(ids(await poll(due - 1)), []);
assert.deepEqual(ids(await poll(due)), ["plain"]);

// A changed dependency wins over a stale manual completion and all its side effects.
await updateDuty(ctx, { duty_id: "ordinary", status: "active" });
const finish = () => updateDuty(ctx, { duty_id: "ordinary", status: "done" });
const changed = await interleaveStoreCall(store, "transaction",
  ops => ops.some(op => op.collection === "duties" && op.key === "linked"), finish,
  () => updateDuty(ctx, { duty_id: "linked", status: "needs_decision" }));
assert.equal(changed.error?.status, 409);
assert.equal(table("duties").get("ordinary").status, "active");
await finish();
assert.equal(table("duties").get("linked").status, "needs_decision");

await updateDuty(ctx, { duty_id: "plain", status: "done" });
await seed("legacy-link", { blocked_by: "ordinary" });
await updateDuty(ctx, { duty_id: "ordinary", title: "Polish the summary" });
assert.equal(table("duties").get("legacy-link").status, "blocked");
await seed("foreign-link", { blocked_by: "foreign" });
await seed("foreign", { project_id: "another", status: "done" });
const reopened = await interleaveStoreCall(store, "transaction",
  ops => ops.some(op => op.collection === "duties" && op.key === "legacy-link"), poll,
  () => updateDuty(ctx, { duty_id: "ordinary", status: "queued" }));
assert.deepEqual(ids(reopened.value), ["ordinary"]);
assert.equal(table("duties").get("legacy-link").status, "blocked");
await seed("deploy-link", { blocked_by: "ordinary", waiting_on: "deploy" });
await updateDuty(ctx, { duty_id: "ordinary", status: "failed" });
assert.equal(table("duties").get("deploy-link").status, "blocked");
assert.equal(table("duties").get("legacy-link").status, "queued");
await updateDuty(ctx, { duty_id: "legacy-link", status: "done" });
await seed("old-failed-link", { blocked_by: "ordinary" });
assert.deepEqual(ids(await poll()), ["old-failed-link"]);
assert.equal(table("duties").get("old-failed-link").blocked_by, null);
assert.equal(table("duties").get("foreign-link").status, "blocked");

await seed("child", { parent_id: "deploy-link", status: "queued" });
await seed("deploy-link", { waiting_on: "deploy", blocked_by: "child" });
await completeDuty(ctx, { duty_id: "child", outcome_summary: "Finished" });
assert.equal(table("duties").get("deploy-link").waiting_on, "deploy");
await updateDuty(ctx, { duty_id: "old-failed-link", status: "done" });
await seed("missing", { blocked_by: "gone" });
assert.deepEqual(ids(await poll()), []);
await seed("fresh", { holder: "stale-holder", lane: "stale-lane", wake_at: 5, waiting_rev: 4 });
const checkIndex = store.ensureUniqueIndex;
store.ensureUniqueIndex = async () => false;
await assert.rejects(poll, { status: 503 });
assert.equal(table("duties").get("fresh").status, "blocked");
store.ensureUniqueIndex = checkIndex;
assert.deepEqual(ids(await poll()), ["fresh"]);

for (const field of ["holder", "lane", "wake_at", "waiting_rev", "parked_at"]) assert.equal(table("duties").get("fresh")[field], null);

// Two legacy pieces take consecutive idle turns, even on a two-lane board.
await writeBoard(ctx, "board", () => ({ set: { runner: { parallel: 2 } } }));
await seed("next-piece", { created_at: 2 });
await claimDuty(ctx, { duty_id: "fresh", agent_id: "worker" });
assert.deepEqual(ids(await poll()), []);
await completeDuty(ctx, { duty_id: "fresh", outcome_summary: "Landed prerequisite" });
assert.deepEqual(ids(await poll()), ["next-piece"]);
await claimDuty(ctx, { duty_id: "next-piece", agent_id: "worker" });
await checkpointDuty(ctx, { duty_id: "next-piece", set_status: "blocked", message: "One more prerequisite" });
assert.deepEqual(ids(await poll()), []);
const stamp = table("duties").get("next-piece").parked_at;
await seed("progress", { status: "queued" });
const clock = Date.now;
try {
  Date.now = () => stamp + 1;
  await updateDuty(ctx, { duty_id: "progress", status: "failed" });
} finally {
  Date.now = clock;
}
assert.deepEqual(ids(await poll(stamp + 1)), ["next-piece"]);
assert.equal(table("duties").get("next-piece").parked_at, null);
await updateDuty(ctx, { duty_id: "next-piece", status: "done" });

// The parent may stop waiting after eligibility was checked but before the promotion writes.
await seed("root", { waiting_on: "children", delivery_group: { machine_id: "m", phase: "open", members: ["piece"] } });
await seed("piece", { delivery_parent_id: "root", delivery_machine_id: "m", delivery_protocol: 1 });
const machine = { ...ctx, caller: { kind: "agent", projectId: "board", machineId: "m" } };
const groupedPoll = () => runnableDuties(machine, "board", "worker", 3, null, now, true);
const closeParent = () => writeDutyOps(ctx, putDuty(table("duties").get("root"), { status: "needs_decision" }));
const race = await interleaveStoreCall(store, "transaction",
  ops => ops.some(op => op.collection === "duties" && op.key === "piece"), groupedPoll, closeParent);
assert.deepEqual(race.value, []);
assert.deepEqual(await groupedPoll(), []);
assert.equal(table("duties").get("piece").status, "blocked");

// Work may arrive, or get claimed, after the first empty queue read.
await seed("late-park", {});
const blockedPage = (collection, request) => collection === "duties" && request.where?.some(w => w.field === "status" && w.value === "blocked");
const filed = await interleaveStoreCall(store, "query", blockedPage, poll, () => seed("arrived", { status: "queued" }));
assert.deepEqual(ids(filed.value), ["arrived"]);
assert.equal(table("duties").get("late-park").status, "blocked");
await updateDuty(ctx, { duty_id: "arrived", status: "needs_decision" });
const claimed = await interleaveStoreCall(store, "query", blockedPage, poll, async () => {
  await updateDuty(ctx, { duty_id: "arrived", status: "queued" });
  await claimDuty(ctx, { duty_id: "arrived", agent_id: "worker" });
});
assert.deepEqual(claimed.value, []);
assert.equal(table("duties").get("late-park").status, "blocked");

// A board edit and a later finish survive a delayed writer that retries its board revision.
await seed("other-finish", { status: "queued" });
const watermark = Date.now() + 10;
const concurrent = await interleaveStoreCall(store, "transaction", ops => ops.some(op => op.collection === "projects"),
  () => completeDuty(ctx, { duty_id: "arrived", outcome_summary: "First" }), async () => {
    await writeBoard(ctx, "board", () => ({ set: { name: "Edited" } }));
    const saved = Date.now;
    Date.now = () => watermark;
    try {
      await completeDuty(ctx, { duty_id: "other-finish", outcome_summary: "Second" });
    } finally {
      Date.now = saved;
    }
  });
assert.equal(concurrent.value?.ok, true);
assert.equal(table("projects").get("board").last_duty_finished_at, watermark);
assert.equal(table("projects").get("board").name, "Edited");
await seed("human-park", { status: "queued" });
await updateDuty(ctx, { duty_id: "human-park", status: "blocked" });
assert.ok(table("duties").get("human-park").parked_at);
await updateDuty(ctx, { duty_id: "human-park", status: "queued" });
assert.equal(table("duties").get("human-park").parked_at, null);

// Run an idle poll with each possible small remaining budget. Even the request
// that can afford the read but cannot settle the wake must preserve the reserve.
for (let room = 0; room <= 32; room++) {
  const fixture = testStore();
  const board = { key: "board", owner_uid: "owner" };
  await fixture.store.putOne("duties", "retry", { ...row, blocked_by: "done" });
  await fixture.store.putOne("duties", "done", { ...row, status: "done" });
  const meter = countCalls(fixture.store);
  const limited = { ...ctx, store: fixture.store, budget: { left: () => RUN_RESERVE + room - meter.calls },
    publish: async () => { meter.calls += 8; } }; // live channels plus cold webhook settings and task
  const queue = await pollQueue(limited, board, "worker", 1, now, false);
  assert.deepEqual(queue.rows, []);
  await queue.retry();
  assert.ok(meter.calls <= room, `spent ${meter.calls} with room for ${room}`);
  if (room === 32) assert.equal(fixture.table("duties").get("retry").status, "queued");
}
const spent = { ...ctx, budget: { left: () => RUN_RESERVE } };
const deferred = await runDueNoteReviews(spent, { project: { key: "board", notes_auto_due_at: 1, profile: { notes: { auto_suggest_hours: 1 } } } });
assert.equal(deferred.checked, 0, "the machine's due review defers when its budget is spent");

console.log("Blocked retry: two-lane drain, busy poll, 500-row paging, park and finish timestamps, stale reclaim, blocker and delivery root races passed.");
