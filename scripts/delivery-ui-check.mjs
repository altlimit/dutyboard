#!/usr/bin/env node
// What the console says about parent–child delivery, checked without a browser: a parent's progress and
// phase, a child's contribution, the card badges drawn from a row alone, and the reasons given in place
// of actions the function refuses. The counts are made by the function's own helper, so the two cannot
// drift on what "integrated" means. scripts/delivery-browser.mjs drives the same pages on the emulator.
import assert from "node:assert/strict";
import {
  BLOCKER_COPY, CHILD_COPY, CHILD_LIMIT, CHILD_PAGE, boundMachine, contributionLabel, deliveryBadges, deliveryGuards, deliveryProgress,
  deliveryRole, groupPhase, resultLines,
} from "../app/src/lib/delivery.js";
import { STATUS_COLUMNS, dutyStatusLabel } from "../app/src/lib/duties.js";
import { DELIVERY_CHILD_LIMIT, DELIVERY_GUIDANCE, changeDeliveryCounts, emptyDeliveryCounts } from "../functions/src/delivery.js";

assert.equal(CHILD_LIMIT, DELIVERY_CHILD_LIMIT, "the console pages as deep as a group can be");
assert.equal(CHILD_PAGE, 20, "the function's default page");
assert.match(DELIVERY_GUIDANCE, /never deploy/);
assert.equal(CHILD_COPY, "Delivered with parent; never deploys separately.");
assert.match(BLOCKER_COPY, /^Not a delivery child/);
assert.match(STATUS_COLUMNS.find((c) => c.key === "blocked").hint, /delivery children/);

// --- counts and progress -------------------------------------------------------------------------
const child = (key, status, state = "pending", extra = {}) => ({ key, status, delivery_parent_id: "root", delivery_contribution: { state }, ...extra });
let counts = emptyDeliveryCounts();
const rows = [
  child("a", "done", "integrated"),
  child("b", "done", "no_changes"),
  child("c", "failed"),
  child("d", "queued"),
  child("e", "failed", "excluded", { delivery_contribution: { state: "excluded", reason: "Not needed" } }),
];
for (const row of rows) counts = changeDeliveryCounts(counts, null, row);
const progress = deliveryProgress(counts);
assert.equal(progress.text, "2 of 4 integrated", "integrated counts accepted no-change work; an excluded child leaves the total");
assert.deepEqual(progress.notes, ["1 with no changes", "1 excluded", "1 failed", "1 not finished"]);
assert.equal(deliveryProgress(emptyDeliveryCounts()).text, "No children yet");
assert.equal(deliveryProgress(null).of, 0);

// --- phases, separate from status ----------------------------------------------------------------
const parent = (group, extra = {}) => ({ key: "root", status: "active", delivery_group: { phase: "open", machine_id: "m1", counts, ...group }, ...extra });
assert.equal(groupPhase({ key: "x" }), null);
assert.equal(groupPhase(parent({}, { status: "blocked", waiting_on: "children" })).label, "Waiting for children");
assert.equal(dutyStatusLabel({ status: "blocked", waiting_on: "children" }), "Waiting for children");
assert.equal(dutyStatusLabel({ status: "blocked", waiting_on: "deploy" }), "Deploying");
assert.equal(dutyStatusLabel({ status: "blocked", blocked_by: "x" }), "Blocked");
assert.equal(groupPhase(parent({})).key, "open");
assert.equal(groupPhase(parent({ counts: { ...counts, terminal: counts.total } }, { status: "queued" })).label, "Reviewing combined work");
assert.equal(groupPhase(parent({ phase: "sealed" })).label, "Delivering combined work");
assert.equal(groupPhase(parent({ phase: "delivered" }, { status: "done" })).label, "Combined work delivered");
assert.equal(groupPhase(parent({ phase: "cancelled" }, { status: "failed" })).label, "Closed without delivery");
assert.equal(groupPhase(parent({ phase: "delivered" }, { delivery_reopened: true, status: "queued" })).key, "history");
assert.equal(deliveryRole(parent({})), "parent");
assert.equal(deliveryRole(child("a", "queued")), "child");
assert.equal(deliveryRole({ key: "legacy", parent_id: "root", blocked_by: null }), null, "a legacy parent link is not a group");

// --- results: only push and squash are landings --------------------------------------------------
assert.deepEqual(resultLines({ repos: [
  { name: "_main", head: "a".repeat(40), mode: "push" },
  { name: "docs", head: "b".repeat(40), mode: "pr", number: 7 },
  { name: "site", head: "c".repeat(40), mode: "branch" },
  { name: "web", head: "d".repeat(40), mode: "no_changes" },
] }).map((r) => `${r.name}: ${r.text} ${r.head}`), [
  `Main repository: pushed to the delivery branch ${"a".repeat(12)}`,
  `docs: opened PR #7, awaiting merge ${"b".repeat(12)}`,
  `site: kept on a branch for manual delivery ${"c".repeat(12)}`,
  `web: no changes to deliver ${"d".repeat(12)}`,
]);
assert.deepEqual(resultLines(null), []);

