import assert from "node:assert/strict";
import { claimDuty, checkpointDuty, completeDuty, runnableDuties, updateDuty } from "../functions/src/duties.js";
import { interleaveStoreCall, testStore } from "./test-store.mjs";

const { store, table } = testStore();
const events = [];
const ctx = { store, env: {}, cfg: {}, caller: { kind: "human", uid: "owner" }, publish: async (_, id, event) => events.push([id, event.status]) };
await store.putOne("projects", "board", { owner_uid: "owner" });
const now = Date.now();
const row = { project_id: "board", owner_uid: "owner", priority: "next", prio_rank: 1, created_at: 1, status: "blocked" };
const seed = (key, fields) => store.putOne("duties", key, { ...row, ...fields });
const poll = (when = now) => runnableDuties(ctx, "board", "worker", 3, null, when);
const ids = (rows) => rows.map(r => r.key);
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
const due = parked.updated_at + 3_600_000;
assert.deepEqual(ids(await poll(due - 1)), []);
assert.deepEqual(ids(await poll(due)), ["plain"]);

// A changed dependency wins over a stale manual completion and all its side effects.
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
await seed("fresh", {});
const checkIndex = store.ensureUniqueIndex;
store.ensureUniqueIndex = async () => false;
await assert.rejects(poll, { status: 503 });
assert.equal(table("duties").get("fresh").status, "blocked");
store.ensureUniqueIndex = checkIndex;
assert.deepEqual(ids(await poll()), ["fresh"]);

console.log("Blocked retry: queue precedence, 500-row paging, wait kinds, concurrent re-park, cooldown boundary and atomic manual completion passed.");
