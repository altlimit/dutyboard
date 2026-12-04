#!/usr/bin/env node
import assert from "node:assert/strict";
import {
  cancelDuty, checkpointDuty, claimDuty, completeDuty, deleteDuty, deployReportDuty, deployWaitDuty, deliveryOperation,
  enqueueDuty, excludeDeliveryChild, failDuty, getDuty, handoffDuty, listDeliveryChildren, listThread, newNotes, pollDuties,
  reopenDuty, reportUsage, resolveDuty, updateDuty, waitDeliveryChildren,
} from "../functions/src/duties.js";
import { callLinkedBoard, handleMcp } from "../functions/src/mcp.js";
import { setBoardAccess } from "../functions/src/board-access.js";
import { pollMachine } from "../functions/src/machines.js";
import { deleteProject } from "../functions/src/projects.js";
import { setRoster } from "../functions/src/roster.js";
import { indexFinished, searchDuties } from "../functions/src/searching.js";
import { interleaveStoreCall, testStore } from "./test-store.mjs";

const board = "board";
const owner = { kind: "human", uid: "owner", name: "Owner" };
const member = { kind: "human", uid: "member", name: "Member" };
const machine = (id, projectId = board) => ({
  kind: "agent", projectId, machineId: id, machineRow: { machine_id: id, name: id }, agentPrefix: id,
});
const laptop = machine("m1");
const desktop = machine("m2");
const agent = { kind: "agent", projectId: board, tokenKey: "agent" };
const submit = { kind: "agent", projectId: board, scope: "submit", tokenKey: "submit" };
const ready = { items: [{ key: "parent_child_delivery_v1", state: "ok" }] };
const seed = { name: "_main", head: "1".repeat(40) };
const contributed = { name: "_main", head: "2".repeat(40) };
const generation = 0;
const protocol = { delivery_protocol: 1 };
const request = (duty_id, agent_id = "m1/1") => ({ duty_id, agent_id, ...protocol });
const wire = (duty_id, agent_id, generation, operation_id) => ({ ...request(duty_id, agent_id), generation, operation_id });
const seedBody = (root, repos = [seed]) => ({ ...wire(root, "m1/1", generation, "prepare1"), unpublished: true, repos });
const waitBody = (root) => ({ ...request(root), message: "Review the combined work after the children finish." });
const reply = (duty_id, parent_id, generation, operation_id, phase = "open") =>
  ({ ok: true, duty_id, parent_id, delivery_protocol: 1, generation, operation_id, phase });
const outcome = "Reviewed and tested.";
// A deploy wait and its report, as the machine names them.
const waitName = "a".repeat(32);
const reportName = "b".repeat(32);
const deployingDuty = (ctx, body) => deployWaitDuty(ctx, { wait_id: waitName, ...body });
const deployedDuty = (ctx, body) => deployReportDuty(ctx, { wait_id: waitName, report_id: reportName, ...body });
/** A duty's row and thread as saved, to see that a refusal or a replay wrote nothing. */
const savedDuty = (f, id) => structuredClone([f.row(id), [...f.table("threads").values()].filter((entry) => entry.duty_id === id)]);
const refuse = (status, fn, pattern = /./) => assert.rejects(fn, (err) => {
  assert.equal(err.status, status, err.message);
  assert.match(err.message, pattern);
  return true;
});
/** A start step replayed after its settlement gave it back: refused, with nothing written. */
const rolledBack = async (f, root, fn, settledBy) => {
  const before = savedDuty(f, root);
  await assert.rejects(fn, (err) => {
    assert.equal(err.status, 409, err.message);
    assert.deepEqual(err.details, { reason: "rolled_back", settled_by: settledBy });
    return true;
  });
  assert.deepEqual(savedDuty(f, root), before, "a rolled-back operation replayed writes nothing");
};

async function fixture() {
  const { store, table } = testStore();
  const events = [];
  const ctx = (caller = laptop) => ({
    caller, defaultAgentId: caller.agentPrefix, store, cfg: {}, env: {},
    publish: async (_, __, event) => { events.push(event); },
  });
  const row = (id) => table("duties").get(id);
  const op = (action, body, caller) => deliveryOperation(ctx(caller), body, action);
  await store.putOne("projects", board, {
    name: "Board", owner_uid: owner.uid, created_at: 1, profile: { repo_url: "https://example.org/main", expire_after_days: 7 },
    runner: { parallel: 4 },
  });
  await store.putOne("projects", "other", { name: "Other", owner_uid: owner.uid, created_at: 2 });
  await store.putOne("memberships", `${board}:${member.uid}`, { uid: member.uid, project_id: board });
  await store.putOne("machine_readiness", laptop.machineId, ready);
  await store.putOne("machine_readiness", desktop.machineId, ready);
  await store.putOne("machine_links", `${board}:${laptop.machineId}`, { project_id: board, machine_id: laptop.machineId });

  const file = async (body = {}, caller = owner) => (await enqueueDuty(ctx(caller), {
    project_id: board, title: "Change the site", brief: "Build and verify.", ...body,
  })).duty_id;
  const root = async (prepare = true) => {
    const id = await file();
    await claimDuty(ctx(), request(id));
    if (prepare) assert.deepEqual(await op("prepare", seedBody(id)), reply(id, id, 0, "prepare1"));
    return id;
  };
  const child = (parent, extra = {}, agentId = "m1/1") => file({
    delivery_parent_id: parent, agent_id: agentId, ...protocol, ...extra,
  }, laptop);
  const wait = (parent) => waitDeliveryChildren(ctx(), waitBody(parent));
  const claim = (id, agentId = "m1/2") => claimDuty(ctx(), request(id, agentId));
  const finish = (id, agentId = "m1/2") => completeDuty(ctx(), { ...request(id, agentId), outcome_summary: outcome });
  const noChange = async (id, parent, gen, idempotency = "receipt1", agentId = "m1/2") => {
    const body = wire(id, agentId, gen, idempotency);
    assert.deepEqual(await op("begin", body), {
      ...reply(id, parent, gen, idempotency), reserved_generation: gen + 1,
    });
    assert.deepEqual(await op("ack", { ...body, no_changes: true, repos: [] }), reply(id, parent, gen + 1, idempotency));
  };
  return { store, table, ctx, row, op, file, root, child, wait, claim, finish, noChange, events };
}

async function mcp(ctx, name, args) {
  const response = await handleMcp(ctx, new Request("http://localhost/mcp", {
    method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  }), 256 * 1024);
  return (await response.json()).result;
}

const cancel = (f, id, caller = owner) => cancelDuty(f.ctx(caller), { duty_id: id, reason: "Stop the work." });
const reopen = (f, id, caller = owner) => reopenDuty(f.ctx(caller), { duty_id: id, note: "Follow up." });
const race = (f, match, first, second) => interleaveStoreCall(f.store, "transaction",
  (ops) => ops.some((op) => op.collection === "duties" && match(op)), first, second);

