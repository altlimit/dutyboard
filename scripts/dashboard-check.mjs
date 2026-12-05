#!/usr/bin/env node
// The boards page's and the Dashboard's numbers, checked without a datastore.
//
// What it counts has to be true in the cases that are easy to get wrong: a duty sent back and
// finished again, a cancellation, a suggestion turned down, a duty marked done by hand, a board
// whose done duties are removed a day later, and a fortnight that crosses a clock change.
//
//   node scripts/dashboard-check.mjs

import assert from "node:assert/strict";
import { build } from "esbuild";
import { effectScope, ref } from "vue";
import { enqueueDuty, claimDuty, completeDuty, failDuty, cancelDuty, reopenDuty, updateDuty, sweepOldFinishes, FINISHES_KEPT_MS } from "../functions/src/duties.js";
import { createSchedule, updateSchedule, upcomingSchedules } from "../functions/src/schedules.js";
import { listUpcoming } from "../functions/src/projects.js";
import { reportState } from "../functions/src/machines.js";
import { countsByBoard, finishesByDay, finishesRequest, isQuiet, lastDays, machinesOnline, QUIET_AFTER_MS, rowCounts, runNote, runsByDuty, sortBoards, totals, TREND_DAYS } from "../app/src/lib/boards.js";
import { activityByDuty } from "../app/src/lib/runners.js";
import { until } from "../app/src/lib/duties.js";
import { testStore } from "./test-store.mjs";

let failed = 0;
const check = async (what, fn) => {
  try {
    await fn();
    console.log(`  ✓ ${what}`);
  } catch (err) {
    failed++;
    console.log(`  ✗ ${what} — ${err.message}`);
  }
};

const { store, table } = testStore();
const human = { kind: "human", uid: "owner", name: "Owner" };
const machine = { kind: "agent", projectId: "board", machineId: "m1", ownerUid: "owner", agentPrefix: "machine", defaultAgentId: "machine/1", machineRow: { machine_id: "m1", cli_version: "9.9.9" } };
const ctx = (caller = human) => ({ caller, store, cfg: {}, env: {}, publish: async () => {} });
await store.putOne("projects", "board", { owner_uid: "owner", name: "Board" });
await store.putOne("machine_links", "board:m1", { project_id: "board", machine_id: "m1", owner_uid: "owner", agent_prefix: "machine" });

const file = async (title) => (await enqueueDuty(ctx(), { project_id: "board", title, brief: "Do it" })).duty_id;
const work = async (id) => claimDuty(ctx(machine), { duty_id: id, agent_id: "machine/1" });
const finishes = () => [...table("finishes").values()];

console.log("finishes");
await check("a claim stamps when it started, and finishing stamps when it ended", async () => {
  const id = await file("one");
  await work(id);
  const claimed = table("duties").get(id).claimed_at;
  assert.ok(claimed > 0);
  await completeDuty(ctx(machine), { duty_id: id, agent_id: "machine/1", outcome_summary: "done" });
  const duty = table("duties").get(id);
  assert.ok(duty.finished_at >= claimed);
  const row = table("finishes").get(`${id}-0`);
  assert.deepEqual([row.done, row.failed, row.claimed_at, row.project_id, row.owner_uid, row.agent_id], [1, 0, claimed, "board", "owner", "machine/1"]);
  assert.equal(row.hour, Math.floor(row.finished_at / 3600000));
});

await check("sent back and finished again counts twice, and the reopened duty is not finished", async () => {
  const id = await file("twice");
  await work(id);
  await completeDuty(ctx(machine), { duty_id: id, agent_id: "machine/1", outcome_summary: "first" });
  await reopenDuty(ctx(), { duty_id: id, note: "it does not work" });
  assert.equal(table("duties").get(id).finished_at, null);
  await work(id);
  await completeDuty(ctx(machine), { duty_id: id, agent_id: "machine/1", outcome_summary: "second" });
  assert.ok(table("finishes").get(`${id}-0`) && table("finishes").get(`${id}-1`));
});

await check("an agent's failure counts as failed", async () => {
  const id = await file("broken");
  await work(id);
  await failDuty(ctx(machine), { duty_id: id, agent_id: "machine/1", reason: "could not" });
  assert.deepEqual([table("finishes").get(`${id}-0`).done, table("finishes").get(`${id}-0`).failed], [0, 1]);
});

