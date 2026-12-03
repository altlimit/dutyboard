#!/usr/bin/env node
// A note's record of its current suggestions (`suggestion_ids`, functions/src/duties.js), written only
// through the note's guard (functions/src/note-write.js): kept by every link, Clear link and removal,
// never lost to a write made at the same moment, never putting back a deleted note; read instead of two
// queries a note; and worked out once for notes from before it, within the function's `subRequests: 500`.
import assert from "node:assert/strict";
import {
  createNote, processNote, clearNoteSuggestions, suggestDuty, claimDuty, completeDuty, cancelDuty,
  getDuty, listNotes, moveNote, deleteDuty, updateDuty, runDueNoteReviews, sweepExpiredDuties,
} from "../functions/src/duties.js";
import { attachToDuty, deleteAttachment, listAttachments } from "../functions/src/attachments.js";
import { NOTE_LOCKS, changeNote } from "../functions/src/note-write.js";
import { RUN_CALLS, RUN_RESERVE } from "../functions/src/budget.js";
import { testStore, countCalls } from "./test-store.mjs";

const owner = () => ({ kind: "human", uid: "owner", name: "Owner" });
// A request of its own: a caller remembers its memberships for as long as it lives (identity.js).
const member = () => ({ kind: "human", uid: "member", name: "Member" });
const SUB_REQUESTS = 500;
/** A run of the function is stopped after this long (`deadlineSeconds`, scripts/build-deploy.mjs). */
const DEADLINE_MS = 30_000;

async function board(id) {
  const t = testStore();
  const worker = () => ({ kind: "agent", projectId: id, defaultAgentId: "reviewer" });
  // Files as storage keeps them: an object is there until it is deleted.
  const blobs = new Set();
  const stored = () => { const id = `blob-${blobs.size}-${Math.random()}`; blobs.add(id); return id; };
  const blob = {
    put: async () => ({ id: stored() }),
    uploadUrl: async () => ({ id: stored(), upload_url: "https://upload" }),
    get: async (_, id) => (blobs.has(id) ? { download_url: `https://download/${id}` } : null),
    delete: async (_, ids) => { for (const id of ids) blobs.delete(id); },
  };
  const c = (caller) => ({ caller, defaultAgentId: caller.defaultAgentId, store: t.store, cfg: { blobInstance: "files" }, env: { blob }, publish: async () => {} });
  await t.store.putOne("projects", id, { owner_uid: "owner", name: id });
  await t.store.putOne("memberships", `${id}:member`, { uid: "member", project_id: id });
  const b = {
    t, c, worker, blobs,
    note: async (title) => (await createNote(c(owner()), { project_id: id, title, brief: title })).duty_id,
    row: (key) => t.table("duties").get(key),
    record: (key) => t.table("duties").get(key)?.suggestion_ids,
    flags: async () => Object.fromEntries((await listNotes(c(owner()), { project_id: id })).notes.map((n) => [n.id, n.has_suggestions])),
    // A person's review, claimed; suggest from it with `b.suggest`, then `b.finish` it.
    review: async () => {
      const review = await processNote(c(owner()), { project_id: id });
      await claimDuty(c(worker()), { duty_id: review.duty_id });
      return review.duty_id;
    },
    suggest: async (title, sources) => (await suggestDuty(c(worker()), { title, brief: title, source_note_ids: sources })).duty_id,
    finish: (review) => completeDuty(c(worker()), { duty_id: review, outcome_summary: "Suggested." }),
    // Every suggestion on the board that names `note`, as the duties themselves say.
    linkedTo: (note) => [...t.table("duties").values()].filter((d) => d.kind === "work" && (d.source_note_ids || []).includes(note)).map((d) => d.key).sort(),
    // A note from before the record: as an older server wrote it.
    legacyNote: (key, created_at, extra = {}) => t.store.putOne("duties", key, { project_id: id, owner_uid: "owner", kind: "note", status: "note", title: key, brief: key, created_at, ...extra }),
    legacySuggestion: async (key, sources, created_at, extra = {}) => {
      await t.store.putOne("duties", key, { project_id: id, owner_uid: "owner", kind: "work", status: "done", title: key, brief: key, source_note_id: sources[0], source_note_ids: sources, created_at, ...extra });
      for (const note of sources.slice(1)) await t.store.putOne("note_sources", `${note}:${key}`, { project_id: id, owner_uid: "owner", note_id: note, duty_id: key, created_at });
    },
  };
  return b;
}

/**
 * Hold the first `n` transactions that `match` until all `n` have arrived, then let them go together:
 * each has read what it writes before any of them commits. Answers a function that removes the hold.
 */
function together(store, n, match) {
  const commit = store.transaction;
  let arrived = 0;
  let release;
  const all = new Promise((done) => (release = done));
  store.transaction = async (ops) => {
    if (arrived < n && match(ops)) {
      if (++arrived === n) release();
      await all;
    }
    return commit(ops);
  };
  return () => { store.transaction = commit; };
}

/** Run `fn` with the store refusing every call past the function's limit, as a deployment does. */
async function withinLimit(store, fn) {
  const counter = countCalls(store);
  const counted = { ...store };
  for (const [name, call] of Object.entries(counted)) {
    store[name] = async (...args) => {
      if (counter.calls > SUB_REQUESTS) throw new Error("subRequests limit exceeded");
      return call(...args);
    };
  }
  try {
    return { result: await fn(), calls: counter.calls };
  } catch (error) {
    return { error, calls: counter.calls };
  } finally {
    Object.assign(store, counted);
    counter.stop();
  }
}

const isSuggestion = (ops) => ops.some((op) => op.op === "put" && op.collection === "duties" && op.data.approval_required);
const writesNote = (note) => (ops) => ops.some((op) => op.collection === "duties" && op.key === note);

