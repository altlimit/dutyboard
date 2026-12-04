#!/usr/bin/env node
// Linking two existing duties with /duty/blocker (duty_set_blocker): what it parks, what it refuses,
// how the link is released, and what happens when the blocker or the chain moves under it.
import assert from "node:assert/strict";
import {
  MAX_BLOCKER_CHAIN, checkpointDuty, claimDuty, completeDuty, deleteDuty, enqueueDuty, failDuty, runnableDuties,
  setDutyBlocker, updateDuty,
} from "../functions/src/duties.js";
import { BOARD_OPERATIONS } from "../functions/src/board-access.js";
import { ROUTE_PATHS } from "../functions/src/index.js";
import { handleMcp } from "../functions/src/mcp.js";
import { interleaveStoreCall, testStore } from "./test-store.mjs";

const board = "board";
const owner = { kind: "human", uid: "owner", name: "Owner" };
const member = { kind: "human", uid: "member", name: "Member" };
const stranger = { kind: "human", uid: "stranger", name: "Stranger" };
const token = { kind: "agent", projectId: board, tokenKey: "agent" };
const foreignToken = { kind: "agent", projectId: "other", tokenKey: "foreign" };
const submit = { kind: "agent", projectId: board, scope: "submit", tokenKey: "submit" };
const machine = { kind: "agent", projectId: board, machineId: "m1", machineRow: { machine_id: "m1", name: "Laptop" }, agentPrefix: "m1" };

const refuse = (status, fn, pattern = /./) => assert.rejects(fn, (err) => {
  assert.equal(err.status, status, err.message);
  assert.match(err.message, pattern);
  return true;
});

async function fixture() {
  const { store, table } = testStore();
  const events = [];
  const ctx = (caller = token) => ({
    caller, defaultAgentId: caller.agentPrefix, store, cfg: {}, env: {},
    publish: async (_, id, event) => { events.push({ id, ...event }); },
  });
  await store.putOne("projects", board, { name: "Board", owner_uid: owner.uid, created_at: 1, runner: { parallel: 4 } });
  await store.putOne("projects", "other", { name: "Other", owner_uid: owner.uid, created_at: 2 });
  await store.putOne("memberships", `${board}:${member.uid}`, { uid: member.uid, project_id: board });
  const row = (id) => table("duties").get(id);
  const thread = (id) => [...table("threads").values()].filter((entry) => entry.duty_id === id);
  const file = async (body = {}) => (await enqueueDuty(ctx(owner), { project_id: board, title: "Change the site", brief: "Build and verify.", ...body })).duty_id;
  /** A duty filed and claimed by `agent_id`. */
  const held = async (agent_id = "alpha", caller = token, body = {}) => {
    const id = await file(body);
    await claimDuty(ctx(caller), { duty_id: id, agent_id });
    return id;
  };
  const patch = (id, fields) => store.putOne("duties", id, { ...row(id), ...fields });
  const link = (duty_id, blocked_by, { caller = token, agent_id = "alpha", ...rest } = {}) =>
    setDutyBlocker(ctx(caller), { duty_id, blocked_by, ...(caller.kind === "agent" ? { agent_id } : {}), ...rest });
  const runnable = async (agentId = "idle") => (await runnableDuties(ctx(), board, agentId, 10, null, Date.now())).map((duty) => duty.key);
  /** Everything saved about some duties, to see that a refusal wrote nothing. */
  const saved = (...ids) => structuredClone(ids.map((id) => [row(id), thread(id)]));
  return { store, table, events, ctx, row, thread, file, held, patch, link, runnable, saved };
}

const mcp = async (ctx, method, params) => (await (await handleMcp(ctx, new Request("http://localhost/mcp", {
  method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
}), 256 * 1024)).json());

