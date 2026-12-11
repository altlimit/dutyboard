#!/usr/bin/env node
// A duty that waits for its deploy before it is done (docs/design/post-deploy.md, piece 1, and
// docs/design/post-deploy-wait.md for how a machine and the board agree on a wait), against the real
// handlers and an in-memory datastore: the profile's three settings, a machine holding a duty for its
// deploy under a name it chose and then waking or finishing it, both safe to ask again, every other change
// of status ending the wait, and the clock waking a duty whose machine never reported.
import assert from "node:assert/strict";
import {
  enqueueDuty, claimDuty, checkpointDuty, completeDuty, failDuty, resolveDuty, updateDuty, cancelDuty, handoffDuty, getDuty, deleteDuty, pollDuties,
  deployWaitDuty, deployReportDuty, fenceDuty, wakeStalledDeploys, WAKE_CALLS,
} from "../functions/src/duties.js";
import { updateProfile, proposeProfile, mergeProfile, MAX_DEPLOY_SECRETS } from "../functions/src/profile.js";
import { setRoster } from "../functions/src/roster.js";
import { createSchedule, runDueSchedules } from "../functions/src/schedules.js";
import { handleMcp } from "../functions/src/mcp.js";
import { ROUTE_PATHS } from "../functions/src/index.js";
import { RUN_RESERVE } from "../functions/src/budget.js";
import { interleaveStoreCall, testStore } from "./test-store.mjs";
import { DUTY_LOCKS, sweepDutyLocks } from "../functions/src/duty-write.js";
import { attachToDuty } from "../functions/src/attachments.js";

const MINUTE = 60_000;
let now = 1_800_000_000_000;
Date.now = () => now;

const owner = { kind: "human", uid: "owner", name: "Owner" };
/** A machine key naming the board, as identify answers it: its sessions are `<id>/1`, `<id>/2`, … */
const machine = (id, name, projectId = "board") => ({
  kind: "agent", projectId, tokenName: name, defaultAgentId: id, machineId: id, machineKey: `key-${id}`, machineRow: { machine_id: id, name }, agentPrefix: id,
});
const laptop = machine("m1", "Laptop");
const desktop = machine("m2", "Desktop");
const elsewhere = machine("m3", "Elsewhere", "other");
const token = { kind: "agent", projectId: "board", tokenKey: "tok", tokenName: "token", defaultAgentId: "tok-agent" };

/** Names as a machine makes them: 32 hex characters. Each hold here is a new wait unless it names one. */
let named = 0;
const newId = (kind) => `${kind}${String(++named).padStart(31, "0")}`;
const deployingDuty = (ctx, body) => deployWaitDuty(ctx, { wait_id: newId("a"), ...body });
/** A report for the duty's latest wait, as the machine that holds it would name it. */
const deployedDuty = async (ctx, body) =>
  deployReportDuty(ctx, { wait_id: (await ctx.store.get("duties", body.duty_id))?.deploy_wait?.id || newId("a"), report_id: newId("b"), ...body });

async function fixture() {
  const { store, table } = testStore();
  const events = [];
  await store.putOne("projects", "board", { owner_uid: "owner", name: "Board", runner: { parallel: 1 } });
  await store.putOne("projects", "other", { owner_uid: "stranger", name: "Other" });
  const ctx = (caller = owner) => ({ caller, defaultAgentId: caller.defaultAgentId || "", store, cfg: {}, env: {}, publish: async (_, __, payload) => events.push(payload) });
  const row = (id) => table("duties").get(id);
  const thread = (id) => [...table("threads").values()].filter((e) => e.duty_id === id).sort((a, b) => a.created_at - b.created_at || (a.key < b.key ? -1 : 1));
  /** A duty filed by the owner and claimed by `lane` of `caller`. */
  const held = async ({ caller = laptop, lane = `${caller.agentPrefix}/1`, title = "Ship the page" } = {}) => {
    const { duty_id } = await enqueueDuty(ctx(), { project_id: "board", title, brief: "Change the page." });
    await claimDuty(ctx(caller), { duty_id, agent_id: lane });
    return duty_id;
  };
  /** A duty held, then parked for its deploy by the machine running it. */
  const waiting = async (extra = {}) => {
    const id = await held();
    await deployingDuty(ctx(laptop), { duty_id: id, agent_id: "m1/1", outcome_summary: "Changed the page.", waiting_for: "deploy-site.yml for 3f2a9c1b7d4e", ...extra });
    return id;
  };
  return { store, table, events, ctx, row, thread, held, waiting };
}

const saved = (f) => structuredClone([[...f.table("duties")], [...f.table("agents")], [...f.table("threads")], [...f.table("finishes")]]);

/** A refusal with `status` that wrote nothing: the duty, the agents and the thread as they were. */
async function refused(f, status, fn, re = /./, reason) {
  const before = saved(f);
  let details;
  await assert.rejects(fn, (err) => {
    assert.equal(err.status, status, `${err.status} ${err.message}`);
    assert.match(err.message, re);
    if (reason) assert.equal(err.details?.reason, reason);
    details = err.details;
    return true;
  });
  assert.deepEqual(saved(f), before, "a refusal writes nothing");
  return details;
}

/** An answer that wrote nothing: a hold or a report asked again. */
async function unchanged(f, fn) {
  const before = saved(f);
  const answer = await fn();
  assert.deepEqual(saved(f), before, "asking again writes nothing");
  return answer;
}

/** How a wait that ended `by` is answered to a report that came after: 200, not applied. */
const notApplied = (answer, by, status, reportId = null) => {
  const { id, machine_id, ...wait } = answer.deploy_wait;
  assert.deepEqual(
    [answer.ok, answer.applied, answer.status, wait],
    [true, false, status, { waiting: false, by, report_id: reportId, status }],
  );
  return answer;
};

const interleave = (f, collection, id, matches, start, commitFirst) =>
  interleaveStoreCall(f.store, "transaction",
    (ops) => ops.some((op) => op.collection === collection && op.key === id && matches(op.data)), start, commitFirst);

const reportDeploy = (f, id, report = "Deployed.", complete = false) =>
  deployedDuty(f.ctx(laptop), { duty_id: id, agent_id: "m1/1", report, complete });

const stopWork = (f, id) => cancelDuty(f.ctx(), { duty_id: id, reason: "Stop this work." });

// Force the interleaving reported by QA, including writes that raced after the clock's re-read.
for (const mode of ["report", "sweep", "finish", "park"]) {
  const f = await fixture();
  const id = mode === "park" ? await f.held() : await f.waiting();
  const start = {
    report: () => reportDeploy(f, id),
    sweep: () => wakeStalledDeploys(f.ctx(), now + 90 * MINUTE),
    finish: () => reportDeploy(f, id, "Nothing deployed.", true),
    park: () => deployingDuty(f.ctx(laptop), { duty_id: id, agent_id: "m1/1", outcome_summary: "Landed." }),
  }[mode];
  const pendingStatus = { report: "queued", sweep: "queued", finish: "done", park: "blocked" }[mode];
  const loser = await interleave(f, "duties", id, (row) => row?.status === pendingStatus, start, () => stopWork(f, id));
  if (mode === "sweep") assert.equal(loser.value, 0, "a conflicted sweep wakes nothing");
  else if (mode === "park") assert.equal(loser.error?.status, 409, mode);
  else notApplied(loser.value, "moved", "failed");
  assert.deepEqual([f.row(id).status, f.row(id).holder, f.row(id).lane], ["failed", null, null], mode);
  assert.equal(f.table("agents").get("board:m1/1").active_duty_id, null, mode);
  assert.deepEqual(f.thread(id).map((entry) => entry.metadata?.terminal), mode === "park" ? ["failed"] : [undefined, "failed"], mode);
  assert.equal(f.table("finishes").size, 0, mode);
}
for (const move of [
  (f, id) => updateDuty(f.ctx(), { duty_id: id, status: "needs_decision" }),
  (f, id) => resolveDuty(f.ctx(), { duty_id: id, resolution_text: "I checked it." }),
  (f, id) => checkpointDuty(f.ctx(), { duty_id: id, set_status: "needs_decision", message: "Hold on." }),
  (f, id) => updateDuty(f.ctx(), { duty_id: id, status: "done" }),
  (f, id) => deleteDuty(f.ctx(), { duty_id: id }),
]) {
  const f = await fixture();
  const id = await f.waiting();
  const lost = await interleave(f, "duties", id, (row) => row?.status === "queued", () => reportDeploy(f, id), () => move(f, id));
  // Paused after its last read: the report is answered from the row the move left, and a removed duty is gone.
  if (f.row(id)) notApplied(lost.value, "moved", f.row(id).status);
  else assert.equal(lost.error?.status, 409);
  assert.ok(!f.row(id)?.deploy_report, "the move or removal stands without the late report");
  assert.ok(!f.thread(id).some((entry) => entry.metadata?.deploy_report), "and nothing is said of the report on the thread");
}
{
  const f = await fixture();
  const id = await f.waiting();
  const first = newId("b");
  const late = await interleave(f, "duties", id, (row) => row?.status === "queued", () => reportDeploy(f, id, "Late duplicate."), async () => {
    await deployedDuty(f.ctx(laptop), { duty_id: id, agent_id: "m1/1", report: "First report.", report_id: first });
    await claimDuty(f.ctx(laptop), { duty_id: id, agent_id: "m1/1" });
  });
  // The wait ended by the first report, and the duty has moved on since: the late one is told both.
  assert.deepEqual([late.value.applied, late.value.status, late.value.deploy_wait.by, late.value.deploy_wait.report_id, late.value.deploy_wait.status], [false, "active", "report", first, "queued"]);
  assert.deepEqual([f.row(id).status, f.row(id).holder, f.row(id).lane, f.row(id).deploy_report], ["active", "board:m1/1", "board#1", "First report."]);
  assert.equal(f.table("agents").get("board:m1/1").active_duty_id, id);
  assert.equal(f.thread(id).filter((entry) => entry.metadata?.deploy_report).length, 1);
}
{
  const f = await fixture();
  const id = await f.waiting();
  await reportDeploy(f, id);
  const claim = () => claimDuty(f.ctx(laptop), { duty_id: id, agent_id: "m1/1" });
  const stale = await interleave(f, "duties", id, (row) => row?.status === "active", claim, () => stopWork(f, id));
  assert.equal(stale.error?.status, 409);
  assert.equal(f.row(id).status, "failed");
  assert.equal(f.table("agents").get("board:m1/1").active_duty_id, null);
}
{
  const f = await fixture();
  const id = await f.waiting();
  const late = await interleave(f, "duties", id, (row) => row?.status === "queued", () => reportDeploy(f, id), async () => {
    await reportDeploy(f, id);
    await claimDuty(f.ctx(laptop), { duty_id: id, agent_id: "m1/1" });
    await deployingDuty(f.ctx(laptop), { duty_id: id, agent_id: "m1/1", outcome_summary: "Landed again." });
  });
  assert.deepEqual([late.error?.status, late.error?.details?.reason], [409, "other_wait"], "an in-flight report never crosses into a new wait");
  assert.deepEqual([late.error.details.status, late.error.details.deploy_wait.id, late.error.details.deploy_wait.waiting], ["blocked", f.row(id).deploy_wait.id, true]);
  assert.deepEqual([f.row(id).status, f.row(id).pending_outcome, f.row(id).deploy_wait.by], ["blocked", "Landed again.", null]);
}
for (const sweepFirst of [false, true]) {
  const f = await fixture();
  const id = await f.waiting();
  const sweep = () => wakeStalledDeploys(f.ctx(), now + 90 * MINUTE);
  const report = () => reportDeploy(f, id);
  const loser = await interleave(f, "duties", id, (row) => row?.status === "queued", sweepFirst ? report : sweep, sweepFirst ? sweep : report);
  if (sweepFirst) notApplied(loser.value, "clock", "queued");
  else assert.equal(loser.value, 0);
  assert.deepEqual([f.row(id).deploy_wait.by, f.row(id).deploy_wait.status], [sweepFirst ? "clock" : "report", "queued"]);
  assert.equal(f.thread(id).filter((entry) => entry.metadata?.deploy_report).length, 1);
  assert.match(f.row(id).deploy_report, sweepFirst ? /did not report back/ : /^Deployed\.$/);
}
{
  const f = await fixture();
  const id = await f.waiting();
  const result = await interleave(f, "duties", id, (row) => row?.status === "done", () => reportDeploy(f, id, "Nothing deployed.", true), () =>
    checkpointDuty(f.ctx(), { duty_id: id, message: "Please check this one anyway." }));
  assert.equal(result.value?.status, "queued", "a report retries the same wait when a note wins and wakes for the note");
  assert.equal(f.table("finishes").size, 0);
  assert.ok(f.thread(id).some((entry) => entry.author_type === "human"));
}
{
  const f = await fixture();
  const id = await f.waiting();
  const transaction = f.store.transaction;
  let edits = 0;
  f.store.transaction = async (ops) => {
    if (edits < 4 && ops.some((op) => op.collection === "duties" && op.key === id && op.data?.status === "queued")) {
      await updateDuty(f.ctx(), { duty_id: id, title: `Edited ${++edits}` });
    }
    return transaction(ops);
  };
  await assert.rejects(() => reportDeploy(f, id), { status: 503 });
  assert.equal(edits, 3, "one report makes at most three attempts");
  assert.equal(f.row(id).waiting_on, "deploy");
  f.store.transaction = transaction;
  assert.equal((await reportDeploy(f, id)).status, "queued");
}
{
  const f = await fixture();
  const id = await f.held();
  now += MINUTE;
  const key = "board:m1/1";
  const parked = await interleave(f, "agents", key, (row) => row?.active_duty_id === id, () => pollDuties(f.ctx(laptop), { agent_id: "m1/1" }), () =>
    deployingDuty(f.ctx(laptop), { duty_id: id, agent_id: "m1/1", outcome_summary: "Landed." }));
  assert.ok(parked.value);
  assert.equal(f.table("agents").get(key).active_duty_id, null, "a late heartbeat cannot restore an old assignment");
}
{
  const f = await fixture();
  const id = await f.held();
  const ctx = f.ctx();
  const deleted = [];
  ctx.cfg.blobInstance = "files";
  ctx.env.blob = { uploadUrl: async () => ({ id: "upload" }), delete: async (_, keys) => deleted.push(...keys) };
  const stale = await interleave(f, "duties", id, (row) => row?.attachment_count === 1, () => attachToDuty(ctx, { duty_id: id, name: "screen.png", size: 200 }), () =>
    deployingDuty(f.ctx(laptop), { duty_id: id, agent_id: "m1/1", outcome_summary: "Landed." }));
  assert.ok(stale.value?.attachment_id);
  assert.equal(f.row(id).waiting_on, "deploy");
  assert.equal(f.row(id).attachment_count, 1);
  assert.equal(f.table("attachments").size, 1);
  assert.deepEqual(deleted, []);
}
{
  const f = await fixture();
  const id = await f.held();
  const ctx = f.ctx();
  const deleted = [];
  ctx.cfg.blobInstance = "files";
  ctx.env.blob = { uploadUrl: async () => ({ id: "upload" }), delete: async (_, keys) => deleted.push(...keys) };
  const stale = await interleave(f, "duties", id, (row) => row?.attachment_count === 1, () => attachToDuty(ctx, { duty_id: id, name: "screen.png", size: 200 }), () => deleteDuty(f.ctx(), { duty_id: id }));
  assert.equal(stale.error?.status, 404);
  assert.equal(f.row(id), undefined);
  assert.equal(f.table("attachments").size, 0);
  assert.deepEqual(deleted, ["upload"]);
}
{
  const f = await fixture();
  const id = await f.held();
  const ensure = f.store.ensureUniqueIndex;
  f.store.ensureUniqueIndex = async (name, fields) => name === DUTY_LOCKS ? false : ensure(name, fields);
  await refused(f, 503, () => deployingDuty(f.ctx(laptop), { duty_id: id, agent_id: "m1/1", outcome_summary: "Landed." }), /index/);
}
{
  const f = await fixture();
  for (let n = 0; n < 205; n++) await f.store.putOne(DUTY_LOCKS, `old-${n}`, { at: now - 11 * MINUTE });
  await f.store.putOne(DUTY_LOCKS, "recent", { at: now - 9 * MINUTE });
  await sweepDutyLocks({ ...f.ctx(), budget: { left: () => RUN_RESERVE + 1 } }, now);
  assert.equal(f.table(DUTY_LOCKS).size, 206, "the lock sweep waits until it can afford the query and delete");
  await sweepDutyLocks(f.ctx(), now);
  assert.equal(f.table(DUTY_LOCKS).size, 6, "only one page of old locks is removed per tick");
  await sweepDutyLocks(f.ctx(), now);
  assert.deepEqual([...f.table(DUTY_LOCKS).keys()], ["recent"], "recent revisions, including deletes, stay protected");
}