// --- kept by every link, clear and removal ---------------------------------------------------------
{
  const b = await board("keep");
  const [one, two, idle] = [await b.note("One"), await b.note("Two"), await b.note("Idle")];
  assert.deepEqual(b.record(one), [], "a new note starts with an empty record");
  const review = await b.review();
  const first = await b.suggest("First", [one]);
  const second = await b.suggest("Second", [one, two]);
  assert.deepEqual(b.record(one), [first, second], "two suggestions from one note are both recorded");
  assert.deepEqual(b.record(two), [second], "a second source records it too");
  assert.equal((await suggestDuty(b.c(b.worker()), { title: "Second", brief: "Second", source_note_ids: [one, two] })).duty_id, second);
  assert.deepEqual(b.record(one), [first, second], "filing the same suggestion again records nothing twice");
  await b.finish(review);
  assert.deepEqual(await b.flags(), { [one]: true, [two]: true, [idle]: false });
  assert.equal((await getDuty(b.c(owner()), { duty_id: one })).duty.has_suggestions, true);
  // Rejected is still a suggestion from the note: only Clear link or removing it changes that.
  await cancelDuty(b.c(owner()), { duty_id: first, reason: "Reject suggestion" });
  assert.deepEqual(b.record(one), [first, second]);
  await deleteDuty(b.c(owner()), { duty_id: first });
  assert.deepEqual(b.record(one), [second], "one of two removed: the other still links the note");
  assert.deepEqual(await b.flags(), { [one]: true, [two]: true, [idle]: false });
  await deleteDuty(b.c(owner()), { duty_id: second });
  assert.deepEqual([b.record(one), b.record(two)], [[], []], "removing a suggestion unlinks every note it came from");
  assert.deepEqual(await b.flags(), { [one]: false, [two]: false, [idle]: false });

  const again = await b.review();
  const third = await b.suggest("Third", [one]);
  await b.finish(again);
  await clearNoteSuggestions(b.c(member()), { note_id: one });
  assert.deepEqual(b.record(one), [], "Clear link empties the record");
  assert.equal((await getDuty(b.c(owner()), { duty_id: one })).duty.has_suggestions, false);
  assert.equal((await getDuty(b.c(owner()), { duty_id: one })).suggestions[0].id, third, "and keeps the history");
  await deleteDuty(b.c(owner()), { duty_id: third });
  assert.deepEqual(b.record(one), [], "removing a suggestion from before the clear changes nothing");

  // Every other write to a note keeps its record, and goes through its guard.
  const fourthReview = await b.review();
  const fourth = await b.suggest("Fourth", [one]);
  await b.finish(fourthReview);
  const rev = b.row(one).rev;
  await moveNote(b.c(owner()), { note_id: one, x: 40, y: 50 });
  await updateDuty(b.c(owner()), { duty_id: one, title: "One, edited" });
  await attachToDuty(b.c(owner()), { duty_id: one, name: "sketch.png", size: 10, content_type: "image/png" });
  assert.deepEqual(b.record(one), [fourth]);
  assert.deepEqual([b.row(one).note_position, b.row(one).title, b.row(one).attachment_count], [{ x: 40, y: 50 }, "One, edited", 1]);
  assert.equal(b.row(one).rev, rev + 3, "moving, editing and attaching each move the revision on");
  assert.ok(b.t.table(NOTE_LOCKS).size > 0);
  console.log("Record kept: suggestions added once to every source, rejection keeps it, one of two removed keeps the other, Clear link empties it, and moving, editing and attaching keep it.");
}