// --- An agent parks the duty it holds behind one already on the board ---------------------------
for (const [finish, blockerState] of [[completeDuty, "queued"], [failDuty, "active"]]) {
  const f = await fixture();
  const mine = await f.held("alpha", token, { priority: "backlog" });
  const other = blockerState === "active" ? await f.held("beta") : await f.file();
  const reply = await f.link(mine, other, { reason: "It changes the schema this one reads.", affinity: true });
  assert.deepEqual(reply, { ok: true, duty_id: mine, status: "blocked", blocked_by: other, changed: true });
  const parked = f.row(mine);
  assert.deepEqual([parked.status, parked.blocked_by, parked.holder, parked.lane, parked.parked_at], ["blocked", other, null, null, null]);
  assert.equal(parked.affinity ?? null, null, "a token agent keeps no machine for the duty");
  assert.equal(f.table("agents").get(`${board}:alpha`).active_duty_id, null, "parking frees the agent in the same write");
  assert.equal(f.row(other).status, blockerState, "the blocker is left as it was");
  const [note] = f.thread(mine);
  assert.equal(f.thread(mine).length, 1);
  assert.match(note.message, new RegExp(`^Waiting for "Change the site" \\(\`${other}\`\\) .* It changes the schema this one reads\\.$`));
  assert.deepEqual([note.author_type, note.author_id, note.metadata.blocked_by], ["agent", "alpha", other]);
  assert.deepEqual(f.events.at(-1), { id: mine, t: "duty", status: "blocked", ag: f.events.at(-1).ag });
  assert.ok(f.events.at(-1).ag, "the board hears the agent was freed");

  // Asked again, by the agent that no longer holds it: the same answer, and nothing written.
  const before = f.saved(mine, other);
  assert.deepEqual(await f.link(mine, other), { ...reply, changed: false });
  assert.deepEqual(f.saved(mine, other), before);
  assert.ok(!(await f.runnable()).includes(mine), "a linked duty is not runnable while its blocker is unfinished");

  if (blockerState === "queued") await claimDuty(f.ctx(), { duty_id: other, agent_id: "beta" });
  await finish(f.ctx(), { duty_id: other, agent_id: "beta", outcome_summary: "Changed the schema.", reason: "Could not be done." });
  const released = f.row(mine);
  assert.deepEqual([released.status, released.blocked_by, released.priority, released.prio_rank], ["queued", null, "immediate_blocker", 0]);
  assert.equal((await f.runnable())[0], mine, "released to the front of the queue");
  await claimDuty(f.ctx(), { duty_id: mine, agent_id: "alpha" });
}

// --- An agent makes another duty wait for the one it holds --------------------------------------
{
  const f = await fixture();
  const mine = await f.held();
  const later = await f.file({ priority: "delayed", delay_seconds: 3600 });
  const eligibleAt = f.row(later).eligible_at;
  assert.equal((await f.link(later, mine)).changed, true);
  assert.deepEqual([f.row(later).status, f.row(later).blocked_by], ["blocked", mine]);
  assert.deepEqual([f.row(mine).status, f.row(mine).assigned_agent_id], ["active", "alpha"], "the holder carries on");
  assert.equal(f.table("agents").get(`${board}:alpha`).active_duty_id, mine);
  assert.equal(f.events.at(-1).ag, undefined);
  // The holder parks for a person meanwhile: the other duty still waits for it.
  await checkpointDuty(f.ctx(), { duty_id: mine, agent_id: "alpha", set_status: "needs_decision", message: "Which schema?" });
  assert.deepEqual(await f.runnable(), []);
  await updateDuty(f.ctx(owner), { duty_id: mine, status: "done" });
  assert.deepEqual([f.row(later).status, f.row(later).eligible_at], ["queued", eligibleAt]);
  assert.deepEqual(await f.runnable(), [], "a delay outlives the link");
}

// --- A machine's own duty stays with the machine that has its worktree --------------------------
{
  const f = await fixture();
  const mine = await f.held("m1/1", machine);
  const other = await f.file();
  const third = await f.file();
  await f.link(third, mine, { caller: machine, agent_id: "m1/1", affinity: true });
  assert.equal(f.row(third).affinity ?? null, null, "a duty the machine never worked is kept for no machine");
  await f.link(mine, other, { caller: machine, agent_id: "m1/1", affinity: true });
  assert.equal(f.row(mine).affinity.machine_id, "m1");
  const unasked = await f.held("m1/2", machine);
  await f.link(unasked, other, { caller: machine, agent_id: "m1/2" });
  assert.equal(f.row(unasked).affinity ?? null, null, "only when the machine asks");
  await refuse(403, () => f.link(other, mine, { caller: machine, agent_id: "m2/1" }), /agent ids/);
}

