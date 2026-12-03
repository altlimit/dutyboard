import assert from "node:assert/strict";
import { attachToDuty } from "../functions/src/attachments.js";
import { RUN_RESERVE } from "../functions/src/budget.js";
import {
  checkpointDuty, claimDuty, createNote, deleteDuty, DUTY_DELETIONS, enqueueDuty, quietDuty,
  reopenDuty, reportUsage, sweepDutyDeletions, sweepExpiredDuties, updateDuty,
} from "../functions/src/duties.js";
import { DUTY_LOCKS } from "../functions/src/duty-write.js";
import { NOTE_LOCKS } from "../functions/src/note-write.js";
import { deleteProject } from "../functions/src/projects.js";
import { createSchedule, runDueSchedules } from "../functions/src/schedules.js";
import { interleaveStoreCall, testStore } from "./test-store.mjs";

const board = "removal";
const owner = { kind: "human", uid: "owner", name: "Owner" };

async function fixture({ kind = "work", expired = false } = {}) {
  const { store, table } = testStore();
  await store.putOne("projects", board, { owner_uid: owner.uid, name: "Removal" });
  const blobs = [];
  const search = [];
  const events = [];
  const ctx = {
    store, caller: owner, cfg: { blobInstance: "files", searchInstance: "search" },
    env: {
      blob: { uploadUrl: async () => ({ id: "evidence" }), delete: async (_, ids) => blobs.push(...ids) },
      search: { delete: async (_, __, ids) => search.push(...ids) },
    },
    publish: async (_, id, event) => events.push({ id, ...event }),
  };
  const make = kind === "note" ? createNote : enqueueDuty;
  const { duty_id: id } = await make(ctx, { project_id: board, title: "Evidence", brief: "Keep the record." });
  await checkpointDuty(ctx, { duty_id: id, message: "Original thread." });
  await attachToDuty(ctx, { duty_id: id, name: "evidence.txt", size: 12 });
  await store.putOne("duty_usage", id, { project_id: board, ms: 1000 });
  if (expired) {
    await updateDuty(ctx, { duty_id: id, status: "done" });
    await store.putOne("duties", id, { ...table("duties").get(id), expires_at: Date.now() - 1 });
  }
  const thread = () => [...table("threads").values()].filter((row) => row.duty_id === id);
  const files = () => [...table("attachments").values()].filter((row) => row.duty_id === id);
  const snapshot = () => structuredClone({
    duty: table("duties").get(id), thread: thread(), files: files(), usage: table("duty_usage").get(id),
    blobs, search, pending: table(DUTY_DELETIONS).get(id),
  });
  return { ...ctx, ctx, table, id, thread, files, snapshot, blobs, search, events };
}

const reopen = (f) => reopenDuty(f.ctx, { duty_id: f.id, note: "Keep it and its record." });
const remove = (f, ctx = f.ctx) => deleteDuty(ctx, { duty_id: f.id });
const expiring = (f) => (ops) => ops.some(op => op.collection === DUTY_DELETIONS && op.key === f.id);

