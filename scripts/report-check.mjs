#!/usr/bin/env node
import assert from "node:assert/strict";
import { claimDuty, completeDuty, enqueueDuty, failDuty, getDuty, pollDuties, updateDuty } from "../functions/src/duties.js";
import { createSchedule, deleteSchedule, noteScheduleOutcome, runDueSchedules, scheduleView, syncScheduleZones, updateSchedule } from "../functions/src/schedules.js";
import { withWebhooks } from "../functions/src/webhooks.js";
import { RUN_RESERVE } from "../functions/src/budget.js";
import { deleteProject } from "../functions/src/projects.js";
import { scheduleDraft, schedulePayload } from "../app/src/lib/schedules.js";
import { interleaveStoreCall, testStore } from "./test-store.mjs";

const { store, table } = testStore();
const human = { kind: "human", uid: "owner", name: "Owner" };
const worker = { kind: "agent", projectId: "board", ownerUid: "owner" };
const submit = { ...worker, scope: "submit", tokenKey: "report-token" };
const events = [];
function ctx(caller = human) {
  const req = {
    caller, store, defaultAgentId: "worker", cfg: { tasksInstance: "test-tasks" },
    env: { tasks: { add: async (_target, queue, tasks) => {
      assert.equal(queue, "webhooks");
      events.push(...tasks.map(task => task.payload));
      return [{ ok: true }];
    } } },
  };
  req.publish = withWebhooks(req, async () => {});
  return req;
}
await store.putOne("projects", "board", { owner_uid: "owner", name: "Board" });
await store.putOne("webhooks", submit.tokenKey, { url: "https://example.test/report" });
const body = { project_id: "board", title: "Water levels", brief: "Summarize the readings." };
const row = id => table("duties").get(id);
const get = async id => (await getDuty(ctx(), { duty_id: id })).duty;
const file = async (fields, caller) => (await enqueueDuty(ctx(caller), { ...body, ...fields })).duty_id;
const update = (id, fields) => updateDuty(ctx(), { duty_id: id, ...fields });
const finish = (id, fields) => completeDuty(ctx(worker), { duty_id: id, outcome_summary: "Levels remained steady.", ...fields });
const claim = id => claimDuty(ctx(worker), { duty_id: id });
const invalid = { status: 400, message: "'report' must be true or false" };
const nonWork = { status: 400, message: "only work duties can be reports" };

const flagged = await file({ report: true }, submit);
const plain = await file({ report: false });
const implicit = await file({});
assert.equal(row(flagged).report, true);
assert.equal(row(plain).report, false);
assert.equal(row(implicit).report, false);
assert.equal((await get(flagged)).report, true);
assert.equal(Object.hasOwn(await get(plain), "report"), false);
assert.equal(Object.hasOwn(await get(implicit), "report"), false);
assert.equal((await pollDuties(ctx(worker), {})).runnable_duties.find(d => d.id === flagged).report, true);
assert.equal(events.find(e => e.duty.id === flagged && e.type === "duty.queued").duty.report, true);

const beforeRefusals = table("duties").size;
for (const report of ["true", 1, null, {}]) {
  await assert.rejects(file({ report }), invalid);
  await assert.rejects(update(flagged, { report }), invalid);
}
for (const report of [true, false]) await assert.rejects(file({ kind: "setup", report }), nonWork);
assert.equal(table("duties").size, beforeRefusals);
assert.equal(row(flagged).report, true);
const setup = await file({ kind: "setup" });
assert.equal(Object.hasOwn(row(setup), "report"), false);
await assert.rejects(update(setup, { report: false }), nonWork);
await assert.rejects(updateDuty(ctx(worker), { duty_id: flagged, report: false }), { status: 403 });
await assert.rejects(updateDuty(ctx({ ...human, uid: "outsider" }), { duty_id: flagged, report: false }), { status: 404 });