// --- Through the MCP tool, and closed to everything not allowed it ------------------------------
{
  const f = await fixture();
  const mine = await f.held();
  const other = await f.file();
  const listed = async (caller) => (await mcp(f.ctx(caller), "tools/list", {})).result.tools.map((tool) => tool.name);
  assert.ok((await listed(token)).includes("duty_set_blocker"));
  assert.ok(!(await listed(submit)).includes("duty_set_blocker"));
  const args = { duty_id: mine, blocked_by: other, agent_id: "alpha" };
  const refused = await mcp(f.ctx(submit), "tools/call", { name: "duty_set_blocker", arguments: args });
  assert.ok(refused.error || refused.result.isError, "a submit token has no such tool");
  assert.equal(f.row(mine).status, "active");
  const done = await mcp(f.ctx(), "tools/call", { name: "duty_set_blocker", arguments: args });
  assert.deepEqual(done.result.structuredContent, { ok: true, duty_id: mine, status: "blocked", blocked_by: other, changed: true });
  assert.ok(ROUTE_PATHS.includes("/duty/blocker"));
  assert.equal(BOARD_OPERATIONS.duty_set_blocker, undefined, "not offered across a board link");
}

// --- People link duties nobody is working -------------------------------------------------------
{
  const f = await fixture();
  const [first, second, third] = [await f.file(), await f.file(), await f.file()];
  assert.equal((await f.link(second, first, { caller: owner })).changed, true);
  assert.equal((await f.link(third, second, { caller: member })).changed, true);
  assert.equal(f.thread(third)[0].author_type, "human");
  await refuse(404, () => f.link(first, third, { caller: stranger }), /not found/);
  await refuse(404, () => f.link(first, third, { caller: foreignToken }), /not found/);
  // A person cannot pull a duty out from under the session working it.
  const working = await f.held();
  const before = f.saved(working);
  await refuse(409, () => f.link(working, first, { caller: owner }), /only the agent holding it/);
  assert.deepEqual(f.saved(working), before);
}

