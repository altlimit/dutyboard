#!/usr/bin/env node
import assert from "node:assert/strict";
import { enqueueDuty, claimDuty, pollDuties, updateDuty, reopenDuty, resolveDuty, checkpointDuty, completeDuty, seedDuty, createNote, processNote, suggestDuty, getDuty, runnableDuties, handoffDuty, cancelDuty } from "../functions/src/duties.js";
import { createSchedule, updateSchedule } from "../functions/src/schedules.js";
import { createProject } from "../functions/src/projects.js";
import { pollMachine } from "../functions/src/machines.js";
import { delayLabel } from "../app/src/lib/duties.js";
import { testStore } from "./test-store.mjs";

const human = { kind: "human", uid: "owner" };
const worker = { kind: "agent", projectId: "board", defaultAgentId: "worker" };
const body = { project_id: "board", title: "Retry once", brief: "Check the result once", priority: "delayed", delay_seconds: 60 };
const baseTime = 1800000000000;
let now = baseTime;
const realNow = Date.now;
Date.now = () => now;
async function fixture() {
  const { store, table } = testStore();
  await store.putOne("projects", "board", { owner_uid: "owner", name: "Board" });
  const ctx = (caller = human) => ({ caller, defaultAgentId: caller.defaultAgentId, store, cfg: {}, env: {}, publish: async () => {} });
  return { store, table, ctx, row: id => table("duties").get(id) };
}
try {
  const { store, table, ctx, row } = await fixture();
  for (const delay_seconds of [undefined, null, "", "60", true, false, {}, [], 0, -1, 1.1, Infinity, NaN, 31536001, Number.MAX_SAFE_INTEGER + 1]) {
    await assert.rejects(() => enqueueDuty(ctx(), { ...body, delay_seconds }), { status: 400 });
  }
  for (const priority of ["next", "backlog", "immediate_blocker"]) {
    await assert.rejects(() => enqueueDuty(ctx(), { ...body, priority }), { status: 400 });
  }
  for (const eligible_at of [null, 0, now, now + 1000]) {
    await assert.rejects(() => enqueueDuty(ctx(), { ...body, eligible_at }), { status: 400 });
  }
  for (const kind of ["setup", "rules", "roster", "retro"]) {
    await assert.rejects(() => enqueueDuty(ctx(), { ...body, kind }), { status: 400 });
  }
  assert.throws(() => seedDuty({ key: "board" }, { title: "Internal", kind: "work", priority: "delayed" }));
  assert.throws(() => seedDuty({ key: "board" }, { fields: { eligible_at: now + 1000 } }));
  for (const seconds of [1, 31536000]) {
    const filed = await enqueueDuty(ctx(), { ...body, delay_seconds: seconds });
    assert.equal(filed.eligible_at, now + seconds * 1000);
    assert.equal(row(filed.duty_id).created_at, now);
    assert.equal(row(filed.duty_id).prio_rank, 1);
    await store.delete("duties", [filed.duty_id]);
  }
  await assert.rejects(() => enqueueDuty(ctx(), { ...body, priority: "next", delay_seconds: undefined }), { status: 400 });
  const held = await enqueueDuty(ctx(), { project_id: "board", title: "Held", brief: "Work" });
  await claimDuty(ctx(worker), { duty_id: held.duty_id });
  const delayed = await enqueueDuty(ctx(worker), { ...body, external_ref: "retry-1", spawned_by: held.duty_id });
  assert.equal(row(held.duty_id).status, "active");
  assert.equal(delayed.blocked_duty_id, null);
  now += 1000;
  const duplicate = await enqueueDuty(ctx(worker), { ...body, delay_seconds: 500, external_ref: "retry-1" });
  assert.equal(duplicate.duty_id, delayed.duty_id);
  assert.equal(duplicate.eligible_at, delayed.eligible_at);
  assert.equal(duplicate.delay_seconds, 60);
  const twins = await Promise.all([1, 2].map(() => enqueueDuty(ctx(worker), { ...body, external_ref: "racing-file" })));
  assert.equal(twins[0].duty_id, twins[1].duty_id);
  assert.equal(twins[0].eligible_at, twins[1].eligible_at);
  await store.delete("duties", [twins[0].duty_id]);
  const before = structuredClone(row(delayed.duty_id));
  now = delayed.eligible_at - 1;
  assert.equal((await pollDuties(ctx(worker), {})).runnable_duties.length, 0);
  const agentsBefore = structuredClone([...table("agents")]);
  await assert.rejects(() => claimDuty(ctx(worker), { duty_id: delayed.duty_id }), e => e.status === 409 && e.details.eligible_at === delayed.eligible_at);
  assert.deepEqual(row(delayed.duty_id), before);
  assert.deepEqual([...table("agents")], agentsBefore);
  await completeDuty(ctx(worker), { duty_id: held.duty_id, outcome_summary: "Done" });
  for (const boundary of [delayed.eligible_at, delayed.eligible_at + 1]) {
    now = boundary;
    const polled = (await pollDuties(ctx(worker), {})).runnable_duties[0];
    assert.equal(polled.id, delayed.duty_id);
    assert.equal(polled.eligible_at, delayed.eligible_at);
  }
  now = delayed.eligible_at;
  assert.equal((await claimDuty(ctx(worker), { duty_id: delayed.duty_id })).duty.eligible_at, delayed.eligible_at);
  await checkpointDuty(ctx(worker), { duty_id: delayed.duty_id, message: "Need answer", set_status: "needs_decision" });
  await resolveDuty(ctx(), { duty_id: delayed.duty_id, resolution_text: "Continue" });
  assert.equal(row(delayed.duty_id).eligible_at, delayed.eligible_at);
  await updateDuty(ctx(), { duty_id: delayed.duty_id, status: "done" });
  await assert.rejects(() => reopenDuty(ctx(), { duty_id: delayed.duty_id, note: "Again", priority: "delayed", delay_seconds: 1 }));
  await reopenDuty(ctx(), { duty_id: delayed.duty_id, note: "Again" });
  assert.equal(row(delayed.duty_id).eligible_at, null);
  assert.equal(row(delayed.duty_id).delay_seconds, null);

  const fresh = await enqueueDuty(ctx(), body);
  await store.putOne("duties", fresh.duty_id, { ...row(fresh.duty_id), prio_rank: 0.5 });
  await updateDuty(ctx(), { duty_id: fresh.duty_id, title: "Retained", priority: "delayed" });
  assert.equal(row(fresh.duty_id).prio_rank, 0.5);
  assert.equal(row(fresh.duty_id).eligible_at, fresh.eligible_at);
  for (const fields of [{ delay_seconds: 1 }, { delay_seconds: null }, { eligible_at: 0 }]) {
    await assert.rejects(() => updateDuty(ctx(), { duty_id: fresh.duty_id, ...fields }), { status: 400 });
  }
  await updateDuty(ctx(), { duty_id: fresh.duty_id, status: "needs_decision" });
  await resolveDuty(ctx(), { duty_id: fresh.duty_id, resolution_text: "Continue" });
  assert.equal(row(fresh.duty_id).priority, "immediate_blocker");
  await updateDuty(ctx(), { duty_id: fresh.duty_id, title: "Preserve pending delay after resolution" });
  assert.equal(row(fresh.duty_id).eligible_at, fresh.eligible_at);
  await assert.rejects(() => claimDuty(ctx(worker), { duty_id: fresh.duty_id }), /delayed until/);
  await updateDuty(ctx(), { duty_id: fresh.duty_id, priority: "next" });
  assert.equal(row(fresh.duty_id).eligible_at, null);
  await assert.rejects(() => updateDuty(ctx(), { duty_id: fresh.duty_id, priority: "delayed" }), { status: 400 });
  await assert.rejects(() => enqueueDuty(ctx({ kind: "human", uid: "outsider" }), body), { status: 403 });
  await assert.rejects(() => getDuty(ctx({ ...worker, projectId: "other" }), { duty_id: fresh.duty_id }), { status: 404 });

  const scheduleBody = { ...body, cron: "0 9 * * *", tz: "UTC" };
  await assert.rejects(() => createSchedule(ctx(), scheduleBody), { status: 400 });
  const { delay_seconds, ...standard } = scheduleBody;
  await assert.rejects(() => createSchedule(ctx(), standard), { status: 400 });
  const schedule = (await createSchedule(ctx(), { ...standard, priority: "next" })).schedule;
  for (const fields of [{ priority: "delayed" }, { delay_seconds: 60 }, { eligible_at: now }]) {
    await assert.rejects(() => updateSchedule(ctx(), { schedule_id: schedule.schedule_id, ...fields }), { status: 400 });
  }

  const cancelled = await enqueueDuty(ctx(), body);
  await cancelDuty(ctx(), { duty_id: cancelled.duty_id, reason: "No longer needed" });
  assert.equal(row(cancelled.duty_id).eligible_at, cancelled.eligible_at);
  await reopenDuty(ctx(), { duty_id: cancelled.duty_id, note: "Retry normally" });
  assert.equal(row(cancelled.duty_id).eligible_at, null);

  // Old rows are immediately eligible; malformed delayed rows fail closed.
  const f = await fixture();
  for (const [id, fields] of Object.entries({ legacy: {}, missing: { priority: "delayed" }, string: { eligible_at: "1800000000000" }, broken: { priority: "delayed", eligible_at: now - 1, delay_seconds: 0 } })) {
    await f.store.putOne("duties", id, { project_id: "board", owner_uid: "owner", status: "queued", priority: "next", prio_rank: 1, created_at: now, ...fields });
  }
  assert.deepEqual((await runnableDuties(f.ctx(), "board", null, 10)).map(d => d.key), ["legacy"]);
  for (const id of ["missing", "string", "broken"]) await assert.rejects(() => claimDuty(f.ctx(worker), { duty_id: id }), { status: 409 });

  // The final ready backlog must not be hidden by 499 future duties across pages.
  const q = await fixture();
  for (let i = 0; i < 499; i++) await q.store.putOne("duties", `future-${i}`, { project_id: "board", owner_uid: "owner", status: "queued", priority: "delayed", prio_rank: 1, delay_seconds: 60, eligible_at: now + 60000, created_at: i });
  await q.store.putOne("duties", "ready", { project_id: "board", owner_uid: "owner", status: "queued", priority: "backlog", prio_rank: 2, created_at: 500 });
  await q.store.putOne("duties", "foreign", { project_id: "other", status: "queued", priority: "next", prio_rank: 0, created_at: 0 });
  const query = q.store.query;
  let reads = 0, pages = 0;
  const scanTime = now;
  q.store.query = async (collection, request) => {
    const answer = await query(collection, request);
    if (collection === "duties" && request.order?.[0]?.field === "prio_rank") {
      assert.ok(request.limit <= 500 - reads);
      reads += answer.rows.length;
      pages++;
      now = scanTime + 60000; // crossing the deadline mid-scan must not change this evaluation
    }
    return answer;
  };
  assert.deepEqual((await runnableDuties(q.ctx(), "board", null, 1)).map(d => d.key), ["ready"]);
  now = scanTime;
  assert.equal(reads, 500);
  assert.ok(pages > 1 && pages <= 50);
  q.store.query = query;
  await q.store.putOne("machine_links", "board:m1", { project_id: "board", machine_id: "m1", agent_prefix: "machine" });
  const machine = { kind: "agent", projectId: "board", machineId: "m1", ownerUid: "owner", agentPrefix: "machine", defaultAgentId: "machine/1", machineRow: { name: "M", cli_version: "2.39.0" } };
  const polled = await pollMachine(q.ctx(machine), { limit: 1 });
  assert.equal(polled.server_now, now);
  assert.equal(polled.boards[0].next_eligible_at, now + 60000);
  assert.equal(polled.boards[0].runnable[0].duty_id, "ready");
  now += 60000;
  const elapsed = await pollMachine(q.ctx(machine), { limit: 1 });
  assert.equal(elapsed.boards[0].next_eligible_at, null);
  assert.equal(elapsed.boards[0].runnable[0].duty_id, "future-0");

  // Age still orders elapsed delayed/Next; the other claim gates still apply.
  const order = await fixture();
  const entries = [
    ["blocker", 0, 5, {}], ["resumed", 0.5, 4, {}], ["delay", 1, 1, { priority: "delayed", eligible_at: now, delay_seconds: 1 }],
    ["next", 1, 2, {}], ["backlog", 2, 0, {}], ["reserved", 0, 0, { reserved_for: "someone-else" }],
    ["unapproved", 0, 0, { approval_required: true }], ["affinity", 0, 0, { affinity: { machine_id: "elsewhere", at: now } }],
  ];
  for (const [id, rank, age, fields] of entries) await order.store.putOne("duties", id, { project_id: "board", owner_uid: "owner", status: "queued", priority: "next", prio_rank: rank, created_at: age, ...fields });
  assert.deepEqual((await runnableDuties(order.ctx(worker), "board", "worker", 10)).map(d => d.key), ["blocker", "resumed", "delay", "next", "backlog"]);
  await order.store.putOne("duties", "setup", { project_id: "board", status: "queued", kind: "setup", priority: "next", prio_rank: 1, created_at: 10 });
  assert.deepEqual((await runnableDuties(order.ctx(worker), "board", "worker", 10)).map(d => d.key), ["setup"]);

  // Suggestions start their clock when filed, and approval never resets it.
  const n = await fixture();
  const note = await createNote(n.ctx(), { project_id: "board", title: "Idea", brief: "Retry" });
  const review = await processNote(n.ctx(), { note_id: note.duty_id });
  await claimDuty(n.ctx(worker), { duty_id: review.duty_id });
  const suggestion = await suggestDuty(n.ctx(worker), { ...body, source_note_ids: [note.duty_id] });
  assert.equal(suggestion.status, "needs_decision");
  await assert.rejects(() => claimDuty(n.ctx(worker), { duty_id: suggestion.duty_id }));
  await resolveDuty(n.ctx(), { duty_id: suggestion.duty_id, approve: true, resolution_text: "Approved" });
  assert.equal(n.row(suggestion.duty_id).eligible_at, suggestion.eligible_at);
  await assert.rejects(() => claimDuty(n.ctx({ ...worker, defaultAgentId: "second" }), { duty_id: suggestion.duty_id }), /delayed until/);
  now = suggestion.eligible_at;
  assert.equal((await claimDuty(n.ctx({ ...worker, defaultAgentId: "second" }), { duty_id: suggestion.duty_id })).duty.eligible_at, now);

  const lateApproval = await suggestDuty(n.ctx(worker), { ...body, delay_seconds: 1, source_note_ids: [note.duty_id], external_ref: "late-approval" });
  now = lateApproval.eligible_at + 1;
  await assert.rejects(() => claimDuty(n.ctx({ ...worker, defaultAgentId: "third" }), { duty_id: lateApproval.duty_id }), { status: 409 });
  await resolveDuty(n.ctx(), { duty_id: lateApproval.duty_id, approve: true, resolution_text: "Approved after expiry" });
  assert.equal((await claimDuty(n.ctx({ ...worker, defaultAgentId: "third" }), { duty_id: lateApproval.duty_id })).duty.eligible_at, lateApproval.eligible_at);

  const team = await fixture();
  await createProject(team.ctx(), { project_id: "team", name: "Team", profile: { type: "webapp" }, roster: "auto" });
  await team.store.delete("duties", [...team.table("duties").keys()]);
  const routed = await enqueueDuty(team.ctx(), { ...body, project_id: "team", delay_seconds: 1 });
  now = routed.eligible_at;
  const officer = { ...worker, projectId: "team" };
  await claimDuty(team.ctx(officer), { duty_id: routed.duty_id });
  await handoffDuty(team.ctx(officer), { duty_id: routed.duty_id, to_role: "engineer", note: "Build and test" });
  assert.equal(team.row(routed.duty_id).eligible_at, routed.eligible_at);
  assert.equal(team.row(routed.duty_id).delay_seconds, 1);

  assert.equal(delayLabel({ priority: "delayed", eligible_at: now + 1 }, now), "Available in 1s");
  assert.equal(delayLabel({ priority: "delayed", eligible_at: now }, now), "Delay elapsed");
  assert.match(delayLabel({ priority: "delayed" }, now), /Invalid/);
  console.log(`Delayed: strict validation, server deadlines, idempotency, boundaries, transitions, permissions, approval, ordering, ${pages} bounded pages/500 rows, machine hints and display passed.`);
} finally {
  Date.now = realNow;
}