await update(setup, { status: "done" }); // Work claims require the setup duty to have left the queue.
await update(plain, { report: true });
assert.equal((await get(plain)).report, true);
await update(plain, { title: "Revised title" });
assert.equal(row(plain).report, true);
await update(plain, { report: false });
assert.equal(row(plain).report, false);
assert.equal(Object.hasOwn(await get(plain), "report"), false);

assert.equal((await claim(flagged)).duty.report, true);
await assert.rejects(finish(flagged, { report: null }), invalid);
assert.equal(row(flagged).status, "active");
await finish(flagged, { report: false });
assert.equal(row(flagged).report, true);
assert.equal(events.find(e => e.duty.id === flagged && e.type === "duty.done").duty.report, true);
await update(flagged, { report: false });
assert.equal(row(flagged).status, "done");
assert.equal(events.filter(e => e.duty.id === flagged && e.type === "duty.done").at(-1).duty.report, false);

const legacy = await file({}, submit);
const { report: _, kind: _kind, key: _key, ...legacyRow } = row(legacy);
await store.putOne("duties", legacy, legacyRow);
assert.equal(Object.hasOwn(await get(legacy), "report"), false);
await store.putOne("duties", legacy, { ...legacyRow, kind: null });
await claim(legacy);
assert.equal(events.find(e => e.duty.id === legacy && e.type === "duty.active").duty.report, false);
await update(legacy, { report: false });
await finish(legacy, { report: true });
assert.equal(row(legacy).report, true);
assert.equal((await get(legacy)).report, true);
assert.equal(events.find(e => e.duty.id === legacy && e.type === "duty.done").duty.report, true);

const failed = await file({});
await claim(failed);
await failDuty(ctx(worker), { duty_id: failed, reason: "No readings were available.", report: true });
assert.equal(row(failed).report, false);
const failedWithReport = await file({ report: true });
await claim(failedWithReport);
await failDuty(ctx(worker), { duty_id: failedWithReport, reason: "No readings were available.", report: null });
assert.equal(row(failedWithReport).report, true);

const rules = await file({ kind: "rules" });
await claim(rules);
await assert.rejects(finish(rules, { report: false }), nonWork);
assert.equal(row(rules).status, "active");
await finish(rules);

// A finishing writer paused at the transaction cannot undo a human edit based on a newer revision.
const race = await file({});
await claim(race);
const stale = await interleaveStoreCall(store, "transaction",
  ops => ops.some(op => op.collection === "duties" && op.key === race && op.data?.status === "done"),
  () => finish(race, { report: false }), () => update(race, { report: true, title: "Verified readings" }));
assert.equal(stale.error?.status, 409);
assert.equal(row(race).status, "active");
assert.equal(row(race).report, true);
assert.equal(row(race).title, "Verified readings");
assert.equal([...table("threads").values()].filter(entry => entry.duty_id === race && entry.metadata?.terminal).length, 0);
await finish(race);
assert.equal(row(race).status, "done");
assert.equal(row(race).report, true);
assert.equal(row(race).title, "Verified readings");

const recurring = { ...body, cron: "0 9 * * 1" };
await assert.rejects(createSchedule(ctx(), { ...recurring, report: "true" }), invalid);
const { schedule } = await createSchedule(ctx(), { ...recurring, report: true });
const scheduleId = schedule.schedule_id;
const changeSchedule = fields => updateSchedule(ctx(), { schedule_id: scheduleId, ...fields });
assert.equal(schedule.report, true);
assert.equal(table("schedules").get(scheduleId).report, true);
const draft = scheduleDraft(schedule);
assert.equal(draft.report, true);
assert.equal(Object.hasOwn(schedulePayload(draft), "report"), false);
assert.equal(schedulePayload({ ...draft, report: false }).report, false);
assert.equal(schedulePayload(scheduleDraft()).report, false);
await assert.rejects(changeSchedule({ report: null }), invalid);
assert.equal((await changeSchedule({ title: "Weekly readings" })).schedule.report, true);
assert.equal(scheduleView({ ...schedule, key: scheduleId, report: undefined }).report, false);