// --- Refusals: each with a link that is otherwise fine, and nothing written ---------------------
{
  const f = await fixture();
  const mine = await f.held();
  const other = await f.file();
  const theirs = await f.held("beta");
  const elsewhere = "foreign";
  await f.store.putOne("duties", elsewhere, { ...f.row(other), project_id: "other" });
  const done = await f.file();
  await updateDuty(f.ctx(owner), { duty_id: done, status: "done" });
  const failed = await f.file();
  await updateDuty(f.ctx(owner), { duty_id: failed, status: "failed" });
  const note = await f.file();
  await f.patch(note, { kind: "note", status: "note" });
  const suggestion = await f.file();
  await f.patch(suggestion, { approval_required: true, status: "needs_decision" });
  const setup = await f.file();
  await f.patch(setup, { kind: "retro" });
  const child = await f.file();
  await f.patch(child, { delivery_parent_id: "root", delivery_machine_id: "m1" });
  const asking = await f.file();
  await updateDuty(f.ctx(owner), { duty_id: asking, status: "needs_decision" });
  const deploying = await f.file();
  await f.patch(deploying, { status: "blocked", waiting_on: "deploy", blocked_by: other });
  const linked = await f.file();
  await f.link(linked, other, { caller: owner });

  const all = [mine, other, theirs, done, failed, note, suggestion, setup, child, asking, deploying, linked];
  const before = f.saved(...all);
  const events = f.events.length;
  await refuse(400, () => f.link(mine, mine), /blocked by itself/);
  await refuse(400, () => f.link(mine, undefined), /'blocked_by' is required/);
  await refuse(400, () => f.link(mine, { id: other }), /'blocked_by' must be a string/);
  await refuse(400, () => f.link(mine, "x".repeat(65)), /at most 64/);
  await refuse(400, () => f.link(mine, other, { reason: "x".repeat(501) }), /'reason' must be at most 500/);
  await refuse(400, () => f.link(mine, other, { agent_id: "" }), /'agent_id' is required/);
  await refuse(404, () => f.link(mine, "missing"), /not found on this board/);
  await refuse(404, () => f.link(mine, elsewhere), /not found on this board/);
  await refuse(404, () => f.link(elsewhere, mine), /not found/);
  await refuse(409, () => f.link(mine, done), /already done/);
  await refuse(409, () => f.link(mine, failed), /already failed/);
  await refuse(409, () => f.link(mine, note), /note or an unapproved suggestion/);
  await refuse(409, () => f.link(mine, suggestion), /note or an unapproved suggestion/);
  await refuse(409, () => f.link(setup, mine), /only a work duty/);
  await refuse(409, () => f.link(suggestion, mine), /only a work duty/);
  await refuse(409, () => f.link(child, mine), /delivery group/);
  await refuse(409, () => f.link(mine, child), /delivery group/);
  await refuse(409, () => f.link(other, theirs, { agent_id: "gamma" }), /holding neither/);
  await refuse(409, () => f.link(mine, other, { agent_id: "beta" }), /holding neither/);
  await refuse(409, () => f.link(mine, theirs, { agent_id: "beta" }), /only the agent holding it/);
  await refuse(409, () => f.link(asking, mine), /is needs_decision/);
  await refuse(409, () => f.link(done, mine), /is done/);
  await refuse(409, () => f.link(deploying, mine), /already waiting for its deploy/);
  await refuse(409, () => f.link(deploying, other, { caller: owner }), /already waiting for its deploy/);
  await refuse(409, () => f.link(linked, mine), new RegExp(`already blocked by '${other}'`));
  assert.deepEqual(f.saved(...all), before);
  assert.equal(f.events.length, events);

  // A link left behind by a blocker that finished, went away or is on another board is replaced.
  for (const stale of [done, "gone", elsewhere]) {
    await f.patch(linked, { blocked_by: stale });
    assert.equal((await f.link(linked, mine)).changed, true);
  }
  // A parked duty takes a link, but having worked it once is not holding it.
  const parked = await f.held("gamma");
  await checkpointDuty(f.ctx(), { duty_id: parked, agent_id: "gamma", set_status: "blocked", message: "Later." });
  assert.equal(f.row(parked).assigned_agent_id, "gamma");
  await refuse(409, () => f.link(other, parked, { agent_id: "gamma" }), /holding neither/);
  assert.equal((await f.link(parked, mine)).changed, true);
  assert.deepEqual([f.row(parked).blocked_by, f.row(parked).parked_at], [mine, null]);
}

// --- Loops ---------------------------------------------------------------------------------------
{
  const f = await fixture();
  const [a, b, c] = [await f.file(), await f.file(), await f.file()];
  const human = { caller: owner };
  await f.link(a, b, human);
  await f.link(b, c, human);
  const before = f.saved(a, b, c);
  await refuse(409, () => f.link(c, b, human), /each would wait for the other/);
  const longer = await f.link(c, a, human).catch((err) => err);
  assert.equal(longer.status, 409);
  assert.deepEqual(longer.details.cycle, [a, b, c]);
  // A person moved the middle duty out of blocked: its link is stale, and live again if it goes back.
  await updateDuty(f.ctx(owner), { duty_id: b, status: "queued" });
  await refuse(409, () => f.link(c, b, human), /each would wait for the other/);
  await updateDuty(f.ctx(owner), { duty_id: b, status: "blocked" });
  assert.deepEqual(f.saved(a, c), before.filter((_, i) => i !== 1));

  // A chain ends at a blocker that is gone, on another board or finished, and none of them is written.
  for (const end of ["gone", "foreign", "finished"]) {
    const h = await fixture();
    const [waiting, blocker] = [await h.file(), await h.file()];
    await h.store.putOne("duties", "foreign", { ...h.row(blocker), project_id: "other", blocked_by: waiting });
    await h.store.putOne("duties", "finished", { ...h.row(blocker), status: "done", blocked_by: waiting });
    await h.patch(blocker, { status: "blocked", blocked_by: end });
    assert.equal((await h.link(waiting, blocker, human)).changed, true);
    assert.deepEqual([h.row("foreign").rev ?? 0, h.row("finished").rev ?? 0], [0, 0]);
  }

  // The longest chain that is checked, and one more.
  const g = await fixture();
  const chain = [];
  for (let i = 0; i <= MAX_BLOCKER_CHAIN; i++) chain.push(await g.file());
  for (let i = 1; i < MAX_BLOCKER_CHAIN; i++) await g.link(chain[i - 1], chain[i], human);
  const tail = await g.file();
  assert.equal((await g.link(tail, chain[0], human)).changed, true, `${MAX_BLOCKER_CHAIN} duties in a row can be checked`);
  await g.link(chain[MAX_BLOCKER_CHAIN - 1], chain[MAX_BLOCKER_CHAIN], human);
  const extra = await g.file();
  await refuse(409, () => g.link(extra, chain[0], human), /too many to check/);
  assert.equal(g.row(extra).status, "queued");
  // The far end finishing shortens it again.
  await updateDuty(g.ctx(owner), { duty_id: chain[MAX_BLOCKER_CHAIN], status: "done" });
  assert.equal((await g.link(extra, chain[0], human)).changed, true);
}