// --- writes at the same moment ---------------------------------------------------------------------
// Ten suggestions from one note at once: every one recorded, and each removal, one at a time, unlinks it.
{
  const b = await board("ten-at-once");
  const n = await b.note("Popular");
  const review = await b.review();
  const free = together(b.t.store, 10, isSuggestion);
  const filed = await Promise.all(Array.from({ length: 10 }, (_, i) => b.suggest(`Idea ${i}`, [n])));
  free();
  await b.finish(review);
  assert.deepEqual([...b.record(n)].sort(), [...filed].sort(), "ten filed at once, ten recorded");
  assert.deepEqual([...b.record(n)].sort(), b.linkedTo(n));
  for (const id of filed) {
    await deleteDuty(b.c(owner()), { duty_id: id });
    assert.deepEqual([...b.record(n)].sort(), b.linkedTo(n), "the record is what is there after each removal");
    assert.equal((await getDuty(b.c(owner()), { duty_id: n })).duty.has_suggestions, b.linkedTo(n).length > 0);
  }
  console.log("Ten at once: ten suggestions filed together are all recorded, and removed one by one the record follows.");
}
// Ten removed at once.
{
  const b = await board("removed-at-once");
  const [n, other] = [await b.note("Busy"), await b.note("Other")];
  const review = await b.review();
  const filed = [];
  for (let i = 0; i < 10; i++) filed.push(await b.suggest(`Idea ${i}`, [n, other]));
  await b.finish(review);
  const free = together(b.t.store, 10, (ops) => ops.some((op) => op.op === "delete" && filed.includes(op.key)));
  await Promise.all(filed.map((duty_id) => deleteDuty(b.c(owner()), { duty_id })));
  free();
  assert.deepEqual(b.linkedTo(n), []);
  assert.deepEqual([b.record(n), b.record(other)], [[], []], "ten removed at once, none left recorded");
  assert.deepEqual(await b.flags(), { [n]: false, [other]: false });
  console.log("Ten removed at once: none is left on either note's record.");
}
// The same suggestion removed twice at once, by a person and by the expiry sweep.
{
  const b = await board("twice");
  const n = await b.note("Twice");
  const review = await b.review();
  const [a, sibling] = [await b.suggest("A", [n]), await b.suggest("B", [n])];
  await b.finish(review);
  await b.t.store.putOne("duties", a, { ...b.row(a), status: "done", expires_at: 1 });
  const free = together(b.t.store, 2, (ops) => ops.some((op) => op.op === "delete" && op.key === a));
  const results = await Promise.allSettled([deleteDuty(b.c(owner()), { duty_id: a }), sweepExpiredDuties(b.c(owner()), 10)]);
  free();
  assert.ok(results.every((r) => r.status === "fulfilled"), JSON.stringify(results));
  assert.deepEqual(b.record(n), [sibling], "a doubled removal takes out only the suggestion removed");
  console.log("Doubled removal: a suggestion removed twice at once leaves its sibling recorded.");
}
// A note deleted after a suggestion has read it for the last time, before that suggestion commits.
{
  const b = await board("deleted-after-read");
  const n = await b.note("Going");
  await b.review();
  const commit = b.t.store.transaction;
  b.t.store.transaction = async (ops) => {
    if (isSuggestion(ops)) {
      b.t.store.transaction = commit;
      await deleteDuty(b.c(owner()), { duty_id: n });
      assert.ok(!b.t.table("duties").has(n));
    }
    return commit(ops);
  };
  await assert.rejects(() => b.suggest("Late", [n]), (err) => err.status === 409 && /no longer exists/.test(err.message));
  assert.ok(!b.t.table("duties").has(n), "the deleted note is not put back");
  assert.deepEqual(b.linkedTo(n), [], "and the suggestion from it is not filed");
  console.log("Deleted after the last read: the note stays deleted, and the suggestion is refused.");
}
// A person moves, edits or attaches to a note while a suggestion is filed from it, and the other way round.
for (const [what, change, check] of [
  ["moved", (b, n) => moveNote(b.c(owner()), { note_id: n, x: 7, y: 9 }), (row) => assert.deepEqual(row.note_position, { x: 7, y: 9 })],
  ["edited", (b, n) => updateDuty(b.c(owner()), { duty_id: n, brief: "Edited at the same moment" }), (row) => assert.equal(row.brief, "Edited at the same moment")],
  ["given a file", (b, n) => attachToDuty(b.c(owner()), { duty_id: n, name: "f.txt", size: 3, content_type: "text/plain" }), (row) => assert.equal(row.attachment_count, 1)],
]) {
  const b = await board(`edit-${what}`);
  const n = await b.note("Edited");
  await b.review();
  const free = together(b.t.store, 2, writesNote(n));
  const [, filed] = await Promise.all([change(b, n), b.suggest("At the same moment", [n])]);
  free();
  check(b.row(n));
  assert.deepEqual(b.record(n), [filed], `a note ${what} at the same moment keeps the suggestion's link, and the link keeps the change`);
}
console.log("Edits at the same moment: a move, an edit or a file and a suggestion from the note each keep the other.");
// Clear link at the same moment as a suggestion is removed.
{
  const b = await board("clear-and-remove");
  const n = await b.note("Cleared");
  const review = await b.review();
  const [a, other] = [await b.suggest("A", [n]), await b.suggest("B", [n])];
  await b.finish(review);
  const free = together(b.t.store, 2, writesNote(n));
  await Promise.all([clearNoteSuggestions(b.c(owner()), { note_id: n }), deleteDuty(b.c(owner()), { duty_id: a })]);
  free();
  assert.deepEqual(b.record(n), [], "cleared, whichever went first");
  assert.ok(b.row(n).suggestions_cleared_at, "and the clear is kept");
  assert.ok(b.t.table("duties").has(other) && !b.t.table("duties").has(a));
  console.log("Clear link and a removal at the same moment: the clear and the removal are both kept.");
}
// A suggestion on its way when its review is stopped and the note's link cleared: the clear moves the
// note on, so the suggestion's write is refused and built again, and then refused for good: its review is
// no longer held, and the note is in a round the suggestion was not made in. The clear stands.
{
  const b = await board("late");
  const n = await b.note("Stopped");
  const review = await b.review();
  const commit = b.t.store.transaction;
  b.t.store.transaction = async (ops) => {
    if (isSuggestion(ops)) {
      b.t.store.transaction = commit;
      await cancelDuty(b.c(owner()), { duty_id: review, reason: "Stop the review" });
      await clearNoteSuggestions(b.c(owner()), { note_id: n });
    }
    return commit(ops);
  };
  await assert.rejects(() => b.suggest("Too late", [n]), (err) => err.status === 409);
  b.t.store.transaction = commit;
  assert.deepEqual(b.linkedTo(n), [], "nothing is filed");
  assert.deepEqual(b.record(n), []);
  assert.equal((await b.flags())[n], false, "and the cleared link stays cleared");
}
// The round alone refuses it: the review still held, the note moved to a new round on the way.
{
  const b = await board("late-round");
  const n = await b.note("New round");
  await b.review();
  const commit = b.t.store.transaction;
  b.t.store.transaction = async (ops) => {
    if (isSuggestion(ops)) {
      b.t.store.transaction = commit;
      await changeNote(b.c(owner()), n, () => ({ suggestion_round: "another", suggestion_ids: [] }));
    }
    return commit(ops);
  };
  await assert.rejects(() => b.suggest("Old round", [n]), (err) => err.status === 409 && /cleared/.test(err.message));
  assert.deepEqual([b.linkedTo(n), b.record(n)], [[], []]);
}
console.log("Late suggestion: one still on its way when its review is stopped and its note's link cleared is refused, and the clear stands; a new round alone refuses it too.");
// The same file removed twice at once: counted out once.
{
  const b = await board("file-twice");
  const n = await b.note("Two files");
  const first = await attachToDuty(b.c(owner()), { duty_id: n, name: "a.txt", size: 3, content_type: "text/plain" });
  await attachToDuty(b.c(owner()), { duty_id: n, name: "b.txt", size: 3, content_type: "text/plain" });
  const free = together(b.t.store, 2, writesNote(n));
  const results = await Promise.allSettled([1, 2].map(() => deleteAttachment(b.c(owner()), { attachment_id: first.attachment_id })));
  free();
  assert.ok(results.every((r) => r.status === "fulfilled"), "removing a file twice is the same as removing it once");
  assert.equal(b.t.table("attachments").size, 1);
  assert.equal(b.row(n).attachment_count, 1, "and the other file is still counted");
}
// Reconciling a note's file count while a file arrives: the new file is counted too.
{
  const b = await board("file-recount");
  const n = await b.note("Files");
  const lost = await attachToDuty(b.c(owner()), { duty_id: n, name: "never-uploaded.txt", size: 3, content_type: "text/plain" });
  await attachToDuty(b.c(owner()), { duty_id: n, name: "kept.txt", size: 3, content_type: "text/plain" });
  const lostRow = b.t.table("attachments").get(lost.attachment_id);
  b.blobs.delete(lostRow.blob_id);
  await b.t.store.putOne("attachments", lost.attachment_id, { ...lostRow, created_at: 0 });
  const commit = b.t.store.transaction;
  b.t.store.transaction = async (ops) => {
    if (ops.some((op) => op.op === "delete" && op.key === lost.attachment_id)) {
      b.t.store.transaction = commit;
      await attachToDuty(b.c(owner()), { duty_id: n, name: "arrived.txt", size: 3, content_type: "text/plain" });
    }
    return commit(ops);
  };
  const listed = await listAttachments(b.c(owner()), { duty_id: n });
  b.t.store.transaction = commit;
  assert.deepEqual(listed.attachments.map((a) => a.name), ["kept.txt"]);
  assert.ok(!b.t.table("attachments").has(lost.attachment_id), "the file that never arrived is swept");
  assert.equal(b.row(n).attachment_count, 2, "the file that arrived meanwhile is counted with the one kept");
}
console.log("Files: one removed twice at once is counted out once, and a recount meets a file arriving and counts it.");

