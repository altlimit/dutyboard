#!/usr/bin/env node
// A note's record of its current suggestions (`suggestion_ids`, functions/src/duties.js): kept by
// every link, clear and removal, read instead of two queries a note, and stamped on notes from
// before it. The datastore-call budgets here are the deployed function's `subRequests: 500`.
import assert from "node:assert/strict";
import {
  createNote, processNote, clearNoteSuggestions, suggestDuty, claimDuty, completeDuty, cancelDuty,
  getDuty, listNotes, moveNote, deleteDuty, runDueNoteReviews, sweepExpiredDuties,
} from "../functions/src/duties.js";
import { testStore, countCalls } from "./test-store.mjs";

const owner = { kind: "human", uid: "owner", name: "Owner" };
const member = { kind: "human", uid: "member", name: "Member" };
// A request of its own: a caller remembers its memberships for as long as it lives (identity.js).
const aMember = () => ({ kind: "human", uid: "member", name: "Member" });
const SUB_REQUESTS = 500;

async function board(id) {
  const t = testStore();
  const worker = { kind: "agent", projectId: id, defaultAgentId: "reviewer" };
  const c = (caller) => ({ caller, defaultAgentId: caller.defaultAgentId, store: t.store, cfg: {}, env: {}, publish: async () => {} });
  await t.store.putOne("projects", id, { owner_uid: "owner", name: id });
  await t.store.putOne("memberships", `${id}:member`, { uid: "member", project_id: id });
  const b = {
    t, c, worker,
    note: async (title) => (await createNote(c(owner), { project_id: id, title, brief: title })).duty_id,
    record: (noteID) => t.table("duties").get(noteID).suggestion_ids,
    flags: async () => Object.fromEntries((await listNotes(c(owner), { project_id: id })).notes.map((n) => [n.id, n.has_suggestions])),
    // A person's review, claimed; suggest from it with `b.suggest`, then `b.finish` it.
    review: async () => {
      const review = await processNote(c(owner), { project_id: id });
      await claimDuty(c(worker), { duty_id: review.duty_id });
      return review.duty_id;
    },
    suggest: async (title, sources) => (await suggestDuty(c(worker), { title, brief: title, source_note_ids: sources })).duty_id,
    finish: (review) => completeDuty(c(worker), { duty_id: review, outcome_summary: "Suggested." }),
  };
  return b;
}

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
  assert.equal((await suggestDuty(b.c(b.worker), { title: "Second", brief: "Second", source_note_ids: [one, two] })).duty_id, second);
  assert.deepEqual(b.record(one), [first, second], "filing the same suggestion again records nothing twice");
  await b.finish(review);
  assert.deepEqual(await b.flags(), { [one]: true, [two]: true, [idle]: false });
  assert.equal((await getDuty(b.c(owner), { duty_id: one })).duty.has_suggestions, true);

  // Rejected is still a suggestion from the note: only Clear link or removing it changes that.
  await cancelDuty(b.c(owner), { duty_id: first, reason: "Reject suggestion" });
  assert.deepEqual(b.record(one), [first, second]);

  await deleteDuty(b.c(owner), { duty_id: first });
  assert.deepEqual(b.record(one), [second], "one of two removed: the other still links the note");
  assert.deepEqual(await b.flags(), { [one]: true, [two]: true, [idle]: false });
  await deleteDuty(b.c(owner), { duty_id: second });
  assert.deepEqual(b.record(one), []);
  assert.deepEqual(b.record(two), [], "removing a suggestion unlinks every note it came from");
  assert.deepEqual(await b.flags(), { [one]: false, [two]: false, [idle]: false });

  const again = await b.review();
  const third = await b.suggest("Third", [one]);
  await b.finish(again);
  await clearNoteSuggestions(b.c(member), { note_id: one });
  assert.deepEqual(b.record(one), [], "Clear link empties the record");
  assert.equal((await getDuty(b.c(owner), { duty_id: one })).duty.has_suggestions, false);
  assert.equal((await getDuty(b.c(owner), { duty_id: one })).suggestions[0].id, third, "and keeps the history");
  await deleteDuty(b.c(owner), { duty_id: third });
  assert.deepEqual(b.record(one), [], "removing a suggestion from before the clear changes nothing");

  // Other writes to a note keep its record.
  const fourthReview = await b.review();
  const fourth = await b.suggest("Fourth", [one]);
  await b.finish(fourthReview);
  await moveNote(b.c(owner), { note_id: one, x: 40, y: 50 });
  assert.deepEqual(b.record(one), [fourth], "moving a note keeps its record");
  console.log("Record kept: suggestions added once to every source, rejection keeps it, one of two removed keeps the other, Clear link empties it, and moving a note keeps it.");
}