// --- the routes: REST for the machine, never a session's tool --------------------------------------
assert.ok(ROUTE_PATHS.includes("/duty/deploy-wait") && ROUTE_PATHS.includes("/duty/deploy-report") && ROUTE_PATHS.includes("/duty/fence"));
assert.ok(!ROUTE_PATHS.includes("/duty/deploying") && !ROUTE_PATHS.includes("/duty/deployed"), "the names they replaced are gone");
{
  const f = await fixture();
  const listed = await (await handleMcp(f.ctx(laptop), new Request("http://x/mcp", { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) }), 1 << 20)).json();
  const names = listed.result.tools.map((t) => t.name);
  assert.ok(names.includes("duty_complete"), "the tool list is read");
  assert.deepEqual(names.filter((n) => /deploy/.test(n)), [], "a session cannot hold or wake its own duty");
}

// --- park from active ------------------------------------------------------------------------------
{
  const f = await fixture();
  const id = await f.held();
  assert.equal(f.table("agents").get("board:m1/1").active_duty_id, id);
  f.events.length = 0;
  const wait = newId("a");
  const parked = await deployingDuty(f.ctx(laptop), { duty_id: id, agent_id: "m1/1", wait_id: wait, outcome_summary: "Changed the page.", waiting_for: "deploy-site.yml for 3f2a9c1b7d4e" });
  const waitView = { id: wait, machine_id: "m1", waiting: true, by: null, report_id: null, status: null };
  assert.deepEqual(parked, { ok: true, duty_id: id, status: "blocked", wake_at: now + 90 * MINUTE, repeated: false, deploy_wait: waitView });
  const r = f.row(id);
  assert.deepEqual(r.deploy_wait, { id: wait, machine_id: "m1", by: null, report_id: null, status: null, at: now });
  assert.equal(r.status, "blocked");
  assert.equal(r.waiting_on, "deploy");
  assert.equal(r.waiting_for, "deploy-site.yml for 3f2a9c1b7d4e");
  assert.equal(r.wake_at, now + 90 * MINUTE);
  assert.equal(r.pending_outcome, "Changed the page.");
  assert.deepEqual([r.holder, r.lane, r.blocked_by, r.deploy_report], [null, null, null, null], "holder and lane freed");
  assert.deepEqual(r.affinity, { machine_id: "m1", machine_name: "Laptop", at: now }, "kept for the machine following the deploy");
  assert.ok(!r.outcome_summary && !r.finished_at, "not done: no outcome");
  assert.equal(f.table("finishes").size, 0, "no finish counted");
  assert.equal(f.table("agents").get("board:m1/1").active_duty_id, null, "the agent is freed");
  const entry = f.thread(id).at(-1);
  assert.equal(entry.author_id, "m1/1");
  assert.equal(entry.kind, "checkpoint");
  assert.equal(entry.message, "Landed; waiting for its deploy (deploy-site.yml for 3f2a9c1b7d4e) before it is done. What it did: Changed the page.");
  assert.deepEqual(f.events, [{ t: "duty", id, status: "blocked", ag: { id: "m1/1", active: null, seen: now } }]);
  // The lane and the agent are free for other work while it waits.
  const next = await f.held({ title: "Something else" });
  assert.equal(f.row(next).status, "active");
  // Its readers are told it waits.
  const got = (await getDuty(f.ctx(), { duty_id: id })).duty;
  assert.deepEqual(
    [got.status, got.waiting_on, got.waiting_for, got.wake_at, got.pending_outcome, got.deploy_report],
    ["blocked", "deploy", "deploy-site.yml for 3f2a9c1b7d4e", now + 90 * MINUTE, "Changed the page.", null],
  );
  assert.deepEqual(got.deploy_wait, waitView);
  assert.ok(!("waiting_rev" in got), "what the function keeps to itself is not answered");
  const plain = (await getDuty(f.ctx(), { duty_id: next })).duty;
  assert.ok(!("deploy_wait" in plain), "a duty that never waited has none");
  assert.deepEqual([plain.waiting_on, plain.waiting_for, plain.wake_at, plain.pending_outcome, plain.deploy_report], [null, null, null, null, null], "every duty answers the fields");

  // How long it waits: what the machine asks for, within 15 minutes and 3 hours.
  await completeDuty(f.ctx(laptop), { duty_id: next, agent_id: "m1/1", outcome_summary: "Done." });
  for (const [asked, minutes] of [[undefined, 90], [1, 15], [15, 15], [180, 180], [500, 180], [45, 45]]) {
    const another = await f.held();
    const answer = await deployingDuty(f.ctx(laptop), { duty_id: another, agent_id: "m1/1", outcome_summary: "Done.", ...(asked === undefined ? {} : { wait_minutes: asked }) });
    assert.equal(answer.wake_at, now + minutes * MINUTE, `wait_minutes ${asked}`);
  }
  // An outcome of 4000 characters is kept whole.
  const long = await f.held();
  await deployingDuty(f.ctx(laptop), { duty_id: long, agent_id: "m1/1", outcome_summary: "o".repeat(4000) });
  assert.equal(f.row(long).pending_outcome.length, 4000);
}

// --- refused ---------------------------------------------------------------------------------------
{
  const f = await fixture();
  const id = await f.held();
  const valid = { duty_id: id, agent_id: "m1/1", outcome_summary: "Changed the page." };
  await refused(f, 409, () => deployingDuty(f.ctx(laptop), { ...valid, agent_id: "m1/2" }), /not an active work duty that 'm1\/2' holds/);
  await refused(f, 403, () => deployingDuty(f.ctx(desktop), valid), /agent ids are 'm2'/);
  await refused(f, 409, () => deployingDuty(f.ctx(desktop), { ...valid, agent_id: "m2/1" }), /not an active work duty/);
  await refused(f, 403, () => deployingDuty(f.ctx(token), valid), /only the machine/);
  await refused(f, 403, () => deployingDuty(f.ctx(owner), valid), /only the machine/);
  await refused(f, 404, () => deployingDuty(f.ctx(elsewhere), { ...valid, agent_id: "m3/1" }), /not found/);
  await refused(f, 400, () => deployingDuty(f.ctx(laptop), { ...valid, outcome_summary: "" }), /outcome_summary/);
  await refused(f, 400, () => deployingDuty(f.ctx(laptop), { ...valid, outcome_summary: "o".repeat(4001) }), /4000/);
  await refused(f, 400, () => deployingDuty(f.ctx(laptop), { ...valid, waiting_for: "w".repeat(501) }), /500/);
  await refused(f, 400, () => deployingDuty(f.ctx(laptop), { ...valid, wait_minutes: "soon" }), /wait_minutes/);
  await refused(f, 400, () => deployingDuty(f.ctx(laptop), { ...valid, agent_id: "" }), /agent_id/);
  // The wait's name: required, 16 to 64 of a-z and 0-9, exactly as sent.
  for (const bad of [undefined, null, "", 7, "a".repeat(15), "a".repeat(65), "A".repeat(16), `${"a".repeat(16)} `, "a".repeat(15) + "-", ["a".repeat(16)]]) {
    await refused(f, 400, () => deployWaitDuty(f.ctx(laptop), { ...valid, wait_id: bad }), /wait_id/);
  }
  // Not a work duty: a setup or a rules duty is the board's own, and nothing it lands deploys.
  await f.store.putOne("duties", id, { ...f.row(id), kind: "rules" });
  await refused(f, 409, () => deployingDuty(f.ctx(laptop), valid), /not an active work duty/);
  await f.store.putOne("duties", id, { ...f.row(id), kind: "work" });
  // Not active: a person moved it.
  await checkpointDuty(f.ctx(), { duty_id: id, message: "Wait.", set_status: "needs_decision" });
  const moved = await refused(f, 409, () => deployingDuty(f.ctx(laptop), valid), /not an active work duty/);
  assert.deepEqual([moved.status, moved.deploy_wait], ["needs_decision", null], "a refused hold says where the duty is");
  // And a person's note the session has not been shown, as on duty_complete: refused once, with the note.
  await resolveDuty(f.ctx(), { duty_id: id, resolution_text: "Go on." });
  await claimDuty(f.ctx(laptop), { duty_id: id, agent_id: "m1/1" });
  now += 1000;
  await checkpointDuty(f.ctx(), { duty_id: id, message: "Also fix the footer." });
  await assert.rejects(() => deployingDuty(f.ctx(laptop), valid), (err) => err.status === 409 && /Also fix the footer/.test(err.message));
  assert.equal(f.row(id).status, "active", "still the session's");
  assert.equal((await deployingDuty(f.ctx(laptop), valid)).status, "blocked", "and the next try, having been shown it, goes through");
  for (const length of [16, 64]) {
    const edge = await f.held();
    const name = "9".repeat(length);
    assert.equal((await deployWaitDuty(f.ctx(laptop), { ...valid, duty_id: edge, wait_id: name })).deploy_wait.id, name);
    await reportDeploy(f, edge);
    await claimDuty(f.ctx(laptop), { duty_id: edge, agent_id: "m1/1" });
    await completeDuty(f.ctx(laptop), { duty_id: edge, agent_id: "m1/1", outcome_summary: "Checked." });
  }
}
{
  // On a board with a team, a builder whose work is verified first cannot have its complete held either:
  // it hands the duty to QA, as it would be told on duty_complete.
  const f = await fixture();
  await setRoster(f.ctx(), { project_id: "board", preset: "software" });
  const id = await f.held();
  await handoffDuty(f.ctx(laptop), { duty_id: id, agent_id: "m1/1", to_role: "engineer", note: "Build it." });
  await claimDuty(f.ctx(laptop), { duty_id: id, agent_id: "m1/1" });
  await refused(f, 409, () => deployingDuty(f.ctx(laptop), { duty_id: id, agent_id: "m1/1", outcome_summary: "Built." }), /do not finish this duty yourself/);
  await handoffDuty(f.ctx(laptop), { duty_id: id, agent_id: "m1/1", to_role: "qa", note: "Built; check it." });
  await claimDuty(f.ctx(laptop), { duty_id: id, agent_id: "m1/1" });
  assert.equal((await deployingDuty(f.ctx(laptop), { duty_id: id, agent_id: "m1/1", outcome_summary: "Verified and landed." })).status, "blocked", "QA, which lands it, may");
}