// --- notes from before the record ------------------------------------------------------------------
{
  const b = await board("legacy");
  // Hosted altengine rejects a sorted query with two inequality predicates, even on one field.
  // The emulator and the in-memory store both accept it.
  const query = b.t.store.query;
  b.t.store.query = (collection, request) => {
    const ranges = request.where.filter(({ op }) => ["<", "<=", ">", ">=", "!="].includes(op));
    assert.ok(!request.order?.length || ranges.length <= 1, `${collection}: sorted queries allow one range predicate`);
    return query(collection, request);
  };
  await b.legacyNote("old-linked", 1);
  await b.legacyNote("old-secondary", 2);
  await b.legacyNote("old-cleared", 3, { suggestion_round: "r2", suggestions_cleared_at: 50 });
  await b.legacyNote("old-older-clear", 4, { suggestion_round: "pre-upgrade-clear" });
  await b.legacyNote("old-idle", 5);
  // Filed by an older server: no rounds. Its second source is linked through note_sources.
  await b.legacySuggestion("old-suggestion", ["old-linked", "old-secondary"], 10);
  // From before old-cleared's Clear link, and from after it in its round: one current, one not.
  await b.legacySuggestion("before-clear", ["old-linked", "old-cleared"], 20, { source_note_rounds: { "old-linked": "initial", "old-cleared": "initial" } });
  await b.legacySuggestion("after-clear", ["old-idle", "old-cleared"], 60, { source_note_rounds: { "old-idle": "initial", "old-cleared": "r2" } });
  // A note cleared by an older server: rounds changed, no time. A suggestion without rounds still counts.
  await b.legacySuggestion("older-kept", ["old-older-clear"], 70);
  await b.legacySuggestion("older-dropped", ["old-idle", "old-older-clear"], 71, { source_note_rounds: { "old-idle": "initial", "old-older-clear": "initial" } });

  assert.equal((await getDuty(b.c(owner()), { duty_id: "old-linked" })).duty.has_suggestions, true, "read from its links");
  assert.deepEqual(new Set(b.record("old-linked")), new Set(["old-suggestion", "before-clear"]), "and recorded");
  const flags = await b.flags();
  assert.deepEqual(flags, { "old-linked": true, "old-secondary": true, "old-cleared": true, "old-older-clear": true, "old-idle": true });
  assert.deepEqual(b.record("old-secondary"), ["old-suggestion"]);
  assert.deepEqual(b.record("old-cleared"), ["after-clear"], "a suggestion from before the clear is not current");
  assert.deepEqual(b.record("old-older-clear"), ["older-kept"], "nor one from before an older clear's round");
  assert.deepEqual(new Set(b.record("old-idle")), new Set(["after-clear", "older-dropped"]));
  await deleteDuty(b.c(owner()), { duty_id: "old-suggestion" });
  assert.deepEqual(b.record("old-linked"), ["before-clear"], "a recorded note is kept from then on");
  assert.deepEqual(b.record("old-secondary"), []);
  console.log("Notes from before: worked out from both kinds of link, rounds and clears old and new included, and recorded.");
}
// Recording a note at the same moment as a person changes it: the recording is refused, and the note
// is looked at again the next time.
for (const [what, setup, change, after] of [
  ["Clear link", async (b) => b.legacySuggestion("s", ["n"], 10), (b) => clearNoteSuggestions(b.c(owner()), { note_id: "n" }), (b) => {
    assert.deepEqual(b.record("n"), []);
    assert.ok(b.row("n").suggestions_cleared_at);
  }],
  ["a suggestion removed", async (b) => b.legacySuggestion("s", ["n"], 10), (b) => deleteDuty(b.c(owner()), { duty_id: "s" }), (b) => assert.deepEqual(b.record("n"), [])],
  ["a suggestion filed", async (b) => {
    // A review an older server filed, still running across the upgrade, given the note.
    await b.t.store.putOne("duties", "rv", { project_id: b.id, owner_uid: "owner", kind: "note_review", status: "queued", review_scope: "board", title: "Review", brief: "Review", source_note_id: "n", source_note_ids: ["n"], created_at: 2 });
    await b.t.store.putOne("projects", b.id, { ...b.t.table("projects").get(b.id), notes_review_duty_id: "rv" });
    await claimDuty(b.c(b.worker()), { duty_id: "rv" });
  }, async (b) => { b.filed = await b.suggest("Filed meanwhile", ["n"]); }, (b) => assert.deepEqual(b.record("n"), [b.filed])],
  ["a move", async () => {}, (b) => moveNote(b.c(owner()), { note_id: "n", x: 3, y: 4 }), (b) => {
    assert.deepEqual(b.row("n").note_position, { x: 3, y: 4 });
    assert.deepEqual(b.record("n"), []);
  }],
]) {
  const b = await board(`stamp-${what.replace(/\W/g, "-")}`);
  b.id = `stamp-${what.replace(/\W/g, "-")}`;
  await b.legacyNote("n", 1);
  await setup(b);
  const commit = b.t.store.transaction;
  b.t.store.transaction = async (ops) => {
    if (ops.some((op) => op.collection === "duties" && op.key === "n" && Array.isArray(op.data?.suggestion_ids)) && !isSuggestion(ops)) {
      b.t.store.transaction = commit;
      await change(b);
    }
    return commit(ops);
  };
  await listNotes(b.c(owner()), { project_id: b.id });
  b.t.store.transaction = commit;
  await listNotes(b.c(owner()), { project_id: b.id });
  after(b);
  assert.ok(Array.isArray(b.record("n")), `recorded after ${what}`);
}
console.log("Recording at the same moment as Clear link, a removal, a suggestion or a move: the person's change is kept, and the note is recorded as it then is.");