await check("a cancellation is not counted as a failure", async () => {
  const id = await file("never mind");
  await cancelDuty(ctx(), { duty_id: id, reason: "changed my mind" });
  assert.equal(table("duties").get(id).status, "failed");
  assert.equal(table("finishes").get(`${id}-0`), undefined);
});

await check("marked done by hand counts; moved to failed by hand does not", async () => {
  const a = await file("by hand");
  await updateDuty(ctx(), { duty_id: a, status: "done" });
  assert.equal(table("finishes").get(`${a}-0`).done, 1);
  assert.ok(table("duties").get(a).finished_at > 0);
  const b = await file("called off");
  await updateDuty(ctx(), { duty_id: b, status: "failed" });
  assert.equal(table("finishes").get(`${b}-0`), undefined);
  await updateDuty(ctx(), { duty_id: a, status: "queued" });
  assert.equal(table("duties").get(a).finished_at, null);
});

await check("a finish outlives the duty it counts", async () => {
  const id = await file("short-lived");
  await work(id);
  await completeDuty(ctx(machine), { duty_id: id, agent_id: "machine/1", outcome_summary: "done" });
  table("duties").delete(id);
  assert.ok(table("finishes").get(`${id}-0`));
});

await check("finishes past what the page shows are forgotten, and only those", async () => {
  const now = Date.now();
  await store.putOne("finishes", "old-0", { project_id: "board", owner_uid: "owner", done: 1, failed: 0, hour: 1, finished_at: now - FINISHES_KEPT_MS - 1 });
  const before = finishes().length;
  assert.equal(await sweepOldFinishes(ctx(), now), 1);
  assert.equal(finishes().length, before - 1);
  assert.equal(table("finishes").get("old-0"), undefined);
});

console.log("up next");
await check("enabled schedules, soonest first, with each board's next", async () => {
  await store.putOne("projects", "other", { owner_uid: "owner", name: "Other" });
  const a = (await createSchedule(ctx(), { project_id: "board", title: "weekly", brief: "b", cron: "0 9 * * 1", tz: "UTC" })).schedule;
  const b = (await createSchedule(ctx(), { project_id: "other", title: "daily", brief: "b", cron: "0 6 * * *", tz: "UTC" })).schedule;
  const c = (await createSchedule(ctx(), { project_id: "board", title: "paused", brief: "b", cron: "0 7 * * *", tz: "UTC" })).schedule;
  await updateSchedule(ctx(), { schedule_id: c.schedule_id, enabled: false });
  const res = await upcomingSchedules(ctx(), ["board", "other"]);
  assert.deepEqual(res.schedules.map((s) => s.title).sort(), ["daily", "weekly"]);
  assert.ok(res.schedules[0].next_due_at <= res.schedules[1].next_due_at);
  assert.equal(res.total, 2);
  assert.equal(res.next.board.schedule_id, a.schedule_id);
  assert.equal(res.next.other.schedule_id, b.schedule_id);
});

await check("a board you are not on refuses the whole request", async () => {
  await store.putOne("projects", "theirs", { owner_uid: "someone-else", name: "Theirs" });
  await assert.rejects(() => listUpcoming(ctx(), { project_ids: ["board", "theirs"] }), /do not own/);
  await assert.rejects(() => listUpcoming(ctx(), { project_ids: ["board", "missing"] }), /not found/);
  assert.equal((await listUpcoming(ctx(), { project_ids: ["board"] })).total, 1);
});

console.log("the page's sums");
await check("totals add every board's statuses", () => {
  const t = totals({ a: { queued: 2, active: 1, needs_decision: 1 }, b: { queued: 3, failed: 1, done: 4 } });
  assert.deepEqual([t.queued, t.active, t.needs_decision, t.failed, t.done, t.blocked], [5, 1, 1, 1, 4, 0]);
});