// --- woken with the report -------------------------------------------------------------------------
{
  const f = await fixture();
  const id = await f.waiting();
  const report = `deploy-site.yml deployed 3f2a9c1b7d4e: https://github.com/example/site/actions/runs/1. ${"r".repeat(300)}`;
  now += 5 * MINUTE;
  f.events.length = 0;
  const wait = f.row(id).deploy_wait.id;
  const reportId = newId("b");
  const woke = await deployedDuty(f.ctx(laptop), { duty_id: id, agent_id: "m1/2", report, report_id: reportId });
  const ended = { id: wait, machine_id: "m1", waiting: false, by: "report", report_id: reportId, status: "queued" };
  assert.deepEqual(woke, { ok: true, duty_id: id, status: "queued", applied: true, deploy_wait: ended });
  const r = f.row(id);
  assert.deepEqual(r.deploy_wait, { id: wait, machine_id: "m1", by: "report", report_id: reportId, status: "queued", at: now });
  assert.deepEqual([r.status, r.priority, r.prio_rank], ["queued", "immediate_blocker", 0], "at the front of the queue");
  assert.equal(r.deploy_report, report);
  assert.deepEqual([r.waiting_on, r.waiting_for, r.wake_at], [null, null, null], "no longer waiting");
  assert.equal(r.pending_outcome, "Changed the page.", "what the session said it did is kept for it");
  assert.deepEqual(r.affinity, { machine_id: "m1", machine_name: "Laptop", at: now }, "for the machine that has its conversation");
  const entry = f.thread(id).at(-1);
  assert.deepEqual([entry.author_id, entry.kind], ["m1/2", "note"]);
  assert.ok(entry.message.endsWith(report), "the report is on the thread");
  assert.deepEqual(f.events, [{ t: "duty", id, status: "queued" }]);
  // Offered to that machine, and not to another while it is there.
  const mine = (await pollDuties(f.ctx(laptop), { agent_id: "m1/1", limit: 5 })).runnable_duties.find((d) => d.id === id);
  assert.ok(mine && mine.deploy_report.length <= 220 && mine.pending_outcome === "Changed the page.", "the queue's brief carries it, clipped");
  assert.deepEqual(mine.deploy_wait, ended, "and how its wait ended");
  assert.ok(!(await pollDuties(f.ctx(desktop), { agent_id: "m2/1", limit: 5 })).runnable_duties.some((d) => d.id === id));
  // The claim's brief carries it whole.
  const claim = await claimDuty(f.ctx(laptop), { duty_id: id, agent_id: "m1/1" });
  assert.equal(claim.duty.deploy_report, report);
  assert.equal(claim.duty.pending_outcome, "Changed the page.");
  assert.deepEqual(claim.duty.deploy_wait, ended, "the claim says how its wait ended, so the machine needs no other call");
  const inHand = (await pollDuties(f.ctx(laptop), { agent_id: "m1/1" })).active_duty;
  assert.equal(inHand.deploy_report, report, "and so does the poll of the duty in hand");
  assert.deepEqual(inHand.deploy_wait, ended);
  assert.deepEqual((await getDuty(f.ctx(laptop), { duty_id: id })).duty.deploy_wait, ended);
  // The same report again, and another one, find it woken: both are told which report woke it.
  for (const again of [reportId, newId("b")]) {
    const repeat = await unchanged(f, () => deployedDuty(f.ctx(laptop), { duty_id: id, agent_id: "m1/2", report, report_id: again, complete: again !== reportId }));
    assert.deepEqual(repeat, { ok: true, duty_id: id, status: "active", applied: false, deploy_wait: ended });
  }
  // The session checks, and completes: the finish clears what the wait left, and not how the wait ended.
  await completeDuty(f.ctx(laptop), { duty_id: id, agent_id: "m1/1", outcome_summary: "Changed the page; checked it live." });
  assert.deepEqual([f.row(id).status, f.row(id).deploy_report, f.row(id).pending_outcome], ["done", null, null]);
  assert.deepEqual((await getDuty(f.ctx(), { duty_id: id })).duty.deploy_wait, ended);
  assert.deepEqual(await unchanged(f, () => deployedDuty(f.ctx(laptop), { duty_id: id, agent_id: "m1/2", report, report_id: reportId })), { ok: true, duty_id: id, status: "done", applied: false, deploy_wait: ended });
}

// --- refused: another machine, a project token, someone else's board, a bad body -------------------
{
  const f = await fixture();
  const id = await f.waiting();
  const valid = { duty_id: id, agent_id: "m1/1", report: "deployed" };
  await refused(f, 403, () => deployedDuty(f.ctx(desktop), { ...valid, agent_id: "m2/1" }), /another machine follows/);
  await refused(f, 403, () => deployedDuty(f.ctx(desktop), valid), /agent ids are 'm2'/);
  await refused(f, 403, () => deployedDuty(f.ctx(token), valid), /only the machine/);
  await refused(f, 403, () => deployedDuty(f.ctx(owner), valid), /only the machine/);
  await refused(f, 404, () => deployedDuty(f.ctx(elsewhere), { ...valid, agent_id: "m3/1" }), /not found/);
  await refused(f, 400, () => deployedDuty(f.ctx(laptop), { ...valid, report: "" }), /report/);
  await refused(f, 400, () => deployedDuty(f.ctx(laptop), { ...valid, report: "r".repeat(4001) }), /4000/);
  await refused(f, 400, () => deployedDuty(f.ctx(laptop), { ...valid, complete: "yes" }), /complete/);
  await refused(f, 400, () => deployedDuty(f.ctx(laptop), { duty_id: id, report: "deployed", agent_id: "" }), /agent_id/);
  // Both names are required, in the same form as a wait's.
  for (const field of ["wait_id", "report_id"]) {
    for (const bad of [undefined, "", "a".repeat(15), "a".repeat(65), "A".repeat(16), 12345678901234567890]) {
      await refused(f, 400, () => deployReportDuty(f.ctx(laptop), { ...valid, wait_id: f.row(id).deploy_wait.id, report_id: newId("b"), [field]: bad }), new RegExp(field));
    }
  }
  // Another wait than the duty's: refused, with the one it has.
  const other = await refused(f, 409, () => deployedDuty(f.ctx(laptop), { ...valid, wait_id: newId("a") }), /not in the deploy wait/, "other_wait");
  assert.deepEqual([other.status, other.deploy_wait.id, other.deploy_wait.waiting], ["blocked", f.row(id).deploy_wait.id, true]);
  // A duty that never waited.
  const active = await f.held({ caller: desktop });
  const never = await refused(f, 409, () => deployedDuty(f.ctx(desktop), { duty_id: active, agent_id: "m2/1", report: "deployed" }), /not in the deploy wait/, "other_wait");
  assert.deepEqual([never.status, never.deploy_wait], ["active", null]);
  // A duty blocked for another reason, on the same machine.
  await checkpointDuty(f.ctx(desktop), { duty_id: active, agent_id: "m2/1", message: "Blocked.", set_status: "blocked", affinity: true });
  await refused(f, 409, () => deployedDuty(f.ctx(desktop), { duty_id: active, agent_id: "m2/1", report: "deployed" }), /not in the deploy wait/, "other_wait");
  // The report of exactly 4000 characters wakes it.
  assert.equal((await deployedDuty(f.ctx(laptop), { ...valid, report: "r".repeat(4000) })).status, "queued");
  assert.equal(f.row(id).deploy_report.length, 4000);
}