{
  const f = await fixture();
  const root = await f.root(false);
  const body = seedBody(root);
  await f.store.delete("machine_readiness", ["m1"]);
  await refuse(409, () => f.op("prepare", body), /readiness/);
  await f.store.putOne("machine_readiness", "m1", ready);
  await refuse(409, () => f.op("prepare", { ...body, delivery_protocol: null }), /readiness/);
  await refuse(400, () => f.op("prepare", { ...body, delivery_protocol: 2 }), /protocol/);
  await refuse(400, () => f.op("prepare", { ...body, generation: "0" }), /generation/);
  await refuse(400, () => f.op("prepare", { ...body, operation_id: "../x" }), /operation_id/);
  await refuse(403, () => f.op("prepare", body, agent), /machine/);
  assert.equal(await mcp(f.ctx(), "duty_delivery_prepare", body), undefined);
  await refuse(404, () => f.op("prepare", body, submit), /not found/);
  await refuse(404, () => f.op("prepare", body, machine("m1", "other")), /not found/);
  await refuse(403, () => f.op("prepare", body, desktop), /agent ids/);
  await refuse(409, () => f.op("prepare", { ...body, agent_id: "m1/2" }), /held/);
  await refuse(409, () => f.op("prepare", { ...body, generation: 1 }), /generation/);
  await refuse(400, () => f.op("prepare", { ...body, unpublished: false }), /unpublished/);
  await refuse(400, () => f.op("prepare", { ...body, repos: [{ ...seed, head: "0".repeat(40) }] }), /object ID/);
  await refuse(400, () => f.op("prepare", { ...body, repos: [{ ...seed, name: "../x" }] }), /name/);
  await refuse(400, () => f.op("prepare", { ...body, repos: [seed, seed] }), /duplicate/);
  await refuse(400, () => f.op("prepare", { ...body, repos: Array(10).fill(seed) }), /at most 9/);
  await refuse(400, () => f.op("prepare", { ...body, repos: [{ ...seed, junk: "é".repeat(9000) }] }), /16 KiB/);
  await refuse(409, () => f.op("prepare", { ...body, repos: [{ ...seed, name: "extra" }] }), /configured/);

  assert.deepEqual(await f.op("prepare", body), reply(root, root, 0, "prepare1"));
  assert.deepEqual(await f.op("prepare", body), reply(root, root, 0, "prepare1"));
  await refuse(409, () => f.op("prepare", { ...body, repos: [contributed] }), /operation_id/);
  assert.deepEqual(await f.wait(root), { ok: true, duty_id: root, delivery_protocol: 1, generation: 0, status: "active", ready: true });
  await refuse(409, () => f.op("seal", { ...wire(root, "m1/1", 0, "noChildren"), repos: [seed] }), /all terminal/);
  await refuse(409, () => deleteProject(f.ctx(owner), { project_id: board, confirm: board }), /delivery groups/);
  const standalone = await f.file({ external_ref: "standalone", agent_id: "m1/1" }, laptop);
  await refuse(409, () => f.child(root, { external_ref: "standalone" }), /external_ref/);
  assert.equal(f.row(standalone).delivery_parent_id, undefined);
  await refuse(404, () => f.file({ delivery_parent_id: root, ...protocol }, submit), /not found/);
  await refuse(403, () => f.file({ delivery_parent_id: root, ...protocol }, agent), /machine/);
  await refuse(403, () => f.file({ delivery_parent_id: root, ...protocol, agent_id: "m2/1" }, desktop), /another machine/);
  await refuse(409, () => f.child(root, { kind: "rules" }), /ordinary work/);
  await refuse(409, () => f.child(root, {}, "m1/4"), /before filing/);

  const child = await f.child(root, { external_ref: "first", spawned_by: root });
  const retried = await enqueueDuty(f.ctx(), {
    title: "Retry", brief: "Original duty survives.", ...protocol, agent_id: "m1/1",
    delivery_parent_id: root, external_ref: "first",
  });
  assert.equal(retried.existing, true);
  assert.equal(retried.duty_id, child);
  assert.equal(retried.delivery_parent_id, root);
  assert.equal(f.row(child).parent_id, null);
  assert.equal(f.row(child).spawned_by, root);
  assert.equal(f.row(child).split_from, null);
  await refuse(409, () => f.file({ external_ref: "first", agent_id: "m1/1" }, laptop), /external_ref/);
  await refuse(409, () => f.claim(child), /not waiting/);
  assert.equal((await pollDuties(f.ctx(), request(root, "m1/2"))).runnable_duties.some((d) => d.id === child), false);

  const waiting = await f.wait(root);
  assert.deepEqual(waiting, { ok: true, duty_id: root, delivery_protocol: 1, generation: 0, status: "blocked", ready: false });
  assert.deepEqual(await f.wait(root), waiting);
  assert.deepEqual((await mcp(f.ctx(), "duty_wait_children", waitBody(root))).structuredContent, waiting);
  assert.equal(f.row(root).wake_at, null);
  assert.equal(f.row(root).holder, null);
  assert.equal(f.row(root).lane, null);
  assert.equal(f.table("agents").get("board:m1/1").active_duty_id, null);
  await refuse(409, () => resolveDuty(f.ctx(owner), { duty_id: root, message: "Wake it." }), /wait for its children/);
  for (const id of [root, child]) {
    await refuse(409, () => updateDuty(f.ctx(owner), { duty_id: id, status: "done" }), /lifecycle/);
    await refuse(409, () => deleteDuty(f.ctx(owner), { duty_id: id }), /evidence/);
  }
  const asMachine = f.ctx({ ...laptop, kind: "machine" });
  const machinePoll = (body) => pollMachine(asMachine, { limit: 10, ...body });
  assert.ok(!(await machinePoll({})).boards[0].runnable.some((d) => d.duty_id === child));
  assert.ok((await machinePoll(protocol)).boards[0].runnable.some((d) => d.duty_id === child));
  await refuse(409, () => claimDuty(f.ctx(), { duty_id: child, agent_id: "m1/2" }), /protocol/);
  await refuse(403, () => claimDuty(f.ctx(desktop), request(child, "m2/2")), /another machine/);
  await f.claim(child);
  assert.equal((await pollDuties(f.ctx(), { agent_id: "m1/2" })).active_duty, null);
  assert.equal(f.table("agents").get("board:m1/2").active_duty_id, child);
  const active = (await machinePoll({})).boards[0].active.find((d) => d.duty_id === child);
  assert.equal(active.mine, false);
  await refuse(409, () => f.finish(child), /receipt/);
  await refuse(409, () => excludeDeliveryChild(f.ctx(owner), { duty_id: child, reason: "Still active" }), /terminal/);
  await refuse(403, () => checkpointDuty(f.ctx(agent), {
    duty_id: child, agent_id: "m1/2", message: "Move it.", set_status: "blocked",
  }), /machine/);
  await refuse(409, () => deployingDuty(f.ctx(), { ...request(child, "m1/2"), outcome_summary: outcome }), /never deploy/);
  // A child never waits, so a report for it is for a wait it does not have: refused, nothing written.
  const childBefore = savedDuty(f, child);
  await assert.rejects(() => deployedDuty(f.ctx(), { ...request(child, "m1/2"), report: outcome }), (err) =>
    err.status === 409 && err.details?.reason === "other_wait" && err.details.deploy_wait === null);
  assert.deepEqual(savedDuty(f, child), childBefore);
  await refuse(409, () => f.child(child, {}, "m1/2"), /own delivery group/);

  const begin = wire(child, "m1/2", 0, "contrib1");
  assert.deepEqual(await f.op("begin", begin), { ...reply(child, root, 0, "contrib1"), reserved_generation: 1 });
  await refuse(409, () => f.op("begin", { ...begin, operation_id: "contrib2" }), /pending/);
  await refuse(409, () => cancel(f, root), /settle/);
  await refuse(409, () => cancel(f, child), /settle/);
  await refuse(409, () => checkpointDuty(f.ctx(), { ...request(child, "m1/2"), message: "Moving", set_status: "blocked" }), /pending/);
  await checkpointDuty(f.ctx(), { ...request(child, "m1/2"), message: "How should we recover the journal?", set_status: "needs_decision" });
  assert.equal(f.row(root).delivery_group.pending.operation_id, "contrib1");
  await resolveDuty(f.ctx(owner), { duty_id: child, message: "Recover the journal on the same machine." });
  await refuse(403, () => claimDuty(f.ctx(desktop), request(child, "m2/2")), /another machine/);
  await f.claim(child);
  await refuse(400, () => f.op("abort", { ...begin, refs_unchanged: false }), /refs_unchanged/);
  assert.deepEqual(await f.op("abort", { ...begin, refs_unchanged: true }), reply(child, root, 0, "contrib1"));
  // The released reservation is not the child's again: replaying its begin claims nothing.
  await rolledBack(f, root, () => f.op("begin", begin), "abort");
  assert.deepEqual(await f.op("abort", { ...begin, refs_unchanged: true }), reply(child, root, 0, "contrib1"));
  await refuse(409, () => f.op("ack", { ...begin, no_changes: true, repos: [] }), /operation_id/);
  const next = { ...begin, operation_id: "contrib2" };
  assert.deepEqual(await f.op("begin", next), { ...reply(child, root, 0, "contrib2"), reserved_generation: 1 });
  const ack = { ...next, no_changes: false, repos: [{ ...contributed, base: seed.head }] };
  await refuse(409, () => f.op("ack", { ...ack, no_changes: true }), /no_changes/);
  await refuse(409, () => f.op("ack", { ...ack, repos: [{ ...contributed, base: "f".repeat(40) }] }), /seeds/);
  const raced = await race(f, (op) => op.key === child && op.data?.delivery_contribution?.state === "integrated",
    () => f.op("ack", ack), () => f.op("ack", ack));
  assert.deepEqual(raced.value, reply(child, root, 1, "contrib2"));
  assert.deepEqual(await f.op("ack", ack), reply(child, root, 1, "contrib2"));
  assert.deepEqual(await f.op("begin", next), { ...reply(child, root, 0, "contrib2"), reserved_generation: 1 });
  await refuse(409, () => f.op("ack", { ...ack, no_changes: true }), /operation_id/);
  assert.equal(f.row(root).delivery_group.generation, 1);
  assert.equal(f.row(root).delivery_group.counts.integrated, 1);
  assert.equal(f.row(root).delivery_group.counts.terminal, 0);
  await refuse(409, () => completeDuty(f.ctx(), { duty_id: child, agent_id: "m1/2", outcome_summary: outcome }), /protocol/);
  f.events.length = 0;
  await f.finish(child);
  assert.equal(f.row(child).expires_at, null);
  assert.equal(f.row(root).status, "queued");
  assert.equal(f.events.filter((d) => d.id === root && d.status === "queued").length, 1);
  assert.match(f.row(child).outcome_summary, /^Integrated into parent/);
  const detail = (await getDuty(f.ctx(member), { duty_id: child })).duty;
  assert.equal(detail.delivery_parent_available, true);
  assert.equal(detail.delivery_contribution.repos[0].head, contributed.head);
  assert.equal((await mcp(f.ctx(), "duty_children", { duty_id: child })).structuredContent.children[0].id, child);
  await refuse(409, () => excludeDeliveryChild(f.ctx(owner), { duty_id: child, reason: "Skip" }), /never contributed/);
  await refuse(403, () => reopen(f, child, member), /owner/i);
  await f.claim(root, "m1/1");
  assert.deepEqual(await f.wait(root), { ok: true, duty_id: root, delivery_protocol: 1, generation: 1, status: "active", ready: true });
  await refuse(409, () => f.finish(root, "m1/1"), /receipt/);
  await refuse(409, () => deployingDuty(f.ctx(), { ...request(root), outcome_summary: outcome }), /must land/);
  const seal = { ...wire(root, "m1/1", 1, "seal1"), repos: [contributed] };
  // Hosted and emulator datastore maps can return fields in a different order.
  f.row(root).delivery_group.heads = [{ head: contributed.head, name: contributed.name }];
  await refuse(409, () => f.op("seal", { ...seal, repos: [seed] }), /HEADs/);
  await assert.doesNotReject(async () => {
    assert.deepEqual(await f.op("seal", seal), reply(root, root, 1, "seal1", "sealed"));
  });
  await refuse(409, () => reopen(f, child), /frozen/);
  await refuse(409, () => f.child(root), /frozen/);
  await refuse(409, () => cancel(f, root), /settle/);
  await checkpointDuty(f.ctx(), { ...request(root), message: "Need to reconcile a publication.", set_status: "needs_decision" });
  assert.equal(f.row(root).delivery_group.seal.operation_id, "seal1");
  await resolveDuty(f.ctx(owner), { duty_id: root, message: "Use the original private refs." });
  await f.claim(root, "m1/1");
  await refuse(400, () => f.op("unseal", { ...seal, unpublished: false }), /unpublished/);
  assert.deepEqual(await f.op("unseal", { ...seal, unpublished: true }), reply(root, root, 1, "seal1"));
  assert.deepEqual(await f.op("unseal", { ...seal, unpublished: true }), reply(root, root, 1, "seal1"));
  // A machine that lost the unseal's answer and asks for its seal again is not told the group is sealed:
  // the group is open, and nothing may be published under that seal.
  await rolledBack(f, root, () => f.op("seal", seal), "unseal");
  assert.equal(f.row(root).delivery_group.phase, "open");
  assert.equal(f.row(root).delivery_group.seal, null);
  const secondSeal = { ...seal, operation_id: "seal2" };
  assert.deepEqual(await f.op("seal", secondSeal), reply(root, root, 1, "seal2", "sealed"));
  await refuse(409, () => f.op("result", { ...secondSeal, repos: [] }), /every repository/);
  const resultBody = { ...secondSeal, repos: [{ ...contributed, mode: "push", head: "3".repeat(40) }] };
  const result = reply(root, root, 1, "seal2", "delivered");
  assert.deepEqual(await f.op("result", resultBody), result);
  assert.deepEqual(await f.op("result", resultBody), result);
  // Its seal asked for again answers what the group is now: delivered, not sealed.
  assert.deepEqual(await f.op("seal", secondSeal), result);
  await refuse(409, () => f.op("unseal", { ...secondSeal, unpublished: true }), /operation_id/);

  const held = { ...request(root), outcome_summary: outcome };
  await deployingDuty(f.ctx(), held);
  // The same wait named again is answered by the machine the group is bound to, and held once.
  assert.equal((await deployingDuty(f.ctx(), held)).repeated, true);
  await refuse(409, () => deployingDuty(f.ctx(desktop), { ...held, agent_id: "m2/1" }), /another machine/);
  // The root's session cannot finish past the deploy it waits for; the report is what ends the wait.
  await refuse(409, () => f.finish(root, "m1/1"), /waiting for its deploy/);
  assert.equal(f.row(root).waiting_on, "deploy");
  const report = { ...request(root), report: "Finished.", complete: true };
  // A report that can still be applied is held to the delivery rules: a machine that is not ready, or
  // does not speak the protocol, applies nothing.
  const waitingRoot = savedDuty(f, root);
  await f.store.putOne("machine_readiness", laptop.machineId, { items: [] });
  await refuse(409, () => deployedDuty(f.ctx(), report), /machine readiness/);
  await refuse(409, () => deployedDuty(f.ctx(), { ...report, complete: false }), /machine readiness/);
  await f.store.putOne("machine_readiness", laptop.machineId, ready);
  await refuse(409, () => deployedDuty(f.ctx(), { ...report, complete: false, delivery_protocol: undefined }), /machine readiness/);
  await refuse(409, () => deployedDuty(f.ctx(), { ...report, delivery_protocol: undefined }), /machine readiness/);
  assert.deepEqual(savedDuty(f, root), waitingRoot);
  // The rules are the ones in force when the write is made: a report that loses its first write to the
  // owner's edit, while the machine stops being ready, does not wake the root on its second try.
  const lost = await interleaveStoreCall(f.store, "transaction",
    (ops) => ops.some((op) => op.collection === "duties" && op.key === root && op.data?.status === "queued"),
    () => deployedDuty(f.ctx(), { ...report, complete: false }),
    async () => {
      await updateDuty(f.ctx(owner), { duty_id: root, title: "Edited while it was reported" });
      await f.store.putOne("machine_readiness", laptop.machineId, { items: [] });
    });
  assert.equal(lost.error?.status, 409);
  assert.match(lost.error.message, /machine readiness/);
  assert.deepEqual(
    [f.row(root).status, f.row(root).waiting_on, f.row(root).title, f.row(root).deploy_wait.by, f.row(root).deploy_report ?? null],
    ["blocked", "deploy", "Edited while it was reported", null, null],
  );
  assert.deepEqual(savedDuty(f, root)[1], waitingRoot[1], "nothing is said of a wake on the thread");
  await f.store.putOne("machine_readiness", laptop.machineId, ready);
  const finished = await deployedDuty(f.ctx(), report);
  assert.deepEqual([finished.status, finished.applied, f.row(root).deploy_wait.by, f.row(root).deploy_wait.status], ["done", true, "report", "done"]);
  // Its answer lost, the machine sends it again, and is told the receipt the row keeps whatever has
  // changed since: its readiness gone, the protocol left out, the report itself no longer acceptable.
  const receipt = savedDuty(f, root);
  const ended = { id: waitName, machine_id: laptop.machineId, waiting: false, by: "report", report_id: reportName, status: "done" };
  await f.store.putOne("machine_readiness", laptop.machineId, { items: [] });
  for (const replay of [report, { ...report, delivery_protocol: undefined }, { ...report, report: "r".repeat(4001), complete: "yes" }, { ...report, report_id: "c".repeat(32) }]) {
    assert.deepEqual(await deployedDuty(f.ctx(), replay), { ok: true, duty_id: root, status: "done", applied: false, deploy_wait: ended });
  }
  await assert.rejects(() => deployedDuty(f.ctx(), { ...report, wait_id: "d".repeat(32) }), (err) =>
    err.status === 409 && err.details?.reason === "other_wait" && err.details.deploy_wait.report_id === reportName);
  assert.deepEqual(savedDuty(f, root), receipt, "a replay writes nothing");
  await f.store.putOne("machine_readiness", laptop.machineId, ready);
  await refuse(409, () => deployingDuty(f.ctx(), held), /has ended/);
  assert.equal(f.row(child).delivery_retained, false);
  assert.ok(f.row(child).expires_at > Date.now());
  await refuse(409, () => reopen(f, child), /frozen/);
  await reopen(f, root);
  const history = (await getDuty(f.ctx(owner), { duty_id: root })).duty;
  assert.equal(history.delivery_group.historical, true);
  assert.deepEqual(history.delivery_result.repos, resultBody.repos);
  await claimDuty(f.ctx(desktop), { duty_id: root, agent_id: "m2/1" });
  await completeDuty(f.ctx(desktop), { duty_id: root, agent_id: "m2/1", outcome_summary: "Correction" });
  await deleteDuty(f.ctx(owner), { duty_id: root });
  assert.equal((await getDuty(f.ctx(owner), { duty_id: child })).duty.delivery_parent_available, false);
  assert.deepEqual(await listDeliveryChildren(f.ctx(owner), { duty_id: child }), {
    parent_id: root, parent: null, counts: null, children: [], cursor: null,
  });
}