// The abuse case: the same suggestion removed twice at once, by a person and the expiry sweep.
{
  const b = await board("twice");
  const n = await b.note("Twice");
  const review = await b.review();
  const [a, other] = [await b.suggest("A", [n]), await b.suggest("B", [n])];
  await b.finish(review);
  await b.t.store.putOne("duties", a, { ...b.t.table("duties").get(a), status: "done", expires_at: 1 });
  const results = await Promise.allSettled([deleteDuty(b.c(owner), { duty_id: a }), sweepExpiredDuties(b.c(owner), 10)]);
  assert.ok(results.some((r) => r.status === "fulfilled"));
  assert.ok(!b.t.table("duties").has(a));
  assert.deepEqual(b.record(n), [other], "a doubled removal takes out only the suggestion removed");
  assert.equal((await b.flags())[n], true);
  console.log("Doubled removal: a suggestion removed twice at once leaves its sibling recorded.");
}

// A note changed or deleted while a suggestion is being filed.
{
  const b = await board("racing");
  const [moved, gone] = [await b.note("Moved"), await b.note("Gone")];
  const review = await b.review();
  const count = b.t.store.countAtMost;
  b.t.store.countAtMost = async (...args) => {
    // After the suggestion has checked its sources, before its transaction: a person moves one note
    // and deletes the other.
    b.t.store.countAtMost = count;
    await moveNote(b.c(owner), { note_id: moved, x: 7, y: 9 });
    await deleteDuty(b.c(owner), { duty_id: gone });
    return count(...args);
  };
  const s = await b.suggest("Both", [moved, gone]);
  assert.deepEqual(b.t.table("duties").get(moved).note_position, { x: 7, y: 9 }, "the move is kept");
  assert.deepEqual(b.record(moved), [s]);
  assert.ok(!b.t.table("duties").has(gone), "a note deleted meanwhile is not written back");
  await b.finish(review);
  console.log("Racing a person: a note moved while a suggestion is filed keeps its place, and one deleted stays deleted.");
}

// --- notes from before the record ------------------------------------------------------------------
{
  const b = await board("legacy");
  const legacyNote = (key, created_at, extra = {}) =>
    b.t.store.putOne("duties", key, { project_id: "legacy", owner_uid: "owner", kind: "note", status: "note", title: key, brief: key, created_at, ...extra });
  await legacyNote("old-linked", 1);
  await legacyNote("old-secondary", 2);
  await legacyNote("old-cleared", 3, { suggestion_round: "r2", suggestions_cleared_at: 50 });
  await legacyNote("old-idle", 4);
  const suggestion = (key, sources, rounds, created_at) => b.t.store.putOne("duties", key, {
    project_id: "legacy", owner_uid: "owner", kind: "work", status: "needs_decision", approval_required: true, title: key, brief: key,
    source_note_id: sources[0], source_note_ids: sources, ...(rounds ? { source_note_rounds: rounds } : {}), created_at,
  });
  // Filed by an older server: no rounds. Its second source is linked through note_sources.
  await suggestion("old-suggestion", ["old-linked", "old-secondary"], null, 10);
  await b.t.store.putOne("note_sources", "old-secondary:old-suggestion", { project_id: "legacy", owner_uid: "owner", note_id: "old-secondary", duty_id: "old-suggestion", created_at: 10 });
  // From before old-cleared's Clear link: no longer current.
  await suggestion("before-clear", ["old-cleared"], { "old-cleared": "initial" }, 20);

  assert.equal((await getDuty(b.c(owner), { duty_id: "old-linked" })).duty.has_suggestions, true, "read from its links");
  assert.equal(b.record("old-linked"), undefined, "reading one note does not stamp it");
  const flags = await b.flags();
  assert.deepEqual(flags, { "old-linked": true, "old-secondary": true, "old-cleared": false, "old-idle": false });
  assert.deepEqual(b.record("old-linked"), ["old-suggestion"], "the list stamps what it worked out");
  assert.deepEqual(b.record("old-secondary"), ["old-suggestion"]);
  assert.deepEqual(b.record("old-cleared"), []);
  assert.deepEqual(b.record("old-idle"), []);
  await deleteDuty(b.c(owner), { duty_id: "old-suggestion" });
  assert.deepEqual(b.record("old-linked"), [], "a stamped note is kept from then on");
  assert.deepEqual(b.record("old-secondary"), []);
  console.log("Notes from before: worked out from their links, legacy rounds and clears included, and stamped by the list.");
}

// Not stamped while a running review was given the note: its suggestions are still being filed.
{
  const b = await board("inflight");
  const pre = { project_id: "inflight", owner_uid: "owner", kind: "note", status: "note", title: "Pre", brief: "Pre", created_at: 1 };
  await b.t.store.putOne("duties", "pre", pre);
  const review = await b.review();
  // The review was filed by the older server, which kept no record.
  await b.t.store.putOne("duties", "pre", pre);
  const s1 = await b.suggest("First", ["pre"]);
  assert.equal(b.record("pre"), undefined, "a suggestion leaves a note without a record as it is");
  assert.equal((await b.flags()).pre, true);
  assert.equal(b.record("pre"), undefined, "not stamped while its review runs");
  const s2 = await b.suggest("Second", ["pre"]);
  await b.finish(review);
  assert.equal((await b.flags()).pre, true);
  assert.deepEqual(new Set(b.record("pre")), new Set([s1, s2]), "stamped with both once the review is finished");
  await deleteDuty(b.c(owner), { duty_id: s1 });
  assert.equal((await b.flags()).pre, true, "one of two removed");
  await deleteDuty(b.c(owner), { duty_id: s2 });
  assert.equal((await b.flags()).pre, false);
  console.log("In-flight review: a note it was given is stamped only when it finishes, with every suggestion it made.");
}