// --- the bound machine -----------------------------------------------------------------------------
assert.equal(boundMachine(null, []), null);
assert.equal(boundMachine("m1", null).state, "unknown", "runners not read yet is not an unlinked machine");
assert.equal(boundMachine("m1", []).state, "unlinked");
const offline = boundMachine("m1", [{ machine_id: "m1", machine_name: "Laptop", online: false }]);
assert.equal(offline.state, "offline");
assert.match(offline.text, /Bound to Laptop, which is offline\. Only Laptop can run/);
assert.equal(boundMachine("m1", [{ machine_id: "m1", machine_name: "Laptop", online: true }]).state, "online");

// --- cards, from the row alone ---------------------------------------------------------------------
assert.deepEqual(deliveryBadges({ key: "plain", status: "queued" }), []);
assert.deepEqual(deliveryBadges(child("a", "done", "integrated")).map((b) => [b.text, b.tone, b.title]), [["Child · integrated", "done", CHILD_COPY]]);
assert.deepEqual(deliveryBadges(child("d", "queued")).map((b) => b.text), ["Child · pending"]);
assert.deepEqual(deliveryBadges(parent({}, { status: "blocked", waiting_on: "children" })).map((b) => b.text), ["Waiting for children", "Parent · 2 of 4 integrated"]);
assert.deepEqual(deliveryBadges(parent({})).map((b) => b.text), ["Parent · 2 of 4 integrated"]);
assert.deepEqual(deliveryBadges(parent({ phase: "delivered" }, { status: "done" })).map((b) => b.tone), ["done", ""]);
assert.equal(contributionLabel(undefined), "Not integrated yet");
assert.equal(contributionLabel("no_changes"), "Integrated, no changes");

// --- what a person may do, and why not -------------------------------------------------------------
const open = parent({}, { status: "blocked", waiting_on: "children", delivery_retained: true });
const failed = child("c", "failed", "pending", { delivery_retained: true });
let g = deliveryGuards(failed, { owner: true, parent: open });
assert.equal(g.canExclude, true);
assert.equal(g.exclude, null);
assert.equal(g.reopen, null, "an owner may send back a child of an open group");
assert.match(g.remove, /once the parent is finished or cancelled/);
assert.match(g.status, /follows the delivery/);
g = deliveryGuards(failed, { owner: false, parent: open });
assert.equal(g.canExclude, false);
assert.match(g.exclude, /Only the board's owner/);
assert.match(g.reopen, /Only the board's owner/);
g = deliveryGuards(child("c", "failed", "pending", { delivery_contribution: { state: "pending", previous: { state: "integrated" } } }), { owner: true, parent: open });
assert.equal(g.canExclude, false);
assert.match(g.exclude, /contributed before/);
for (const phase of ["sealed", "delivered", "cancelled"]) {
  g = deliveryGuards(failed, { owner: true, parent: parent({ phase }) });
  assert.equal(g.canExclude, false, phase);
  assert.match(g.reopen, phase === "cancelled" ? /fresh duty/ : /frozen\. File a follow-up duty/, phase);
}
g = deliveryGuards(child("d", "queued"), { owner: true, parent: parent({ pending: { duty_id: "d" } }) });
assert.match(g.edit, /being integrated/);
assert.match(g.cancel, /being integrated/);
g = deliveryGuards(child("d", "queued"), { owner: true, parent: null });
assert.match(g.edit, /parent is unavailable/);
g = deliveryGuards(child("e", "failed", "excluded"), { owner: true, parent: open });
assert.match(g.reopen, /excluded child cannot be sent back/);
assert.equal(g.canExclude, false);
assert.equal(g.exclude, null, "nothing to say about excluding what is excluded");
g = deliveryGuards(child("a", "done", "integrated"), { owner: true, parent: open });
assert.equal(g.canExclude, false);
assert.equal(g.exclude, null);
// A parent: cancelled only with nothing pending, reopened only once it delivered.
assert.equal(deliveryGuards(open, { owner: true }).cancel, null);
assert.match(deliveryGuards(parent({ phase: "sealed" }), { owner: true }).cancel, /settle/);
assert.match(deliveryGuards(parent({ pending: { duty_id: "d" } }), { owner: true }).cancel, /settle/);
assert.match(deliveryGuards(parent({ phase: "cancelled" }, { status: "failed" }), { owner: true }).reopen, /never delivered/);
assert.equal(deliveryGuards(parent({ phase: "delivered" }, { status: "done" }), { owner: true }).reopen, null);
assert.match(deliveryGuards(open, { owner: true }).remove, /Finish or cancel this parent/);
// A reopened parent is ordinary work again, and a duty outside any group is untouched.
const history = deliveryGuards(parent({ phase: "delivered" }, { delivery_reopened: true, status: "queued" }), { owner: true });
assert.equal(history.member, false);
assert.equal(history.status, null);
assert.deepEqual(deliveryGuards({ key: "plain", status: "done", parent_id: "x" }, { owner: false }), {
  member: false, reopen: null, remove: null, status: null, edit: null, cancel: null, exclude: null, canExclude: false,
});

console.log("delivery-ui-check: ok");