// Paging and the membership cap use stored members, including excluded children.
{
  const f = await fixture();
  const root = await f.root();
  const ids = [];
  for (let i = 0; i < 50; i++) ids.push(await f.child(root, { external_ref: `slot-${i}` }));
  await refuse(409, () => f.child(root), /50 children/);
  const first = await listDeliveryChildren(f.ctx(member), { duty_id: root });
  const second = await listDeliveryChildren(f.ctx(member), { duty_id: root, cursor: first.cursor });
  const last = await listDeliveryChildren(f.ctx(member), { duty_id: root, cursor: second.cursor });
  assert.equal(first.children.length, 20);
  assert.equal(second.children.length, 20);
  assert.equal(last.children.length, 10);
  assert.equal(last.cursor, null);
  assert.deepEqual(new Set([...first.children, ...second.children, ...last.children].map((d) => d.id)), new Set(ids));
  assert.deepEqual(first.counts, { total: 50, terminal: 0, integrated: 0, no_changes: 0, excluded: 0, failed: 0 });
  await refuse(400, () => listDeliveryChildren(f.ctx(owner), { duty_id: root, cursor: "x".repeat(4001) }), /cursor/);
  assert.equal((await listDeliveryChildren(f.ctx(owner), { duty_id: root, limit: 500 })).children.length, 50);
  await cancel(f, ids[0]);
  await refuse(403, () => excludeDeliveryChild(f.ctx(member), { duty_id: ids[0], reason: "Skip" }), /owner/i);
  assert.deepEqual(await excludeDeliveryChild(f.ctx(owner), { duty_id: ids[0], reason: "Out of scope" }),
    { ok: true, duty_id: ids[0], parent_id: root, state: "excluded" });
  assert.equal(f.row(ids[0]).delivery_contribution.reason, "Out of scope");
  await refuse(409, () => f.child(root), /50 children/);
  await refuse(409, () => reopen(f, ids[0]), /excluded/);
  await f.wait(root);
  await f.claim(ids[1]);
  await f.claim(ids[2], "m1/3");
  await refuse(403, () => cancel(f, root, member), /owner/i);
  await cancel(f, root);
  assert.equal(f.row(root).delivery_group.phase, "cancelled");
  assert.deepEqual(f.row(root).delivery_group.counts, { total: 50, terminal: 50, integrated: 0, no_changes: 0, excluded: 1, failed: 49 });
  for (const id of ids) {
    const child = f.row(id);
    assert.equal(child.status, "failed");
    assert.equal(child.delivery_parent_id, root);
    assert.equal(child.delivery_retained, false);
    assert.equal(child.holder, null);
    assert.equal(child.lane, null);
  }
  for (const id of ["m1/2", "m1/3"]) assert.equal(f.table("agents").get(`board:${id}`).active_duty_id, null);
  await refuse(409, () => reopen(f, root), /new duty/);
  await deleteProject(f.ctx(owner), { project_id: board, confirm: board });
}