// --- datastore calls ---------------------------------------------------------------------------------
{
  const b = await board("calls");
  const NOTES = 320;
  const ids = [];
  for (let i = 0; i < NOTES; i++) ids.push(await b.note(`Note ${i}`));
  // Some already have suggestions, so the review is given the rest.
  const first = await b.review();
  for (let i = 0; i < 40; i++) await b.suggest(`From ${i}`, [ids[i]]);
  await b.finish(first);

  let counter = countCalls(b.t.store);
  const page = await listNotes(b.c(aMember()), { project_id: "calls" });
  const listed = counter.calls;
  counter.stop();
  assert.equal(page.notes.length, 100);
  assert.ok(listed <= 4, `a page of 100 notes made ${listed} datastore calls`);
  counter = countCalls(b.t.store);
  await listNotes(b.c(aMember()), { project_id: "calls", cursor: page.cursor });
  assert.equal(counter.calls, listed, "the same for every page");
  counter.stop();

  counter = countCalls(b.t.store);
  const review = await processNote(b.c(owner), { project_id: "calls" });
  const suggesting = counter.calls;
  counter.stop();
  assert.equal(b.t.table("duties").get(review.duty_id).source_note_ids.length, NOTES - 40);
  assert.ok(suggesting < 50, `Suggest duties on ${NOTES} notes made ${suggesting} datastore calls`);

  // The board's clock reads the record too.
  const clock = await board("clock");
  await clock.t.store.putOne("projects", "clock", { owner_uid: "owner", name: "clock", profile: { notes: { auto_suggest_hours: 24 } }, notes_auto_due_at: 1 });
  for (let i = 0; i < 60; i++) await clock.note(`Clock ${i}`);
  counter = countCalls(clock.t.store);
  assert.deepEqual(await runDueNoteReviews({ store: clock.t.store, cfg: {}, env: {}, publish: async () => {} }, { now: Date.now() }), { filed: 1, checked: 1 });
  const ticking = counter.calls;
  counter.stop();
  assert.ok(ticking < 15, `an automatic review of 50 notes made ${ticking} datastore calls`);
  console.log(`Calls: a page of 100 notes in ${listed}, Suggest duties on ${NOTES} notes in ${suggesting}, an automatic review of 50 notes in ${ticking} (limit ${SUB_REQUESTS}).`);
}

// A board from before the record: the first look at each page works its notes out and stamps them,
// within the limit, and Suggest duties is cheap once the Notes page has been opened.
{
  const b = await board("upgraded");
  const NOTES = 320;
  for (let i = 0; i < NOTES; i++) {
    await b.t.store.putOne("duties", `up-${String(i).padStart(3, "0")}`, { project_id: "upgraded", owner_uid: "owner", kind: "note", status: "note", title: `Old ${i}`, brief: "Old", created_at: 100 + i });
  }
  for (let i = 0; i < NOTES; i += 8) {
    await b.t.store.putOne("duties", `old-s-${i}`, { project_id: "upgraded", owner_uid: "owner", kind: "work", status: "done", title: "Old", brief: "Old", source_note_id: `up-${String(i).padStart(3, "0")}`, source_note_ids: [`up-${String(i).padStart(3, "0")}`], created_at: 1000 + i });
  }
  let cursor;
  const firstLook = [];
  do {
    const counter = countCalls(b.t.store);
    const page = await listNotes(b.c(owner), { project_id: "upgraded", cursor });
    firstLook.push(counter.calls);
    counter.stop();
    cursor = page.cursor;
  } while (cursor);
  assert.ok(Math.max(...firstLook) < SUB_REQUESTS, `the first look at a page made ${Math.max(...firstLook)} datastore calls`);
  assert.ok([...b.t.table("duties").values()].filter((d) => d.kind === "note").every((n) => Array.isArray(n.suggestion_ids)), "every note is stamped");
  const counter = countCalls(b.t.store);
  const review = await processNote(b.c(owner), { project_id: "upgraded" });
  const suggesting = counter.calls;
  counter.stop();
  assert.equal(b.t.table("duties").get(review.duty_id).source_note_ids.length, NOTES - NOTES / 8);
  assert.ok(suggesting < 50, `Suggest duties after the first look made ${suggesting} datastore calls`);
  console.log(`Upgraded board: the first look at each page of 100 in at most ${Math.max(...firstLook)} calls, stamping them; Suggest duties on ${NOTES} notes then in ${suggesting}.`);
}