// --- complete: nothing deployed, so finished with no session ---------------------------------------
{
  const f = await fixture();
  const id = await f.waiting();
  f.events.length = 0;
  const wait = f.row(id).deploy_wait.id;
  const reportId = newId("b");
  const done = await deployedDuty(f.ctx(laptop), { duty_id: id, agent_id: "m1/2", report: "Nothing deployed for 3f2a9c1b7d4e: no workflow started.", report_id: reportId, complete: true });
  const ended = { id: wait, machine_id: "m1", waiting: false, by: "report", report_id: reportId, status: "done" };
  assert.deepEqual(done, { ok: true, duty_id: id, status: "done", applied: true, deploy_wait: ended });
  const r = f.row(id);
  assert.deepEqual(r.deploy_wait, { id: wait, machine_id: "m1", by: "report", report_id: reportId, status: "done", at: now }, "written by the finish itself");
  assert.equal(r.status, "done");
  assert.equal(r.outcome_summary, "Changed the page.\n\nNothing deployed for 3f2a9c1b7d4e: no workflow started.");
  assert.deepEqual([r.waiting_on, r.wake_at, r.pending_outcome, r.deploy_report, r.affinity, r.holder], [null, null, null, null, null, null]);
  assert.equal(r.finished_at, now);
  assert.ok(f.table("finishes").has(`${id}-0`), "counted as a finish");
  const entry = f.thread(id).at(-1);
  assert.deepEqual([entry.author_id, entry.kind, entry.metadata], ["m1/1", "checkpoint", { terminal: "done" }], "as the session that held it");
  assert.ok(f.events.some((e) => e.id === id && e.status === "done"));
  // Its answer lost, the machine sends it again; and a different report after it. Both learn it finished, by which report.
  for (const again of [reportId, newId("b")]) {
    assert.deepEqual(
      await unchanged(f, () => deployedDuty(f.ctx(laptop), { duty_id: id, agent_id: "m1/2", report: "again", report_id: again, complete: true })),
      { ok: true, duty_id: id, status: "done", applied: false, deploy_wait: ended },
    );
  }
  assert.deepEqual((await getDuty(f.ctx(), { duty_id: id })).duty.deploy_wait, ended, "a finished duty still answers its wait");
  // An outcome and a report that are long together are kept within an outcome's 4000 characters.
  const long = await f.waiting({ outcome_summary: "o".repeat(3990) });
  await deployedDuty(f.ctx(laptop), { duty_id: long, agent_id: "m1/1", report: "Nothing deployed.", complete: true });
  assert.ok(f.row(long).outcome_summary.length <= 4000 && f.row(long).outcome_summary.startsWith("o".repeat(3900)) && f.row(long).outcome_summary.endsWith("Nothing deployed."));

  const bothLong = await f.waiting({ outcome_summary: "o".repeat(4000) });
  await deployedDuty(f.ctx(laptop), { duty_id: bothLong, agent_id: "m1/1", report: "r".repeat(4000), complete: true });
  assert.equal(f.row(bothLong).outcome_summary.length, 4000);
  assert.match(f.row(bothLong).outcome_summary, /^o{1900,}.*\n\nr{1900,}/s, "both long parts survive");

  // A person wrote on it while it waited: woken for them instead of finished.
  const asked = await f.waiting();
  now += 1000;
  await checkpointDuty(f.ctx(), { duty_id: asked, message: "Also check the footer once it is out." });
  const woken = await deployedDuty(f.ctx(laptop), { duty_id: asked, agent_id: "m1/1", report: "Nothing deployed.", complete: true });
  assert.equal(woken.status, "queued");
  assert.deepEqual([f.row(asked).status, f.row(asked).deploy_report, f.row(asked).outcome_summary], ["queued", "Nothing deployed.", null]);
  const claim = await claimDuty(f.ctx(laptop), { duty_id: asked, agent_id: "m1/1" });
  assert.ok(claim.duty.notes.some((n) => /footer/.test(n.message)), "and the session it wakes is shown the note");
}
{
  // The same as /duty/complete for a scheduled duty: the next run is told how this one went.
  const f = await fixture();
  const made = await createSchedule(f.ctx(), { project_id: "board", title: "Weekly release", brief: "Release.", cron: "0 9 * * 1" });
  const sched = made.schedule.schedule_id;
  await f.store.putOne("schedules", sched, { ...f.table("schedules").get(sched), next_due_at: now - 1 });
  await runDueSchedules(f.ctx(), { now });
  const id = f.table("schedules").get(sched).last_duty_id;
  await claimDuty(f.ctx(laptop), { duty_id: id, agent_id: "m1/1" });
  await deployingDuty(f.ctx(laptop), { duty_id: id, agent_id: "m1/1", outcome_summary: "Released 1.4." });
  const writes = f.table("schedules").writes;
  const report = () => reportDeploy(f, id, "Nothing deployed for abc.", true);
  const stale = await interleave(f, "duties", id, (row) => row?.status === "done", report, report);
  notApplied(stale.value, "report", "done", f.row(id).deploy_wait.report_id);
  assert.equal(f.table("schedules").writes - writes, 1, "one report updates the schedule");
  assert.equal(f.table("finishes").writes, 1, "one report counts as a finish");
  assert.equal(f.thread(id).filter((entry) => entry.metadata?.terminal === "done").length, 1);
  assert.match(f.table("schedules").get(sched).last_outcome, /Released 1\.4\.[\s\S]*Nothing deployed for abc\./);
}
{
  // And for the last piece of a split duty: the pieces are checked together.
  const f = await fixture();
  await setRoster(f.ctx(), { project_id: "board", preset: "software" });
  const turn = async (id, to, caller = token, agent = "a1") => {
    await claimDuty(f.ctx(caller), { duty_id: id, agent_id: agent });
    return handoffDuty(f.ctx(caller), { duty_id: id, agent_id: agent, to_role: to, note: `Over to ${to}.` });
  };
  const { duty_id: big } = await enqueueDuty(f.ctx(), { project_id: "board", title: "Billing", brief: "Invoices." });
  await turn(big, "architect");
  await claimDuty(f.ctx(token), { duty_id: big, agent_id: "p1" });
  const { duty_id: piece } = await enqueueDuty(f.ctx(token), { title: "Invoices table", brief: "Schema.", role: "engineer", spawned_by: big, agent_id: "p1" });
  await completeDuty(f.ctx(token), { duty_id: big, agent_id: "p1", outcome_summary: "Split." });
  await turn(piece, "qa", token, "b1");
  await claimDuty(f.ctx(laptop), { duty_id: piece, agent_id: "m1/1" });
  await deployingDuty(f.ctx(laptop), { duty_id: piece, agent_id: "m1/1", outcome_summary: "Verified and landed." });
  const wholeOf = () => [...f.table("duties").values()].filter((d) => d.acceptance_of === big);
  assert.equal(wholeOf().length, 0, "not while the last piece waits for its deploy");
  const report = () => reportDeploy(f, piece, "Nothing deployed.", true);
  const stale = await interleave(f, "duties", piece, (row) => row?.status === "done", report, report);
  notApplied(stale.value, "report", "done", f.row(piece).deploy_wait.report_id);
  assert.equal(wholeOf().length, 1, "the check of the whole is filed when it is done");
  assert.equal(wholeOf()[0].role, "qa");
}

// --- the same hold again: answered, never taken twice -----------------------------------------------
{
  const f = await fixture();
  const id = await f.held();
  const wait = newId("a");
  const ask = { duty_id: id, agent_id: "m1/1", wait_id: wait, outcome_summary: "Changed the page.", waiting_for: "deploy-site.yml for 3f2a9c1b7d4e" };
  const first = await deployWaitDuty(f.ctx(laptop), ask);
  now += MINUTE;
  f.events.length = 0;
  const view = { id: wait, machine_id: "m1", waiting: true, by: null, report_id: null, status: null };
  // Its answer lost, the machine asks again, as any of its sessions, and whatever else the request says:
  // the summary is not looked at, the deadline is not moved, nothing is written or announced.
  for (const extra of [{}, { outcome_summary: "o".repeat(4001) }, { outcome_summary: "" }, { agent_id: "m1/2", wait_minutes: "soon", waiting_for: "w".repeat(501) }]) {
    const again = await unchanged(f, () => deployWaitDuty(f.ctx(laptop), { ...ask, ...extra }));
    assert.deepEqual(again, { ok: true, duty_id: id, status: "blocked", wake_at: first.wake_at, repeated: true, deploy_wait: view });
  }
  assert.deepEqual(f.events, []);
  assert.equal(f.thread(id).filter((entry) => entry.metadata?.waiting_on === "deploy").length, 1, "one thread entry for one wait");
  // Not this machine's wait: another machine, a board token and a person learn nothing by naming it.
  const elsewhereHeld = await refused(f, 409, () => deployWaitDuty(f.ctx(desktop), { ...ask, agent_id: "m2/1" }), /by another machine/, "wait_ended");
  assert.deepEqual([elsewhereHeld.status, elsewhereHeld.assigned_agent_id, elsewhereHeld.deploy_wait], ["blocked", "m1/1", view]);
  await refused(f, 403, () => deployWaitDuty(f.ctx(token), ask), /only the machine/);
  await refused(f, 403, () => deployWaitDuty(f.ctx(owner), ask), /only the machine/);
  await refused(f, 404, () => deployWaitDuty(f.ctx(elsewhere), { ...ask, agent_id: "m3/1" }), /not found/);
  // Another name while it waits: not a repeat, and refused as any hold of a duty that is not active, with the wait it has.
  const other = await refused(f, 409, () => deployWaitDuty(f.ctx(laptop), { ...ask, wait_id: newId("a") }), /not an active work duty/);
  assert.deepEqual([other.reason, other.status, other.deploy_wait], [undefined, "blocked", view]);

  // Ended by its report, the wait is never held again: not while the duty is queued, nor once the session
  // that was woken holds it, which is when a machine whose first answer was lost would ask.
  const reportId = newId("b");
  await deployedDuty(f.ctx(laptop), { duty_id: id, agent_id: "m1/1", report: "Deployed.", report_id: reportId });
  const ended = { id: wait, machine_id: "m1", waiting: false, by: "report", report_id: reportId, status: "queued" };
  const queued = await refused(f, 409, () => deployWaitDuty(f.ctx(laptop), ask), /has ended/, "wait_ended");
  assert.deepEqual([queued.status, queued.assigned_agent_id, queued.deploy_wait], ["queued", "m1/1", ended]);
  await claimDuty(f.ctx(laptop), { duty_id: id, agent_id: "m1/1" });
  const active = await refused(f, 409, () => deployWaitDuty(f.ctx(laptop), ask), /has ended/, "wait_ended");
  assert.deepEqual([active.status, active.assigned_agent_id, active.deploy_wait], ["active", "m1/1", ended], "active and this agent's: the machine may pass the complete on");
  // What the session lands next is a new wait under a new name; the earlier name stays refused, and a
  // report for it is for another wait.
  const second = newId("a");
  const held = await deployWaitDuty(f.ctx(laptop), { ...ask, wait_id: second, outcome_summary: "Fixed the page." });
  assert.deepEqual([held.repeated, held.deploy_wait.id, f.row(id).deploy_wait.id, f.row(id).deploy_wait.by, f.row(id).deploy_wait.report_id], [false, second, second, null, null]);
  const replaced = await refused(f, 409, () => deployWaitDuty(f.ctx(laptop), ask), /not an active work duty/);
  assert.equal(replaced.deploy_wait.id, second);
  const stale = await refused(f, 409, () => deployedDuty(f.ctx(laptop), { duty_id: id, agent_id: "m1/1", report: "Deployed.", wait_id: wait, report_id: reportId }), /not in the deploy wait/, "other_wait");
  assert.deepEqual([stale.status, stale.deploy_wait.id, stale.deploy_wait.waiting], ["blocked", second, true]);
  // Finished by its report: the same.
  const done = newId("b");
  await deployedDuty(f.ctx(laptop), { duty_id: id, agent_id: "m1/1", report: "Nothing deployed.", report_id: done, complete: true });
  const finished = await refused(f, 409, () => deployWaitDuty(f.ctx(laptop), { ...ask, wait_id: second }), /has ended/, "wait_ended");
  assert.deepEqual([finished.status, finished.deploy_wait.by, finished.deploy_wait.report_id, finished.deploy_wait.status], ["done", "report", done, "done"]);
}
{
  // Five at once, as retries that overtake each other arrive: five are answered held, one of them took it.
  const f = await fixture();
  const id = await f.held();
  const ask = { duty_id: id, agent_id: "m1/1", wait_id: newId("a"), outcome_summary: "Changed the page." };
  const answers = await Promise.all(Array.from({ length: 5 }, () => deployWaitDuty(f.ctx(laptop), ask)));
  assert.deepEqual(answers.map((a) => [a.status, a.deploy_wait.id, a.deploy_wait.waiting]), Array(5).fill(["blocked", ask.wait_id, true]));
  assert.equal(new Set(answers.map((a) => a.wake_at)).size, 1);
  assert.equal(answers.filter((a) => !a.repeated).length, 1, "one of them took it");
  assert.equal(f.thread(id).length, 1, "one thread entry");
  assert.equal(f.table("agents").get("board:m1/1").active_duty_id, null);
}
{
  // Forced: a hold paused after its last read, while the same hold is taken. It is read again and answered as a repeat.
  const f = await fixture();
  const id = await f.held();
  const ask = { duty_id: id, agent_id: "m1/1", wait_id: newId("a"), outcome_summary: "Changed the page." };
  const hold = () => deployWaitDuty(f.ctx(laptop), ask);
  const lost = await interleave(f, "duties", id, (row) => row?.status === "blocked", hold, hold);
  assert.deepEqual([lost.value?.repeated, lost.value?.deploy_wait.waiting, lost.value?.wake_at], [true, true, f.row(id).wake_at]);
  assert.equal(f.thread(id).length, 1);
  // The same, but the hold that won was reported before the loser read again: it is told the wait ended.
  const g = await fixture();
  const other = await g.held();
  const asked = { ...ask, duty_id: other };
  const late = await interleave(g, "duties", other, (row) => row?.status === "blocked", () => deployWaitDuty(g.ctx(laptop), asked), async () => {
    await deployWaitDuty(g.ctx(laptop), asked);
    await reportDeploy(g, other);
  });
  assert.deepEqual([late.error?.status, late.error?.details?.reason, late.error?.details?.deploy_wait.by], [409, "wait_ended", "report"]);
  assert.deepEqual([g.row(other).status, g.row(other).deploy_report], ["queued", "Deployed."], "the wake stands");
  // And a hold that loses to a hold under another name is not answered as held: its own name was not taken.
  const h = await fixture();
  const third = await h.held();
  const mine = { ...ask, duty_id: third };
  const crossed = await interleave(h, "duties", third, (row) => row?.status === "blocked", () => deployWaitDuty(h.ctx(laptop), mine), () =>
    deployWaitDuty(h.ctx(laptop), { ...mine, wait_id: newId("a") }));
  assert.equal(crossed.error?.status, 409);
  assert.notEqual(h.row(third).deploy_wait.id, mine.wait_id);
  assert.equal(h.thread(third).length, 1);
}
{
  // Five identical reports at once: one is applied, four are told how the wait ended, the same to each.
  for (const complete of [false, true]) {
    const f = await fixture();
    const id = await f.waiting();
    const send = { duty_id: id, agent_id: "m1/1", report: "Deployed.", report_id: newId("b"), complete };
    const answers = await Promise.all(Array.from({ length: 5 }, () => deployedDuty(f.ctx(laptop), send)));
    const status = complete ? "done" : "queued";
    assert.equal(answers.filter((a) => a.applied).length, 1, "one applied");
    for (const a of answers) {
      assert.deepEqual([a.status, a.deploy_wait], [status, { id: f.row(id).deploy_wait.id, machine_id: "m1", waiting: false, by: "report", report_id: send.report_id, status }]);
    }
    assert.equal(f.thread(id).filter((entry) => entry.metadata?.deploy_report || entry.metadata?.terminal).length, 1, "said once on the thread");
    assert.equal(f.table("finishes").size, complete ? 1 : 0);
  }
}