async function fire(now) {
  await changeSchedule({ next_due_at: now });
  assert.equal((await runDueSchedules(ctx(), { now, projectKey: "board" })).filed, 1);
  return table("schedules").get(scheduleId).last_duty_id;
}
const now = Date.now();
const first = await fire(now);
assert.equal(row(first).report, true);
assert.equal((await get(first)).report, true);
assert.equal((await changeSchedule({ report: false })).schedule.report, false);
assert.equal(row(first).report, true);
await update(first, { status: "done" });
const second = await fire(now + 60_000);
assert.equal(row(second).report, false);
assert.equal(Object.hasOwn(await get(second), "report"), false);
assert.equal((await createSchedule(ctx(), recurring)).schedule.report, false);

const raceBoard = "schedule-races";
await store.putOne("projects", raceBoard, { owner_uid: "owner", name: "Schedule races" });
const due = Date.now();
const change = (id, fields) => updateSchedule(ctx(), { schedule_id: id, ...fields });
const tick = (at = due) => runDueSchedules(ctx(), { now: at, projectKey: raceBoard });
const scheduleRow = id => table("schedules").get(id);
const scheduleWrite = id => ops => ops.some(op => op.op === "put" && op.collection === "schedules" && op.key === id);
const occurrences = id => [...table("duties").values()].filter(d => d.schedule_id === id);
async function dueSchedule(report) {
  const { schedule: next } = await createSchedule(ctx(), { ...recurring, project_id: raceBoard, report });
  await change(next.schedule_id, { next_due_at: due });
  return next.schedule_id;
}

for (const before of [false, true]) {
  const id = await dueSchedule(before);
  const result = await interleaveStoreCall(store, "transaction", scheduleWrite(id), () => tick(), async () => {
    const edit = await change(id, { report: !before, title: "Latest readings" });
    assert.equal(edit.schedule.report, !before);
  });
  assert.equal(result.value?.filed, 1);
  assert.equal(scheduleRow(id).report, !before);
  assert.equal(scheduleRow(id).runs, 1);
  assert.deepEqual(occurrences(id).map(d => [d.report, d.title]), [[!before, "Latest readings"]]);

  const finished = row(scheduleRow(id).last_duty_id);
  const outcome = "Levels remained steady.";
  await interleaveStoreCall(store, "transaction", scheduleWrite(id), () => noteScheduleOutcome(ctx(), finished, outcome),
    () => change(id, { report: before }));
  assert.equal(scheduleRow(id).report, before);
  assert.equal(scheduleRow(id).last_outcome, outcome);
  assert.equal(row(finished.key).report, !before, "a later edit leaves the committed occurrence as filed");
}

{
  const id = await dueSchedule(true);
  const result = await interleaveStoreCall(store, "transaction", scheduleWrite(id), () => tick(),
    () => deleteSchedule(ctx(), { schedule_id: id }));
  assert.equal(result.value?.filed, 0);
  assert.equal(scheduleRow(id), undefined);
  assert.deepEqual(occurrences(id), []);
}

{
  const id = await dueSchedule(true);
  const result = await interleaveStoreCall(store, "transaction", scheduleWrite(id), () => tick(),
    () => change(id, { report: false, enabled: false }));
  assert.equal(result.value?.filed, 0);
  assert.equal(scheduleRow(id).report, false);
  assert.equal(scheduleRow(id).enabled, false);
  assert.deepEqual(occurrences(id), []);
}

{
  const id = await dueSchedule(true);
  const result = await interleaveStoreCall(store, "transaction", scheduleWrite(id), () => tick(),
    () => change(id, { report: false, next_due_at: due + 60_000 }));
  assert.equal(result.value?.filed, 0);
  assert.equal(scheduleRow(id).next_due_at, due + 60_000);
  assert.equal((await tick(due + 60_000)).filed, 1);
  assert.deepEqual(occurrences(id).map(d => d.report), [false]);
}

