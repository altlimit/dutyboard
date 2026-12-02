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
import { attachToDuty } from "../functions/src/attachments.js";
import { NOTE_LOCKS } from "../functions/src/note-write.js";
import { testStore, countCalls } from "./test-store.mjs";

const owner = () => ({ kind: "human", uid: "owner", name: "Owner" });
// A request of its own: a caller remembers its memberships for as long as it lives (identity.js).
const member = () => ({ kind: "human", uid: "member", name: "Member" });
const SUB_REQUESTS = 500;

async function board(id) {
  const t = testStore();
  const worker = () => ({ kind: "agent", projectId: id, defaultAgentId: "reviewer" });
  const blob = { put: async () => ({ id: `blob-${Math.random()}` }), uploadUrl: async () => ({ id: `blob-${Math.random()}`, upload_url: "https://upload" }), delete: async () => {} };
  const c = (caller) => ({ caller, defaultAgentId: caller.defaultAgentId, store: t.store, cfg: { blobInstance: "files" }, env: { blob }, publish: async () => {} });
  await t.store.putOne("projects", id, { owner_uid: "owner", name: id });
  await t.store.putOne("memberships", `${id}:member`, { uid: "member", project_id: id });
  const b = {
    t, c, worker,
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

// --- notes from before the record ------------------------------------------------------------------
{
  const b = await board("legacy");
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
// More links than one request may read: each request stays inside the limit, records what it got to,
// and the next goes on from there. Simulated by a datastore that answers five links a page.
{
  const b = await board("progress");
  for (let i = 0; i < 60; i++) await b.legacyNote(`p${String(i).padStart(2, "0")}`, i + 1);
  // The first forty notes have forty-five links each; the last twenty none.
  for (let s = 0; s < 60; s++) await b.legacySuggestion(`ps${s}`, Array.from({ length: 30 }, (_, i) => `p${String((s + i) % 40).padStart(2, "0")}`), 1000 + s);
  const query = b.t.store.query;
  b.t.store.query = (collection, request) => query(collection, collection === "note_sources" ? { ...request, limit: Math.min(request.limit, 5) } : request);
  const recorded = () => [...b.t.table("duties").values()].filter((d) => d.kind === "note" && Array.isArray(d.suggestion_ids)).length;
  const attempts = [];
  let review = null;
  while (!review && attempts.length < 10) {
    const pressed = await withinLimit(b.t.store, () => processNote(b.c(owner()), { project_id: "progress" }));
    attempts.push({ calls: pressed.calls, recorded: recorded(), status: pressed.error?.status });
    assert.ok(pressed.calls <= SUB_REQUESTS && !/subRequests/.test(pressed.error?.message || ""), JSON.stringify(attempts));
    if (pressed.error) assert.equal(pressed.error.status, 503, pressed.error.message);
    else review = pressed.result;
  }
  b.t.store.query = query;
  assert.ok(review, JSON.stringify(attempts));
  assert.deepEqual(b.row(review.duty_id).source_note_ids, Array.from({ length: 20 }, (_, i) => `p${40 + i}`), "the review is given the notes with no link");
  assert.ok(attempts.length > 1 && attempts[0].recorded > 0, `progress is kept between requests: ${JSON.stringify(attempts)}`);
  for (let i = 1; i < attempts.length; i++) assert.ok(attempts[i].recorded > attempts[i - 1].recorded || !attempts[i].status);
  console.log(`Durable progress: ${attempts.length} presses of Suggest duties, each inside the limit (${attempts.map((a) => a.calls).join(", ")} calls), recording ${attempts.map((a) => a.recorded).join(" → ")} of 60 notes before the review was filed.`);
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