{
  // A row that waits although its record says the wait ended (a write that did not come through these
  // routes) is not treated as held: nothing is applied to it, and the clock is what wakes it.
  const f = await fixture();
  const id = await f.waiting();
  const wait = f.row(id).deploy_wait;
  await f.store.putOne("duties", id, { ...f.row(id), deploy_wait: { ...wait, by: "report", report_id: "b".repeat(32), status: "queued" } });
  assert.equal((await getDuty(f.ctx(), { duty_id: id })).duty.deploy_wait.waiting, false);
  const answer = await unchanged(f, () => reportDeploy(f, id));
  assert.deepEqual([answer.applied, answer.status, answer.deploy_wait.waiting, answer.deploy_wait.by], [false, "blocked", false, "report"]);
  await refused(f, 409, () => deployWaitDuty(f.ctx(laptop), { duty_id: id, agent_id: "m1/1", wait_id: wait.id, outcome_summary: "Again." }), /has ended/, "wait_ended");
  assert.equal(await wakeStalledDeploys(f.ctx(), now + 90 * MINUTE), 1);
  assert.equal(f.row(id).status, "queued");
}

// --- a report in flight never reaches a later hold, even one of the same name -----------------------
// The row keeps only its latest wait, so a name it had before that can be held again. Forced: a report for
// A is paused at its write while A is woken, B is held and woken, and A is held again.
for (const complete of [false, true]) {
  const f = await fixture();
  const id = await f.held();
  const [a, b] = [newId("a"), newId("a")];
  const hold = (wait_id, outcome_summary) => deployWaitDuty(f.ctx(laptop), { duty_id: id, agent_id: "m1/1", wait_id, outcome_summary });
  const wake = async (wait_id) => {
    await deployReportDuty(f.ctx(laptop), { duty_id: id, agent_id: "m1/1", wait_id, report_id: newId("b"), report: `Deployed ${wait_id}.` });
    await claimDuty(f.ctx(laptop), { duty_id: id, agent_id: "m1/1" });
  };
  await hold(a, "First landing.");
  const stale = { duty_id: id, agent_id: "m1/1", wait_id: a, report_id: newId("b"), report: "The first hold's report.", complete };
  let after;
  const late = await interleave(f, "duties", id, (row) => row?.status === (complete ? "done" : "queued"), () => deployReportDuty(f.ctx(laptop), stale), async () => {
    await wake(a);
    await hold(b, "Second landing.");
    await wake(b);
    await hold(a, "Third landing.");
    after = saved(f);
  });
  assert.deepEqual([late.error?.status, late.error?.details?.reason, late.error?.details?.held_again], [409, "other_wait", true], `complete: ${complete}`);
  assert.deepEqual([late.error.details.status, late.error.details.deploy_wait], ["blocked", { id: a, machine_id: "m1", waiting: true, by: null, report_id: null, status: null }]);
  assert.deepEqual(saved(f), after, "the later hold, its thread and the finishes are as that hold left them");
  assert.deepEqual([f.row(id).status, f.row(id).pending_outcome, f.row(id).deploy_report, f.row(id).outcome_summary ?? null], ["blocked", "Third landing.", null, null]);
  assert.equal(f.thread(id).filter((entry) => /first hold's report/.test(entry.message)).length, 0);
  // Sent again, the same report is read against the hold that is there now, as any report for it is:
  // the name is all the board has to tell them apart. Applied once, then answered.
  const fresh = await deployReportDuty(f.ctx(laptop), stale);
  assert.deepEqual([fresh.applied, fresh.status, fresh.deploy_wait.report_id], [true, complete ? "done" : "queued", stale.report_id]);
  if (complete) assert.match(f.row(id).outcome_summary, /^Third landing\.\n\nThe first hold's report\.$/);
  notApplied(await unchanged(f, () => deployReportDuty(f.ctx(laptop), stale)), "report", complete ? "done" : "queued", stale.report_id);
}
{
  // The pin stops a stale write while the replacement hold is open, and no more. When that hold has ended
  // too before the paused report reads again, it is answered with the row's latest receipt, which is the
  // replacement's: the report it names is not the one that ended the hold this report was sent for.
  const f = await fixture();
  const id = await f.held();
  const [a, b, firstReport, lastReport] = [newId("a"), newId("a"), newId("b"), newId("b")];
  const hold = (wait_id) => deployWaitDuty(f.ctx(laptop), { duty_id: id, agent_id: "m1/1", wait_id, outcome_summary: "Landed." });
  const wake = (wait_id, report_id) => deployReportDuty(f.ctx(laptop), { duty_id: id, agent_id: "m1/1", wait_id, report_id, report: `Deployed ${report_id}.` });
  const claim = () => claimDuty(f.ctx(laptop), { duty_id: id, agent_id: "m1/1" });
  await hold(a);
  const stale = { duty_id: id, agent_id: "m1/1", wait_id: a, report_id: newId("b"), report: "The first hold's report.", complete: true };
  let after;
  const late = await interleave(f, "duties", id, (row) => row?.status === "done", () => deployReportDuty(f.ctx(laptop), stale), async () => {
    await wake(a, firstReport);
    await claim();
    await hold(b);
    await wake(b, newId("b"));
    await claim();
    await hold(a);
    await wake(a, lastReport);
    after = saved(f);
  });
  assert.deepEqual(late.value, { ok: true, duty_id: id, status: "queued", applied: false, deploy_wait: { id: a, machine_id: "m1", waiting: false, by: "report", report_id: lastReport, status: "queued" } });
  assert.notEqual(late.value.deploy_wait.report_id, firstReport, "not the report that ended the hold it was sent for");
  assert.deepEqual(saved(f), after, "and nothing is written");
}
{
  // An edit that wins the write leaves the hold what it was: the same report retries and is applied.
  const f = await fixture();
  const id = await f.waiting();
  const rev = f.row(id).waiting_rev;
  assert.ok(rev > 0 && !("waiting_rev" in (await getDuty(f.ctx(laptop), { duty_id: id })).duty), "kept on the row, never answered");
  const retried = await interleave(f, "duties", id, (row) => row?.status === "queued", () => reportDeploy(f, id), () => updateDuty(f.ctx(), { duty_id: id, title: "Edited meanwhile" }));
  assert.deepEqual([retried.value?.applied, f.row(id).title, f.row(id).waiting_rev], [true, "Edited meanwhile", null]);
}

// --- what a report is held to depends on whether it can still be applied ----------------------------
{
  const f = await fixture();
  const id = await f.waiting();
  const wait = f.row(id).deploy_wait.id;
  const unusable = [{ report: "" }, { report: "r".repeat(4001) }, { report: 7 }, { complete: "yes" }];
  const send = (extra) => deployReportDuty(f.ctx(laptop), { duty_id: id, agent_id: "m1/1", wait_id: wait, report_id: newId("b"), report: "Deployed.", ...extra });
  // While it waits, a report that could be applied is refused for what is wrong with it.
  for (const extra of unusable) await refused(f, 400, () => send(extra), /report|complete/);
  // For another wait, it is refused as that, whatever else it says.
  for (const extra of unusable) await refused(f, 409, () => send({ ...extra, wait_id: newId("a") }), /not in the deploy wait/, "other_wait");
  const first = await send({});
  // Once the wait has ended, how it ended is the answer, whatever else the request says.
  for (const extra of [{}, ...unusable]) {
    assert.deepEqual(await unchanged(f, () => send(extra)), { ok: true, duty_id: id, status: "queued", applied: false, deploy_wait: first.deploy_wait });
  }
  // Who may ask does not change: the ids, a machine, this board.
  await refused(f, 400, () => send({ report_id: "short" }), /report_id/);
  await refused(f, 403, () => deployReportDuty(f.ctx(token), { duty_id: id, wait_id: wait, report_id: newId("b"), report: "Deployed." }), /only the machine/);
  await refused(f, 404, () => deployReportDuty(f.ctx(elsewhere), { duty_id: id, agent_id: "m3/1", wait_id: wait, report_id: newId("b"), report: "Deployed." }), /not found/);
}

// --- a hold whose write fails for another reason is not read again ----------------------------------
for (const applied of [false, true]) {
  const f = await fixture();
  const id = await f.held();
  const ask = { duty_id: id, agent_id: "m1/1", wait_id: newId("a"), outcome_summary: "Landed." };
  const { transaction, get } = f.store;
  const failure = new Error("datastore unavailable");
  let reads = 0;
  // The reply to the write is lost: with `applied`, after the datastore took it.
  f.store.transaction = async (ops) => {
    if (applied) await transaction(ops);
    f.store.get = async (...args) => { reads++; return get(...args); };
    throw failure;
  };
  await assert.rejects(() => deployWaitDuty(f.ctx(laptop), ask), (err) => err === failure, "the failure itself is answered, not a guess from a second read");
  assert.equal(reads, 0, "and nothing is read after it");
  Object.assign(f.store, { transaction, get });
  // The machine asks again and learns where the board is.
  const again = await deployWaitDuty(f.ctx(laptop), ask);
  assert.deepEqual([again.status, again.repeated, f.thread(id).length], ["blocked", applied, 1]);
}

// --- an agent cannot finish a duty that waits for its deploy ----------------------------------------
{
  const f = await fixture();
  const id = await f.waiting();
  const view = (await getDuty(f.ctx(), { duty_id: id })).duty.deploy_wait;
  const tool = async (caller, name, args) =>
    (await (await handleMcp(f.ctx(caller), new Request("http://x/mcp", { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) }), 1 << 20)).json()).result;
  // The session that held it, another of its machine's, and a board token: REST and the MCP tools.
  for (const [caller, agent] of [[laptop, "m1/1"], [laptop, undefined], [token, "m1/1"], [token, undefined]]) {
    const who = agent ? { agent_id: agent } : {};
    const complete = await refused(f, 409, () => completeDuty(f.ctx(caller), { duty_id: id, ...who, outcome_summary: "Checked." }), /waiting for its deploy/, "waiting_for_deploy");
    assert.deepEqual(complete.deploy_wait, view);
    await refused(f, 409, () => failDuty(f.ctx(caller), { duty_id: id, ...who, reason: "Gave up." }), /waiting for its deploy/, "waiting_for_deploy");
    const before = saved(f);
    for (const [name, said] of [["duty_complete", { outcome_summary: "Checked." }], ["duty_fail", { reason: "Gave up." }]]) {
      const result = await tool(caller, name, { duty_id: id, ...who, ...said });
      // A tool's refusal as ever, text for the session, and with it what REST answers, for the runner.
      assert.deepEqual(Object.keys(result).sort(), ["content", "isError", "structuredContent"]);
      assert.equal(result.isError, true);
      assert.match(result.content[0].text, /^CONFLICT: duty '.*' is waiting for its deploy/);
      assert.deepEqual(result.structuredContent, {
        error: { code: "CONFLICT", message: result.content[0].text.slice("CONFLICT: ".length), details: { reason: "waiting_for_deploy", deploy_wait: view } },
      });
    }
    assert.deepEqual(saved(f), before, "the tools change nothing either");
  }
  assert.deepEqual([f.row(id).status, f.row(id).waiting_on, f.row(id).pending_outcome], ["blocked", "deploy", "Changed the page."], "it still waits");
  assert.equal(f.table("finishes").size, 0);
  // The report's own finish is not refused: it is how the wait ends.
  assert.equal((await reportDeploy(f, id, "Nothing deployed.", true)).status, "done");
  // Nor is a person: a cancel, or marking it complete themselves.
  const cancelled = await f.waiting();
  assert.equal((await cancelDuty(f.ctx(), { duty_id: cancelled, reason: "Not needed." })).status, "failed");
  const byHand = await f.waiting();
  assert.equal((await completeDuty(f.ctx(), { duty_id: byHand, outcome_summary: "I checked it myself." })).status, "done");
  assert.equal((await getDuty(f.ctx(), { duty_id: byHand })).duty.deploy_wait.by, "moved");
  // Nor the token that filed a duty, taking it back while it waits.
  const filer = { ...token, defaultAgentId: "" };
  const { duty_id: filed } = await enqueueDuty(f.ctx(filer), { title: "Filed by a token", brief: "Change it." });
  await claimDuty(f.ctx(laptop), { duty_id: filed, agent_id: "m1/1" });
  await deployingDuty(f.ctx(laptop), { duty_id: filed, agent_id: "m1/1", outcome_summary: "Changed it." });
  assert.equal((await cancelDuty(f.ctx(filer), { duty_id: filed })).status, "failed");
  // Every other refusal stays the text it was, with details or without: a finish of a duty that is
  // already done, a note a person left unread, a duty that is not there.
  const textOnly = (result, re) => {
    assert.deepEqual(result, { content: [{ type: "text", text: result.content[0].text }], isError: true });
    assert.match(result.content[0].text, re);
  };
  await assert.rejects(() => completeDuty(f.ctx(laptop), { duty_id: id, agent_id: "m1/1", outcome_summary: "Again." }), (err) => err.status === 409 && err.details?.status === "done");
  textOnly(await tool(laptop, "duty_complete", { duty_id: id, agent_id: "m1/1", outcome_summary: "Again." }), /^CONFLICT: .*already done/);
  textOnly(await tool(laptop, "duty_fail", { duty_id: id, agent_id: "m1/1", reason: "Again." }), /^CONFLICT: .*already done/);
  textOnly(await tool(laptop, "duty_complete", { duty_id: "duty_nope", outcome_summary: "Checked." }), /^NOT_FOUND/);
  const noted = await f.held();
  now += 1000;
  await checkpointDuty(f.ctx(), { duty_id: noted, message: "Also fix the footer." });
  textOnly(await tool(laptop, "duty_complete", { duty_id: noted, agent_id: "m1/1", outcome_summary: "Checked." }), /^CONFLICT: not completed yet/);
  await completeDuty(f.ctx(laptop), { duty_id: noted, agent_id: "m1/1", outcome_summary: "Checked, footer too." });
  // And once woken, the session's complete is what it always was.
  const woken = await f.waiting();
  await reportDeploy(f, woken);
  await claimDuty(f.ctx(laptop), { duty_id: woken, agent_id: "m1/1" });
  assert.equal((await completeDuty(f.ctx(laptop), { duty_id: woken, agent_id: "m1/1", outcome_summary: "Checked it live." })).status, "done");
}

// --- the landing fence: a complete sent before its machine landed more cannot finish the duty ----------
{
  const f = await fixture();
  const id = await f.held();
  const fence = (n, caller = laptop, agent = "m1/1") => fenceDuty(f.ctx(caller), { duty_id: id, agent_id: agent, landing_fence: n });
  // Who asks, and what: the machine running the session, a whole number from 1.
  await refused(f, 403, () => fence(1, token, "m1/1"), /only the machine/);
  await assert.rejects(() => fence(1, elsewhere, "m3/1"), (err) => err.status === 404 || err.status === 403);
  for (const bad of [0, -1, 1.5, "2", null]) await refused(f, 400, () => fence(bad), /landing_fence/);
  await refused(f, 409, () => fence(1, desktop, "m2/1"), /not an active duty/, "not_held");
  // Raised, only ever upward, and safe to ask again.
  assert.deepEqual(await fence(2), { ok: true, duty_id: id, landing_fence: 2, raised: true });
  assert.equal(f.row(id).landing_fence, 2);
  assert.deepEqual(await unchanged(f, () => fence(2)), { ok: true, duty_id: id, landing_fence: 2, raised: false });
  assert.deepEqual(await unchanged(f, () => fence(1)), { ok: true, duty_id: id, landing_fence: 2, raised: false });
  assert.equal(f.row(id).status, "active", "a fence changes nothing else");
  // The duty says how far it is fenced, to the machine that claims or reads it.
  assert.equal((await getDuty(f.ctx(laptop), { duty_id: id })).duty.landing_fence, 2);
  // A complete below the fence is refused, over REST and as the session's tool, and writes nothing; one
  // at the fence, or with none at all (a machine from before fences), finishes as ever.
  const late = await refused(f, 409, () => completeDuty(f.ctx(laptop), { duty_id: id, agent_id: "m1/1", outcome_summary: "Sent before tools landed.", landing_fence: 1 }), /sent before its machine landed more/, "fenced");
  assert.deepEqual(late, { reason: "fenced", fence: 2, status: "active" });
  const tool = async (args) =>
    (await (await handleMcp(f.ctx(laptop), new Request("http://x/mcp", { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "duty_complete", arguments: args } }) }), 1 << 20)).json()).result;
  const before = saved(f);
  const result = await tool({ duty_id: id, agent_id: "m1/1", outcome_summary: "Sent before tools landed.", landing_fence: 1 });
  assert.equal(result.isError, true);
  assert.deepEqual(result.structuredContent.error.details, { reason: "fenced", fence: 2, status: "active" });
  assert.deepEqual(saved(f), before, "the tool changes nothing either");
  await refused(f, 400, () => completeDuty(f.ctx(laptop), { duty_id: id, agent_id: "m1/1", outcome_summary: "Bad fence.", landing_fence: "x" }), /landing_fence/);
  assert.equal((await completeDuty(f.ctx(laptop), { duty_id: id, agent_id: "m1/1", outcome_summary: "Both landed.", landing_fence: 2 })).status, "done");
  // A person parked it: the session is being stopped, so nothing of it lands either.
  const parked = await f.held();
  await checkpointDuty(f.ctx(), { duty_id: parked, message: "Wait.", set_status: "needs_decision" });
  await refused(f, 409, () => fenceDuty(f.ctx(laptop), { duty_id: parked, agent_id: "m1/1", landing_fence: 1 }), /not an active duty/, "not_held");
  // A setup duty lands work and is completed under the fence like any other, so it is fenced too: a
  // refusal here left its session unable to land or complete it, session after session.
  const setup = await f.held();
  await f.store.putOne("duties", setup, { ...f.row(setup), kind: "setup" });
  assert.equal((await fenceDuty(f.ctx(laptop), { duty_id: setup, agent_id: "m1/1", landing_fence: 1 })).raised, true);
  await refused(f, 409, () => completeDuty(f.ctx(laptop), { duty_id: setup, agent_id: "m1/1", outcome_summary: "Sent before.", landing_fence: 0 }), /sent before its machine landed more/, "fenced");
  assert.equal((await completeDuty(f.ctx(laptop), { duty_id: setup, agent_id: "m1/1", outcome_summary: "Installed.", landing_fence: 1 })).status, "done");
  // Finished first: the fence is refused, so nothing more lands.
  await refused(f, 409, () => fence(3), /already done/, "finished");
  // A failure is not looked at: failing lands nothing.
  const failing = await f.held();
  await fenceDuty(f.ctx(laptop), { duty_id: failing, agent_id: "m1/1", landing_fence: 5 });
  assert.equal((await failDuty(f.ctx(laptop), { duty_id: failing, agent_id: "m1/1", reason: "Cannot.", landing_fence: 1 })).status, "failed");
  const unfenced = await f.held();
  await fenceDuty(f.ctx(laptop), { duty_id: unfenced, agent_id: "m1/1", landing_fence: 5 });
  assert.equal((await completeDuty(f.ctx(laptop), { duty_id: unfenced, agent_id: "m1/1", outcome_summary: "From an older runner." })).status, "done");

  // A hold asked for before the fence is refused as such, with the duty's wait; the same wait again is
  // answered from the row as ever.
  const holding = await f.held();
  await fenceDuty(f.ctx(laptop), { duty_id: holding, agent_id: "m1/1", landing_fence: 3 });
  const hold = { duty_id: holding, agent_id: "m1/1", wait_id: newId("a"), outcome_summary: "Landed main." };
  const fencedHold = await refused(f, 409, () => deployWaitDuty(f.ctx(laptop), { ...hold, landing_fence: 2 }), /sent before its machine landed more/, "fenced");
  assert.deepEqual(fencedHold, { reason: "fenced", fence: 3, status: "active", deploy_wait: null });
  await deployWaitDuty(f.ctx(laptop), { ...hold, landing_fence: 3 });
  assert.equal((await deployWaitDuty(f.ctx(laptop), { ...hold, landing_fence: 2 })).repeated, true);
  // Waiting for its deploy: the fence is refused, with the wait, so the machine follows it.
  const waits = await refused(f, 409, () => fenceDuty(f.ctx(laptop), { duty_id: holding, agent_id: "m1/1", landing_fence: 4 }), /waits for its deploy/, "waiting_for_deploy");
  assert.equal(waits.deploy_wait.id, hold.wait_id);

  // A complete that read the duty before the fence, and writes after it, loses: the row moved under it.
  const raced = await f.held();
  const lost = await interleave(f, "duties", raced, (row) => row?.status === "done",
    () => completeDuty(f.ctx(laptop), { duty_id: raced, agent_id: "m1/1", outcome_summary: "Sent before tools landed.", landing_fence: 0 }),
    () => fenceDuty(f.ctx(laptop), { duty_id: raced, agent_id: "m1/1", landing_fence: 1 }));
  assert.equal(lost.error?.status, 409, "the complete that lost the race is refused");
  assert.deepEqual([f.row(raced).status, f.row(raced).landing_fence], ["active", 1]);
  assert.equal((await completeDuty(f.ctx(laptop), { duty_id: raced, agent_id: "m1/1", outcome_summary: "Both landed.", landing_fence: 1 })).status, "done");
  // And the other way round: the complete wins, and the fence is refused once read again.
  const won = await f.held();
  const fenced = await interleave(f, "duties", won, (row) => row?.landing_fence === 1,
    () => fenceDuty(f.ctx(laptop), { duty_id: won, agent_id: "m1/1", landing_fence: 1 }),
    () => completeDuty(f.ctx(laptop), { duty_id: won, agent_id: "m1/1", outcome_summary: "Finished first.", landing_fence: 0 }));
  assert.equal(fenced.error?.details?.reason, "finished");
  assert.deepEqual([f.row(won).status, f.row(won).landing_fence ?? null], ["done", null]);
}