{
  const f = await fixture();
  const root = await f.root();
  const first = await f.child(root, { priority: "immediate_blocker" });
  assert.equal(f.row(first).parent_id, root);
  assert.equal(f.row(root).waiting_on, "children");
  await f.claim(first);
  const blocker = await f.child(null, { priority: "immediate_blocker", spawned_by: first }, "m1/2");
  assert.equal(f.row(first).blocked_by, blocker);
  assert.equal(f.row(blocker).parent_id, first);
  assert.equal(f.row(blocker).delivery_parent_id, root);
  assert.equal(f.row(blocker).spawned_by, first);
  await f.claim(blocker, "m1/3");
  await failDuty(f.ctx(), { ...request(blocker, "m1/3"), reason: "Could not contribute" });
  assert.equal(f.row(first).status, "queued");
  assert.equal(f.row(root).waiting_on, "children");
  const exclusion = { duty_id: blocker, reason: "Unnecessary work" };
  await excludeDeliveryChild(f.ctx(owner), exclusion);
  await f.claim(first);
  await f.noChange(first, root, 0);
  await f.finish(first);
  assert.equal(f.row(root).status, "queued");
  await reopen(f, first);
  assert.equal(f.row(root).waiting_on, "children");
  assert.equal(f.row(first).delivery_contribution.previous.state, "no_changes");
  assert.equal(f.row(root).delivery_group.counts.no_changes, 0);
  await f.claim(first);
  await failDuty(f.ctx(), { ...request(first, "m1/2"), reason: "Could not revise my earlier contribution" });
  await refuse(409, () => excludeDeliveryChild(f.ctx(owner), { duty_id: first, reason: "Skip again" }), /never contributed/);
  await f.claim(root, "m1/1");
  await refuse(409, () => f.op("seal", { ...wire(root, "m1/1", 1, "tooEarly"), repos: [seed] }), /accepted contribution/);
  await failDuty(f.ctx(), { ...request(root), reason: "Group cannot be published." });
  assert.equal(f.row(root).delivery_group.phase, "cancelled");
  assert.equal(f.row(first).delivery_contribution.previous.operation_id, "receipt1");
}