{
  const id = await dueSchedule(true);
  const edit = () => change(id, { report: false });
  const stale = await interleaveStoreCall(store, "transaction", scheduleWrite(id), edit, async () => {
    assert.equal((await tick()).filed, 1);
  });
  assert.equal(stale.error?.status, 409);
  assert.equal(scheduleRow(id).report, true);
  const fired = scheduleRow(id).last_duty_id;
  assert.equal((await edit()).schedule.report, false);
  assert.equal(scheduleRow(id).last_duty_id, fired);
  assert.equal(scheduleRow(id).runs, 1);
  assert.equal(row(fired).report, true);
}

{
  const id = await dueSchedule(false);
  let left = RUN_RESERVE + 50;
  const bounded = { ...ctx(), budget: { left: () => left } };
  const result = await interleaveStoreCall(store, "transaction", scheduleWrite(id),
    () => runDueSchedules(bounded, { now: due, projectKey: raceBoard }), async () => {
      await change(id, { report: true });
      left = RUN_RESERVE;
    });
  assert.equal(result.value?.filed, 0);
  assert.equal(scheduleRow(id).report, true);
  assert.equal(scheduleRow(id).next_due_at, due);
  assert.equal((await tick()).filed, 1);
  assert.deepEqual(occurrences(id).map(d => d.report), [true]);
}

{
  const id = await dueSchedule(true);
  assert.equal((await tick()).filed, 1);
  const last = row(scheduleRow(id).last_duty_id);
  await update(last.key, { status: "done" });
  await interleaveStoreCall(store, "transaction", scheduleWrite(id), () => noteScheduleOutcome(ctx(), last, "Old run"), async () => {
    await change(id, { report: false, next_due_at: due + 60_000 });
    assert.equal((await tick(due + 60_000)).filed, 1);
  });
  assert.notEqual(scheduleRow(id).last_duty_id, last.key);
  assert.equal(scheduleRow(id).last_outcome, undefined, "a stale outcome cannot be recorded for a newer occurrence");
  assert.equal(scheduleRow(id).report, false);
}

{
  const id = await dueSchedule(true);
  const sync = () => syncScheduleZones(ctx(), { project_id: raceBoard, offsets: { UTC: 60 } });
  const stale = await interleaveStoreCall(store, "transaction", scheduleWrite(id), sync, () => change(id, { report: false }));
  assert.equal(stale.error?.status, 409);
  assert.equal(scheduleRow(id).offset_min, 0);
  assert.ok((await sync()).updated > 0);
  assert.equal(scheduleRow(id).offset_min, 60);
  assert.equal(scheduleRow(id).report, false);
}

{
  const id = await dueSchedule(true);
  const ensure = store.ensureUniqueIndex;
  store.ensureUniqueIndex = async (collection, fields) => collection === "duty_writes" ? false : ensure(collection, fields);
  try {
    await assert.rejects(change(id, { report: false }), { status: 503 });
    assert.equal((await tick()).filed, 0);
    assert.equal(scheduleRow(id).report, true);
    assert.deepEqual(occurrences(id), []);
  } finally {
    store.ensureUniqueIndex = ensure;
  }
  store.ensureUniqueIndex = async (collection, fields) => collection === "duties" && fields[0] === "fire_key" ? false : ensure(collection, fields);
  try {
    assert.equal((await tick()).filed, 0);
    assert.deepEqual(occurrences(id), []);
  } finally {
    store.ensureUniqueIndex = ensure;
  }
  await change(id, { enabled: false });
}

{
  const id = await dueSchedule(true);
  const result = await interleaveStoreCall(store, "transaction", scheduleWrite(id), () => tick(),
    () => deleteProject(ctx(), { project_id: raceBoard, confirm: raceBoard }));
  assert.equal(result.value?.filed, 0);
  assert.ok(!table("projects").has(raceBoard));
  assert.ok(![...table("schedules").values()].some(s => s.project_id === raceBoard));
  assert.ok(![...table("duties").values()].some(d => d.project_id === raceBoard));
}

console.log("Report flag: validation, legacy data, guarded completion, webhook snapshots, and schedule races passed.");