// --- Races: one writer paused after its last read, the other committed first --------------------
const writes = (id) => (ops) => ops.some((op) => op.collection === "duties" && op.key === id);
{
  // The blocker finishes first: the link is refused whole, instead of stranding the duty behind it.
  const f = await fixture();
  const mine = await f.held();
  const other = await f.held("beta");
  const late = await interleaveStoreCall(f.store, "transaction", writes(mine), () => f.link(mine, other),
    () => completeDuty(f.ctx(), { duty_id: other, agent_id: "beta", outcome_summary: "Done first." }));
  assert.equal(late.error?.status, 409);
  assert.equal(late.error.details.concurrent_write, true);
  assert.deepEqual([f.row(mine).status, f.row(mine).blocked_by ?? null, f.thread(mine).length], ["active", null, 0]);
  assert.equal(f.table("agents").get(`${board}:alpha`).active_duty_id, mine);
  await refuse(409, () => f.link(mine, other), /already done/);
}
{
  // The link commits first: the completion that read no waiting duty is refused, and its retry releases it.
  const f = await fixture();
  const mine = await f.held();
  const other = await f.held("beta");
  const complete = () => completeDuty(f.ctx(), { duty_id: other, agent_id: "beta", outcome_summary: "Done." });
  const stale = await interleaveStoreCall(f.store, "transaction", writes(other), complete, () => f.link(mine, other));
  assert.equal(stale.error?.status, 409);
  assert.deepEqual([f.row(mine).status, f.row(other).status], ["blocked", "active"]);
  await complete();
  assert.deepEqual([f.row(mine).status, f.row(mine).blocked_by, f.row(other).status], ["queued", null, "done"]);
}
{
  // The blocker is deleted first.
  const f = await fixture();
  const [waiting, other] = [await f.file(), await f.file()];
  const late = await interleaveStoreCall(f.store, "transaction", writes(waiting), () => f.link(waiting, other, { caller: owner }),
    () => deleteDuty(f.ctx(owner), { duty_id: other }));
  assert.equal(late.error?.status, 409);
  assert.equal(f.row(waiting).status, "queued");
  await refuse(404, () => f.link(waiting, other, { caller: owner }), /not found on this board/);
}
{
  // Two links that share no duty, and close a loop between them through links already there.
  const f = await fixture();
  const [a, b, c, d] = [await f.file(), await f.file(), await f.file(), await f.file()];
  await f.patch(b, { status: "blocked", blocked_by: c });
  await f.patch(d, { status: "blocked", blocked_by: a });
  const human = { caller: owner };
  const second = await interleaveStoreCall(f.store, "transaction", writes(a), () => f.link(a, b, human), () => f.link(c, d, human));
  assert.equal(second.error?.status, 409);
  assert.deepEqual([f.row(a).status, f.row(c).status, f.row(c).blocked_by], ["queued", "blocked", d]);
  await refuse(409, () => f.link(a, b, human), /each would wait for the other/);
}
{
  // A link whose blocker ended without releasing it is repaired by the next idle poll.
  const f = await fixture();
  const [waiting, other] = [await f.file(), await f.file()];
  await f.link(waiting, other, { caller: owner });
  await f.patch(other, { status: "failed" });
  assert.deepEqual(await f.runnable(), [waiting]);
  assert.equal(f.row(waiting).blocked_by, null);
}

console.log("Duty blocker: park own duty, hold another back, release on done, failed and deleted, refusals, loops, chain limit and races passed.");
