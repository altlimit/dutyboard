#!/usr/bin/env node
// A duty whose work builds on another duty's open pull request (docs/design/stacked-prs.md), against the
// real handlers and an in-memory datastore: only the machine holding an active work duty records or drops
// the stack, what it sends is checked, asking again changes nothing, a delivery group's duty is refused,
// and the duty as a machine reads it carries the stack.
import assert from "node:assert/strict";
import { enqueueDuty, claimDuty, getDuty, stackDuty } from "../functions/src/duties.js";
import { ROUTE_PATHS } from "../functions/src/index.js";
import { testStore } from "./test-store.mjs";

const owner = { kind: "human", uid: "owner", name: "Owner" };
const machine = (id, projectId = "board") => ({
  kind: "agent", projectId, tokenName: id, defaultAgentId: id, machineId: id, machineKey: `key-${id}`, machineRow: { machine_id: id, name: id }, agentPrefix: id,
});
const laptop = machine("m1");
const elsewhere = machine("m3", "other");
const token = { kind: "agent", projectId: "board", tokenKey: "tok", tokenName: "token", defaultAgentId: "tok-agent" };

const { store, table } = testStore();
await store.putOne("projects", "board", { owner_uid: "owner", name: "Board", runner: { parallel: 1 } });
await store.putOne("projects", "other", { owner_uid: "stranger", name: "Other" });
const ctx = (caller = owner) => ({ caller, defaultAgentId: caller.defaultAgentId || "", store, cfg: {}, env: {}, publish: async () => {} });
const row = (id) => table("duties").get(id);

async function refused(status, fn, re = /./, reason) {
  const before = structuredClone([...table("duties")]);
  await assert.rejects(fn, (err) => {
    assert.equal(err.status, status, `${err.status} ${err.message}`);
    assert.match(err.message, re);
    if (reason) assert.equal(err.details?.reason, reason);
    return true;
  });
  assert.deepEqual([...table("duties")], before, "a refusal writes nothing");
}

assert.ok(ROUTE_PATHS.includes("/duty/stack"), "the route is served");

const { duty_id: id } = await enqueueDuty(ctx(), { project_id: "board", title: "Second fix", brief: "Builds on the first." });
await claimDuty(ctx(laptop), { duty_id: id, agent_id: "m1/1" });
const head = "a".repeat(40);
const stack = { pr: 12, branch: "duty/duty_01JZ0000000000000000000000", base: "main", head };
const ask = (body, caller = laptop) => stackDuty(ctx(caller), { duty_id: id, agent_id: "m1/1", ...body });

// Who may: only the machine holding it.
await refused(403, () => ask({ stack }, token), /machine/);
await assert.rejects(() => ask({ stack }, elsewhere), (err) => [403, 404].includes(err.status));
await refused(409, () => stackDuty(ctx(laptop), { duty_id: id, agent_id: "m1/2", stack }), /not an active work duty/, "not_held");

// What it sends.
await refused(400, () => ask({}), /'stack'/);
await refused(400, () => ask({ stack: { ...stack, pr: 0 } }), /stack.pr/);
await refused(400, () => ask({ stack: { ...stack, branch: "feature/x" } }), /stack.branch/);
await refused(400, () => ask({ stack: { ...stack, branch: `duty/${id}` } }), /its own branch/);
await refused(400, () => ask({ stack: { ...stack, base: "../main" } }), /stack.base/);
await refused(400, () => ask({ stack: { ...stack, base: `duty/${id}` } }), /stack.base/);
await refused(400, () => ask({ stack: { ...stack, head: "nothex" } }), /stack.head/);

// Recorded, then asked again: nothing changes.
const first = await ask({ stack });
assert.equal(first.changed, true);
assert.deepEqual({ ...row(id).stack, at: 0 }, { ...stack, at: 0 });
const again = await ask({ stack });
assert.equal(again.changed, false);
const read = await getDuty(ctx(laptop), { duty_id: id });
assert.equal(read.duty.stack.pr, 12, "a machine reading the duty sees what it builds on");
assert.equal(read.duty.stack.branch, stack.branch);

// Moved onto a newer head of the same pull request, then dropped.
const moved = await ask({ stack: { ...stack, head: "b".repeat(40) } });
assert.equal(moved.changed, true);
assert.equal(row(id).stack.head, "b".repeat(40));
const dropped = await ask({ stack: null });
assert.equal(dropped.changed, true);
assert.equal(row(id).stack, null);
assert.equal((await getDuty(ctx(laptop), { duty_id: id })).duty.stack, undefined);
assert.equal((await ask({ stack: null })).changed, false);

// A delivery child's work goes to its parent: it builds on nothing else.
const { duty_id: child } = await enqueueDuty(ctx(), { project_id: "board", title: "A piece", brief: "Part of a group." });
await store.putOne("projects", "board", { ...table("projects").get("board"), runner: { parallel: 2 } });
await claimDuty(ctx(laptop), { duty_id: child, agent_id: "m1/2" });
assert.equal(row(child).status, "active");
table("duties").set(child, { ...row(child), delivery_parent_id: id });
await refused(409, () => stackDuty(ctx(laptop), { duty_id: child, agent_id: "m1/2", stack }), /delivery group/, "delivery");

console.log("stack-check: ok");