{
  const f = await fixture({ expired: true });
  let reopened;
  const stale = await interleaveStoreCall(f.store, "transaction", expiring(f), () => sweepExpiredDuties(f.ctx), async () => {
    await reopen(f);
    reopened = f.snapshot();
    assert.equal(reopened.duty.status, "queued");
    assert.equal(reopened.thread.length, 2);
  });
  assert.equal(stale.value, 0);
  assert.deepEqual(f.snapshot(), reopened, "a lost expiry touches none of the reopened duty's data");
}
{
  const f = await fixture({ expired: true });
  let reopened;
  const stale = await interleaveStoreCall(f.store, "transaction", expiring(f), () => remove(f), async () => {
    await reopen(f);
    reopened = f.snapshot();
  });
  assert.equal(stale.error?.status, 409);
  assert.deepEqual(f.snapshot(), reopened, "the owner must retry after a competing reopen");
}
{
  const f = await fixture({ expired: true });
  const duplicate = await interleaveStoreCall(f.store, "transaction", expiring(f), () => remove(f), async () => {
    assert.equal(await sweepExpiredDuties(f.ctx), 1);
  });
  assert.equal(duplicate.value?.deleted, f.id, "a competing remover already completed the requested deletion");
  assert.deepEqual(f.blobs, ["evidence"]);
  assert.equal(f.events.filter(event => event.status === "deleted").length, 1);
}
{
  const f = await fixture({ expired: true });
  const reopenWrite = (ops) => ops.some(op => op.collection === "duties" && op.key === f.id && op.data?.status === "queued");
  const stale = await interleaveStoreCall(f.store, "transaction", reopenWrite, () => reopen(f), async () => {
    assert.equal(await sweepExpiredDuties(f.ctx), 1);
  });
  assert.equal(stale.error?.status, 409, "a reopen cannot commit after deletion acquired the revision");
  assert.equal(f.table("duties").get(f.id), undefined);
  assert.deepEqual(f.thread(), []);
  assert.deepEqual(f.blobs, ["evidence"]);
}
{
  const f = await fixture({ expired: true });
  const firstThreadPage = (collection) => collection === "threads";
  const result = await interleaveStoreCall(f.store, "delete", firstThreadPage, () => sweepExpiredDuties(f.ctx), async () => {
    assert.ok(f.table(DUTY_DELETIONS).has(f.id), "cleanup has durable ownership before its first delete");
    assert.equal(f.table("duties").get(f.id), undefined);
    assert.equal(f.thread().length, 1, "no destructive work has begun");
    await assert.rejects(() => reopen(f), { status: 404 });
  });
  assert.equal(result.value, 1);
  assert.equal(f.table(DUTY_DELETIONS).has(f.id), false);
}
for (const { kind, lock } of [{ kind: "work", lock: DUTY_LOCKS }, { kind: "note", lock: NOTE_LOCKS }]) {
  const f = await fixture({ kind });
  const before = f.snapshot();
  const ensure = f.store.ensureUniqueIndex;
  f.store.ensureUniqueIndex = async (name, fields) => name === lock ? false : ensure(name, fields);
  await assert.rejects(() => remove(f), { status: 503 });
  assert.deepEqual(f.snapshot(), before, `an unavailable ${kind} guard changes no retained data`);
  f.store.ensureUniqueIndex = ensure;
  assert.equal((await remove(f)).deleted, f.id);
  assert.deepEqual(f.files(), []);
  assert.deepEqual(f.blobs, ["evidence"]);
}
{
  const f = await fixture({ kind: "note" });
  let edited;
  const stale = await interleaveStoreCall(f.store, "transaction", expiring(f), () => remove(f), async () => {
    await updateDuty(f.ctx, { duty_id: f.id, title: "Keep this edited note" });
    edited = f.snapshot();
  });
  assert.equal(stale.error?.status, 409);
  assert.deepEqual(f.snapshot(), edited);
}
{
  const f = await fixture();
  const before = f.snapshot();
  const ensure = f.store.ensureUniqueIndex;
  f.store.ensureUniqueIndex = async (name, fields) => name === DUTY_LOCKS ? false : ensure(name, fields);
  await assert.rejects(() => deleteProject(f.ctx, { project_id: board, confirm: board }), { status: 503 });
  assert.deepEqual(f.snapshot(), before, "a refused board deletion leaves the duty and its data");
}
for (const resume of ["owner", "clock"]) {
  const f = await fixture();
  for (let n = 0; n < 1000; n++) {
    await f.store.putOne("threads", `old-${n}`, { duty_id: f.id, project_id: board, created_at: n });
  }
  await assert.rejects(() => remove(f, { ...f.ctx, budget: { left: () => RUN_RESERVE } }), { status: 409, details: { partial: true } });
  assert.equal(f.table("duties").get(f.id), undefined);
  assert.ok(f.table(DUTY_DELETIONS).has(f.id));
  assert.equal(f.thread().length, 1, "only five pages were processed");
  assert.equal(f.files().length, 1);
  assert.deepEqual(f.blobs, []);
  await assert.rejects(() => reopen(f), { status: 404 });
  await assert.rejects(() => remove(f, { ...f.ctx, caller: { kind: "human", uid: "outsider" } }), { status: 404 });
  await f.store.putOne("memberships", `${board}:member`, { project_id: board, uid: "member" });
  await assert.rejects(() => remove(f, { ...f.ctx, caller: { kind: "human", uid: "member" } }), { status: 403 });

  if (resume === "owner") assert.equal((await remove(f)).deleted, f.id);
  else {
    const before = f.store.query;
    f.store.query = async () => assert.fail("an unaffordable cleanup does not query");
    assert.equal(await sweepDutyDeletions({ ...f.ctx, budget: { left: () => RUN_RESERVE } }), 0);
    f.store.query = before;
    assert.equal(await sweepDutyDeletions(f.ctx), 1);
  }
  assert.equal(f.table(DUTY_DELETIONS).has(f.id), false);
  assert.deepEqual([f.thread(), f.files(), f.table("duty_usage").has(f.id)], [[], [], false]);
  assert.deepEqual(f.blobs, ["evidence"]);
  assert.deepEqual(f.search, [f.id]);
  assert.equal(f.events.filter(event => event.status === "deleted").length, 1);
}
{
  const f = await fixture();
  const removeBlob = f.env.blob.delete;
  f.env.blob.delete = async () => { throw new Error("storage connection interrupted"); };
  await assert.rejects(() => remove(f), /storage connection interrupted/);
  assert.ok(f.table(DUTY_DELETIONS).has(f.id));
  assert.equal(f.files().length, 1, "the blob reference survives a failed storage call");
  f.env.blob.delete = removeBlob;
  const completion = await interleaveStoreCall(f.store, "delete", name => name === DUTY_DELETIONS, () => remove(f), async () => {
    assert.equal(await sweepDutyDeletions(f.ctx), 1);
  });
  assert.equal(completion.value?.deleted, f.id);
  assert.deepEqual(f.blobs, ["evidence"]);
  assert.equal(f.events.filter(event => event.status === "deleted").length, 1);
}
{
  const f = await fixture();
  for (let n = 0; n < 401; n++) {
    await f.store.putOne("note_sources", `link-${n}`, { duty_id: f.id, note_id: `note-${n}`, project_id: board });
  }
  await assert.rejects(() => remove(f, { ...f.ctx, budget: { left: () => RUN_RESERVE } }), { status: 409, details: { partial: true } });
  assert.equal(f.table("note_sources").size, 1);
  assert.ok(f.table(DUTY_DELETIONS).has(f.id));
  assert.equal(await sweepDutyDeletions(f.ctx), 1);
  assert.equal(f.table("note_sources").size, 0);
}
{
  const f = await fixture();
  const entry = (ops) => ops.some(op => op.collection === "threads" && op.data?.duty_id === f.id);
  const stale = await interleaveStoreCall(f.store, "transaction", entry, () => checkpointDuty(f.ctx, { duty_id: f.id, message: "Late checkpoint." }), () => remove(f));
  assert.equal(stale.error?.status, 409);
  assert.deepEqual(f.thread(), [], "a checkpoint cannot recreate a deleted duty's thread");
}
{
  const f = await fixture();
  const machine = { kind: "agent", machineId: "runner", projectId: board };
  const usageWrite = (ops) => ops.some(op => op.collection === "duty_usage" && op.key === f.id);
  const late = () => reportUsage({ ...f.ctx, caller: machine }, { duty_id: f.id, ms: 2000 });
  const stale = await interleaveStoreCall(f.store, "transaction", usageWrite, late, () => remove(f));
  assert.equal(stale.error?.status, 409);
  assert.ok(!f.table("duty_usage").has(f.id));
}
{
  const f = await fixture();
  const { schedule } = await createSchedule(f.ctx, { project_id: board, title: "Recurring", brief: "Repeat.", cron: "0 2 * * *" });
  const key = schedule.schedule_id;
  const due = Date.now() - 1000;
  await f.store.putOne("schedules", key, { ...f.table("schedules").get(key), last_duty_id: f.id, next_due_at: due });
  const skip = (ops) => ops.some(op => op.collection === "threads" && op.data?.metadata?.skipped_at === due);
  const stale = await interleaveStoreCall(f.store, "transaction", skip, () => runDueSchedules(f.ctx), () => remove(f));
  assert.equal(stale.value?.filed, 0);
  assert.equal(stale.value?.skipped, 0);
  assert.deepEqual(f.thread(), [], "a skipped schedule occurrence cannot leave a note on a removed duty");
}
{
  const f = await fixture();
  const machine = { kind: "agent", machineId: "runner", agentPrefix: "runner", projectId: board };
  const agent = { ...f.ctx, caller: machine };
  const { schedule } = await createSchedule(f.ctx, { project_id: board, title: "Checked work", brief: "Check it.", cron: "0 2 * * *", check: "true" });
  const key = schedule.schedule_id;
  const due = Date.now() - 1000;
  await f.store.putOne("schedules", key, { ...f.table("schedules").get(key), next_due_at: due });
  await runDueSchedules(f.ctx);
  const id = f.table("schedules").get(key).last_duty_id;
  await claimDuty(agent, { duty_id: id, agent_id: "runner/1" });
  for (let n = 0; n < 1000; n++) await f.store.putOne("threads", `checked-${n}`, { duty_id: id, project_id: board, created_at: n });
  await assert.rejects(
    () => quietDuty({ ...agent, budget: { left: () => RUN_RESERVE } }, { duty_id: id, agent_id: "runner/1" }),
    { status: 409, details: { partial: true } },
  );
  assert.equal(f.table("agents").get(`${board}:runner/1`).active_duty_id, null);
  assert.equal(await sweepDutyDeletions(f.ctx), 1);
  assert.equal(f.table("schedules").get(key).quiet_runs, 1);
}

console.log("Duty removal passed: deletion and reopen contend before cleanup, missing guards preserve data, and owner or clock can finish interrupted cleanup.");