{
  const f = await fixture();
  await setRoster(f.ctx(owner), { project_id: board, preset: "software" });
  const root = await f.root();
  const child = await f.child(root, { role: "engineer" });
  await f.wait(root);
  await f.claim(child);
  await refuse(409, () => f.op("begin", wire(child, "m1/2", 0, "build")), /hand it on/i);
  await handoffDuty(f.ctx(), { ...request(child, "m1/2"), to_role: "qa", note: "Ready to review." });
  await f.claim(child, "m1/3");
  await f.noChange(child, root, 0, "review", "m1/3");
  await f.finish(child, "m1/3");
  await f.claim(root, "m1/1");
  const seal = { ...wire(root, "m1/1", 1, "reviewRoot"), repos: [seed] };
  await refuse(409, () => f.op("seal", seal), /reviewer/);
  await handoffDuty(f.ctx(), { ...request(root), to_role: "qa", note: "Combined work is ready." });
  await f.claim(root, "m1/1");
  await checkpointDuty(f.ctx(owner), { duty_id: root, kind: "note", message: "Please check the merged build." });
  await refuse(409, () => f.op("seal", seal), /Please check the merged build/);
  await f.op("seal", seal);
  await f.op("result", { ...seal, repos: [{ ...seed, mode: "branch" }] });
  await refuse(409, () => deployingDuty(f.ctx(), { ...request(root), outcome_summary: outcome }), /must land/);
  await f.finish(root, "m1/1");
  assert.equal([...f.table("duties").values()].some((duty) => duty.acceptance_of === root), false);
}

{
  const f = await fixture();
  const root = await f.root();
  const child = await f.child(root);
  const remote = machine("remote", "other");
  for (const level of ["read", "write", "full"]) {
    await setBoardAccess(f.ctx(owner), { project_id: board, source_project_id: "other", level });
    const call = (operation, args) => callLinkedBoard(f.ctx(remote), { project_id: board, operation, arguments: args });
    assert.equal((await call("duty_children", { duty_id: root })).children[0].id, child);
    await refuse(403, () => call("duty_enqueue", { title: "Untrusted", brief: "Cross-board", delivery_parent_id: root }));
    await refuse(403, () => call("duty_complete", { duty_id: child, outcome_summary: "Invalid" }));
    await refuse(403, () => call("duty_attach", { duty_id: child, name: "note.txt", size: 1 }));
  }
  await refuse(403, () => listDeliveryChildren(f.ctx(submit), { duty_id: root }), /submit/);
  await setBoardAccess(f.ctx(owner), { project_id: "other", source_project_id: board, level: "write" });
  await f.wait(root);
  await f.claim(child);
  await refuse(403, () => callLinkedBoard(f.ctx(), {
    agent_id: "m1/2", project_id: "other", operation: "duty_enqueue",
    arguments: { title: "Escape", brief: "Would run outside the group." },
  }), /delivery child/);
}