await check("hours fold into local days, today last, and the request starts at the first of them", () => {
  const now = Date.parse("2026-11-18T15:00:00");
  const req = finishesRequest(now);
  const first = req.where[0].value;
  const h = Math.floor(now / 3600000);
  const days = finishesByDay(
    [
      { group: { hour: h }, metrics: { done: 3, failed: 1 } },
      { group: { hour: h - 24 }, metrics: { done: 2, failed: 0 } },
      { group: { hour: first }, metrics: { done: 5, failed: 0 } },
      { group: { hour: first - 1 }, metrics: { done: 99, failed: 0 } },
    ],
    now,
  );
  assert.equal(days.length, TREND_DAYS);
  assert.deepEqual([days[0].done, days[12].done, days[13].done], [5, 2, 3]);
  assert.equal(lastDays(days, 7, "done"), 5);
  assert.equal(lastDays(days, 7, "failed"), 1);
  assert.equal(lastDays(days, TREND_DAYS, "done"), 10);
  assert.equal(new Date(days[0].start).getHours(), 0);
});

await check("a fortnight across a clock change still starts every day at midnight", () => {
  const days = finishesByDay([], Date.parse("2026-11-08T12:00:00"));
  for (const d of days) assert.equal(new Date(d.start).getHours(), 0);
  for (let i = 1; i < days.length; i++) assert.ok(days[i].start > days[i - 1].start);
});

await check("machines are counted once however many boards they work", () => {
  const link = (id, online, runs = []) => ({ machine_id: id, owner_uid: "machine-owner", machine_name: id, online, runs });
  const runners = { a: [link("m1", true, [{ duty_id: "d1", state: "limited" }]), link("m2", false)], b: [link("m1", true)] };
  assert.equal(machinesOnline(runners), 1);
  assert.equal(runsByDuty(runners).d1.state, "limited");
  assert.equal(runsByDuty(runners).d1.machine, "m1");
  assert.equal(runsByDuty(runners).d1.machineId, "m1");
  assert.equal(runsByDuty(runners).d1.machineOwnerUid, "machine-owner");
});

await check("a usage-limit fallback is live run status beside the machine", async () => {
  table("projects").set("pb", { key: "pb", owner_uid: "owner" });
  table("machine_links").set("pb:m1", { key: "pb:m1", project_id: "pb", machine_id: "m1" });
  const ctx = { store, caller: { machineId: "m1", machineRow: { name: "m1", cli_version: "2.63.0" } }, publish: async () => {} };
  const fallback = "claude-code (opus) at its limit, now on codex";
  await reportState(ctx, { project_id: "pb", runs: [{ duty_id: "d1", state: "working", detail: "reading files", fallback }, { duty_id: "d2", state: "working" }] });
  const runs = table("machine_links").get("pb:m1").runs;
  assert.equal(runs[0].fallback, fallback);
  assert.equal("fallback" in runs[1], false);
  await assert.rejects(() => reportState(ctx, { project_id: "pb", runs: [{ duty_id: "d1", state: "working", fallback: "x".repeat(301) }] }));

  const links = { pb: [{ machine_id: "m1", machine_name: "m1", online: true, runs }] };
  assert.deepEqual(runNote(runsByDuty(links).d1), { tone: "live", text: `on m1 · ${fallback}` });
  assert.deepEqual(runNote(runsByDuty(links).d2), { tone: "live", text: "on m1" });
  assert.equal(activityByDuty(links.pb).d1.fallback, fallback);
  assert.equal(activityByDuty(links.pb).d2.fallback, "");
  assert.deepEqual(runNote({ state: "limited", machine: "m1", fallback }), { tone: "warn", text: "waiting out a usage limit" });
  assert.deepEqual(runNote({ state: "parked", machine: "m1" }), { tone: "off", text: "parked on m1" });
  assert.equal(runNote(undefined), null);
});

await check("time until a run, in words", () => {
  const now = 1_000_000_000_000;
  assert.equal(until(now + 30_000, now), "due now");
  assert.equal(until(now - 120_000, now), "due now");
  assert.equal(until(now + 40 * 60_000, now), "in 40m");
  assert.equal(until(now + 3 * 3600_000, now), "in 3h");
  assert.equal(until(now + 50 * 3600_000, now), "in 2d");
});

