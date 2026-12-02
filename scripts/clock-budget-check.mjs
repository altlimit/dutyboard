#!/usr/bin/env node
// The function's clock, one run at a time through its real entry point, against the platform's limit on
// the calls a run makes to its services. A busy minute — every kind of work the clock does, each at its
// most — must fit in one run's calls, and what does not fit must wait for the next run, not be cut off.
import assert from "node:assert/strict";
import app from "../functions/src/index.js";
import { createSchedule } from "../functions/src/schedules.js";
import { RUN_CALLS } from "../functions/src/budget.js";
import { testStore } from "./test-store.mjs";

const t = testStore();
const now = Date.now();
const owner = { kind: "human", uid: "owner", name: "Owner" };
const OLD = now - 100 * 24 * 3600e3;

// Two boards whose automatic note review is due, with 50 new notes each.
for (const board of ["review-0", "review-1"]) {
  await t.store.putOne("projects", board, { owner_uid: "owner", name: board, profile: { notes: { auto_suggest_hours: 24 } }, notes_auto_due_at: 1 });
  for (let n = 0; n < 50; n++) await t.store.putOne("duties", `${board}-note-${n}`, { project_id: board, owner_uid: "owner", kind: "note", status: "note", title: `Note ${n}`, brief: "Review me", created_at: 100 + n });
}
// A board deleting notes when their work is done, with ten waiting for the clock.
await t.store.putOne("projects", "cleanup", { owner_uid: "owner", name: "Cleanup", profile: { notes: { delete_when_done: true } } });
for (let n = 0; n < 10; n++) {
  await t.store.putOne("duties", `cleanup-note-${n}`, { project_id: "cleanup", owner_uid: "owner", kind: "note", status: "note", title: `Note ${n}`, brief: "Done", created_at: 100 + n });
  await t.store.putOne("duties", `cleanup-work-${n}`, { project_id: "cleanup", owner_uid: "owner", kind: "work", status: "done", title: "Done", brief: "Done", source_note_id: `cleanup-note-${n}`, source_note_ids: [`cleanup-note-${n}`], created_at: 200 + n });
  await t.store.putOne("note_cleanups", `cleanup-note-${n}`, { project_id: "cleanup", duty_id: `cleanup-work-${n}`, due_at: 1 });
}
// Twenty finished duties whose time on the board is up, and history past what the boards page keeps.
for (let n = 0; n < 20; n++) await t.store.putOne("duties", `expired-${n}`, { project_id: "cleanup", owner_uid: "owner", kind: "work", status: "done", title: "Expired", brief: "Done", expires_at: now - 1, created_at: 1 });
for (let n = 0; n < 5; n++) {
  await t.store.putOne("finishes", `old-finish-${n}`, { project_id: "cleanup", owner_uid: "owner", finished_at: OLD, hour: 1 });
  await t.store.putOne("role_events", `old-role-${n}`, { project_id: "cleanup", owner_uid: "owner", at: OLD });
}
// And 25 recurring duties due, the most one run fires, across three boards.
for (let n = 0; n < 25; n++) {
  const ctx = { caller: owner, store: t.store, cfg: {}, env: {}, publish: async () => {} };
  const made = await createSchedule(ctx, { project_id: ["cleanup", "review-0", "review-1"][Math.floor(n / 10)], title: `Hourly ${n}`, brief: "Scheduled work", cron: "0 * * * *" });
  const row = t.table("schedules").get(made.schedule.schedule_id);
  await t.store.putOne("schedules", row.key, { ...row, next_due_at: now - 100 });
}

// The platform's services as a run sees them: every call counted, and past the limit refused, as the
// platform stops a run at its next call.
let calls = 0;
const byService = {};
const service = (name, methods) =>
  Object.fromEntries(
    Object.entries(methods).map(([method, fn]) => [
      method,
      async (...args) => {
        calls++;
        byService[name] = (byService[name] || 0) + 1;
        if (calls > RUN_CALLS) throw new Error(`call ${calls} is past the run's ${RUN_CALLS}`);
        return fn(...args);
      },
    ]),
  );
const doc = ({ key, ...data }) => ({ key, data });
const env = {
  DUTYBOARD_TASKS: "hooks",
  datastore: service("datastore", {
    get: async (_, c, keys) => ({ documents: [...(await t.store.getMany(c, keys)).values()].map(doc) }),
    put: async (_, c, docs) => ({ keys: await Promise.all(docs.map((d) => t.store.putOne(c, d.key, d.data))) }),
    query: async (_, c, req) => {
      const r = await t.store.query(c, req);
      return { documents: r.rows.map(doc), cursor: r.cursor };
    },
    transaction: async (_, ops) => t.store.transaction(ops),
    delete: async (_, c, keys) => ({ deleted: await t.store.delete(c, keys) }),
    createIndex: async (_, c, fields) => t.store.ensureUniqueIndex(c, fields),
  }),
  channel: service("channel", { publish: async () => ({}), token: async () => ({ token: "x" }), presence: async () => ({}) }),
  search: service("search", { index: async () => ({}), delete: async () => ({}), search: async () => ({ hits: [] }) }),
  blob: service("blob", { delete: async () => ({}) }),
  tasks: service("tasks", { add: async () => [{}] }),
};

const left = () => ({
  reviews: ["review-0", "review-1"].filter((b) => t.table("projects").get(b).notes_auto_due_at <= now).length,
  expired: [...t.table("duties").keys()].filter((k) => k.startsWith("expired-")).length,
  notes: [...t.table("duties").values()].filter((d) => d.project_id === "cleanup" && d.kind === "note").length,
});
const runs = [];
for (let run = 0; run < 6 && (run === 0 || Object.values(left()).some(Boolean)); run++) {
  calls = 0;
  for (const k of Object.keys(byService)) delete byService[k];
  const res = await (await app.fetch(new Request("https://local/", { headers: { "x-ae-trigger": "cron" } }), env)).json();
  runs.push({ calls, ...byService, ...left() });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.ok(calls <= RUN_CALLS, `run ${run + 1} made ${calls} calls: ${JSON.stringify(byService)}`);
  assert.equal(res.calls, calls, "the run's own count sees every call to every service");
  // Nothing a run could not afford is lost: each note still there still waits for the clock.
  assert.equal(left().notes, t.table("note_cleanups").size, `run ${run + 1}: every note left still waits`);
  if (run === 0) {
    assert.equal(res.filed, 25, "the recurring duties come first, all of them");
    assert.ok(!t.table("finishes").size && !t.table("role_events").size, "and the history sweeps are reached");
  }
}
assert.deepEqual(left(), { reviews: 0, expired: 0, notes: 0 }, `everything done within ${runs.length} runs: ${JSON.stringify(runs)}`);
assert.equal(t.table("note_cleanups").size, 0);
console.log(`Clock budget passed: a busy minute in ${runs.length} runs, each within ${RUN_CALLS} calls: ${runs.map((r) => r.calls).join(", ")}.`);
