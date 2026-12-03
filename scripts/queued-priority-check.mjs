import assert from "node:assert/strict";
import { queuedPriorityTarget } from "../app/src/lib/duties.js";

const queued = { status: "queued", priority: "backlog" };
assert.equal(queuedPriorityTarget(queued), "next");
assert.equal(queuedPriorityTarget({ ...queued, priority: "next", eligible_at: null }), "backlog");

for (const status of ["active", "needs_decision", "blocked", "done", "failed", "note"]) {
  assert.equal(queuedPriorityTarget({ ...queued, status }), null, status);
}
for (const priority of ["immediate_blocker", "delayed", undefined]) {
  assert.equal(queuedPriorityTarget({ ...queued, priority }), null, String(priority));
}
for (const priority of ["next", "backlog"]) {
  assert.equal(queuedPriorityTarget({ ...queued, priority, eligible_at: 0 }), null, priority);
  assert.equal(queuedPriorityTarget({ ...queued, priority, eligible_at: 1_900_000_000_000 }), null, priority);
}
console.log("Queued priority targets and exclusions passed.");