// --- datastore calls ---------------------------------------------------------------------------------
{
  const b = await board("calls");
  const NOTES = 320;
  const ids = [];
  for (let i = 0; i < NOTES; i++) ids.push(await b.note(`Note ${i}`));
  const first = await b.review();
  for (let i = 0; i < 40; i++) await b.suggest(`From ${i}`, [ids[i]]);
  await b.finish(first);
  const page = await withinLimit(b.t.store, () => listNotes(b.c(member()), { project_id: "calls" }));
  assert.ok(!page.error && page.result.notes.length === 100);
  assert.ok(page.calls <= 4, `a page of 100 notes made ${page.calls} datastore calls`);
  const next = await withinLimit(b.t.store, () => listNotes(b.c(member()), { project_id: "calls", cursor: page.result.cursor }));
  assert.equal(next.calls, page.calls, "the same for every page");
  const suggesting = await withinLimit(b.t.store, () => processNote(b.c(owner()), { project_id: "calls" }));
  assert.ok(!suggesting.error, suggesting.error);
  assert.equal(b.row(suggesting.result.duty_id).source_note_ids.length, NOTES - 40);
  assert.ok(suggesting.calls < 30, `Suggest duties on ${NOTES} notes made ${suggesting.calls} datastore calls`);
  console.log(`Calls: a page of 100 notes in ${page.calls}, Suggest duties on ${NOTES} notes in ${suggesting.calls}.`);
}
// QA's first board from before the record: 100 notes, 200 finished suggestions of 50 notes each, so
// 100 links a note. The first look at it records every note, inside the limit.
{
  const b = await board("dense");
  for (let i = 0; i < 100; i++) await b.legacyNote(`n${String(i).padStart(2, "0")}`, i + 1);
  for (let g = 0; g < 2; g++) {
    for (let s = 0; s < 100; s++) await b.legacySuggestion(`s${g}-${s}`, Array.from({ length: 50 }, (_, i) => `n${String(g * 50 + i).padStart(2, "0")}`), 1000 + s);
  }
  const look = await withinLimit(b.t.store, () => listNotes(b.c(owner()), { project_id: "dense" }));
  assert.ok(!look.error, `the first look failed after ${look.calls} calls: ${look.error}`);
  assert.ok(look.result.notes.every((n) => n.has_suggestions));
  const notes = [...b.t.table("duties").values()].filter((d) => d.kind === "note");
  assert.ok(notes.every((n) => n.suggestion_ids?.length === 100), "every note recorded with its hundred suggestions");
  const again = await withinLimit(b.t.store, () => listNotes(b.c(owner()), { project_id: "dense" }));
  assert.ok(again.calls <= 4);
  console.log(`Dense old board: 100 notes of 100 links each recorded on the first look in ${look.calls} calls; the next look in ${again.calls}.`);
}
// QA's second: 320 notes from before the record, nobody has opened the Notes page, and someone presses
// Suggest duties.
{
  const b = await board("untouched");
  for (let i = 0; i < 320; i++) await b.legacyNote(`u${String(i).padStart(3, "0")}`, i + 1);
  const pressed = await withinLimit(b.t.store, () => processNote(b.c(owner()), { project_id: "untouched" }));
  assert.ok(!pressed.error, `Suggest duties failed after ${pressed.calls} calls: ${pressed.error}`);
  assert.equal(b.row(pressed.result.duty_id).source_note_ids.length, 320);
  console.log(`Untouched old board: Suggest duties on 320 notes from before the record in ${pressed.calls} calls.`);
}
/** The place a test store's cursor holds: the last row it answered, `[...values, key]` (test-store.mjs). */
const cursorPlace = (cursor) => JSON.parse(/^test:\d+:(.*)$/s.exec(cursor)[1]);
const placeAfter = (a, b) => {
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] > b[i];
  return false;
};

/** What a board's notes from before the record have got to: how many are recorded, and how far through its
 *  links each one partway has got — through its first-named suggestions, to a cursor, then its other
 *  sources, to a duty. */
function recording(b) {
  const notes = [...b.t.table("duties").values()].filter((d) => d.kind === "note");
  return {
    recorded: notes.filter((d) => Array.isArray(d.suggestion_ids)).length,
    at: Object.fromEntries(notes.filter((d) => d.suggestion_scan).map(({ key, suggestion_scan: scan }) => [key, scan.named ? { named: scan.named.cursor } : { after: scan.after }])),
  };
}
const further = (before, now) => now.recorded > before.recorded || Object.entries(now.at).some(([key, at]) => {
  const was = before.at[key];
  if (!was) return true;
  if ("named" in was) return "after" in at || placeAfter(cursorPlace(at.named), cursorPlace(was.named));
  return "after" in at && at.after > was.after;
});

/** Press Suggest duties until a review is filed, each press inside the limit and the function's time, and
 *  every press that is refused having recorded more, or got further through a note, than the one before.
 *  Answers the presses. */
async function pressUntilFiled(b, id, presses = 12) {
  const attempts = [];
  for (let i = 0; i < presses; i++) {
    const before = recording(b);
    const started = Date.now();
    const pressed = await withinLimit(b.t.store, () => processNote(b.c(owner()), { project_id: id }));
    attempts.push({ calls: pressed.calls, ms: Date.now() - started, recorded: recording(b).recorded, status: pressed.error?.status });
    assert.ok(attempts.at(-1).ms < DEADLINE_MS, `a press outlasted the function: ${JSON.stringify(attempts)}`);
    if (!pressed.error) return { attempts, review: pressed.result };
    assert.equal(pressed.error.status, 503, `${pressed.error.message}: ${JSON.stringify(attempts)}`);
    assert.ok(further(before, recording(b)), `a refused press got no further: ${JSON.stringify(attempts)}`);
  }
  assert.fail(`no review after ${presses} presses: ${JSON.stringify(attempts)}`);
}

/** List a board's notes until every one is recorded, each look inside the limit and getting further. */
async function listUntilRecorded(b, id, looks = 20) {
  const counts = [];
  for (let i = 0; i < looks; i++) {
    const before = recording(b);
    if (!Object.keys(before.at).length && before.recorded === [...b.t.table("duties").values()].filter((d) => d.kind === "note").length) return counts;
    let cursor;
    let calls = 0;
    do {
      const look = await withinLimit(b.t.store, () => listNotes(b.c(owner()), { project_id: id, cursor }));
      assert.ok(!look.error, look.error);
      calls = Math.max(calls, look.calls);
      cursor = look.result.cursor;
    } while (cursor);
    counts.push(calls);
    assert.ok(further(before, recording(b)), `a look got no further: ${JSON.stringify(recording(b))}`);
  }
  assert.fail(`not all recorded after ${looks} looks`);
}

/** A datastore that answers at most `rows` links a page, however many are asked for: a note's other
 *  sources, and with `named` its first-named suggestions too. */
function shortPages(b, rows, { named = false } = {}) {
  const query = b.t.store.query;
  const links = (collection, request) => collection === "note_sources" || (named && collection === "duties" && request.where.some((w) => w.field === "source_note_id"));
  b.t.store.query = (collection, request) => query(collection, links(collection, request) ? { ...request, limit: Math.min(request.limit, rows) } : request);
  return () => { b.t.store.query = query; };
}

/** A datastore taking `ms` a call, on a clock of its own: `Date.now` moves on by `ms` with each call.
 *  Answers a function that puts both back. */
function slowCalls(store, ms) {
  const now = Date.now;
  const calls = { ...store };
  let elapsed = 0;
  Date.now = () => now() + elapsed;
  for (const [name, call] of Object.entries(calls)) {
    store[name] = (...args) => {
      elapsed += ms;
      return call(...args);
    };
  }
  return () => {
    Date.now = now;
    Object.assign(store, calls);
  };
}

/** The keys of the first-named suggestions of `note` that the datastore answers, each time it does. */
function namedReads(b, note) {
  const query = b.t.store.query;
  const keys = [];
  b.t.store.query = async (collection, request) => {
    const page = await query(collection, request);
    if (collection === "duties") keys.push(...page.rows.filter((d) => d.kind === "work" && d.source_note_id === note).map((d) => d.key));
    return page;
  };
  return { keys, stop: () => { b.t.store.query = query; } };
}