// Delay each writer at its transaction boundary, then assert the competing state survives.
{
  const f = await fixture();
  const root = await f.root();
  const last = await f.child(root);
  await f.wait(root);
  await f.claim(last);
  await f.noChange(last, root, 0);
  const raced = await race(f, (op) => op.key === last && op.data?.status === "done",
    () => f.finish(last),
    () => f.child(null, { spawned_by: last, external_ref: "another" }, "m1/2"));
  assert.equal(raced.error?.status, 409);
  assert.equal(f.row(last).status, "active");
  assert.equal(f.row(root).delivery_group.counts.total, 2);
  await f.finish(last);
  assert.equal(f.row(root).waiting_on, "children");
}
{
  const f = await fixture();
  const root = await f.root();
  const first = await f.child(root);
  const last = await f.child(root);
  await f.wait(root);
  await f.claim(first);
  await f.noChange(first, root, 0);
  await f.finish(first);
  await f.claim(last);
  await f.noChange(last, root, 1, "lastContribution");
  const raced = await race(f, (op) => op.key === root && op.data?.status === "queued",
    () => f.finish(last), () => reopen(f, first));
  assert.equal(raced.error?.status, 409);
  await f.finish(last);
  assert.equal(f.row(root).waiting_on, "children");
  assert.equal(f.row(root).delivery_group.counts.terminal, 1);
  assert.equal(f.row(first).status, "queued");
}
for (const competing of ["reopen", "cancel"]) {
  const f = await fixture();
  const root = await f.root();
  const child = await f.child(root);
  await f.wait(root);
  await f.claim(child);
  await f.noChange(child, root, 0);
  await f.finish(child);
  await f.claim(root, "m1/1");
  const seal = { ...wire(root, "m1/1", 1, "seal"), repos: [seed] };
  const raced = await race(f, (op) => op.key === root && op.data?.delivery_group?.phase === "sealed",
    () => f.op("seal", seal), () => competing === "reopen" ? reopen(f, child) : cancel(f, root));
  assert.equal(raced.error?.status, 409);
  assert.equal(f.row(root).delivery_group.seal, null);
  assert.equal(f.row(child).status, competing === "reopen" ? "queued" : "done");
  assert.equal(f.row(root).delivery_group.phase, competing === "reopen" ? "open" : "cancelled");
}
{
  const f = await fixture();
  const root = await f.root();
  const child = await f.child(root);
  await f.wait(root);
  await f.claim(child);
  const begin = wire(child, "m1/2", 0, "begin");
  const raced = await race(f, (op) => op.key === root && op.data?.delivery_group?.pending,
    () => f.op("begin", begin), () => cancel(f, child));
  assert.equal(raced.error?.status, 409);
  await excludeDeliveryChild(f.ctx(owner), { duty_id: child, reason: "Alternative chosen" });
  assert.equal(f.row(root).delivery_group.pending, null);
  assert.equal(f.row(child).delivery_contribution.state, "excluded");
}
{
  const f = await fixture();
  const root = await f.root(false);
  // Unlike a duty deletion racing child completion, these can start from the same prior state.
  const raced = await race(f, (op) => op.key === root && op.data?.delivery_group?.phase === "open",
    () => f.op("prepare", seedBody(root)),
    () => deleteProject(f.ctx(owner), { project_id: board, confirm: board }));
  assert.equal(raced.error?.status, 409);
  assert.equal(f.row(root), undefined);
  assert.equal(f.table("projects").has(board), false);
}
{
  const f = await fixture();
  const root = await f.root();
  const child = await f.child(root);
  await f.wait(root);
  await f.claim(child);
  await f.noChange(child, root, 0);
  const raced = await race(f, (op) => op.key === child && op.data?.status === "done",
    () => f.finish(child), async () => {
      await refuse(409, () => deleteDuty(f.ctx(owner), { duty_id: root }), /evidence/);
      await cancel(f, root);
    });
  assert.equal(raced.error?.status, 409);
  assert.equal(f.row(root).delivery_group.phase, "cancelled");
  assert.equal(f.row(child).status, "failed");
  assert.equal(f.row(child).delivery_contribution.state, "no_changes");
}

{
  const f = await fixture();
  const root = await f.root(false);
  const project = f.table("projects").get(board);
  await f.store.putOne("projects", board, { ...project, profile: { ...project.profile, workspace: "files" } });
  await refuse(409, () => f.op("prepare", seedBody(root)), /repository workspace/);
  await f.store.putOne("projects", board, { ...project, profile: {
    ...project.profile, repos: [{ name: "extra", repo_url: "https://example.org/extra" }],
  } });
  const extra = { name: "extra", head: null };
  const first = seedBody(root, [extra, seed]);
  await f.op("prepare", first);
  assert.deepEqual(await f.op("prepare", { ...first, repos: [seed, extra] }), reply(root, root, 0, "prepare1"));
  const reseed = { ...first, operation_id: "reseed", repos: [contributed, extra] };
  assert.deepEqual(await f.op("prepare", reseed), reply(root, root, 1, "reseed"));
  const child = await f.child(root);
  await f.wait(root);
  await f.claim(child);
  const begin = wire(child, "m1/2", 1, "lazyRepo");
  await f.op("begin", begin);
  const added = { name: "extra", base: "a".repeat(40), head: "b".repeat(40) };
  await f.op("ack", { ...begin, no_changes: false, repos: [added] });
  await f.finish(child);
  await f.claim(root, "m1/1");
  const seal = { ...wire(root, "m1/1", 2, "both"), repos: [contributed, { name: added.name, head: added.head }] };
  await f.op("seal", seal);
  const repos = [{ ...contributed, mode: "no_changes" }, { name: added.name, head: added.head, mode: "pr" }];
  await refuse(400, () => f.op("result", { ...seal, repos }), /PR number/);
  repos[1].number = 123;
  await f.op("result", { ...seal, repos });
  assert.deepEqual(f.row(root).delivery_result.repos, repos);
  await f.finish(root, "m1/1");
}
{
  const f = await fixture();
  await setRoster(f.ctx(owner), { project_id: board, preset: "software" });
  const root = await f.root(false);
  const piece = await f.file({ role: "engineer", agent_id: "m1/1" }, laptop);
  assert.equal(f.row(piece).split_from, root);
  await refuse(409, () => f.op("prepare", seedBody(root)), /existing legacy split/);
}
{
  const f = await fixture();
  const root = await f.root(false);
  const raced = await interleaveStoreCall(f.store, "transaction",
    (ops) => ops.some((op) => op.collection === "projects" && op.data?.removing),
    () => deleteProject(f.ctx(owner), { project_id: board, confirm: board }),
    () => f.op("prepare", seedBody(root)));
  assert.equal(raced.error?.status, 409);
  assert.equal(f.row(root).delivery_retained, true);
}

{
  const f = await fixture();
  const root = await f.root(false);
  await deployingDuty(f.ctx(), { ...request(root), outcome_summary: outcome });
  await deployedDuty(f.ctx(), { ...request(root), report: "Landed earlier." });
  await f.claim(root, "m1/1");
  await refuse(409, () => f.op("prepare", seedBody(root)), /unpublished work/);
}
{
  const f = await fixture();
  const root = await f.root();
  for (let i = 1; i < 64; i++) await f.op("prepare", { ...seedBody(root), operation_id: `seed-${i}` });
  await refuse(409, () => f.op("prepare", { ...seedBody(root), operation_id: "one-more" }), /operation limit/);
  assert.deepEqual(await f.op("prepare", seedBody(root)), reply(root, root, 0, "prepare1"));
}