console.log("unread reports");
// lib/reports.js as the browser runs it, against a stand-in for the datastore and the function.
globalThis.localStorage = {
  getItem: (key) => ({ "dutyboard.id_token": "test-token", "dutyboard.user": JSON.stringify({ uid: "ann" }) })[key] ?? null,
  setItem() {},
  removeItem() {},
};
const { outputFiles: [bundle] } = await build({
  entryPoints: ["app/src/lib/reports.js"],
  bundle: true,
  format: "esm",
  external: ["vue"],
  define: { "import.meta.env": "{}" },
  write: false,
});
const reportsCode = bundle.text.replaceAll('from "vue"', `from ${JSON.stringify(import.meta.resolve("vue"))}`);
const { UNREAD_COUNTS_REQUEST, mine, markAllRead, markRead, removedIn, unreadByBoard, unreadCountOn, unreadOn, unreadReports, unreadTotal } = await import(
  "data:text/javascript;base64," + Buffer.from(reportsCode).toString("base64")
);

const { outputFiles: [boardReportsBundle] } = await build({
  entryPoints: ["app/src/lib/useBoardReports.js"],
  bundle: true,
  format: "esm",
  external: ["vue"],
  define: { "import.meta.env": "{}" },
  write: false,
});
const boardReportsCode = boardReportsBundle.text.replaceAll('from "vue"', `from ${JSON.stringify(import.meta.resolve("vue"))}`);
const { useBoardReports } = await import("data:text/javascript;base64," + Buffer.from(boardReportsCode).toString("base64"));

/** Every request the console made, and what each kind is answered with. */
let sent = [];
let answer = {};
globalThis.fetch = async (url, { body }) => {
  const path = new URL(url).pathname;
  const req = { path, body: JSON.parse(body) };
  sent.push(req);
  const kind = path.endsWith("/col/unread_reports/query") ? "rows" : path.endsWith("/col/unread_reports/aggregate") ? "count" : path.endsWith("/col/duties/documents/get") ? "duties" : path.endsWith("/reports/read") ? "read" : null;
  assert.ok(kind, `unexpected request to ${path}`);
  const json = await answer[kind](req.body);
  return { ok: true, status: 200, json: async () => json };
};
const doc = (key, data) => ({ key, data });
const unreadRow = (project_id, board_at, n, finished_at) => ({ uid: "ann", project_id, board_at, duty_id: `d-${n}`, report_id: `r-${n}`, finished_at });
const reportDuty = (n, over = {}) => ({ project_id: "board", title: `report ${n}`, status: "done", report: true, report_id: `r-${n}`, ...over });

