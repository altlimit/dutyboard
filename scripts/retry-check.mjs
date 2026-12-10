// A machine whose sessions keep stopping short gives its duty back to the queue to be tried again later,
// rather than asking a person at once; once its rounds are spent the board asks a person instead.
import assert from "node:assert/strict";
import { enqueueDuty, claimDuty, checkpointDuty, resolveDuty, RETRY_DELAYS_MS } from "../functions/src/duties.js";
import { testStore } from "./test-store.mjs";

let now = 1_800_000_000_000;
Date.now = () => now;

const owner = { kind: "human", uid: "owner", name: "Owner" };
const machine = (id, projectId = "board") => ({
  kind: "agent", projectId, tokenName: id, defaultAgentId: id, machineId: id, machineKey: `key-${id}`, machineRow: { machine_id: id, name: id }, agentPrefix: id,
});
const laptop = machine("m1");
const desktop = machine("m2");
const elsewhere = machine("m3", "other");
const token = { kind: "agent", projectId: "board", tokenKey: "tok", tokenName: "token", defaultAgentId: "tok-agent" };

const { store, table } = testStore();
const events = [];
await store.putOne("projects", "board", { owner_uid: "owner", name: "Board", runner: { parallel: 1 } });
await store.putOne("projects", "other", { owner_uid: "stranger", name: "Other" });
const ctx = (caller = owner) => ({ caller, defaultAgentId: caller.defaultAgentId || "", store, cfg: {}, env: {}, publish: async (_, id, p) => events.push([id, p.status]) });
const row = (id) => table("duties").get(id);
const lastEntry = (id) => [...table("threads").values()].filter((e) => e.duty_id === id).sort((a, b) => a.created_at - b.created_at).at(-1);
const giveBack = (caller, id, agent = `${caller.agentPrefix}/1`) =>
  checkpointDuty(ctx(caller), { duty_id: id, agent_id: agent, kind: "checkpoint", set_status: "queued", message: "Three sessions stopped short." });

const { duty_id: id } = await enqueueDuty(ctx(), { project_id: "board", title: "Fix the release", brief: "Fix it." });

// Only the machine holding the duty gives it back.
await assert.rejects(giveBack(laptop, id), { status: 409 }, "a duty nobody holds is not given back");
await claimDuty(ctx(laptop), { duty_id: id, agent_id: "m1/1" });
await assert.rejects(giveBack(desktop, id), { status: 409 }, "another machine does not give back a duty it does not hold");
await assert.rejects(giveBack(laptop, id, "m1/2"), { status: 409 }, "another lane of the machine does not either");
await assert.rejects(giveBack(token, id, "tok-agent"), { status: 403 }, "an agent token is not a machine");
await assert.rejects(checkpointDuty(ctx(owner), { duty_id: id, set_status: "queued", message: "Requeue" }), { status: 403 }, "a person uses resolve, not this");
await assert.rejects(giveBack(elsewhere, id, "m3/1"), (err) => err.status === 403 || err.status === 404, "another board's machine cannot reach it");
assert.equal(row(id).status, "active");

// Each round waits longer, is open to every machine, and frees the agent.
for (const [round, delay] of RETRY_DELAYS_MS.entries()) {
  const holder = round % 2 ? desktop : laptop;
  if (round) {
    await assert.rejects(claimDuty(ctx(holder), { duty_id: id, agent_id: `${holder.agentPrefix}/1` }), { status: 409 }, "not before its wait is over");
    now += RETRY_DELAYS_MS[round - 1];
    await claimDuty(ctx(holder), { duty_id: id, agent_id: `${holder.agentPrefix}/1` });
  }
  const res = await giveBack(holder, id);
  assert.equal(res.state, "queued");
  const d = row(id);
  assert.equal(d.status, "queued");
  assert.equal(d.eligible_at, now + delay);
  assert.equal(d.delay_seconds, delay / 1000, "the console says how long it waits");
  assert.equal(d.retry_rounds, round + 1);
  assert.equal(d.holder, null);
  assert.equal(d.affinity, null, "any machine may try it next");
  assert.equal(table("agents").get(`board:${holder.agentPrefix}/1`).active_duty_id, null);
  assert.equal(lastEntry(id).kind, "checkpoint");
  assert.match(lastEntry(id).message, new RegExp(`tried again in ${delay / 60000} minutes`));
  assert.deepEqual(events.at(-1), [id, "queued"]);
}

// Once the rounds are spent, giving it back asks a person.
now += RETRY_DELAYS_MS.at(-1);
await claimDuty(ctx(laptop), { duty_id: id, agent_id: "m1/1" });
const asked = await giveBack(laptop, id);
assert.equal(asked.state, "needs_decision");
assert.equal(row(id).status, "needs_decision");
assert.equal(lastEntry(id).kind, "question");
assert.match(row(id).last_question, /gone back to the queue 2 times already\. What should change/);
assert.equal(table("agents").get("board:m1/1").active_duty_id, null);

// A person's answer starts the count again, and the duty is runnable at once.
await resolveDuty(ctx(), { duty_id: id, resolution_text: "Use the other daemon." });
assert.equal(row(id).retry_rounds, 0);
await claimDuty(ctx(desktop), { duty_id: id, agent_id: "m2/1" });
const again = await giveBack(desktop, id);
assert.equal(again.state, "queued");
assert.equal(row(id).eligible_at, now + RETRY_DELAYS_MS[0]);

// A person answering while a retry waits lets it run now.
await resolveDuty(ctx(), { duty_id: id, resolution_text: "Try now." });
assert.equal(row(id).eligible_at, null);
assert.equal(row(id).delay_seconds, null);
await claimDuty(ctx(laptop), { duty_id: id, agent_id: "m1/1" });

console.log("retry-check: ok");