// More links than one request may read: each press stays inside the limit, records what it got to, and
// the next goes on from there. Simulated by a datastore that answers five links a page.
{
  const b = await board("progress");
  for (let i = 0; i < 60; i++) await b.legacyNote(`p${String(i).padStart(2, "0")}`, i + 1);
  // The first forty notes have forty-five links each; the last twenty none.
  for (let s = 0; s < 60; s++) await b.legacySuggestion(`ps${s}`, Array.from({ length: 30 }, (_, i) => `p${String((s + i) % 40).padStart(2, "0")}`), 1000 + s);
  const restore = shortPages(b, 5);
  const { attempts, review } = await pressUntilFiled(b, "progress");
  restore();
  assert.deepEqual(b.row(review.duty_id).source_note_ids, Array.from({ length: 20 }, (_, i) => `p${40 + i}`), "the review is given the notes with no link");
  assert.ok(attempts.length > 1, `more than one press: ${JSON.stringify(attempts)}`);
  console.log(`Durable progress: ${attempts.length} presses of Suggest duties, each inside the limit (${attempts.map((a) => a.calls).join(", ")} calls), recording ${attempts.map((a) => a.recorded).join(" → ")} of 60 notes before the review was filed.`);
}
// The same with every note cleared once, so each of a note's other sources has its duty read to judge it:
// links from after the clear in its round are current, one from before the clear or another round is not.
{
  const b = await board("cleared-progress");
  const key = (i) => `c${String(i).padStart(2, "0")}`;
  for (let i = 0; i < 60; i++) await b.legacyNote(key(i), i + 1, { suggestion_round: "r", suggestions_cleared_at: 100 });
  const current = new Map();
  for (let s = 0; s < 60; s++) {
    const sources = Array.from({ length: 30 }, (_, i) => key((s + i) % 40));
    await b.legacySuggestion(`cs${s}`, sources, 1000 + s, { source_note_rounds: Object.fromEntries(sources.map((n) => [n, "r"])) });
    for (const n of sources) current.set(n, [...(current.get(n) || []), `cs${s}`]);
  }
  // Not current: from before the clear, and from after it in the round before.
  for (let s = 0; s < 10; s++) await b.legacySuggestion(`before-${s}`, [key(40 + s), key(0)], 50, { source_note_rounds: { [key(40 + s)]: "r", [key(0)]: "r" } });
  for (let s = 0; s < 5; s++) await b.legacySuggestion(`stale-${s}`, [key(50 + s), key(1)], 2000, { source_note_rounds: { [key(50 + s)]: "initial", [key(1)]: "initial" } });
  const restore = shortPages(b, 5);
  const { attempts, review } = await pressUntilFiled(b, "cleared-progress");
  await listUntilRecorded(b, "cleared-progress");
  restore();
  assert.deepEqual(b.row(review.duty_id).source_note_ids, Array.from({ length: 20 }, (_, i) => key(40 + i)));
  for (let i = 0; i < 60; i++) assert.deepEqual([...b.record(key(i))].sort(), [...(current.get(key(i)) || [])].sort(), `${key(i)} is recorded with its current suggestions`);
  console.log(`Cleared notes: ${attempts.length} presses (${attempts.map((a) => a.calls).join(", ")} calls), recording ${attempts.map((a) => a.recorded).join(" → ")} of 60, each note with exactly its current suggestions.`);
}
// QA's dense board, at the datastore's own page sizes: 100 cleared notes in two groups of fifty, each group
// on 700 suggestions, and five notes on none. Each duty is read once a request, however many notes it links.
{
  const b = await board("dense-cleared");
  const key = (i) => `d${String(i).padStart(3, "0")}`;
  for (let i = 0; i < 105; i++) await b.legacyNote(key(i), i + 1, { suggestion_round: "r", suggestions_cleared_at: 100 });
  for (let g = 0; g < 2; g++) {
    const sources = Array.from({ length: 50 }, (_, i) => key(g * 50 + i));
    const rounds = Object.fromEntries(sources.map((n) => [n, "r"]));
    for (let s = 0; s < 700; s++) await b.legacySuggestion(`g${g}-${s}`, sources, 1000 + s, { source_note_rounds: rounds });
  }
  const getMany = b.t.store.getMany;
  let read = [];
  b.t.store.getMany = (collection, keys) => { if (collection === "duties") read.push(...keys.filter((k) => k.startsWith("g"))); return getMany(collection, keys); };
  const presses = [];
  for (let i = 0; i < 6 && !presses.some((p) => p.review); i++) {
    read = [];
    const before = recording(b);
    const pressed = await withinLimit(b.t.store, () => processNote(b.c(owner()), { project_id: "dense-cleared" }));
    presses.push({ calls: pressed.calls, recorded: recording(b).recorded, review: pressed.result });
    assert.equal(new Set(read).size, read.length, "no duty is read twice in one request");
    if (pressed.error) {
      assert.equal(pressed.error.status, 503, pressed.error.message);
      assert.ok(further(before, recording(b)), JSON.stringify(presses));
    }
  }
  b.t.store.getMany = getMany;
  const filed = presses.find((p) => p.review);
  assert.ok(filed, JSON.stringify(presses));
  assert.deepEqual(b.row(filed.review.duty_id).source_note_ids, Array.from({ length: 5 }, (_, i) => key(100 + i)));
  await listUntilRecorded(b, "dense-cleared");
  for (let i = 0; i < 100; i++) assert.equal(b.record(key(i)).length, 700);
  console.log(`Dense cleared board: ${presses.length} presses (${presses.map((p) => p.calls).join(", ")} calls), recording ${presses.map((p) => p.recorded).join(" → ")} of 105, no duty read twice in a request.`);
}
// One note with more links than one request can read: kept partway, it is known to be linked once one
// current suggestion of it is read, and the notes after it are looked at first next time, so Suggest
// duties goes ahead on the next press. Each look at the Notes page gets further through it, from where
// the last stopped, until it is recorded. A suggestion removed meanwhile starts it again.
{
  const b = await board("one-big");
  await b.legacyNote("anchor", 1);
  await b.legacyNote("big", 2, { suggestion_round: "r", suggestions_cleared_at: 100 });
  await b.legacyNote("idle", 3);
  for (let s = 0; s < 1600; s++) await b.legacySuggestion(`b${String(s).padStart(4, "0")}`, ["anchor", "big"], 1000 + s, { source_note_rounds: { anchor: "initial", big: "r" } });
  const restore = shortPages(b, 5);
  const { attempts, review } = await pressUntilFiled(b, "one-big");
  assert.ok(attempts.length <= 2, JSON.stringify(attempts));
  assert.deepEqual(b.row(review.duty_id).source_note_ids, ["idle"], "a note known to be linked is not offered, though not yet recorded");
  assert.ok(b.row("big").suggestion_scan?.ids.length > 0 && !b.record("big"), "it is partway through");
  await deleteDuty(b.c(owner()), { duty_id: "b0000" });
  assert.equal(b.row("big").suggestion_scan, null, "a removal starts it again");
  const looks = await listUntilRecorded(b, "one-big");
  restore();
  assert.ok(looks.length > 1, `more than one look: ${looks}`);
  assert.equal(b.record("big").length, 1599);
  assert.ok(!b.record("big").includes("b0000"));
  console.log(`One big note: 1600 links at five a page recorded over ${looks.length} looks at the Notes page (${looks.join(", ")} calls each), going on from where each stopped.`);
}
// QA's first-named history: a cleared note named first by more finished suggestions than one request can
// read, none of them current — half from before its clear, half from after it in the round before — and a
// note with no links. Each press, or each run of the clock, records how far it got through them, and the
// next goes on from there, until the note is known and a review is given both.
const pad = (n) => String(n).padStart(5, "0");
async function namedHistory(id, total, project = {}) {
  const b = await board(id);
  await b.t.store.putOne("projects", id, { owner_uid: "owner", name: id, ...project });
  await b.legacyNote("n", 1, { suggestion_round: "new", suggestions_cleared_at: 100000 });
  await b.legacyNote("z", 2);
  for (let s = 0; s < total; s++) await b.legacySuggestion(`s${pad(s)}`, ["n"], s % 2 ? 200000 : 10, { source_note_rounds: { n: "old" } });
  return b;
}
for (const ms of [0, 110]) {
  const id = `named-history-${ms}`;
  const b = await namedHistory(id, 30000);
  const restore = slowCalls(b.t.store, ms);
  const { attempts, review } = await pressUntilFiled(b, id).finally(restore);
  assert.ok(attempts.length > 1, JSON.stringify(attempts));
  assert.deepEqual(b.row(review.duty_id).source_note_ids, ["n", "z"]);
  assert.deepEqual([b.record("n"), b.record("z")], [[], []]);
  console.log(`First-named history${ms ? `, at ${ms} ms a call` : ""}: 30,000 old suggestions of one note worked through in ${attempts.length} presses (${attempts.map((a) => `${a.calls} calls, ${(a.ms / 1000).toFixed(1)} s`).join("; ")}), then the review is given both notes.`);
}
for (const ms of [0, 110]) {
  const id = `named-history-clock-${ms}`;
  const b = await namedHistory(id, 9500, { profile: { notes: { auto_suggest_hours: 24 } }, notes_auto_due_at: 1 });
  const restore = slowCalls(b.t.store, ms);
  const ticks = [];
  try {
    for (let day = 1; day <= 8 && !ticks.some((t) => t.filed); day++) {
      const before = recording(b);
      const started = Date.now();
      const tick = await withinLimit(b.t.store, () => runDueNoteReviews({ store: b.t.store, cfg: {}, env: {}, publish: async () => {} }, { now: day * 86_400_000 }));
      ticks.push({ calls: tick.calls, ms: Date.now() - started, filed: tick.result?.filed });
      assert.ok(!tick.error && ticks.at(-1).ms < DEADLINE_MS, JSON.stringify(ticks));
      if (!tick.result.filed) assert.ok(further(before, recording(b)), `a run of the clock got no further: ${JSON.stringify(ticks)}`);
    }
  } finally {
    restore();
  }
  const filed = [...b.t.table("duties").values()].find((d) => d.kind === "note_review");
  assert.ok(filed && ticks.length > 1, JSON.stringify(ticks));
  assert.deepEqual(filed.source_note_ids, ["n", "z"]);
  console.log(`First-named history on the clock${ms ? `, at ${ms} ms a call` : ""}: 9,500 old suggestions over ${ticks.length} runs (${ticks.map((t) => `${t.calls} calls, ${(t.ms / 1000).toFixed(1)} s`).join("; ")}), then a review of both notes.`);
}
/** A board whose note `n` is named first by `total` suggestions, read five a page: current are those from
 *  after its clear in its round, one in fifty of them. Note `a` before it has forty, all current. */
