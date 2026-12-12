#!/usr/bin/env node
// A recurring duty whose runs keep one pull request (docs/design/one-pull-request.md), against the real
// handlers and an in-memory datastore: the setting is kept and checked, each run carries the branch they
// share, changing the setting changes only later runs, and such a run cannot build on another pull request.
import assert from "node:assert/strict";
import { claimDuty, getDuty, stackDuty } from "../functions/src/duties.js";
import { createSchedule, runDueSchedules, updateSchedule } from "../functions/src/schedules.js";
import { schedulePayload, scheduleDraft } from "../app/src/lib/schedules.js";
import { testStore } from "./test-store.mjs";

const owner = { kind: "human", uid: "owner", name: "Owner" };
const laptop = {
  kind: "agent", projectId: "board", tokenName: "m1", defaultAgentId: "m1", machineId: "m1", machineKey: "key-m1", machineRow: { machine_id: "m1", name: "m1" }, agentPrefix: "m1",
};
const { store, table } = testStore();
await store.putOne("projects", "board", { owner_uid: "owner", name: "Board", runner: { parallel: 1 } });
const ctx = (caller = owner) => ({ caller, defaultAgentId: caller.defaultAgentId || "", store, cfg: {}, env: {}, publish: async () => {} });

// One occurrence files one duty, so each of these is due at a moment of its own.
let due = Date.now() - 60_000;

/** Make the schedule due and file its run. */
async function fire(id) {
  const before = new Set(table("duties").keys());
  for (const [, d] of table("duties")) if (d.schedule_id === id) d.status = "done";
  const row = table("schedules").get(id);
  row.next_due_at = due += 1000;
  await runDueSchedules(ctx(), { projectKey: "board" });
  const filed = [...table("duties").keys()].filter((k) => !before.has(k));
  assert.equal(filed.length, 1, "one run is filed");
  return filed[0];
}

const ask = { project_id: "board", title: "Triage", brief: "Fix what is new.", cron: "0 9 * * 1" };
await assert.rejects(() => createSchedule(ctx(), { ...ask, one_pr: "yes" }), (err) => err.status === 400 && /one_pr/.test(err.message));
const plain = (await createSchedule(ctx(), ask)).schedule;
assert.equal(plain.one_pr, false, "off unless asked for");
const kept = (await createSchedule(ctx(), { ...ask, one_pr: true })).schedule;
assert.equal(kept.one_pr, true);
const id = kept.schedule_id;

const alone = await fire(plain.schedule_id);
assert.equal("pr_branch" in (await getDuty(ctx(laptop), { duty_id: alone })).duty, false, "an ordinary run has a pull request of its own");

const first = await fire(id);
const second = await fire(id);
for (const run of [first, second]) {
  assert.equal((await getDuty(ctx(laptop), { duty_id: run })).duty.pr_branch, `duty/${id}`, "every run carries the branch they share");
}

// Editing anything else leaves it on; turning it off changes only the runs to come.
assert.equal((await updateSchedule(ctx(), { schedule_id: id, title: "Triage again" })).schedule.one_pr, true);
assert.equal((await updateSchedule(ctx(), { schedule_id: id, one_pr: false })).schedule.one_pr, false);
const third = await fire(id);
assert.equal(table("duties").get(third).pr_branch, undefined);
assert.equal(table("duties").get(second).pr_branch, `duty/${id}`, "a run already filed still belongs to it");

// Such a run already has a pull request to build on; another duty may build on the shared one.
const head = "a".repeat(40);
const stack = (duty_id, branch) => stackDuty(ctx(laptop), { duty_id, agent_id: "m1/1", stack: { pr: 3, branch, base: "main", head } });
table("duties").get(third).status = "done";
await updateSchedule(ctx(), { schedule_id: id, one_pr: true });
const fourth = await fire(id);
const claimed = await claimDuty(ctx(laptop), { duty_id: fourth, agent_id: "m1/1" });
assert.equal(claimed.duty.pr_branch, `duty/${id}`, "a claim carries it to the machine");
await assert.rejects(() => stack(fourth, "duty/duty_01JZ0000000000000000000000"), (err) => err.status === 409 && err.details.reason === "one_pr");
Object.assign(table("duties").get(fourth), { pr_branch: null });
assert.equal((await stack(fourth, `duty/${id}`)).changed, true);

// The console's form keeps what it was given.
assert.equal(schedulePayload(scheduleDraft(kept)).one_pr, true);
assert.equal(schedulePayload(scheduleDraft({ ...kept, one_pr: undefined })).one_pr, false);

console.log("one-pr-check: ok");