// --- a failed deploy filed when a wait ends interrupts nobody ---------------------------------------
// The wait's lane may hold another duty by then: the fix is filed spawned by the duty that failed, by the
// machine (no agent_id) or, from a runner before this, in the lane's name. Either way it only goes first
// in the queue; an agent's own interrupting filing still parks what it holds.
{
  const f = await fixture();
  const failing = await f.waiting();
  await stopWork(f, failing);
  const other = await f.held({ title: "Unrelated work" });
  const fix = (extra) => enqueueDuty(f.ctx(laptop), {
    project_id: "board", title: "Fix the failed deploy", brief: "deploy-site.yml failed.", priority: "immediate_blocker", spawned_by: failing, ...extra,
  });
  const byMachine = await fix({ external_ref: "deploy-failed:1" });
  const byLane = await fix({ external_ref: "deploy-failed:2", agent_id: "m1/1" });
  assert.deepEqual([f.row(other).status, f.row(other).assigned_agent_id, f.row(other).blocked_by ?? null], ["active", "m1/1", null], "the lane's duty is left alone");
  assert.equal([...f.table("agents").values()].find((a) => a.agent_id === "m1/1")?.active_duty_id, other, "and the lane still holds it");
  for (const id of [byMachine.duty_id, byLane.duty_id]) {
    assert.deepEqual([f.row(id).status, f.row(id).priority, f.row(id).spawned_by, f.row(id).parent_id ?? null], ["queued", "immediate_blocker", failing, null], "first in the queue, in the failing duty's lineage");
  }
  // The lane's own blocker, spawned by what it holds or by nothing, still parks it.
  const own = await enqueueDuty(f.ctx(laptop), { project_id: "board", title: "Needed first", brief: "Blocks this.", priority: "immediate_blocker", spawned_by: other, agent_id: "m1/1" });
  assert.deepEqual([f.row(other).status, f.row(other).blocked_by], ["blocked", own.duty_id]);
}