{
  const f = await fixture();
  const root = await f.file({}, submit);
  await f.claim(root, "m1/1");
  await f.op("prepare", seedBody(root));
  const child = await f.child(root);
  await f.wait(root);
  await f.claim(child);
  await f.op("begin", wire(child, "m1/2", 0, "pending"));
  const submitted = (await getDuty(f.ctx(submit), { duty_id: root })).duty;
  assert.equal(submitted.delivery_heads, undefined);
  assert.equal(submitted.delivery_pending, undefined);
  await refuse(404, () => getDuty(f.ctx(submit), { duty_id: child }), /not found/);
}
// Work handed back after acknowledgment must go through a new reservation and review.
{
  const f = await fixture();
  await setRoster(f.ctx(owner), { project_id: board, preset: "software" });
  const root = await f.root();
  const child = await f.child(root, { role: "qa" });
  const sibling = await f.child(root);
  await f.wait(root);
  await f.claim(child);
  const original = wire(child, "m1/2", 0, "firstReview");
  await f.op("begin", original);
  await refuse(409, () => updateDuty(f.ctx(owner), { duty_id: child, brief: "New scope." }), /settle this child's pending contribution/);
  const ack = { ...original, no_changes: false, repos: [{ ...contributed, base: seed.head }] };
  await f.op("ack", ack);
  const accepted = f.row(child).delivery_contribution;
  const sendBack = () => handoffDuty(f.ctx(), { ...request(child, "m1/2"), to_role: "engineer", note: "Revise the change." });
  const raced = await race(f, (op) => op.key === child && op.data?.role === "engineer",
    sendBack, () => cancel(f, sibling));
  assert.equal(raced.error?.details?.concurrent_write, true);
  assert.deepEqual(f.row(child).delivery_contribution, accepted);
  assert.equal(f.row(root).delivery_group.counts.integrated, 1);
  assert.equal(f.row(root).delivery_group.counts.failed, 1);

  await sendBack();
  assert.deepEqual(f.row(child).delivery_contribution, { state: "pending", previous: accepted });
  assert.equal(f.row(root).delivery_group.counts.integrated, 0);
  assert.deepEqual(f.row(root).delivery_group.heads, [contributed]);
  await excludeDeliveryChild(f.ctx(owner), { duty_id: sibling, reason: "No work required." });
  await f.claim(child);
  await handoffDuty(f.ctx(), { ...request(child, "m1/2"), to_role: "qa", note: "Correction ready for review." });
  await f.claim(child);
  await refuse(409, () => f.finish(child), /acknowledged delivery receipt/);
  assert.deepEqual(await f.op("ack", ack), reply(child, root, 1, "firstReview"));
  await refuse(409, () => f.finish(child), /acknowledged delivery receipt/);
  assert.equal(f.row(root).waiting_on, "children");

  const correction = wire(child, "m1/2", 1, "newReview");
  const corrected = { name: "_main", head: "3".repeat(40), base: contributed.head };
  assert.deepEqual(await f.op("begin", correction), { ...reply(child, root, 1, "newReview"), reserved_generation: 2 });
  assert.deepEqual(await f.op("ack", { ...correction, no_changes: false, repos: [corrected] }), reply(child, root, 2, "newReview"));
  assert.deepEqual(f.row(child).delivery_contribution.previous, accepted);
  await sendBack();
  const pendingAgain = f.row(child).delivery_contribution;
  assert.equal(pendingAgain.previous.operation_id, "newReview");
  assert.equal(pendingAgain.previous.previous, undefined);
  await f.claim(child);
  await handoffDuty(f.ctx(), { ...request(child, "m1/2"), to_role: "qa", note: "The follow-up is ready." });
  await f.claim(child);
  await f.noChange(child, root, 2, "followUpReview");
  await f.finish(child);
  assert.equal(f.row(child).delivery_contribution.operation_id, "followUpReview");
  assert.equal(f.row(child).delivery_contribution.previous.operation_id, "newReview");
  assert.equal(f.row(root).delivery_group.counts.integrated, 0);
  assert.equal(f.row(root).delivery_group.counts.no_changes, 1);
  assert.equal(f.row(root).status, "queued");
}

{
  const f = await fixture();
  const root = await f.root();
  const child = await f.child(root);
  await f.wait(root);
  await f.claim(child);
  const requestNotes = request(child, "m1/2");
  const note = "Review the new condition before reserving changes.";
  const addNote = (duty_id, message) => checkpointDuty(f.ctx(owner), { duty_id, message, kind: "note" });
  await addNote(child, note);
  const seen = f.row(child).notes_seen_at;
  await refuse(403, () => newNotes(f.ctx(agent), requestNotes), /machine/);
  await refuse(403, () => newNotes(f.ctx(desktop), request(child, "m2/2")), /another machine/);
  await refuse(409, () => newNotes(f.ctx(), { duty_id: child, agent_id: "m1/2" }), /protocol/);
  await refuse(409, () => newNotes(f.ctx(), request(child, "m1/3")), /holding/);
  assert.ok((await listThread(f.ctx(agent), { duty_id: child })).entries.some((entry) => entry.message === note));
  assert.equal(f.row(child).notes_seen_at, seen);
  await refuse(409, () => f.op("begin", wire(child, "m1/2", 0, "reviewNote")), /Review the new condition/);
  await addNote(child, "A second condition.");
  const delivered = await newNotes(f.ctx(), requestNotes);
  assert.equal(delivered.notes[0].message, "A second condition.");
  assert.deepEqual(await newNotes(f.ctx(), requestNotes), { notes: [] });

  const usage = { duty_id: child, ms: 60_000, ...protocol };
  await refuse(403, () => reportUsage(f.ctx(desktop), usage), /another machine/);
  await refuse(409, () => reportUsage(f.ctx(), { duty_id: child, ms: usage.ms }), /protocol/);
  assert.equal(f.table("duty_usage").get(child), undefined);
  await f.noChange(child, root, 0, "reviewAfterNotes");
  await f.finish(child);
  assert.deepEqual(await reportUsage(f.ctx(), usage), { ok: true, duty_id: child, ms: 60_000, sessions: 1 });
  await refuse(403, () => reportUsage(f.ctx(desktop), usage), /another machine/);
  assert.equal(f.table("duty_usage").get(child).sessions, 1);

  const standalone = await f.file();
  await claimDuty(f.ctx(), { duty_id: standalone, agent_id: "m1/2" });
  await addNote(standalone, "Current standalone note.");
  const legacy = await newNotes(f.ctx(agent), { duty_id: standalone, agent_id: "m1/2" });
  assert.equal(legacy.notes[0].message, "Current standalone note.");
  assert.equal((await reportUsage(f.ctx(), { duty_id: standalone, ms: 60_000 })).sessions, 1);
}

{
  const f = await fixture();
  const root = await f.root(false);
  await checkpointDuty(f.ctx(owner), { duty_id: root, kind: "note", message: "Still unread." });
  const seen = f.row(root).notes_seen_at;
  const raced = await interleaveStoreCall(f.store, "query", (collection, query) =>
    collection === "threads" && query.where.some((filter) => filter.field === "duty_id" && filter.value === root),
  () => newNotes(f.ctx(agent), { duty_id: root, agent_id: "m1/1" }),
  () => f.op("prepare", seedBody(root)));
  assert.equal(raced.error?.status, 409);
  assert.match(raced.error.message, /joined a delivery group/);
  assert.equal(f.row(root).notes_seen_at, seen);
  assert.equal((await newNotes(f.ctx(), request(root))).notes[0].message, "Still unread.");
}

for (const action of ["begin", "seal"]) {
  const f = await fixture();
  const root = await f.root();
  const child = await f.child(root);
  await f.wait(root);
  await f.claim(child);
  if (action === "seal") {
    await f.noChange(child, root, 0);
    await f.finish(child);
    await f.claim(root, "m1/1");
  }
  const body = action === "begin" ? wire(child, "m1/2", 0, "beginWithNewTeam")
    : { ...wire(root, "m1/1", 1, "sealWithNewTeam"), repos: [seed] };
  assert.equal(f.row(body.duty_id).role, null);
  await setRoster(f.ctx(owner), { project_id: board, preset: "software" });
  await refuse(409, () => f.op(action, body), /reviewer must accept/);
  assert.equal(f.row(root).delivery_group.pending, null);
  assert.equal(f.row(root).delivery_group.seal, null);
  await handoffDuty(f.ctx(), { ...request(body.duty_id, body.agent_id), to_role: "qa", note: "Review this with the new team." });
  await f.claim(body.duty_id, body.agent_id);
  assert.equal((await f.op(action, body)).ok, true);
}

// An edit and a seal contend even though they write different duty rows.
{
  const f = await fixture();
  const root = await f.root();
  const child = await f.child(root);
  await f.wait(root);
  await f.claim(child);
  await f.noChange(child, root, 0);
  await f.finish(child);
  await f.claim(root, "m1/1");
  const edit = () => updateDuty(f.ctx(owner), { duty_id: child, brief: "Revised requirements." });
  const seal = { ...wire(root, "m1/1", 1, "sealReview"), repos: [seed] };
  const original = f.row(child).brief;
  const sealWins = await race(f, (op) => op.key === child && op.data?.brief === "Revised requirements.",
    edit, () => f.op("seal", seal));
  assert.equal(sealWins.error?.details?.concurrent_write, true);
  await refuse(409, edit, /frozen/);
  assert.equal(f.row(child).brief, original);

  await f.op("unseal", { ...seal, unpublished: true });
  const editWins = await race(f, (op) => op.key === root && op.data?.delivery_group?.phase === "sealed",
    () => f.op("seal", { ...seal, operation_id: "sealAgain" }), edit);
  assert.equal(editWins.error?.details?.concurrent_write, true);
  assert.equal(f.row(child).brief, "Revised requirements.");
  assert.equal(f.row(root).delivery_group.phase, "open");
  assert.equal(f.row(root).delivery_group.seal, null);
}
// A parent that prepared a group but filed no child abandons it, and delivers as any other duty.
{
  const f = await fixture();
  const root = await f.root();
  const abandon = wire(root, "m1/1", 0, "abandon1");
  const abandoned = reply(root, root, 0, "abandon1", "abandoned");
  await refuse(403, () => f.op("abandon", abandon, desktop), /another machine/);
  await refuse(409, () => f.op("abandon", { ...abandon, agent_id: "m1/2" }), /held/);
  await refuse(409, () => f.op("abandon", { ...abandon, generation: 1 }), /generation/);
  // A child filed first wins: the group is no longer empty.
  const raced = await race(f, (op) => op.key === root && op.data?.delivery_group === null,
    () => f.op("abandon", abandon), () => f.child(root, { external_ref: "late" }));
  assert.equal(raced.error?.status, 409);
  assert.equal(f.row(root).delivery_group.counts.total, 1);
  await refuse(409, () => f.op("abandon", { ...abandon, operation_id: "abandon2" }), /no child has joined/);
}
{
  const f = await fixture();
  const lone = await f.root();
  const body = wire(lone, "m1/1", 0, "abandon1");
  assert.deepEqual(await f.op("abandon", body), reply(lone, lone, 0, "abandon1", "abandoned"));
  assert.equal(f.row(lone).delivery_group, null);
  assert.equal(f.row(lone).delivery_retained, false);
  const after = savedDuty(f, lone);
  assert.deepEqual(await f.op("abandon", body), reply(lone, lone, 0, "abandon1", "abandoned"), "a lost answer is asked again");
  assert.deepEqual(savedDuty(f, lone), after, "the replay writes nothing");
  await refuse(409, () => f.op("abandon", { ...body, operation_id: "abandon4" }), /prepare a delivery group first/);
  await refuse(409, () => f.op("seal", { ...wire(lone, "m1/1", 0, "seal1"), repos: [seed] }), /prepare a delivery group first/);
  // The same deterministic prepare again starts a fresh group, never a replay of the abandoned one.
  assert.deepEqual(await f.op("prepare", seedBody(lone)), reply(lone, lone, 0, "prepare1"));
  assert.equal(f.row(lone).delivery_group.phase, "open");
  assert.equal(f.row(lone).delivery_retained, true);
  assert.deepEqual(await f.op("abandon", { ...body, operation_id: "abandon5" }), reply(lone, lone, 0, "abandon5", "abandoned"));
  // With no group, the parent completes as an ordinary duty.
  await f.finish(lone, "m1/1");
  assert.equal(f.row(lone).status, "done");
  assert.notEqual(f.row(lone).expires_at, null);
}
// Finished search says which side of a group a hit was, so a done child never reads as delivered work.
{
  const indexed = new Map();
  const search = {
    index: async (_, __, docs) => docs.forEach((doc) => indexed.set(doc.id, doc)),
    search: async () => ({ results: [...indexed.values()].map((document) => ({ id: document.id, document })) }),
  };
  const ctx = { caller: owner, store: testStore().store, cfg: { searchInstance: "search" }, env: { search } };
  await ctx.store.putOne("projects", board, { name: "Board", owner_uid: owner.uid, created_at: 1 });
  const project = { key: board };
  await indexFinished(ctx, { key: "child", delivery_parent_id: "parent", title: "Child" }, project, "done", "Integrated into parent; not deployed.");
  await indexFinished(ctx, { key: "parent", delivery_group: { phase: "delivered" }, title: "Parent" }, project, "done", "Delivered.");
  await indexFinished(ctx, { key: "history", delivery_group: { phase: "delivered" }, delivery_reopened: true, title: "Again" }, project, "done", "Fixed.");
  await indexFinished(ctx, { key: "plain", parent_id: "parent", title: "Blocker" }, project, "done", "Unblocked.");
  const { hits } = await searchDuties(ctx, { project_id: board, query: "x" });
  assert.deepEqual(Object.fromEntries(hits.map((hit) => [hit.duty_id, hit.delivery])), { child: "child", parent: "parent", history: null, plain: null });
}
console.log("Delivery protocol 1 passed: machine, role and board gates, exact receipts and replay, bounded membership and paging, terminal/reopen behavior and guarded races.");