await check("one board's count is the grouped count narrowed to that board and when it was made", async () => {
  sent = [];
  answer.count = () => ({ groups: [{ group: { project_id: "board", board_at: 7 }, metrics: { n: 31, last: 900 } }] });
  assert.equal(await unreadCountOn({ project_id: "board", created_at: 7 }), 31);
  assert.deepEqual(sent.map((r) => r.path.replace(/.*\/col\//, "")), ["unread_reports/aggregate"]);
  assert.deepEqual(sent[0].body, {
    ...UNREAD_COUNTS_REQUEST,
    where: [{ field: "uid", op: "=", value: "ann" }, { field: "project_id", op: "=", value: "board" }, { field: "board_at", op: "=", value: 7 }],
  });
  // A group made under an older board of the same id adds nothing, and no group is none.
  answer.count = () => ({ groups: [{ group: { project_id: "board", board_at: 3 }, metrics: { n: 9, last: 100 } }] });
  assert.equal(await unreadCountOn({ project_id: "board", created_at: 7 }), 0);
  answer.count = () => ({});
  assert.equal(await unreadCountOn({ project_id: "board", created_at: 7 }), 0);
});

await check("one board's reports: the count never says less than the list shows, and the latest read wins", async () => {
  const board = ref({ project_id: "board", created_at: 7 });
  // The composable listens for reads in the tab with onUnmounted, which warns outside a component.
  const warn = console.warn;
  console.warn = () => {};
  const scope = effectScope();
  const reports = scope.run(() => useBoardReports(board, { limit: 6 }));
  console.warn = warn;
  const serve = (ns, count) => {
    answer.rows = () => ({ documents: ns.map((n) => doc(`ann:r-${n}`, unreadRow("board", 7, n, n * 100))) });
    answer.duties = (req) => ({ documents: req.keys.map((k) => doc(k, reportDuty(Number(k.slice(2))))) });
    answer.count = () => {
      if (count === null) throw new Error("datastore unavailable");
      return { groups: [{ group: { project_id: "board", board_at: 7 }, metrics: { n: count, last: 900 } }] };
    };
  };
  try {
    sent = [];
    serve([1], 1);
    await reports.load();
    assert.deepEqual([reports.reports.value.map((d) => d.key), reports.count.value, reports.total.value], [["d-1"], 1, 1]);

    // The list answers and the count fails: the count is out of date, so it is dropped, not kept.
    serve([], null);
    await reports.load();
    assert.deepEqual([reports.reports.value, reports.count.value, reports.total.value, reports.error.value], [[], null, 0, ""]);

    // The list fails and the count does not: the list stays as it was and says why.
    serve([1, 2], 2);
    await reports.load();
    answer.rows = () => { throw new Error("rows unavailable"); };
    await reports.load();
    assert.deepEqual([reports.reports.value.length, reports.error.value, reports.total.value], [2, "rows unavailable", 2]);

    // A count that raced a finish and is below the list, or at nought beside it, does not hide reports.
    for (const low of [1, 0]) {
      serve([3, 2, 1], low);
      await reports.load();
      assert.deepEqual([reports.reports.value.length, reports.count.value, reports.total.value, reports.error.value], [3, low, 3, ""]);
    }

    // Two reads on the way: the one asked for last wins, whichever answers last.
    const first = Promise.withResolvers();
    serve([1], 1);
    const early = answer.rows;
    answer.rows = async (req) => {
      await first.promise;
      return early(req);
    };
    const slow = reports.load();
    serve([5, 4], 2);
    await reports.load();
    first.resolve();
    await slow;
    assert.deepEqual(reports.reports.value.map((d) => d.key), ["d-5", "d-4"]);

    // A read of one board answering after the page moved on to another is not shown.
    const gate = Promise.withResolvers();
    const held = answer.rows;
    answer.rows = async (req) => {
      await gate.promise;
      return held(req);
    };
    const pending = reports.load();
    reports.reset();
    gate.resolve();
    await pending;
    assert.deepEqual([reports.reports.value, reports.count.value, reports.error.value], [null, null, ""]);
  } finally {
    scope.stop();
  }
});

await check("marking a board read once however often asked, and never on the next board", async () => {
  const board = ref({ project_id: "board", created_at: 7 });
  const warn = console.warn;
  console.warn = () => {};
  const scope = effectScope();
  const reports = scope.run(() => useBoardReports(board, { limit: 6 }));
  console.warn = warn;
  answer.rows = () => ({ documents: [] });
  answer.count = () => ({ groups: [] });
  try {
    sent = [];
    const gate = Promise.withResolvers();
    answer.read = async () => {
      await gate.promise;
      return { ok: true, removed: 2 };
    };
    reports.reports.value = [reportDuty(1), reportDuty(2)];
    reports.count.value = 2;
    const first = reports.readAll();
    assert.equal(reports.markingAll.value, true);
    assert.equal(await reports.readAll(), false, "asked again while it is on its way");
    gate.resolve();
    assert.equal(await first, true);
    assert.deepEqual([reports.markingAll.value, reports.reports.value, reports.count.value], [false, [], 0]);
    assert.deepEqual(sent.filter((r) => r.path.endsWith("/reports/read")).map((r) => r.body), [{ all: true, project_id: "board" }]);

    // The page moves to another board while it is on its way: nothing of it lands there, answered or failed.
    for (const fails of [false, true]) {
      const late = Promise.withResolvers();
      answer.read = async () => {
        await late.promise;
        if (fails) throw new Error("gone away");
        return { ok: true, removed: 1 };
      };
      reports.reports.value = [reportDuty(3)];
      reports.count.value = 1;
      const away = reports.readAll();
      reports.reset();
      assert.equal(reports.markingAll.value, false, "the next board is not left marking");
      reports.reports.value = [reportDuty(4)];
      reports.count.value = 1;
      late.resolve();
      assert.equal(await away, false);
      assert.deepEqual([reports.reports.value.map((d) => d.title), reports.count.value, reports.markingAll.value, reports.markAllError.value], [["report 4"], 1, false, ""]);
    }

    // Marking the next board read while the last one's is still on its way: that one settling does not
    // end this one's "marking".
    const gates = [Promise.withResolvers(), Promise.withResolvers()];
    let asked = 0;
    answer.read = async () => {
      await gates[asked++].promise;
      return { ok: true, removed: 1 };
    };
    const previous = reports.readAll();
    reports.reset();
    const next = reports.readAll();
    assert.equal(reports.markingAll.value, true);
    gates[0].resolve();
    await previous;
    assert.equal(reports.markingAll.value, true, "the next board is still marking");
    gates[1].resolve();
    assert.equal(await next, true);
    assert.equal(reports.markingAll.value, false);
  } finally {
    answer.read = () => ({ ok: true, removed: 0 });
    scope.stop();
  }
});

await check("each board counts only the group made under its own created_at", () => {
  assert.deepEqual(UNREAD_COUNTS_REQUEST.group, ["project_id", "board_at"]);
  assert.deepEqual(mine(), [{ field: "uid", op: "=", value: "ann" }]);
  const boards = [{ project_id: "a", created_at: 10 }, { project_id: "b", created_at: 20 }];
  const groups = [
    { group: { project_id: "a", board_at: 10 }, metrics: { n: 2, last: 500 } },
    { group: { project_id: "a", board_at: 5 }, metrics: { n: 40, last: 900 } },
    { group: { project_id: "b", board_at: 7 }, metrics: { n: 3, last: 800 } },
    { group: { project_id: "gone", board_at: 1 }, metrics: { n: 9, last: 999 } },
  ];
  const unread = unreadByBoard(groups, boards);
  assert.deepEqual(unread, { a: { n: 2, last: 500 } });
  assert.equal(unreadTotal(unread), 2);
  assert.equal(unreadTotal(null), 0);
});

await check("a board's row on the Boards page carries its unread reports beside its counts, and keeps its place", () => {
  const counts = countsByBoard([
    { group: { project_id: "a", status: "queued" }, metrics: { n: 2, last: 50 } },
    { group: { project_id: "b", status: "needs_decision" }, metrics: { n: 1, last: 10 } },
  ]);
  const boards = [{ project_id: "a", created_at: 1 }, { project_id: "b", created_at: 2 }, { project_id: "new", created_at: 3 }];
  const unread = unreadByBoard(
    [
      { group: { project_id: "a", board_at: 1 }, metrics: { n: 3, last: 40 } },
      { group: { project_id: "b", board_at: 9 }, metrics: { n: 5, last: 90 } },
      { group: { project_id: "new", board_at: 3 }, metrics: { n: 1, last: 30 } },
    ],
    boards,
  );
  assert.deepEqual(rowCounts(counts, unread, "a"), { queued: 2, open: 2, last: 50, reports: 3 });
  // A group under another `created_at` is an older board of the same id: none of this one's.
  assert.equal(rowCounts(counts, unread, "b").reports, 0);
  assert.equal(rowCounts(counts, unread, "b").needs_decision, 1);
  // A board with no duties counted still says how many reports wait on it.
  assert.deepEqual(rowCounts(counts, unread, "new"), { open: 0, last: 0, reports: 1 });
  // The counts are shared by every row: the merge copies them.
  assert.equal("reports" in counts.a, false);
  // Not counted yet: null, a blank cell, not "none".
  assert.equal(rowCounts(counts, null, "a").reports, null);
  assert.equal(rowCounts(null, unread, "a"), null);
  // The order of the rows does not look at reports: a report does not hold up work.
  assert.deepEqual(sortBoards(boards, counts).map((b) => b.project_id), ["b", "a", "new"]);
  // But a board with a report waiting is not quiet, however long it has sat still: it does not fold away.
  const later = 60 + QUIET_AFTER_MS + 1;
  const idle = { project_id: "new", created_at: 3 };
  assert.equal(isQuiet(idle, counts, later), true);
  assert.equal(isQuiet(idle, counts, later, unread), false);
  assert.equal(isQuiet(idle, counts, later, { new: { n: 0, last: 30 } }), true);
});

await check("one board's In tray is one query of its rows, with no count first", async () => {
  sent = [];
  answer.rows = () => ({ documents: [doc("ann:r-2", unreadRow("board", 7, 2, 200)), doc("ann:r-1", unreadRow("board", 7, 1, 100))] });
  answer.duties = (req) => {
    assert.deepEqual(req.keys, ["d-2", "d-1"]);
    return { documents: [doc("d-2", reportDuty(2)), doc("d-1", reportDuty(1))] };
  };
  const shown = await unreadOn({ project_id: "board", created_at: 7 }, 6);
  assert.deepEqual(shown.map((d) => [d.key, d.report_id, d.finished_at]), [["d-2", "r-2", 200], ["d-1", "r-1", 100]]);
  assert.deepEqual(sent.map((r) => r.path.replace(/.*\/col\//, "")), ["unread_reports/query", "duties/documents/get"]);
  assert.deepEqual(sent[0].body, {
    where: [{ field: "uid", op: "=", value: "ann" }, { field: "project_id", op: "=", value: "board" }, { field: "board_at", op: "=", value: 7 }],
    order: [{ field: "finished_at", dir: "desc" }],
    limit: 10,
  });

  sent = [];
  answer.rows = () => ({ documents: [] });
  assert.deepEqual(await unreadOn({ project_id: "board", created_at: 7 }, 6), []);
  assert.equal(sent.length, 1, "no duties to read when the board has no rows");

  // A row a failed delete left behind (its duty reopened) does not shorten the tray: a spare row
  // from the same query takes its place.
  sent = [];
  answer.rows = () => ({ documents: [7, 6, 5, 4, 3, 2, 1].map((n) => doc(`ann:r-${n}`, unreadRow("board", 7, n, n * 100))) });
  answer.duties = (req) => ({ documents: req.keys.map((k) => doc(k, reportDuty(Number(k.slice(2)), k === "d-7" ? { status: "queued", report_id: null } : {}))) });
  const filled = await unreadOn({ project_id: "board", created_at: 7 }, 6);
  assert.deepEqual(filled.map((d) => d.key), ["d-6", "d-5", "d-4", "d-3", "d-2", "d-1"]);
});

await check("only boards with unread reports are asked, newest first, by their id and when they were made", async () => {
  sent = [];
  const boards = [
    { project_id: "quiet", created_at: 1 },
    { project_id: "old", created_at: 2 },
    { project_id: "new", created_at: 3 },
    { project_id: "third", created_at: 4 },
  ];
  const unread = { quiet: { n: 0, last: 0 }, old: { n: 1, last: 100 }, new: { n: 1, last: 300 }, third: { n: 1, last: 200 } };
  answer.rows = () => ({ documents: [] });
  assert.deepEqual(await unreadReports({ limit: 2, boards, unread }), []);
  assert.deepEqual(sent.map((r) => r.body.where[1].value), ["new", "third"]);
  assert.deepEqual(sent[0].body, {
    where: [{ field: "uid", op: "=", value: "ann" }, { field: "project_id", op: "=", value: "new" }, { field: "board_at", op: "=", value: 3 }],
    order: [{ field: "finished_at", dir: "desc" }],
    limit: 6,
  });

  sent = [];
  assert.deepEqual(await unreadReports({ limit: 8, boards, unread: { quiet: { n: 0, last: 9 } } }), []);
  assert.deepEqual(sent, [], "nothing to ask when no board has any");
});

await check("a row shows only while its duty is that finish of a done report, and the rest are cleared", async () => {
  sent = [];
  const boards = [{ project_id: "board", created_at: 7 }, { project_id: "other", created_at: 8 }];
  const unread = { board: { n: 6, last: 600 }, other: { n: 1, last: 50 } };
  answer.rows = (req) =>
    req.where[1].value === "board"
      ? { documents: [6, 5, 4, 3, 2, 1].map((n) => doc(`ann:r-${n}`, unreadRow("board", 7, n, n * 100))) }
      : { documents: [doc("ann:r-9", unreadRow("other", 8, 9, 50))] };
  answer.duties = (req) => {
    assert.deepEqual(req.keys, ["d-6", "d-5", "d-4", "d-3", "d-2", "d-1", "d-9"]);
    return {
      documents: [
        doc("d-6", reportDuty(6)),
        doc("d-5", reportDuty(5, { status: "queued" })),
        doc("d-4", reportDuty(4, { report: false })),
        doc("d-3", reportDuty(3, { report_id: "r-later" })),
        // d-2 did not come back: deleted, or on a board this person can no longer read.
        doc("d-1", reportDuty(1, { outcome_summary: "All quiet." })),
        doc("d-9", reportDuty(9, { project_id: "other" })),
      ],
    };
  };
  answer.read = () => ({ ok: true, removed: 3 });
  const shown = await unreadReports({ limit: 8, boards, unread });
  assert.deepEqual(shown.map((d) => [d.key, d.report_id, d.finished_at]), [["d-6", "r-6", 600], ["d-1", "r-1", 100], ["d-9", "r-9", 50]]);
  assert.equal(shown[1].outcome_summary, "All quiet.");
  await new Promise((resolve) => setImmediate(resolve));
  const reads = sent.filter((r) => r.path.endsWith("/reports/read"));
  assert.deepEqual(reads.map((r) => r.body), [{ report_ids: ["r-5", "r-4", "r-3"] }]);
});

await check("the newest are kept across boards, with a few spare for rows that do not count", async () => {
  const boards = ["a", "b", "c"].map((project_id, i) => ({ project_id, created_at: i }));
  answer.rows = (req) => ({
    documents: Array.from({ length: req.limit }, (_, i) => {
      const n = i * 3 + req.where[2].value;
      return doc(`ann:r-${n}`, unreadRow(req.where[1].value, req.where[2].value, n, 1000 - n));
    }),
  });
  answer.duties = (req) => {
    assert.equal(req.keys.length, 3 + 4);
    return { documents: req.keys.map((k) => doc(k, reportDuty(k.slice(2)))) };
  };
  sent = [];
  const shown = await unreadReports({ limit: 3, boards, unread: { a: { n: 9, last: 1000 }, b: { n: 9, last: 999 }, c: { n: 9, last: 998 } } });
  assert.deepEqual(shown.map((d) => d.key), ["d-0", "d-1", "d-2"]);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(sent.filter((r) => r.path.endsWith("/reports/read")).length, 0, "nothing to clear when every row counts");
});

await check("a failed read is the caller's to show, not an empty list", async () => {
  globalThis.fetch = async () => ({ ok: false, status: 503, json: async () => ({ error: { message: "datastore down" } }) });
  await assert.rejects(() => unreadReports({ limit: 8, boards: [{ project_id: "a", created_at: 1 }], unread: { a: { n: 1, last: 1 } } }), /datastore down/);
});

// Back to the stand-in for the rest.
globalThis.fetch = async (url, { body }) => {
  const path = new URL(url).pathname;
  sent.push({ path, body: JSON.parse(body) });
  const json = await answer.read(JSON.parse(body));
  return { ok: true, status: 200, json: async () => json };
};

await check("mark read names the finishes, and mark all read pages while there is more, ten at most", async () => {
  sent = [];
  answer.read = () => ({ ok: true, removed: 1 });
  assert.equal(await markRead(["r-1"]), 1);
  assert.deepEqual(sent.map((r) => [r.path.replace(/.*\/board/, ""), r.body]), [["/reports/read", { report_ids: ["r-1"] }]]);

  sent = [];
  let left = 3;
  answer.read = () => ({ ok: true, removed: 200, more: --left > 0 });
  assert.equal(await markAllRead("board"), 600);
  assert.deepEqual(sent.map((r) => r.body), Array(3).fill({ all: true, project_id: "board" }));

  sent = [];
  answer.read = () => ({ ok: true, removed: 200, more: true });
  assert.equal(await markAllRead(), 2000);
  assert.equal(sent.length, 10);
  assert.deepEqual(sent[0].body, { all: true });

  sent = [];
  let pages = 0;
  answer.read = () => {
    if (++pages === 2) throw new Error("gone away");
    return { ok: true, removed: 200, more: true };
  };
  await assert.rejects(() => markAllRead(), /gone away/);
  assert.equal(sent.length, 2);
});

await check("an unread report says when its board removes it", () => {
  const now = 1_000_000_000_000;
  const day = 24 * 3600_000;
  assert.equal(removedIn(now + 3 * day, now), "removed in 3 days");
  assert.equal(removedIn(now + 2 * day + 1, now), "removed in 3 days");
  assert.equal(removedIn(now + 3600_000, now), "removed in 1 day");
  assert.equal(removedIn(now - 1, now), "removed soon");
});

console.log(failed ? `\n${failed} failed` : "\nall passed");
process.exit(failed ? 1 : 0);