// --- a complete held for its deploy keeps what it said of being a report ----------------------------
{
  // Finished by the report: a report, and nothing pending left.
  let f = await fixture();
  const asked = await f.held();
  await refused(f, 400, () => deployingDuty(f.ctx(laptop), { duty_id: asked, agent_id: "m1/1", outcome_summary: "Checked.", report: "yes" }), /'report' must be true or false/);
  f = await fixture();
  const byReport = await f.waiting({ report: true });
  assert.equal(f.row(byReport).pending_report, true);
  assert.equal((await getDuty(f.ctx(laptop), { duty_id: byReport })).duty.pending_report, true, "the machine and the console see it");
  assert.notEqual(f.row(byReport).report, true, "not a report until it is done");
  await reportDeploy(f, byReport, "Nothing to deploy.", true);
  assert.deepEqual([f.row(byReport).status, f.row(byReport).report, f.row(byReport).pending_report ?? null], ["done", true, null]);

  // Woken, and finished by the session's complete that says nothing of it: a report too. A second hold
  // that says nothing of it keeps what the first said.
  f = await fixture();
  const byWake = await f.waiting({ report: true });
  await reportDeploy(f, byWake, "Deployed: it passed.");
  await claimDuty(f.ctx(laptop), { duty_id: byWake, agent_id: "m1/1" });
  await deployingDuty(f.ctx(laptop), { duty_id: byWake, agent_id: "m1/1", outcome_summary: "Fixed it." });
  assert.equal(f.row(byWake).pending_report, true, "a later hold that says nothing keeps it");
  await reportDeploy(f, byWake, "Deployed: the fix passed.");
  await claimDuty(f.ctx(laptop), { duty_id: byWake, agent_id: "m1/1" });
  await completeDuty(f.ctx(laptop), { duty_id: byWake, agent_id: "m1/1", outcome_summary: "Checked: live." });
  assert.deepEqual([f.row(byWake).status, f.row(byWake).report, f.row(byWake).pending_report ?? null], ["done", true, null]);

  // The woken session says it is not one after all; and a hold that never said so finishes as ever.
  f = await fixture();
  const notAfterAll = await f.waiting({ report: true });
  await reportDeploy(f, notAfterAll, "Deployed: it passed.");
  await claimDuty(f.ctx(laptop), { duty_id: notAfterAll, agent_id: "m1/1" });
  await completeDuty(f.ctx(laptop), { duty_id: notAfterAll, agent_id: "m1/1", outcome_summary: "Changed the page.", report: false });
  assert.deepEqual([f.row(notAfterAll).status, f.row(notAfterAll).report ?? false], ["done", false]);
  const plain = await f.waiting();
  assert.equal(f.row(plain).pending_report ?? null, null);
  await reportDeploy(f, plain, "Nothing to deploy.", true);
  assert.deepEqual([f.row(plain).status, f.row(plain).report ?? false], ["done", false]);

  // A person finishing it by hand clears what was pending, as it clears the pending summary.
  f = await fixture();
  const byHand = await f.waiting({ report: true });
  await updateDuty(f.ctx(), { duty_id: byHand, status: "done" });
  assert.deepEqual([f.row(byHand).pending_report ?? null, f.row(byHand).pending_outcome ?? null], [null, null]);

  // A person moving it on ends what the held complete said of being a report; its summary stays for
  // the next session. That session's complete, saying nothing of it, finishes no report.
  f = await fixture();
  const moved = await f.waiting({ report: true });
  await updateDuty(f.ctx(), { duty_id: moved, status: "queued" });
  assert.deepEqual([f.row(moved).status, f.row(moved).pending_report ?? null, typeof f.row(moved).pending_outcome], ["queued", null, "string"]);
  await claimDuty(f.ctx(laptop), { duty_id: moved, agent_id: "m1/1" });
  await completeDuty(f.ctx(laptop), { duty_id: moved, agent_id: "m1/1", outcome_summary: "Redone." });
  assert.deepEqual([f.row(moved).status, f.row(moved).report ?? false], ["done", false]);
}

// --- every other change of status ends the wait ----------------------------------------------------
{
  const f = await fixture();
  const ended = async (label, id) => {
    const r = f.row(id);
    assert.deepEqual([r.waiting_on, r.waiting_for, r.wake_at], [null, null, null], `${label} ends the wait`);
    // Nothing but the hold, a report and the clock writes the record: a reader derives that it was moved.
    assert.deepEqual([r.deploy_wait.by, r.deploy_wait.status], [null, null], `${label} leaves the record alone`);
    notApplied(await unchanged(f, () => deployedDuty(f.ctx(laptop), { duty_id: id, agent_id: "m1/1", report: "deployed" })), "moved", r.status);
    assert.equal((await getDuty(f.ctx(), { duty_id: id })).duty.deploy_wait.by, "moved", label);
    // And the wait that ended is never held again, whoever asks and whatever the duty is now.
    const again = await refused(f, 409, () => deployWaitDuty(f.ctx(laptop), { duty_id: id, agent_id: "m1/1", wait_id: r.deploy_wait.id, outcome_summary: "Again." }), /has ended/, "wait_ended");
    assert.deepEqual([again.status, again.deploy_wait.by, again.deploy_wait.status], [r.status, "moved", r.status], label);
  };
  const resolved = await f.waiting();
  await resolveDuty(f.ctx(), { duty_id: resolved, resolution_text: "I checked it myself; finish it." });
  assert.equal(f.row(resolved).status, "queued");
  assert.equal(f.row(resolved).pending_outcome, "Changed the page.", "kept for whoever takes it");
  await ended("resolve", resolved);

  const moved = await f.waiting();
  await updateDuty(f.ctx(), { duty_id: moved, status: "queued" });
  await ended("update", moved);

  const cancelled = await f.waiting();
  await cancelDuty(f.ctx(), { duty_id: cancelled, reason: "Not needed." });
  assert.deepEqual([f.row(cancelled).status, f.row(cancelled).pending_outcome], ["failed", null]);
  await ended("cancel", cancelled);

  const asked = await f.waiting();
  await checkpointDuty(f.ctx(), { duty_id: asked, message: "Hold on.", set_status: "needs_decision" });
  await ended("a checkpoint that sets a status", asked);

  const doneByHand = await f.waiting();
  await updateDuty(f.ctx(), { duty_id: doneByHand, status: "done" });
  assert.deepEqual([f.row(doneByHand).status, f.row(doneByHand).pending_outcome], ["done", null]);
  await ended("marking it done", doneByHand);

  // What does not change its status leaves it waiting: an edit, a note, a status it already has.
  const edited = await f.waiting();
  await updateDuty(f.ctx(), { duty_id: edited, title: "Ship the page, v2", priority: "backlog" });
  await checkpointDuty(f.ctx(), { duty_id: edited, message: "Looking forward to it." });
  await checkpointDuty(f.ctx(), { duty_id: edited, message: "Still blocked.", set_status: "blocked" });
  await updateDuty(f.ctx(), { duty_id: edited, status: "blocked" });
  assert.deepEqual([f.row(edited).status, f.row(edited).waiting_on], ["blocked", "deploy"]);
  assert.equal((await deployedDuty(f.ctx(laptop), { duty_id: edited, agent_id: "m1/1", report: "deployed" })).status, "queued");
}
{
  // The report is for the session the wake starts: gone once that session parks, hands on or finishes.
  const f = await fixture();
  const parked = await f.waiting();
  await deployedDuty(f.ctx(laptop), { duty_id: parked, agent_id: "m1/1", report: "deploy failed" });
  await claimDuty(f.ctx(laptop), { duty_id: parked, agent_id: "m1/1" });
  assert.equal(f.row(parked).deploy_report, "deploy failed", "a claim keeps it");
  await checkpointDuty(f.ctx(laptop), { duty_id: parked, agent_id: "m1/1", message: "Roll back?", set_status: "needs_decision", affinity: true });
  assert.equal(f.row(parked).deploy_report, null, "a park clears it");
  await resolveDuty(f.ctx(), { duty_id: parked, resolution_text: "Yes." });
  await claimDuty(f.ctx(laptop), { duty_id: parked, agent_id: "m1/1" });
  await deployingDuty(f.ctx(laptop), { duty_id: parked, agent_id: "m1/1", outcome_summary: "Rolled back." });
  assert.deepEqual([f.row(parked).pending_outcome, f.row(parked).deploy_report], ["Rolled back.", null], "a second hold replaces what the first said");

  await setRoster(f.ctx(), { project_id: "board", preset: "software" });
  const handed = await f.held();
  await handoffDuty(f.ctx(laptop), { duty_id: handed, agent_id: "m1/1", to_role: "qa", note: "Check it." });
  await claimDuty(f.ctx(laptop), { duty_id: handed, agent_id: "m1/1" });
  await deployingDuty(f.ctx(laptop), { duty_id: handed, agent_id: "m1/1", outcome_summary: "Landed." });
  await deployedDuty(f.ctx(laptop), { duty_id: handed, agent_id: "m1/1", report: "deploy failed" });
  await claimDuty(f.ctx(laptop), { duty_id: handed, agent_id: "m1/1" });
  await handoffDuty(f.ctx(laptop), { duty_id: handed, agent_id: "m1/1", to_role: "engineer", note: "The deploy failed; fix it." });
  assert.equal(f.row(handed).deploy_report, null, "a handoff clears it");
}

// A report belongs to the next session only while the duty remains available or active.
for (const move of [
  (f, id) => checkpointDuty(f.ctx(), { duty_id: id, message: "Wait.", set_status: "blocked" }),
  (f, id) => updateDuty(f.ctx(), { duty_id: id, status: "blocked" }),
  (f, id) => resolveDuty(f.ctx(), { duty_id: id, resolution_text: "I checked it." }),
]) {
  const f = await fixture();
  const id = await f.waiting();
  await deployedDuty(f.ctx(laptop), { duty_id: id, agent_id: "m1/1", report: "deployed" });
  await move(f, id);
  assert.equal(f.row(id).deploy_report, null, "a person moving the woken duty clears its report");
}

// --- the clock wakes what its machine never reported ------------------------------------------------
{
  const f = await fixture();
  const id = await f.waiting();
  assert.equal(await wakeStalledDeploys(f.ctx(), now + 90 * MINUTE - 1), 0, "not before its time");
  assert.equal(f.row(id).status, "blocked");
  now += 90 * MINUTE;
  f.events.length = 0;
  assert.equal(await wakeStalledDeploys(f.ctx(), now), 1);
  const r = f.row(id);
  assert.deepEqual([r.status, r.priority, r.affinity, r.waiting_on, r.wake_at], ["queued", "immediate_blocker", null, null, null], "for any machine");
  assert.equal(
    r.deploy_report,
    "The machine following this deploy (Laptop) did not report back; it was following deploy-site.yml for 3f2a9c1b7d4e. Check it yourself: `gh run list --commit <sha>` for the commit this duty landed, then `gh run view <run>`.",
  );
  assert.equal(r.pending_outcome, "Changed the page.");
  const entry = f.thread(id).at(-1);
  assert.deepEqual([entry.author_type, entry.author_id, entry.kind, entry.message], ["agent", "DutyBoard", "note", r.deploy_report]);
  assert.deepEqual(f.events, [{ t: "duty", id, status: "queued" }]);
  // The machine's report, come late, changes nothing; any machine may take it.
  assert.deepEqual(r.deploy_wait, { id: r.deploy_wait.id, machine_id: "m1", by: "clock", report_id: null, status: "queued", at: now });
  notApplied(await unchanged(f, () => deployedDuty(f.ctx(laptop), { duty_id: id, agent_id: "m1/1", report: "deployed" })), "clock", "queued");
  await refused(f, 409, () => deployWaitDuty(f.ctx(laptop), { duty_id: id, agent_id: "m1/1", wait_id: r.deploy_wait.id, outcome_summary: "Again." }), /has ended/, "wait_ended");
  const taken = (await claimDuty(f.ctx(desktop), { duty_id: id, agent_id: "m2/1" })).duty;
  assert.equal(taken.deploy_report, r.deploy_report);
  assert.deepEqual([taken.deploy_wait.by, taken.deploy_wait.status, taken.deploy_wait.waiting], ["clock", "queued", false]);
  // The machine that takes it lands a fix: a new wait, under a new name, replaces the one that ended.
  const next = await deployingDuty(f.ctx(desktop), { duty_id: id, agent_id: "m2/1", outcome_summary: "Fixed." });
  assert.deepEqual([next.repeated, next.deploy_wait.machine_id, next.deploy_wait.waiting, f.row(id).deploy_wait.by], [false, "m2", true, null]);
  assert.equal(await wakeStalledDeploys(f.ctx(), now), 0, "and the next run finds nothing");
}
{
  // At most 20 a run, soonest first; the rest on the next.
  const f = await fixture();
  const ids = [];
  for (let n = 0; n < 25; n++) {
    ids.push(await f.waiting());
    now += 1000;
  }
  now += 90 * MINUTE;
  assert.equal(await wakeStalledDeploys(f.ctx(), now, 100), 20, "even a larger requested limit is capped");
  assert.deepEqual(ids.map((id) => f.row(id).status), [...Array(20).fill("queued"), ...Array(5).fill("blocked")], "soonest first");
  assert.equal(await wakeStalledDeploys(f.ctx(), now), 5);
  // And no more than the run can afford, keeping its reserve: what each costs is measured in budget-check.mjs.
  const g = await fixture();
  for (let n = 0; n < 5; n++) await g.waiting();
  now += 90 * MINUTE;
  const left = (calls) => ({ ...g.ctx(), budget: { left: () => calls, used: () => 0 } });
  const query = g.store.query;
  g.store.query = async () => { assert.fail("no query when a wake is unaffordable"); };
  assert.equal(await wakeStalledDeploys(left(RUN_RESERVE + WAKE_CALLS - 1), now), 0, "not one, short of a wake's calls");
  g.store.query = query;
  assert.equal(await wakeStalledDeploys(left(RUN_RESERVE + 2 * WAKE_CALLS + 1), now), 2);
  assert.equal(await wakeStalledDeploys(g.ctx(), now), 3, "the rest on a later run");
}
{
  // Read again before acting: a duty a person moved after the clock's query is left as they left it.
  const f = await fixture();
  const [first, moved, last] = [await f.waiting(), await f.waiting(), await f.waiting()];
  now += 90 * MINUTE;
  const query = f.store.query;
  f.store.query = async (collection, request) => {
    const found = await query(collection, request);
    if (collection === "duties" && request.where[0].field === "wake_at") await resolveDuty(f.ctx(), { duty_id: moved, resolution_text: "Checked it myself." });
    return found;
  };
  assert.equal(await wakeStalledDeploys(f.ctx(), now), 2);
  f.store.query = query;
  assert.deepEqual([f.row(first).status, f.row(last).status], ["queued", "queued"]);
  assert.equal(f.row(moved).last_resolution, "Checked it myself.");
  assert.equal(f.row(moved).deploy_report, null, "not given the clock's report");
  assert.ok(!f.thread(moved).some((e) => e.author_id === "DutyBoard"), "nor a note saying it was woken");

  // A wait some write left behind on a duty that is not waiting — what a function from before waits
  // writes, rolled back to while one waited — is cleared, so it does not hold the clock's place for ever.
  const stale = await f.waiting();
  await f.store.putOne("duties", stale, { ...f.row(stale), status: "queued", wake_at: 1 });
  const before = { ...f.row(stale) };
  const fresh = await f.waiting();
  now += 90 * MINUTE;
  assert.equal(await wakeStalledDeploys(f.ctx(), now), 1, "the real wait is woken");
  assert.equal(f.row(fresh).status, "queued");
  assert.deepEqual(f.row(stale), { ...before, waiting_on: null, waiting_for: null, wake_at: null, waiting_rev: null, rev: before.rev + 1 }, "the stale one changes only by losing its wait and advancing its revision");
  assert.equal(f.row(stale).deploy_wait.by, null, "and is not said to have been woken by the clock");
  assert.deepEqual([f.row(stale).waiting_on, f.row(stale).wake_at], [null, null]);
  assert.equal(await wakeStalledDeploys(f.ctx(), now), 0);
}
{
  // Enough stale ones to fill a run's twenty do not keep a real wait from being woken.
  const f = await fixture();
  for (let n = 0; n < 20; n++) {
    const stale = await f.waiting();
    await f.store.putOne("duties", stale, { ...f.row(stale), status: "queued", wake_at: 1 + n });
  }
  const real = await f.waiting();
  now += 90 * MINUTE;
  assert.equal(await wakeStalledDeploys(f.ctx(), now), 0, "the first run clears the twenty");
  assert.equal(await wakeStalledDeploys(f.ctx(), now), 1, "and the next wakes the real one");
  assert.equal(f.row(real).status, "queued");
}