async function namedChanges(id, total) {
  const b = await board(id);
  await b.legacyNote("a", 1);
  await b.legacyNote("n", 2, { suggestion_round: "new", suggestions_cleared_at: 5000 });
  await b.legacyNote("z", 3);
  for (let s = 0; s < 40; s++) await b.legacySuggestion(`a${pad(s)}`, ["a"], 100 + s);
  b.current = [];
  for (let s = 0; s < total; s++) {
    const key = `n${pad(s)}`;
    const round = s % 50 === 7 ? "new" : "old";
    await b.legacySuggestion(key, ["n"], s < total / 3 ? 10 : 6000, { source_note_rounds: { n: round } });
    if (s >= total / 3 && round === "new") b.current.push(key);
  }
  b.restore = shortPages(b, 5, { named: true });
  return b;
}
const look = async (b, id) => {
  const looked = await withinLimit(b.t.store, () => listNotes(b.c(owner()), { project_id: id }));
  assert.ok(!looked.error, looked.error);
  return looked;
};
// Another note's suggestions removed from the range a note's place was read in do not move that place: a
// cursor holds the last row read, not a count of rows. So each of the note's suggestions is read once,
// and it is recorded with exactly its current ones.
{
  const b = await namedChanges("named-others", 3000);
  const reads = namedReads(b, "n");
  await look(b, "named-others");
  assert.ok(b.row("n").suggestion_scan?.named, "partway through its first-named suggestions");
  await deleteDuty(b.c(owner()), { duty_id: "a00000" });
  await deleteDuty(b.c(owner()), { duty_id: "a00039" });
  const looks = await listUntilRecorded(b, "named-others");
  reads.stop();
  b.restore();
  assert.equal(reads.keys.length, 3000, "no suggestion read twice, none passed over");
  assert.equal(new Set(reads.keys).size, 3000);
  assert.deepEqual(b.record("n").sort(), b.current);
  assert.equal(b.record("a").length, 38);
  console.log(`First-named history with the board changing: each of 3,000 suggestions read once over ${looks.length + 1} looks, two of another note's removed between them.`);
}
// A run that has spent most of its calls already (budget.js) records only what it can still afford,
// leaving the run's reserve, and keeps how far it got.
{
  const b = await namedHistory("named-history-metered", 3000);
  const spent = 440;
  const counter = countCalls(b.t.store);
  const left = () => RUN_CALLS - spent - counter.calls;
  const looked = await listNotes({ ...b.c(owner()), budget: { used: () => spent + counter.calls, left } }, { project_id: "named-history-metered" });
  counter.stop();
  assert.ok(left() >= RUN_RESERVE, `the run's reserve is kept: ${left()} calls left`);
  assert.deepEqual(looked.notes.map((n) => n.has_suggestions), [true, true], "notes not yet known are not offered");
  assert.ok(b.row("n").suggestion_scan?.named, "and what it got through is kept");
  console.log(`Metered: a run with ${RUN_CALLS - spent} calls left recorded within ${counter.calls}, keeping ${left()}.`);
}
// One of its own suggestions removed starts it again from the first. A person moving it while a look
// records how far it got refuses that recording, and the next look goes on from the place recorded before.
{
  const b = await namedChanges("named-own", 3000);
  await look(b, "named-own");
  assert.ok(b.row("n").suggestion_scan?.named);
  const removed = b.current[0];
  await deleteDuty(b.c(owner()), { duty_id: removed });
  assert.equal(b.row("n").suggestion_scan, null, "a removal starts it again");
  await look(b, "named-own");
  const kept = b.row("n").suggestion_scan;
  assert.ok(kept?.named);
  const commit = b.t.store.transaction;
  b.t.store.transaction = async (ops) => {
    if (ops.some((op) => op.collection === "duties" && op.key === "n" && op.data && "suggestion_scan" in op.data)) {
      b.t.store.transaction = commit;
      await moveNote(b.c(owner()), { note_id: "n", x: 7, y: 8 });
    }
    return commit(ops);
  };
  await look(b, "named-own");
  b.t.store.transaction = commit;
  assert.deepEqual(b.row("n").note_position, { x: 7, y: 8 }, "the move stands");
  assert.deepEqual(b.row("n").suggestion_scan, kept, "and the look's recording was refused");
  await listUntilRecorded(b, "named-own");
  b.restore();
  assert.deepEqual(b.record("n").sort(), b.current.filter((key) => key !== removed));
  console.log("First-named history with its own changes: a removal starts it again, and a move during a look's recording leaves the next to go on from the place before.");
}
// --- links that outlive their suggestion -------------------------------------------------------------
// Removing a suggestion deletes its row before its links (`removeDuty`, then `removeLinks`), so a note from
// before the record can be looked at in between, or after a removal cut short, with a link to a suggestion
// that is gone. It is judged by the suggestion, never by the link alone: the note is recorded without it,
// and the next review is given it.
for (const cleared of [false, true]) {
  const id = `outlived-${cleared ? "cleared" : "never-cleared"}`;
  const b = await board(id);
  const round = cleared ? { suggestion_round: "r", suggestions_cleared_at: 5 } : {};
  await b.legacyNote("a", 1, round);
  await b.legacyNote("b", 2, round);
  await b.legacySuggestion("s", ["a", "b"], 10, cleared ? { source_note_rounds: { a: "r", b: "r" } } : {});
  const query = b.t.store.query;
  let between = false;
  b.t.store.query = async (collection, request) => {
    if (!between && collection === "note_sources" && request.where.some((w) => w.field === "duty_id" && w.value === "s") && !b.row("s")) {
      between = true;
      await listNotes(b.c(owner()), { project_id: id });
    }
    return query(collection, request);
  };
  await deleteDuty(b.c(owner()), { duty_id: "s" });
  b.t.store.query = query;
  assert.ok(between, "looked at after the suggestion's row went, before its links");
  assert.equal(b.t.table("note_sources").size, 0);
  assert.deepEqual([b.record("a"), b.record("b")], [[], []], `${id}: neither note records the suggestion that is gone`);
  const detail = await getDuty(b.c(owner()), { duty_id: "b" });
  assert.deepEqual([detail.duty.has_suggestions, detail.suggestions.length], [false, 0]);
  const review = await processNote(b.c(owner()), { project_id: id });
  assert.deepEqual(b.row(review.duty_id).source_note_ids, ["a", "b"], "and the next review is given both");
}
// A removal cut short before its links went leaves them behind for good.
{
  const b = await board("outlived-cut-short");
  await b.legacyNote("a", 1);
  await b.legacyNote("b", 2);
  await b.legacySuggestion("s", ["a", "b"], 10);
  const remove = b.t.store.delete;
  b.t.store.delete = async (collection, keys) => {
    if (collection === "note_sources") throw new Error("the run is out of calls");
    return remove(collection, keys);
  };
  await assert.rejects(deleteDuty(b.c(owner()), { duty_id: "s" }));
  b.t.store.delete = remove;
  assert.ok(!b.row("s") && b.t.table("note_sources").has("b:s"), "the suggestion is gone and its link left behind");
  assert.deepEqual(await b.flags(), { a: false, b: false });
  assert.deepEqual([b.record("a"), b.record("b")], [[], []]);
  assert.deepEqual(await b.flags(), { a: false, b: false }, "and stays so on the next look, from the record");
  const review = await processNote(b.c(owner()), { project_id: "outlived-cut-short" });
  assert.deepEqual(b.row(review.duty_id).source_note_ids, ["a", "b"]);
}
// Many links left behind, read five a page: their suggestions are read a batch at a time within each
// look's budget, and each look goes on from where the last stopped.
{
  const id = "outlived-many";
  const b = await board(id);
  await b.legacyNote("a", 1);
  await b.legacyNote("b", 2);
  const real = [];
  for (let s = 0; s < 2000; s++) {
    const key = `o${pad(s)}`;
    if (s % 500 === 250) {
      await b.legacySuggestion(key, ["a", "b"], 10);
      real.push(key);
    } else {
      await b.t.store.putOne("note_sources", `b:${key}`, { project_id: id, owner_uid: "owner", note_id: "b", duty_id: key, created_at: 10 });
    }
  }
  const restore = shortPages(b, 5);
  const looks = await listUntilRecorded(b, id);
  restore();
  assert.ok(looks.length > 1, `more than one look: ${looks}`);
  assert.deepEqual([...b.record("b")].sort(), real, "only the suggestions that are there");
  console.log(`Links outliving their suggestion: looked at between a removal's row and its links, or after a removal cut short, a note records only suggestions that are there; 1,996 left behind are judged over ${looks.length} looks (${looks.join(", ")} calls).`);
}
// The function's clock reads the record too, and works through notes from before it a run at a time.
{
  const clock = await board("clock");
  await clock.t.store.putOne("projects", "clock", { owner_uid: "owner", name: "clock", profile: { notes: { auto_suggest_hours: 24 } }, notes_auto_due_at: 1 });
  for (let i = 0; i < 60; i++) await clock.note(`Clock ${i}`);
  const tick = await withinLimit(clock.t.store, () => runDueNoteReviews({ store: clock.t.store, cfg: {}, env: {}, publish: async () => {} }, { now: Date.now() }));
  assert.deepEqual(tick.result, { filed: 1, checked: 1 });
  assert.ok(tick.calls < 15, `an automatic review of 50 notes made ${tick.calls} datastore calls`);
  console.log(`Clock: an automatic review of 50 recorded notes in ${tick.calls} calls.`);
}