// A query is only a candidate list: deleted or postponed rows are left alone on reread.
{
  const f = await fixture();
  const removed = await f.waiting();
  const postponed = await f.waiting();
  now += 90 * MINUTE;
  const query = f.store.query;
  f.store.query = async (collection, request) => {
    const found = await query(collection, request);
    if (collection === "duties" && request.where[0].field === "wake_at") {
      await f.store.delete("duties", [removed]);
      await f.store.putOne("duties", postponed, { ...f.row(postponed), wake_at: now + MINUTE });
    }
    return found;
  };
  const log = console.log;
  const errors = [];
  console.log = (...args) => errors.push(args);
  try {
    assert.equal(await wakeStalledDeploys(f.ctx(), now), 0);
  } finally {
    console.log = log;
  }
  assert.deepEqual(errors, [], "deleted candidates are skipped without an error");
  assert.equal(f.row(removed), undefined);
  assert.equal(f.row(postponed).status, "blocked");
}
// A failed transaction frees nothing and writes no thread; the caller can retry safely.
{
  const f = await fixture();
  const id = await f.held();
  const transaction = f.store.transaction;
  f.store.transaction = async () => { throw new Error("datastore unavailable"); };
  await assert.rejects(() => deployingDuty(f.ctx(laptop), { duty_id: id, agent_id: "m1/1", outcome_summary: "Landed." }), /unavailable/);
  assert.equal(f.row(id).status, "active");
  assert.equal(f.table("agents").get("board:m1/1").active_duty_id, id);
  f.store.transaction = transaction;
  await deployingDuty(f.ctx(laptop), { duty_id: id, agent_id: "m1/1", outcome_summary: "Landed." });
  const entries = f.thread(id).length;
  f.store.transaction = async () => { throw new Error("datastore unavailable"); };
  await assert.rejects(() => deployedDuty(f.ctx(laptop), { duty_id: id, agent_id: "m1/1", report: "deployed" }), /unavailable/);
  assert.equal(f.row(id).waiting_on, "deploy");
  assert.equal(f.thread(id).length, entries);
  f.store.transaction = transaction;
  assert.equal((await deployedDuty(f.ctx(laptop), { duty_id: id, agent_id: "m1/1", report: "deployed" })).status, "queued");
}

// --- the profile: whether each deploy is checked, what to check, the secrets its command needs ------
{
  const secret = (name) => ({ name, as: "env", note: "" });
  const base = { secrets: [secret("NPM_TOKEN"), secret("SITE_TOKEN")] };
  const bad = (stored, input, re) => assert.throws(() => mergeProfile(stored, input), (err) => err.status === 400 && re.test(err.message));

  // Defaults, for a board that never said.
  assert.deepEqual(
    (({ check_after, check_note, secrets }) => ({ check_after, check_note, secrets }))(mergeProfile({}, { deploy: { method: "ci" } }).deploy),
    { check_after: false, check_note: "", secrets: [] },
  );
  const set = mergeProfile(base, { deploy: { method: "command", command: "npm run deploy", check_after: true, check_note: "https://example.com shows the new version", secrets: ["NPM_TOKEN"] } });
  assert.deepEqual([set.deploy.check_after, set.deploy.check_note, set.deploy.secrets], [true, "https://example.com shows the new version", ["NPM_TOKEN"]]);
  // Each is kept when a save of `deploy` does not send it, as the altengine targets are.
  const kept = mergeProfile(set, { deploy: { method: "command", command: "npm run deploy:prod" } });
  assert.deepEqual([kept.deploy.command, kept.deploy.check_after, kept.deploy.check_note, kept.deploy.secrets], ["npm run deploy:prod", true, "https://example.com shows the new version", ["NPM_TOKEN"]]);
  assert.deepEqual(mergeProfile(set, { deploy: { method: "command", check_after: false, check_note: "", secrets: [] } }).deploy.check_after, false, "and changed when it is sent");
  // And a save of anything else leaves an older board's deploy as it was.
  const older = { deploy: { method: "ci", workflow: "deploy.yml", branch: "", command: "", altengine_instances: [], altengine_targets: [] } };
  assert.deepEqual(mergeProfile(older, { git: { mode: "push" } }).deploy, older.deploy);

  bad(base, { deploy: { check_after: "yes" } }, /check_after' must be true or false/);
  bad(base, { deploy: { check_after: 1 } }, /check_after/);
  bad(base, { deploy: { check_note: "n".repeat(1001) } }, /check_note' must be at most 1000/);
  assert.equal(mergeProfile(base, { deploy: { check_note: "n".repeat(1000) } }).deploy.check_note.length, 1000);
  bad(base, { deploy: { check_note: "Use ghp_0123456789abcdef to read it" } }, /looks like it holds a credential/);
  assert.match(mergeProfile(base, { deploy: { check_note: "Read it with the token that starts ghp_" } }).deploy.check_note, /ghp_/, "naming a kind of key is not holding one");
  bad(base, { deploy: { secrets: ["DOCS_TOKEN"] } }, /names 'DOCS_TOKEN', which is not one of this board's secrets/);
  bad(base, { deploy: { secrets: ["NPM_TOKEN", "NPM_TOKEN"] } }, /twice/);
  bad(base, { deploy: { secrets: ["npm_token"] } }, /capital letters/);
  bad(base, { deploy: { secrets: ["PATH"] } }, /changes how commands run/);
  bad(base, { deploy: { secrets: "NPM_TOKEN" } }, /must be an array/);
  const many = { secrets: Array.from({ length: MAX_DEPLOY_SECRETS + 1 }, (_, i) => secret(`S_${i}`)) };
  bad(many, { deploy: { secrets: many.secrets.map((s) => s.name) } }, new RegExp(`at most ${MAX_DEPLOY_SECRETS}`));
  assert.equal(mergeProfile(many, { deploy: { secrets: many.secrets.slice(0, MAX_DEPLOY_SECRETS).map((s) => s.name) } }).deploy.secrets.length, MAX_DEPLOY_SECRETS);
  // A secret declared in the same save may be named.
  assert.deepEqual(mergeProfile({}, { secrets: [secret("NEW_TOKEN")], deploy: { secrets: ["NEW_TOKEN"] } }).deploy.secrets, ["NEW_TOKEN"]);
  // Removing a secret drops it from what the deploy names, in the same write, and never fails for it.
  const both = mergeProfile(base, { deploy: { method: "command", secrets: ["NPM_TOKEN", "SITE_TOKEN"] } });
  assert.deepEqual(mergeProfile(both, { secrets: [secret("SITE_TOKEN")] }).deploy.secrets, ["SITE_TOKEN"]);
  assert.deepEqual(mergeProfile(both, { secrets: [], deploy: { method: "command" } }).deploy.secrets, []);
  assert.deepEqual(mergeProfile(both, { secrets: [secret("SITE_TOKEN")], deploy: { secrets: ["NPM_TOKEN", "SITE_TOKEN"] } }).deploy.secrets, ["SITE_TOKEN"], "a full form save also drops removed secrets");
  assert.equal(mergeProfile({ secrets: base.secrets }, { secrets: [] }).deploy, undefined, "a board with no deploy settings gains none");

  // Through the owner's save, and refused to a member.
  const f = await fixture();
  await f.store.putOne("memberships", "board:member", { project_id: "board", uid: "member" });
  await updateProfile(f.ctx(), { project_id: "board", profile: { ...base, deploy: { method: "ci", workflow: "deploy-site.yml", check_after: true, check_note: "The health page shows the new version.", secrets: ["NPM_TOKEN"] } } });
  await assert.rejects(() => updateProfile(f.ctx({ kind: "human", uid: "member", name: "Member" }), { project_id: "board", profile: { deploy: { check_after: false } } }), { status: 403 });
  const stored = () => f.table("projects").get("board").profile.deploy;
  assert.deepEqual([stored().check_after, stored().check_note, stored().secrets], [true, "The health page shows the new version.", ["NPM_TOKEN"]]);

  // A setup's proposal records how the project deploys, and leaves the owner's choice to check it.
  await f.store.putOne("duties", "setup", { project_id: "board", owner_uid: "owner", kind: "setup", status: "active", assigned_agent_id: "m1/1", title: "Set up", brief: "b", created_at: 1 });
  const propose = (deploy) => proposeProfile(f.ctx(laptop), { duty_id: "setup", agent_id: "m1/1", deploy });
  await propose({ method: "command", command: "npm run deploy", check_after: false, check_note: "Nothing to check.", secrets: ["SITE_TOKEN"] });
  assert.deepEqual(
    [stored().method, stored().command, stored().check_after, stored().check_note, stored().secrets],
    ["command", "npm run deploy", true, "The health page shows the new version.", ["SITE_TOKEN"]],
  );
  await propose({ method: "command", command: "npm run deploy" });
  assert.deepEqual(stored().secrets, ["SITE_TOKEN"], "and keeps the secrets it does not name");
  await assert.rejects(() => propose({ method: "command", secrets: ["DOCS_TOKEN"] }), { status: 400 });
  // Not refused, and not stored: whatever a proposal says of them, the owner's settings stand.
  await propose({ method: "command", check_after: "yes", check_note: 5 });
  assert.deepEqual([stored().check_after, stored().check_note], [true, "The health page shows the new version."]);
}

console.log(
  "Deploy waits passed: the profile's check_after, check_note and secrets; /duty/deploy-wait parks for the machine under the name it chose " +
    "and answers the same name again without holding twice; /duty/deploy-report wakes it with the report or finishes it as /duty/complete does, " +
    "and answers again with how the wait ended; an agent cannot finish a duty that waits; /duty/fence fences off a complete sent before its machine landed more; every other change of status ends the wait; " +
    `the clock wakes what was not reported, at most 20 a run, at most ${WAKE_CALLS} calls each.`,
);
