#!/usr/bin/env node
import assert from "node:assert/strict";
import { createNote, processNote, clearNoteSuggestions, suggestDuty, enqueueDuty, claimDuty, checkpointDuty, completeDuty, resolveDuty, updateDuty, cancelDuty, getDuty, pollDuties } from "../functions/src/duties.js";
import { testStore, countCalls } from "./test-store.mjs";
const { store, table } = testStore();
const human = { kind: "human", uid: "owner", name: "Owner" };
const member = { kind: "human", uid: "member", name: "Member" };
const worker = { kind: "agent", projectId: "board", defaultAgentId: "reviewer" };
const events = [];
const ctx = caller => ({ caller, defaultAgentId: caller.defaultAgentId, store, cfg: {}, env: {}, publish: async (...e) => events.push(e) });
await store.putOne("projects", "board", { owner_uid: "owner", name: "Notes" });
await store.putOne("memberships", "board:member", { uid: "member", project_id: "board" });
const note = await createNote(ctx(member), { project_id: "board", title: "Inbox", brief: "Make an export button." });
assert.equal(note.status, "note");
assert.equal((await pollDuties(ctx(worker), {})).runnable_duties.length, 0);
await assert.rejects(() => claimDuty(ctx(worker), { duty_id: note.duty_id }));
await assert.rejects(() => createNote(ctx(worker), { title: "no", brief: "no" }));
await assert.rejects(() => processNote(ctx({ kind: "human", uid: "stranger" }), { note_id: note.duty_id }));
await assert.rejects(() => processNote(ctx({ kind: "agent", projectId: "other" }), { note_id: note.duty_id }));
await assert.rejects(() => resolveDuty(ctx(human), { duty_id: note.duty_id, resolution_text: "go" }));
await assert.rejects(() => updateDuty(ctx(human), { duty_id: note.duty_id, status: "queued" }));
await assert.rejects(() => checkpointDuty(ctx(worker), { duty_id: note.duty_id, set_status: "active", message: "go" }));
const review = await processNote(ctx(member), { note_id: note.duty_id });
const repeated = await processNote(ctx(human), { note_id: note.duty_id });
assert.equal(repeated.duty_id, review.duty_id);
assert.equal(table("projects").get("board").notes_review_duty_id, review.duty_id);
await assert.rejects(() => clearNoteSuggestions(ctx(human), { note_id: note.duty_id }));
await claimDuty(ctx(worker), { duty_id: review.duty_id });
const suggestion = await suggestDuty(ctx(worker), { title: "Export records", brief: "Add CSV export. Verify quoting.", priority: "backlog", question: "Include archived records?", external_ref: "export" });
const row = table("duties").get(suggestion.duty_id);
assert.equal(row.status, "needs_decision");
assert.equal(row.source_note_id, note.duty_id);
assert.equal(row.spawned_by, review.duty_id);
assert.equal(row.approval_required, true);
assert.equal(row.last_question, "Include archived records?");
assert.equal((await suggestDuty(ctx(worker), { title: "Retry", brief: "same", external_ref: "export" })).duty_id, row.key);
const ordinary = await enqueueDuty(ctx(worker), { title: "Another idea", brief: "A second proposed change", priority: "immediate_blocker" });
assert.equal(ordinary.status, "needs_decision");
assert.equal(table("duties").get(review.duty_id).status, "active");
assert.equal((await getDuty(ctx(worker), { duty_id: note.duty_id })).suggestions.length, 2);
for (const operation of [
  () => claimDuty(ctx(worker), { duty_id: row.key }),
  () => checkpointDuty(ctx(worker), { duty_id: row.key, set_status: "active", message: "go" }),
  () => completeDuty(ctx(worker), { duty_id: row.key, outcome_summary: "done" }),
  () => resolveDuty(ctx(worker), { duty_id: row.key, resolution_text: "Approved", approve: true }),
  () => resolveDuty(ctx(human), { duty_id: row.key, resolution_text: "Not approval" }),
  () => updateDuty(ctx(human), { duty_id: row.key, status: "queued" }),
]) await assert.rejects(operation);
assert.equal((await pollDuties(ctx(worker), {})).runnable_duties.length, 0);
await completeDuty(ctx(worker), { duty_id: review.duty_id, outcome_summary: "Proposed two duties." });
await assert.rejects(() => enqueueDuty(ctx(worker), { title: "Late idea", brief: "Do not queue this", spawned_by: review.duty_id }));
await resolveDuty(ctx(member), { duty_id: row.key, resolution_text: "Approved, exclude archived records.", approve: true });
const approved = table("duties").get(row.key);
assert.equal(approved.status, "queued");
assert.equal(approved.approved_by, member.uid);
assert.equal(approved.approval_required, false);
assert.equal(approved.priority, "backlog");
assert.equal((await pollDuties(ctx(worker), {})).runnable_duties[0].id, row.key);
await cancelDuty(ctx(human), { duty_id: ordinary.duty_id, reason: "Reject suggestion" });
assert.equal(table("duties").get(ordinary.duty_id).status, "failed");
await clearNoteSuggestions(ctx(member), { note_id: note.duty_id });
const next = await processNote(ctx(member), { note_id: note.duty_id });
assert.notEqual(next.duty_id, review.duty_id);
const linked = (await getDuty(ctx(worker), { duty_id: note.duty_id })).suggestions;
assert.equal(linked.length, 2);
assert.equal(linked.find(d => d.id === row.key).status, "queued");
assert.equal(linked.find(d => d.id === ordinary.duty_id).status, "failed");
await assert.rejects(() => clearNoteSuggestions(ctx(worker), { note_id: note.duty_id }));
console.log("Notes passed: hidden from queue, board permissions, idempotent reviews and suggestions, two-way links, enforced human approval, rejection, and retry with preserved history.");

// A board review combines sources, preserves history, and cannot pull in other notes.
const { listNotes, moveNote, deleteDuty } = await import('../functions/src/duties.js');
const multi = testStore();
const mc = caller => ({ ...ctx(caller), store: multi.store });
await multi.store.putOne('projects', 'board', { owner_uid: 'owner', name: 'Sticky board', profile: { description: 'Keep this profile' } });
await multi.store.putOne('memberships', 'board:member', { uid: 'member', project_id: 'board' });
const sourceIDs = [];
for (const title of ['Export controls', 'CSV format', 'Unrelated idea']) {
  sourceIDs.push((await createNote(mc(member), { project_id: 'board', title, brief: title })).duty_id);
}
await moveNote(mc(member), { note_id: sourceIDs[0], x: 404, y: 218 });
assert.deepEqual((await listNotes(mc(worker), {})).notes[0].note_position, { x: 404, y: 218 });
for (const caller of [worker, { kind:'human', uid:'stranger' }]) {
  await assert.rejects(() => moveNote(mc(caller), { note_id:sourceIDs[0], x:0, y:0 }));
}
for (const coords of [{x:-1,y:0},{x:10001,y:0},{x:1.5,y:0},{x:0,y:50001},{x:0}]) {
  await assert.rejects(() => moveNote(mc(human), { note_id:sourceIDs[0], ...coords }));
}
const mr = await processNote(mc(member), { project_id: 'board' });
assert.deepEqual(new Set(multi.table('duties').get(mr.duty_id).source_note_ids),new Set(sourceIDs));
assert.equal((await listNotes(mc(worker), {})).review.id,mr.duty_id);
assert.equal((await processNote(mc(human), { note_id: sourceIDs[1] })).duty_id,mr.duty_id);
await claimDuty(mc(worker), { duty_id:mr.duty_id });
const late = await createNote(mc(human), { project_id:'board', title:'Added later', brief:'Next review only' });
for (const ids of [undefined,[],[late.duty_id],['foreign-note']]) {
  await assert.rejects(() => suggestDuty(mc(worker), { title:'Invalid source', brief:'Do not file', ...(ids ? {source_note_ids:ids}: {}) }));
}
await assert.rejects(() => enqueueDuty(mc(worker), { title:'No sources', brief:'Cannot bypass with enqueue' }));
const proposal = {title:'Combined export',brief:'Use both format and controls.',external_ref:'combined',source_note_ids:sourceIDs.slice(0,2)};
const combined = await suggestDuty(mc(worker), proposal);
assert.equal((await suggestDuty(mc(worker),proposal)).duty_id,combined.duty_id);
assert.equal(multi.table('note_sources').size,1);
for (const id of sourceIDs.slice(0,2)) assert.equal((await getDuty(mc(worker),{duty_id:id})).suggestions[0].id,combined.duty_id);
assert.equal((await getDuty(mc(worker),{duty_id:sourceIDs[2]})).suggestions.length,0);
assert.deepEqual((await getDuty(mc(worker),{duty_id:combined.duty_id})).duty.source_note_ids,sourceIDs.slice(0,2));
await assert.rejects(() => claimDuty(mc(worker),{duty_id:combined.duty_id}));
// Both the old primary-source index and secondary-source links must paginate without loss.
await suggestDuty(mc(worker), {title:'Primary for second note',brief:'A separate idea',source_note_ids:[sourceIDs[1]]});
for (let i=0;i<29;i++) await suggestDuty(mc(worker), {...proposal,title:`Combined ${i}`,external_ref:`combined-${i}`});
const seen = new Set(); let cursor;
do {
  const page = await getDuty(mc(worker),{duty_id:sourceIDs[1],suggestions_cursor:cursor});
  for (const d of page.suggestions) { assert.ok(!seen.has(d.id)); seen.add(d.id); }
  cursor=page.suggestions_cursor;
} while(cursor);
assert.equal(seen.size,31);
await completeDuty(mc(worker),{duty_id:mr.duty_id,outcome_summary:'Reviewed all three notes together.'});
await resolveDuty(mc(member),{duty_id:combined.duty_id,approve:true,resolution_text:'Approved'});
await clearNoteSuggestions(mc(member),{project_id:'board'});
assert.equal(multi.table('projects').get('board').profile.description,'Keep this profile');
const again = await processNote(mc(member),{project_id:'board'});
assert.notEqual(again.duty_id,mr.duty_id);
assert.deepEqual(new Set(multi.table('duties').get(again.duty_id).source_note_ids), new Set([sourceIDs[2],late.duty_id]));
let approvedLinked = false; cursor = undefined;
do { const page = await getDuty(mc(worker),{duty_id:sourceIDs[1],suggestions_cursor:cursor}); approvedLinked ||= page.suggestions.some(d=>d.id===combined.duty_id && d.status==='queued'); cursor=page.suggestions_cursor; } while(cursor);
assert.ok(approvedLinked);
await deleteDuty(mc(human),{duty_id:combined.duty_id});
assert.ok(![...multi.table('note_sources').values()].some(r=>r.duty_id===combined.duty_id));
await deleteDuty(mc(human),{duty_id:sourceIDs[1]});
assert.equal(multi.table('note_sources').size,0);
// Capture every page when the notes board grows beyond 100 cards.
await cancelDuty(mc(human),{duty_id:again.duty_id,reason:'Start a large review'});
await clearNoteSuggestions(mc(human),{project_id:'board'});
for(let i=0;i<102;i++) await multi.store.putOne('duties',`note-large-${i}`,{project_id:'board',owner_uid:'owner',kind:'note',status:'note',title:`Note ${i}`,brief:'Context',created_at:1000+i});
const large = await processNote(mc(human),{project_id:'board'});
assert.equal(multi.table('duties').get(large.duty_id).source_note_ids.length,104);
assert.ok(!multi.table('duties').get(large.duty_id).source_note_ids.includes(sourceIDs[0]));
console.log('Sticky notes passed: shared positions, human-only edits, all-note reviews across pages, multi-source links, provenance validation, pagination, approvals, retry history, and deletion cleanup.');

// An already-running review from the old single-note flow still finishes normally.
const legacy = testStore();
const lc = caller => ({ ...ctx(caller), store: legacy.store });
await legacy.store.putOne('projects','board',{owner_uid:'owner',name:'Existing board'});
await legacy.store.putOne('duties','legacy-note',{project_id:'board',owner_uid:'owner',kind:'note',status:'note',title:'Old note',brief:'Context',review_duty_id:'legacy-review',suggestion_round:'pre-upgrade-clear',created_at:1});
await legacy.store.putOne('duties','legacy-review',{project_id:'board',owner_uid:'owner',kind:'note_review',status:'queued',title:'Old review',brief:'Review the note',source_note_id:'legacy-note',created_at:2});
await assert.rejects(()=>processNote(lc(human),{project_id:'board'}));
await assert.rejects(()=>clearNoteSuggestions(lc(human),{note_id:'legacy-note'}));
assert.equal(legacy.table('projects').get('board').name,'Existing board');
await claimDuty(lc(worker),{duty_id:'legacy-review'});
const oldProposal=await suggestDuty(lc(worker),{title:'Old proposal',brief:'Still needs approval'});
const oldRow=legacy.table('duties').get(oldProposal.duty_id);
delete oldRow.source_note_rounds; // Stored by a pre-upgrade server.
assert.equal((await getDuty(lc(worker),{duty_id:'legacy-note'})).suggestions[0].id,oldProposal.duty_id);
assert.equal((await listNotes(lc(human),{project_id:'board'})).notes[0].has_suggestions,true);
await completeDuty(lc(worker),{duty_id:'legacy-review',outcome_summary:'Suggested work'});
await assert.rejects(()=>processNote(lc(human),{project_id:'board'}), /already have linked/);
await clearNoteSuggestions(lc(human),{note_id:'legacy-note'});
const upgraded=await processNote(lc(human),{project_id:'board'});
assert.deepEqual((await getDuty(lc(worker),{duty_id:upgraded.duty_id})).duty.source_note_ids,['legacy-note']);
console.log('Legacy notes passed: in-flight single-note reviews remain usable and old provenance remains linked.');

// Eligibility is per note; clearing one source never clears another or erases history.
const eligibility = testStore();
const ec = caller => ({ ...ctx(caller), store: eligibility.store });
await eligibility.store.putOne('projects','board',{owner_uid:'owner',name:'Eligibility'});
await eligibility.store.putOne('memberships','board:member',{uid:'member',project_id:'board'});
const ids=[];
for (const title of ['One','Two','Three']) ids.push((await createNote(ec(human),{project_id:'board',title,brief:'An idea'})).duty_id);
const batch=await processNote(ec(human),{project_id:'board'});
await claimDuty(ec(worker),{duty_id:batch.duty_id});
const joined=await suggestDuty(ec(worker),{title:'Together',brief:'Use first two notes',source_note_ids:ids.slice(0,2)});
await completeDuty(ec(worker),{duty_id:batch.duty_id,outcome_summary:'Proposed one duty from two notes'});
let page=await listNotes(ec(human),{project_id:'board'});
assert.equal(page.review,null);
assert.deepEqual(page.notes.map(n=>n.has_suggestions),[true,true,false]);
// No global clearing is required; each finished review can be followed by another.
const untouched=await processNote(ec(human),{project_id:'board'});
assert.deepEqual(eligibility.table('duties').get(untouched.duty_id).source_note_ids,[ids[2]]);
assert.equal((await processNote(ec(human),{project_id:'board'})).duty_id,untouched.duty_id);
await claimDuty(ec(worker),{duty_id:untouched.duty_id});
await assert.rejects(()=>suggestDuty(ec(worker),{title:'Duplicate',brief:'Outside this review',source_note_ids:[ids[0]]}));
await completeDuty(ec(worker),{duty_id:untouched.duty_id,outcome_summary:'No actionable work yet'});
const retry=await processNote(ec(human),{project_id:'board'});
assert.notEqual(retry.duty_id,untouched.duty_id);
await cancelDuty(ec(human),{duty_id:retry.duty_id,reason:'Test clearing a source'});
await assert.rejects(()=>clearNoteSuggestions(ec({kind:'human',uid:'stranger'}),{note_id:ids[0]}));
await assert.rejects(()=>clearNoteSuggestions(ec(worker),{note_id:ids[0]}));
await clearNoteSuggestions(ec(member),{note_id:ids[0]});
page=await listNotes(ec(human),{project_id:'board'});
assert.deepEqual(page.notes.map(n=>n.has_suggestions),[false,true,false]);
assert.equal((await getDuty(ec(human),{duty_id:ids[0]})).duty.has_suggestions,false);
assert.equal((await getDuty(ec(human),{duty_id:ids[0]})).suggestions[0].id,joined.duty_id);
assert.deepEqual(eligibility.table('duties').get(joined.duty_id).source_note_ids,ids.slice(0,2));
const rerun=await processNote(ec(human),{project_id:'board'});
assert.deepEqual(new Set(eligibility.table('duties').get(rerun.duty_id).source_note_ids),new Set([ids[0],ids[2]]));
await claimDuty(ec(worker),{duty_id:rerun.duty_id});
const newer=await suggestDuty(ec(worker),{title:'New proposal',brief:'Reconsider cleared note',source_note_ids:[ids[0],ids[2]]});
assert.deepEqual((await listNotes(ec(human),{project_id:'board'})).notes.map(n=>n.has_suggestions),[true,true,true]);
await completeDuty(ec(worker),{duty_id:rerun.duty_id,outcome_summary:'Suggested again'});
await assert.rejects(()=>processNote(ec(human),{project_id:'board'}),/already have linked/);
await deleteDuty(ec(human),{duty_id:newer.duty_id});
assert.deepEqual((await listNotes(ec(human),{project_id:'board'})).notes.map(n=>n.has_suggestions),[false,true,false]);
await deleteDuty(ec(human),{duty_id:joined.duty_id});
assert.deepEqual((await listNotes(ec(human),{project_id:'board'})).notes.map(n=>n.has_suggestions),[false,false,false]);
for (const id of ids) await deleteDuty(ec(human),{duty_id:id});
page=await listNotes(ec(human),{project_id:'board'});
assert.equal(page.notes.length,0);assert.equal(page.review,null);
await assert.rejects(()=>processNote(ec(human),{project_id:'board'}),/at least one note/);
console.log('Eligibility passed: only unlinked notes, automatic next reviews, no-proposal retry, per-note clear, preserved history, independent multi-source links, deletion, permissions, and empty boards.');

// A person writing on a duty while it is worked reaches the session then, not only when it finishes.
const { newNotes } = await import('../functions/src/duties.js');
const working = testStore();
const wc = caller => ({ ...ctx(caller), store: working.store });
await working.store.putOne('projects', 'board', { owner_uid: 'owner', name: 'Live notes' });
const held = await enqueueDuty(wc(human), { project_id: 'board', title: 'Export', brief: 'Add CSV export.' });
await claimDuty(wc(worker), { duty_id: held.duty_id });
assert.deepEqual((await newNotes(wc(worker), { duty_id: held.duty_id })).notes, [], 'the claim already showed what was there');
await new Promise(done => setTimeout(done, 3)); // a note is new when it is newer than the claim, to the millisecond
events.length = 0;
await checkpointDuty(wc(member), { duty_id: held.duty_id, kind: 'note', message: 'Also include the customer email.' });
assert.equal(events.at(-1)[2].pn, 1, "the machine holding it is told a person wrote");
await checkpointDuty(wc(worker), { duty_id: held.duty_id, kind: 'checkpoint', message: 'Halfway.' });
assert.equal(events.at(-1)[2].pn, undefined, "the agent's own entries are not a person's note");
await assert.rejects(() => newNotes(wc({ kind: 'agent', projectId: 'board', defaultAgentId: 'someone-else' }), { duty_id: held.duty_id }), /not one you are holding/);
await assert.rejects(() => newNotes(wc(member), { duty_id: held.duty_id }));
const fresh = await newNotes(wc(worker), { duty_id: held.duty_id });
assert.deepEqual(fresh.notes.map(n => n.message), ['Also include the customer email.']);
assert.deepEqual((await newNotes(wc(worker), { duty_id: held.duty_id })).notes, [], 'shown once');
assert.equal((await completeDuty(wc(worker), { duty_id: held.duty_id, outcome_summary: 'Export with emails.' })).status, 'done', 'a note shown while working does not refuse the finish');
await assert.rejects(() => newNotes(wc(worker), { duty_id: held.duty_id }), /not one you are holding/);
console.log('Live notes passed: flagged to the holder, shown once while working, not repeated at the finish, and only to the agent holding the duty.');

// --- the board's Notes settings ------------------------------------------------------------------
const { runDueNoteReviews, failDuty } = await import('../functions/src/duties.js');
const { mergeProfile, updateProfile, proposeProfile } = await import('../functions/src/profile.js');
const { pollMachine } = await import('../functions/src/machines.js');
const tick = () => new Promise(done => setTimeout(done, 2)); // a later note is a later millisecond
// The function's clock: no caller at all.
const clockCtx = (s) => ({ store: s, cfg: {}, env: {}, publish: async (...e) => events.push(e) });

// Both off unless the owner says otherwise, merged key by key, and refused rather than clamped.
assert.equal(mergeProfile(null, { description: 'No notes settings' }).notes, undefined);
assert.deepEqual(mergeProfile(null, { notes: {} }).notes, { auto_suggest_hours: 0, delete_when_done: false });
assert.deepEqual(mergeProfile({ notes: { auto_suggest_hours: 6, delete_when_done: true } }, { notes: { delete_when_done: false } }).notes, { auto_suggest_hours: 6, delete_when_done: false });
assert.deepEqual(mergeProfile({ notes: { auto_suggest_hours: 6, delete_when_done: true } }, { notes: { auto_suggest_hours: 720 } }).notes, { auto_suggest_hours: 720, delete_when_done: true });
for (const notes of [{ auto_suggest_hours: -1 }, { auto_suggest_hours: 721 }, { auto_suggest_hours: 1.5 }, { auto_suggest_hours: '6' }, { auto_suggest_hours: null }, { delete_when_done: 'yes' }, { delete_when_done: 1 }, [], 'daily']) {
  assert.throws(() => mergeProfile(null, { notes }), /profile\.notes/);
}
const settings = testStore();
const sc = caller => ({ ...ctx(caller), store: settings.store });
await settings.store.putOne('projects', 'board', { owner_uid: 'owner', name: 'Settings' });
await settings.store.putOne('memberships', 'board:member', { uid: 'member', project_id: 'board' });
const boardRow = () => settings.table('projects').get('board');
await updateProfile(sc(human), { project_id: 'board', profile: { description: 'Nothing about notes' } });
assert.equal(boardRow().notes_auto_due_at, undefined, 'a save that never names notes leaves the clock unset');
const before = Date.now();
await updateProfile(sc(human), { project_id: 'board', profile: { notes: { auto_suggest_hours: 24 } } });
const stamped = boardRow().notes_auto_due_at;
assert.ok(stamped >= before && stamped <= Date.now(), 'turning it on makes a review due now');
await tick();
await updateProfile(sc(human), { project_id: 'board', profile: { notes: { auto_suggest_hours: 24, delete_when_done: true }, description: 'Same interval' } });
assert.equal(boardRow().notes_auto_due_at, stamped, 'a save that keeps the interval leaves the clock alone');
await updateProfile(sc(human), { project_id: 'board', runner: { parallel: 2 } });
assert.equal(boardRow().notes_auto_due_at, stamped);
await updateProfile(sc(human), { project_id: 'board', profile: { notes: { auto_suggest_hours: 6 } } });
assert.ok(boardRow().notes_auto_due_at > stamped, 'a new interval starts now');
await updateProfile(sc(human), { project_id: 'board', profile: { notes: { auto_suggest_hours: 0 } } });
assert.equal(boardRow().notes_auto_due_at, null, 'off clears it');
assert.deepEqual(boardRow().profile.notes, { auto_suggest_hours: 0, delete_when_done: true });
await assert.rejects(() => updateProfile(sc(member), { project_id: 'board', profile: { notes: { auto_suggest_hours: 1 } } }), /owner/);
await assert.rejects(() => updateProfile(sc(worker), { project_id: 'board', profile: { notes: { auto_suggest_hours: 1 } } }));
await settings.store.putOne('duties', 'setup-1', { project_id: 'board', owner_uid: 'owner', kind: 'setup', status: 'active', assigned_agent_id: 'reviewer', title: 'Setup', brief: 'Set up', created_at: 1 });
await proposeProfile(sc(worker), { duty_id: 'setup-1', test_command: 'npm test', notes: { auto_suggest_hours: 1, delete_when_done: false } });
assert.equal(boardRow().profile.test_command, 'npm test');
assert.deepEqual(boardRow().profile.notes, { auto_suggest_hours: 0, delete_when_done: true }, 'a setup duty cannot change the Notes settings');
assert.equal(boardRow().notes_auto_due_at, null);
console.log('Notes settings passed: off by default, merged key by key, out-of-range refused, the clock stamped and cleared only when the interval changes, owner only, and out of reach of setup duties.');

// --- automatic suggestions -------------------------------------------------------------------------
const auto = testStore();
const ac = caller => ({ ...ctx(caller), store: auto.store });
const autoWorker = { kind: 'agent', projectId: 'auto', defaultAgentId: 'reviewer' };
const autoRow = () => auto.table('projects').get('auto');
const reviewsOn = (t, board) => [...t.table('duties').values()].filter(d => d.project_id === board && d.kind === 'note_review');
await auto.store.putOne('projects', 'auto', { owner_uid: 'owner', name: 'Automatic' });
const unchangedRow = structuredClone(autoRow());
assert.deepEqual(await runDueNoteReviews(clockCtx(auto.store), { now: Date.now() + 1e9 }), { filed: 0, checked: 0 });
assert.deepEqual(autoRow(), unchangedRow, 'nothing due, nothing written');

await updateProfile(ac(human), { project_id: 'auto', profile: { notes: { auto_suggest_hours: 24 } } });
let now = autoRow().notes_auto_due_at;
assert.deepEqual(await runDueNoteReviews(clockCtx(auto.store), { now: now - 1 }), { filed: 0, checked: 0 }, 'not due a millisecond early');
assert.deepEqual(await runDueNoteReviews(clockCtx(auto.store), { now }), { filed: 0, checked: 1 });
assert.equal(autoRow().notes_auto_due_at, now + 24 * 3600e3, 'no notes: the clock moves on a day');
assert.equal(reviewsOn(auto, 'auto').length, 0);

const autoNotes = [];
for (const title of ['Linked already', 'Export', 'Import']) { await tick(); autoNotes.push((await createNote(ac(human), { project_id: 'auto', title, brief: title })).duty_id); }
// The first has a current suggestion from some earlier review.
await auto.store.putOne('duties', 'earlier-suggestion', { project_id: 'auto', owner_uid: 'owner', kind: 'work', status: 'needs_decision', approval_required: true, title: 'Earlier', brief: 'Earlier', source_note_id: autoNotes[0], source_note_ids: [autoNotes[0]], source_note_rounds: { [autoNotes[0]]: 'initial' }, created_at: Date.now() });
await auto.store.putOne('duties', autoNotes[0], { ...auto.table('duties').get(autoNotes[0]), suggestion_ids: ['earlier-suggestion'] });
now = autoRow().notes_auto_due_at;
events.length = 0;
assert.deepEqual(await runDueNoteReviews(clockCtx(auto.store), { now }), { filed: 1, checked: 1 });
const [firstAuto] = reviewsOn(auto, 'auto');
assert.equal(firstAuto.status, 'queued');
assert.equal(firstAuto.review_scope, 'board');
assert.equal(firstAuto.approval_required, false);
assert.deepEqual(firstAuto.source_note_ids, autoNotes.slice(1));
assert.equal(firstAuto.api_ref, 'notes-review:auto:initial');
assert.equal(firstAuto.title, 'Suggest duties from 2 notes');
assert.match(firstAuto.brief, /^The board started this review by itself/);
assert.equal(autoRow().notes_review_duty_id, firstAuto.key);
assert.equal(autoRow().notes_reviewed_through, auto.table('duties').get(autoNotes[2]).created_at);
assert.equal(autoRow().notes_auto_due_at, now + 24 * 3600e3);
assert.ok(events.some(e => e[2].t === 'duty' && e[2].id === firstAuto.key && e[2].status === 'queued'));
assert.ok(events.some(e => e[2].t === 'notes'));
assert.equal((await listNotes(ac(human), { project_id: 'auto' })).review.id, firstAuto.key);
// The review the clock started is the same review a person starts, and its suggestions still wait for a person.
await claimDuty(ac(autoWorker), { duty_id: firstAuto.key });
const autoSuggestion = await suggestDuty(ac(autoWorker), { title: 'Export CSV', brief: 'From the export note.', source_note_ids: [autoNotes[1]] });
assert.equal(auto.table('duties').get(autoSuggestion.duty_id).approval_required, true);
assert.equal(auto.table('duties').get(autoSuggestion.duty_id).status, 'needs_decision');

// Due again while that review is running: nothing new, and the clock moves on.
now = autoRow().notes_auto_due_at;
assert.deepEqual(await runDueNoteReviews(clockCtx(auto.store), { now }), { filed: 0, checked: 1 });
assert.equal(autoRow().notes_auto_due_at, now + 24 * 3600e3);
assert.equal(reviewsOn(auto, 'auto').length, 1);

// The review made nothing from 'Import'. It stays ready for a person, but the clock does not loop on it.
await completeDuty(ac(autoWorker), { duty_id: firstAuto.key, outcome_summary: 'Suggested an export; nothing for import yet.' });
assert.equal((await listNotes(ac(human), { project_id: 'auto' })).notes.find(n => n.id === autoNotes[2]).has_suggestions, false);
now = autoRow().notes_auto_due_at;
assert.deepEqual(await runDueNoteReviews(clockCtx(auto.store), { now }), { filed: 0, checked: 1 });
assert.equal(reviewsOn(auto, 'auto').length, 1, 'a note a review made nothing from is not reviewed again by the clock');
// Nor one whose suggestion was deleted.
await deleteDuty(ac(human), { duty_id: autoSuggestion.duty_id });
now = autoRow().notes_auto_due_at;
assert.deepEqual(await runDueNoteReviews(clockCtx(auto.store), { now }), { filed: 0, checked: 1 });
assert.equal(reviewsOn(auto, 'auto').length, 1, 'a note whose suggestion was deleted is not reviewed again by the clock');

// A new note is reviewed on its own.
await tick();
const laterNote = (await createNote(ac(human), { project_id: 'auto', title: 'Dark mode', brief: 'Later idea' })).duty_id;
now = autoRow().notes_auto_due_at;
assert.deepEqual(await runDueNoteReviews(clockCtx(auto.store), { now }), { filed: 1, checked: 1 });
const secondAuto = reviewsOn(auto, 'auto').find(r => r.key !== firstAuto.key);
assert.deepEqual(secondAuto.source_note_ids, [laterNote]);
assert.equal(secondAuto.api_ref, `notes-review:auto:${firstAuto.key}`);
await claimDuty(ac(autoWorker), { duty_id: secondAuto.key });
await completeDuty(ac(autoWorker), { duty_id: secondAuto.key, outcome_summary: 'Nothing yet.' });

// A person's review moves the mark too.
await tick();
await createNote(ac(human), { project_id: 'auto', title: 'Reviewed by hand', brief: 'A person asks' });
const byHand = await processNote(ac(human), { project_id: 'auto' });
assert.equal(autoRow().notes_reviewed_through, Math.max(...[...auto.table('duties').values()].filter(d => d.status === 'note').map(d => d.created_at)));
await claimDuty(ac(autoWorker), { duty_id: byHand.duty_id });
await completeDuty(ac(autoWorker), { duty_id: byHand.duty_id, outcome_summary: 'Nothing.' });
now = autoRow().notes_auto_due_at;
assert.deepEqual(await runDueNoteReviews(clockCtx(auto.store), { now }), { filed: 0, checked: 1 });
assert.equal(reviewsOn(auto, 'auto').length, 3, 'notes a person had reviewed are not reviewed again by the clock');

// The clock and a person in the same round: one review, the person's, and the board row keeps it.
await tick();
await createNote(ac(human), { project_id: 'auto', title: 'Raced', brief: 'Both at once' });
now = autoRow().notes_auto_due_at;
const ensure = auto.store.ensureUniqueIndex;
let personsReview = null;
auto.store.ensureUniqueIndex = async (...args) => {
  // The clock asks for the index just before its write: a person presses Suggest duties right then.
  if (!personsReview) { personsReview = 'pending'; personsReview = await processNote(ac(human), { project_id: 'auto' }); }
  return ensure(...args);
};
assert.deepEqual(await runDueNoteReviews(clockCtx(auto.store), { now }), { filed: 0, checked: 1 });
auto.store.ensureUniqueIndex = ensure;
assert.equal(reviewsOn(auto, 'auto').length, 4, 'one review between them');
assert.equal(autoRow().notes_review_duty_id, personsReview.duty_id, "the clock's own write does not undo the person's");
assert.equal(autoRow().notes_auto_due_at, now + 24 * 3600e3);
console.log('Automatic suggestions passed: due only when stamped, one review of unreviewed notes, approval kept, nothing while one runs, no loop on reviewed or deleted suggestions, new notes alone, a person\'s review moves the mark, and one review when both start at once.');

// A backlog is worked through 50 notes an hour, within a run's datastore calls.
const backlog = testStore();
const bc = caller => ({ ...ctx(caller), store: backlog.store });
const backlogWorker = { kind: 'agent', projectId: 'backlog', defaultAgentId: 'reviewer' };
await backlog.store.putOne('projects', 'backlog', { owner_uid: 'owner', name: 'Backlog', profile: { notes: { auto_suggest_hours: 168 } }, notes_auto_due_at: 1000 });
for (let i = 0; i < 60; i++) await backlog.store.putOne('duties', `bn-${String(i).padStart(2, '0')}`, { project_id: 'backlog', owner_uid: 'owner', kind: 'note', status: 'note', title: `Note ${i}`, brief: 'Context', created_at: 100 + i });
const counter = countCalls(backlog.store);
assert.deepEqual(await runDueNoteReviews(clockCtx(backlog.store), { now: 5000 }), { filed: 1, checked: 1 });
const calls = counter.calls;
assert.ok(calls < 150, `a review of 50 notes made ${calls} datastore calls`);
counter.stop();
const [bigReview] = reviewsOn(backlog, 'backlog');
assert.equal(bigReview.source_note_ids.length, 50);
assert.equal(bigReview.source_note_ids.at(-1), 'bn-49');
assert.equal(backlog.table('projects').get('backlog').notes_auto_due_at, 5000 + 3600e3, 'the rest an hour later, not a week');
await claimDuty(bc(backlogWorker), { duty_id: bigReview.key });
await completeDuty(bc(backlogWorker), { duty_id: bigReview.key, outcome_summary: 'Nothing.' });
assert.deepEqual(await runDueNoteReviews(clockCtx(backlog.store), { now: 5000 + 3600e3 }), { filed: 1, checked: 1 });
const rest = reviewsOn(backlog, 'backlog').find(r => r.key !== bigReview.key);
assert.deepEqual(rest.source_note_ids, Array.from({ length: 10 }, (_, i) => `bn-${50 + i}`));
assert.equal(backlog.table('projects').get('backlog').notes_auto_due_at, 5000 + 3600e3 + 168 * 3600e3);
// Notes that share the millisecond where a batch is cut wait together for the next one.
const tied = testStore();
await tied.store.putOne('projects', 'tied', { owner_uid: 'owner', name: 'Tied', profile: { notes: { auto_suggest_hours: 1 } }, notes_auto_due_at: 1 });
for (let i = 0; i < 52; i++) await tied.store.putOne('duties', `tn-${String(i).padStart(2, '0')}`, { project_id: 'tied', owner_uid: 'owner', kind: 'note', status: 'note', title: `Tied ${i}`, brief: 'Context', created_at: i < 49 ? 100 + i : 500 });
await runDueNoteReviews(clockCtx(tied.store), { now: 10 });
assert.equal(reviewsOn(tied, 'tied')[0].source_note_ids.length, 49);
assert.equal(tied.table('projects').get('tied').notes_reviewed_through, 148);

// A board at its limit of unfinished duties files nothing and keeps its mark.
const full = testStore();
await full.store.putOne('projects', 'full', { owner_uid: 'owner', name: 'Full', profile: { notes: { auto_suggest_hours: 6 } }, notes_auto_due_at: 1 });
await full.store.putOne('duties', 'full-note', { project_id: 'full', owner_uid: 'owner', kind: 'note', status: 'note', title: 'Waiting', brief: 'Context', created_at: 5 });
for (let i = 0; i < 500; i++) await full.store.putOne('duties', `open-${i}`, { project_id: 'full', owner_uid: 'owner', kind: 'work', status: 'queued', title: 'Open', brief: 'Open', created_at: 10 + i });
assert.deepEqual(await runDueNoteReviews(clockCtx(full.store), { now: 100 }), { filed: 0, checked: 1 });
assert.equal(reviewsOn(full, 'full').length, 0);
assert.equal(full.table('projects').get('full').notes_reviewed_through, undefined);
assert.equal(full.table('projects').get('full').notes_auto_due_at, 100 + 6 * 3600e3);

// Turned off after the stamp was written: the stamp goes, and nothing is filed.
const stale = testStore();
await stale.store.putOne('projects', 'stale', { owner_uid: 'owner', name: 'Stale', profile: { notes: { auto_suggest_hours: 0 } }, notes_auto_due_at: 1 });
await stale.store.putOne('duties', 'stale-note', { project_id: 'stale', owner_uid: 'owner', kind: 'note', status: 'note', title: 'Waiting', brief: 'Context', created_at: 5 });
assert.deepEqual(await runDueNoteReviews(clockCtx(stale.store), { now: 100 }), { filed: 0, checked: 1 });
assert.equal(stale.table('projects').get('stale').notes_auto_due_at, null);
assert.equal(reviewsOn(stale, 'stale').length, 0);

// A machine's poll is the clock's fallback: it files a due review, and asks nothing of a board that is not due.
const polled = testStore();
const pc = caller => ({ ...ctx(caller), store: polled.store });
const machine = { kind: 'agent', projectId: 'polled', machineId: 'm1', ownerUid: 'owner', agentPrefix: 'machine', defaultAgentId: 'machine/1', machineRow: { name: 'M', cli_version: '2.39.0' } };
await polled.store.putOne('projects', 'polled', { owner_uid: 'owner', name: 'Polled', profile: { notes: { auto_suggest_hours: 24 } }, notes_auto_due_at: Date.now() - 1000 });
await polled.store.putOne('machine_links', 'polled:m1', { project_id: 'polled', machine_id: 'm1', owner_uid: 'owner', agent_prefix: 'machine' });
await polled.store.putOne('duties', 'polled-note', { project_id: 'polled', owner_uid: 'owner', kind: 'note', status: 'note', title: 'Polled', brief: 'Context', created_at: 5 });
const firstPoll = await pollMachine(pc(machine), {});
assert.equal(reviewsOn(polled, 'polled').length, 1);
assert.ok(firstPoll.boards[0].runnable.some(d => d.kind === 'note_review'), 'and the machine sees it in the same poll');
const asked = [];
const query = polled.store.query, get = polled.store.get;
polled.store.query = async (c, req) => { asked.push(`${c}:${(req.where || []).map(w => w.field).join(',')}`); return query(c, req); };
polled.store.get = async (c, k) => { asked.push(`get:${c}`); return get(c, k); };
await pollMachine(pc(machine), {});
polled.store.query = query; polled.store.get = get;
assert.ok(!asked.some(a => a.startsWith('projects:') || a === 'get:projects' || /created_at/.test(a)), `a poll of a board not due asked: ${asked.join('; ')}`);
assert.equal(reviewsOn(polled, 'polled').length, 1);
console.log(`Automatic backlog passed: 50 notes per review in ${calls} datastore calls (under 150), the rest an hour later, ties wait together, a full board waits with its mark, a stale stamp is cleared, and a machine's poll is the fallback.`);

// --- delete a note when its work is done ---------------------------------------------------------
async function tidyBoard({ on = true } = {}) {
  const t = testStore();
  const blobs = [];
  const c = caller => ({ ...ctx(caller), store: t.store, cfg: { blobInstance: 'files' }, env: { blob: { delete: async (_, ids) => { blobs.push(...ids); } } } });
  const agent = { kind: 'agent', projectId: 'tidy', defaultAgentId: 'reviewer' };
  await t.store.putOne('projects', 'tidy', { owner_uid: 'owner', name: 'Tidy' });
  await updateProfile(c(human), { project_id: 'tidy', profile: { notes: { delete_when_done: on } } });
  const board = {
    t, c, agent, blobs,
    note: async (title) => (await createNote(c(human), { project_id: 'tidy', title, brief: title })).duty_id,
    // A person's review, the suggestions it makes ([title, source ids] pairs), and the review finished.
    review: async (...proposals) => {
      const review = await processNote(c(human), { project_id: 'tidy' });
      await claimDuty(c(agent), { duty_id: review.duty_id });
      const ids = [];
      for (const [title, sources] of proposals) ids.push((await suggestDuty(c(agent), { title, brief: title, source_note_ids: sources })).duty_id);
      await completeDuty(c(agent), { duty_id: review.duty_id, outcome_summary: 'Suggested.' });
      return { review: review.duty_id, ids };
    },
    approve: (id) => resolveDuty(c(human), { duty_id: id, approve: true, resolution_text: 'Approved' }),
    complete: async (id) => { await claimDuty(c(agent), { duty_id: id }); return completeDuty(c(agent), { duty_id: id, outcome_summary: 'Done.' }); },
    fail: async (id) => { await claimDuty(c(agent), { duty_id: id }); return failDuty(c(agent), { duty_id: id, reason: 'Could not.' }); },
    exists: (id) => t.table('duties').has(id),
  };
  return board;
}

// Off: the note stays.
{
  const b = await tidyBoard({ on: false });
  const n = await b.note('Keep me');
  const { ids: [s] } = await b.review(['From the note', [n]]);
  await b.approve(s);
  await b.complete(s);
  assert.ok(b.exists(n), 'with the setting off, a note outlives its work');
}
// On: the note goes with its thread, files and links; the duty keeps its provenance and says what went.
{
  const b = await tidyBoard();
  const n = await b.note('Export idea');
  const other = await b.note('Format idea');
  const idle = await b.note('Nothing from it');
  await checkpointDuty(b.c(human), { duty_id: n, kind: 'note', message: 'More on the export.' });
  await b.t.store.putOne('attachments', 'att-1', { duty_id: n, project_id: 'tidy', owner_uid: 'owner', blob_id: 'blob-1', name: 'sketch.png' });
  const { review, ids: [s, waiting] } = await b.review(['Export in CSV', [n, other]], ['Format later', [other]]);
  assert.ok(b.exists(n) && b.exists(other) && b.exists(idle), 'finishing the review itself deletes nothing, not even a note it made nothing from');
  assert.deepEqual(b.t.table('duties').get(review).source_note_ids, [n, other, idle]);
  await b.approve(s);
  events.length = 0;
  assert.equal((await b.complete(s)).status, 'done');
  assert.ok(!b.exists(n), 'the note whose work is done is deleted');
  assert.ok(b.exists(other), 'a note with another duty still open is kept');
  assert.ok(![...b.t.table('threads').values()].some(e => e.duty_id === n), 'with its thread');
  assert.ok(!b.t.table('attachments').has('att-1') && b.blobs.includes('blob-1'), 'and its files');
  assert.ok(![...b.t.table('note_sources').values()].some(r => r.note_id === n), 'and its links');
  assert.deepEqual(b.t.table('duties').get(s).source_note_ids, [n, other], 'the finished duty keeps where it came from');
  const said = [...b.t.table('threads').values()].find(e => e.duty_id === s && e.author_id === 'DutyBoard');
  assert.match(said.message, /“Export idea”/);
  assert.doesNotMatch(said.message, /Format idea/);
  assert.deepEqual(said.metadata.removed_note_ids, [n]);
  assert.ok(events.some(e => e[2].t === 'notes'));
  assert.ok(events.some(e => e[2].t === 'duty' && e[2].id === n && e[2].status === 'deleted'));
  assert.equal(events.filter(e => e[2].t === 'duty' && e[2].id === s && e[2].status === 'done').length, 1, 'the finish, and its webhook, are announced once');
  // The other note goes when its own work is done.
  await b.approve(waiting);
  await b.complete(waiting);
  assert.ok(!b.exists(other));
}
// Two duties from one note: kept while either is open; gone once both ended and one was done.
{
  const b = await tidyBoard();
  const n = await b.note('Two ideas');
  const { ids: [first, second] } = await b.review(['First', [n]], ['Second', [n]]);
  await b.approve(first);
  await b.approve(second);
  await b.complete(first);
  assert.ok(b.exists(n), 'kept while a sibling is still queued');
  await b.complete(second);
  assert.ok(!b.exists(n), 'deleted when the second is done');
}
{
  const b = await tidyBoard();
  const n = await b.note('One approved, one rejected');
  const { ids: [first, second] } = await b.review(['Approved', [n]], ['Rejected', [n]]);
  await b.approve(first);
  await b.complete(first);
  assert.ok(b.exists(n), 'kept while a sibling waits for approval');
  await cancelDuty(b.c(human), { duty_id: second, reason: 'Reject suggestion' });
  assert.ok(!b.exists(n), 'deleted when the sibling is rejected after the first was done');
}
{
  const b = await tidyBoard();
  const n = await b.note('One failed, one done');
  const { ids: [first, second] } = await b.review(['Fails', [n]], ['Works', [n]]);
  await b.approve(first);
  await b.approve(second);
  await b.fail(first);
  assert.ok(b.exists(n));
  await b.complete(second);
  assert.ok(!b.exists(n), 'deleted when the other is done after one failed');
}
{
  const b = await tidyBoard();
  const n = await b.note('Only failed');
  const { ids: [s] } = await b.review(['Fails', [n]]);
  await b.approve(s);
  await b.fail(s);
  assert.ok(b.exists(n), 'a note whose only work failed is kept');
  const rejected = await b.note('Only rejected');
  const { ids: [r] } = await b.review(['Rejected', [rejected]]);
  await cancelDuty(b.c(human), { duty_id: r, reason: 'Reject suggestion' });
  assert.ok(b.exists(rejected), 'a note whose only suggestion was rejected is kept');
}
// Kept when a person cleared its link after the suggestion, or a running review was given it.
{
  const b = await tidyBoard();
  const n = await b.note('Cleared');
  const { ids: [s] } = await b.review(['Before the clear', [n]]);
  await b.approve(s);
  await clearNoteSuggestions(b.c(human), { note_id: n });
  await b.complete(s);
  assert.ok(b.exists(n), 'a note whose link was cleared is kept');
}
{
  const b = await tidyBoard();
  const n = await b.note('Under review');
  const { ids: [s] } = await b.review(['Done while reviewed', [n]]);
  await b.approve(s);
  await b.t.store.putOne('duties', 'running-review', { project_id: 'tidy', owner_uid: 'owner', kind: 'note_review', status: 'queued', review_scope: 'board', title: 'Review', brief: 'Review', source_note_id: n, source_note_ids: [n], created_at: Date.now() });
  await b.t.store.putOne('projects', 'tidy', { ...b.t.table('projects').get('tidy'), notes_review_duty_id: 'running-review' });
  await b.complete(s);
  assert.ok(b.exists(n), 'a note a running review was given is kept');
}
// Finished by hand is the same as duty_complete.
{
  const b = await tidyBoard();
  const n = await b.note('By hand');
  const { ids: [s] } = await b.review(['Moved to done', [n]]);
  await b.approve(s);
  await updateDuty(b.c(human), { duty_id: s, status: 'done' });
  assert.ok(!b.exists(n), 'moving a duty to done by hand deletes its note');
}
// A clean-up that fails leaves the note and never fails the finish; missing and non-note sources are skipped.
{
  const b = await tidyBoard();
  const n = await b.note('Survives a failure');
  const { ids: [s] } = await b.review(['Finish anyway', [n]]);
  await b.approve(s);
  // A note is deleted in a transaction with its lock (note-write.js): that is the write that fails.
  const commit = b.t.store.transaction;
  b.t.store.transaction = async (ops) => { if (ops.some((op) => op.op === 'delete' && op.collection === 'duties' && op.key === n)) throw new Error('datastore unavailable'); return commit(ops); };
  assert.equal((await b.complete(s)).status, 'done');
  b.t.store.transaction = commit;
  assert.ok(b.exists(n), 'the note stays when its removal fails');
  assert.equal(b.t.table('duties').get(s).status, 'done');

  const kept = await b.note('Kept source');
  const gone = await b.note('Deleted source');
  const { ids: [multi] } = await b.review(['Three sources', [kept, gone]]);
  await b.approve(multi);
  await deleteDuty(b.c(human), { duty_id: gone });
  await b.t.store.putOne('duties', 'plain-work', { project_id: 'tidy', owner_uid: 'owner', kind: 'work', status: 'queued', title: 'Not a note', brief: 'Work', created_at: Date.now() });
  const row = b.t.table('duties').get(multi);
  await b.t.store.putOne('duties', multi, { ...row, source_note_ids: [...row.source_note_ids, 'plain-work'] });
  assert.equal((await b.complete(multi)).status, 'done');
  assert.ok(!b.exists(kept), 'the source that is still a note is judged and deleted');
  assert.ok(b.exists('plain-work'), 'a source that is not a note is never deleted');
}
console.log('Delete when done passed: off keeps notes, on deletes the note with its thread, files and links, reviews delete nothing, siblings keep it until all end with one done, cleared links and running reviews keep it, by-hand finishes count, and a failed clean-up never fails the finish.');

// --- the gaps QA found in the clock and in delete-when-done ---------------------------------------
const { createProject } = await import('../functions/src/projects.js');
const { DUTY_DELETIONS, sweepDutyDeletions, sweepNoteCleanups } = await import('../functions/src/duties.js');
const saidOn = (t, duty) => [...t.table('threads').values()].filter(e => e.duty_id === duty && e.author_id === 'DutyBoard');
/** Run `fn` with every datastore call on `store` counted; answers the count. */
async function callsDuring(store, fn) {
  let calls = 0;
  const original = { ...store };
  for (const [name, method] of Object.entries(original)) {
    // A real store answers an empty getMany without a call (functions/src/store.js).
    store[name] = async (...args) => { if (!(name === 'getMany' && !args[1].length)) calls++; return method(...args); };
  }
  try { await fn(); } finally { Object.assign(store, original); }
  return calls;
}

// 1. A board made with automatic reviews already on is due at once, as when its owner turns them on later.
{
  const t = testStore();
  const c = caller => ({ ...ctx(caller), store: t.store });
  const before = Date.now();
  const made = await createProject(c(human), { name: 'Made on', profile: { workspace: 'files', type: 'other', notes: { auto_suggest_hours: 6 } } });
  const row = t.table('projects').get(made.project_id);
  assert.ok(row.notes_auto_due_at >= before && row.notes_auto_due_at <= Date.now(), 'a board made with an interval is due now');
  await t.store.putOne('duties', 'made-note', { project_id: made.project_id, owner_uid: 'owner', kind: 'note', status: 'note', title: 'Waiting', brief: 'Context', created_at: 5 });
  assert.deepEqual(await runDueNoteReviews(clockCtx(t.store), { now: Date.now() + 1000 }), { filed: 1, checked: 1 });
  const off = await createProject(c(human), { name: 'Made off', profile: { workspace: 'files', type: 'other', notes: { auto_suggest_hours: 0 } } });
  assert.equal(t.table('projects').get(off.project_id).notes_auto_due_at, undefined, 'one made with it off is never due');
  const plain = await createProject(c(human), { name: 'Made plain' });
  assert.equal(t.table('projects').get(plain.project_id).notes_auto_due_at, undefined);
}

// 2. A board whose turn throws waits an hour, so two such boards cannot take every turn from the rest.
{
  const t = testStore();
  for (const [key, due] of [['broken-a', 1], ['broken-b', 2], ['healthy', 3]]) {
    await t.store.putOne('projects', key, { owner_uid: 'owner', name: key, profile: { notes: { auto_suggest_hours: 24 } }, notes_auto_due_at: due });
    await t.store.putOne('duties', `${key}-note`, { project_id: key, owner_uid: 'owner', kind: 'note', status: 'note', title: 'Waiting', brief: 'Context', created_at: 1 });
  }
  const query = t.store.query;
  t.store.query = async (c, req) => {
    if (c === 'duties' && (req.where || []).some(w => w.field === 'project_id' && String(w.value).startsWith('broken'))) throw new Error('notes unreadable');
    return query(c, req);
  };
  const logged = [];
  const log = console.log;
  console.log = (...args) => logged.push(args.join(' '));
  try {
    for (let i = 0; i < 5; i++) await runDueNoteReviews(clockCtx(t.store), { now: 100 + i });
  } finally {
    console.log = log;
    t.store.query = query;
  }
  assert.equal(reviewsOn(t, 'healthy').length, 1, 'the healthy board gets its turn');
  assert.equal(t.table('projects').get('broken-a').notes_auto_due_at, 100 + 3600e3, 'a failed turn is tried again an hour later');
  assert.equal(t.table('projects').get('broken-b').notes_auto_due_at, 100 + 3600e3);
  assert.ok(logged.some(l => /broken-a/.test(l) && /notes unreadable/.test(l)), 'and the failure is logged');
  assert.deepEqual(await runDueNoteReviews(clockCtx(t.store), { now: 100 + 3600e3 }), { filed: 2, checked: 2 }, 'and reviewed once it works');
}

// 3. A backlog whose review is still open when the clock comes back: an hour more, not a whole interval.
{
  const t = testStore();
  await t.store.putOne('projects', 'slow', { owner_uid: 'owner', name: 'Slow', profile: { notes: { auto_suggest_hours: 168 } }, notes_auto_due_at: 1000 });
  for (let i = 0; i < 60; i++) await t.store.putOne('duties', `sn-${String(i).padStart(2, '0')}`, { project_id: 'slow', owner_uid: 'owner', kind: 'note', status: 'note', title: `Note ${i}`, brief: 'Context', created_at: 100 + i });
  await runDueNoteReviews(clockCtx(t.store), { now: 5000 });
  const slowRow = () => t.table('projects').get('slow');
  let at = 5000 + 3600e3;
  assert.equal(slowRow().notes_auto_due_at, at);
  assert.deepEqual(await runDueNoteReviews(clockCtx(t.store), { now: at }), { filed: 0, checked: 1 });
  assert.equal(slowRow().notes_auto_due_at, at + 3600e3, 'notes still wait behind the running review: an hour, not a week');
  const [first] = reviewsOn(t, 'slow');
  await t.store.putOne('duties', first.key, { ...first, status: 'done' });
  at += 3600e3;
  assert.deepEqual(await runDueNoteReviews(clockCtx(t.store), { now: at }), { filed: 1, checked: 1 }, 'once it ends, the rest are reviewed');
  assert.equal(slowRow().notes_auto_due_at, at + 168 * 3600e3);
  at += 168 * 3600e3;
  assert.deepEqual(await runDueNoteReviews(clockCtx(t.store), { now: at }), { filed: 0, checked: 1 });
  assert.equal(slowRow().notes_auto_due_at, at + 168 * 3600e3, 'a running review with nothing waiting behind it: the whole interval');
}

// 4. A finish judges ten notes; the clock takes the rest, ten a run, each within a run's datastore calls.
{
  const b = await tidyBoard();
  const ids = [];
  for (let i = 0; i < 50; i++) ids.push(await b.note(`Broad ${i}`));
  const { ids: [s] } = await b.review(['From fifty notes', ids]);
  await b.approve(s);
  await claimDuty(b.c(b.agent), { duty_id: s });
  const finishCalls = await callsDuring(b.t.store, () => completeDuty(b.c(b.agent), { duty_id: s, outcome_summary: 'Done.' }));
  assert.equal(b.t.table('duties').get(s).status, 'done');
  assert.ok(finishCalls < 250, `finishing a duty from 50 notes made ${finishCalls} datastore calls`);
  assert.deepEqual(ids.filter(id => !b.exists(id)), ids.slice(0, 10), 'ten notes go with the finish');
  assert.deepEqual(saidOn(b.t, s).map(e => e.metadata.removed_note_ids), [ids.slice(0, 10)]);
  assert.equal(b.t.table('note_cleanups').size, 40, 'the rest wait for the clock');
  const clockCalls = [];
  for (let run = 0; run < 4; run++) clockCalls.push(await callsDuring(b.t.store, () => sweepNoteCleanups(clockCtx(b.t.store), Date.now())));
  assert.ok(clockCalls.every(n => n < 250), `the clock's runs made ${clockCalls.join(', ')} datastore calls`);
  assert.deepEqual(ids.filter(b.exists), [], 'the clock removed the rest');
  assert.equal(b.t.table('note_cleanups').size, 0);
  assert.deepEqual(saidOn(b.t, s).flatMap(e => e.metadata.removed_note_ids).sort(), [...ids].sort(), 'each named once, on the duty that was done');
  assert.equal(await sweepNoteCleanups(clockCtx(b.t.store), Date.now()), 0, 'and nothing is left to do');
  console.log(`Fifty notes passed: the finish made ${finishCalls} datastore calls and the clock's runs ${clockCalls.join(', ')}.`);
}
// 4. The thread entry is written before the removals, and a note whose removal failed is tried again, once.
{
  const b = await tidyBoard();
  const ids = [await b.note('First'), await b.note('Second'), await b.note('Third')];
  const { ids: [s] } = await b.review(['From three', ids]);
  await b.approve(s);
  // A note is deleted in a transaction with its lock (note-write.js): that is the write that fails.
  const commit = b.t.store.transaction;
  b.t.store.transaction = async (ops) => { if (ops.some((op) => op.op === 'delete' && op.collection === 'duties' && op.key === ids[1])) throw new Error('cut off'); return commit(ops); };
  assert.equal((await b.complete(s)).status, 'done');
  b.t.store.transaction = commit;
  assert.deepEqual(saidOn(b.t, s).map(e => e.metadata.removed_note_ids), [ids], 'the entry was written before the removals began');
  assert.deepEqual(ids.map(b.exists), [false, true, false], 'one removal failing does not stop the others');
  const retry = b.t.table('note_cleanups').get(ids[1]);
  assert.ok(retry.due_at > Date.now() + 3500e3, 'the clock tries it again in an hour');
  assert.equal(await sweepNoteCleanups(clockCtx(b.t.store), Date.now()), 0, 'not before');
  assert.equal(await sweepNoteCleanups(clockCtx(b.t.store), retry.due_at), 1);
  assert.ok(!b.exists(ids[1]));
  assert.equal(saidOn(b.t, s).length, 1, 'and it is not said twice');
}
// QA's reproductions (sent back on 7531497): a note's links outlive any part of its removal that was cut
// short, so every retry judges it afresh from all of them.
/** A store whose calls start failing at the `from`-th, as when a run's calls run out; `restore()` mends it. */
function cutOff(store, from) {
  const original = { ...store };
  let n = 0;
  const log = [];
  for (const [name, method] of Object.entries(original)) {
    store[name] = async (...args) => {
      n++;
      log.push(`${name}:${typeof args[0] === 'string' ? args[0] : (args[0] || []).map((op) => op.collection).join('+')}`);
      if (n >= from) throw new Error('the run is out of calls');
      return method(...args);
    };
  }
  return { log, restore: () => Object.assign(store, original) };
}
/** Two notes and one suggestion from both, approved: the second note's link is a note_sources row. */
async function twoNoteWork() {
  const b = await tidyBoard();
  const ids = [await b.note('Primary'), await b.note('Secondary')];
  const { ids: [s] } = await b.review(['From both', ids]);
  await b.approve(s);
  await claimDuty(b.c(b.agent), { duty_id: s });
  return { b, ids, s };
}
/** Run the clock until nothing waits, as the next hours of runs would. */
async function drain(b) {
  for (let run = 0; run < 5 && (b.t.table('note_cleanups').size || b.t.table(DUTY_DELETIONS).size); run++) {
    const now = Date.now() + 3 * 3600e3;
    await sweepDutyDeletions(clockCtx(b.t.store), now);
    await sweepNoteCleanups(clockCtx(b.t.store), now);
  }
  assert.equal(b.t.table(DUTY_DELETIONS).size, 0);
}
const linksOf = (b, id) => [...b.t.table('note_sources').values()].filter((r) => r.note_id === id || r.duty_id === id);
const namedGone = (b) => [...b.t.table('threads').values()].filter((e) => e.author_id === 'DutyBoard').flatMap((e) => (e.metadata && e.metadata.removed_note_ids) || []);
// Work reopened before a deletion is accepted keeps the note, its links and its original history.
{
  const { b, ids, s } = await twoNoteWork();
  await checkpointDuty(b.c(human), { duty_id: ids[1], message: 'Original note history.' });
  // A note is deleted in a transaction with its lock (note-write.js): that is the write that fails.
  const commit = b.t.store.transaction;
  b.t.store.transaction = async (ops) => { if (ops.some((op) => op.op === 'delete' && op.collection === 'duties' && op.key === ids[1])) throw new Error('note delete failed'); return commit(ops); };
  await completeDuty(b.c(b.agent), { duty_id: s, outcome_summary: 'Done.' });
  b.t.store.transaction = commit;
  assert.ok(b.exists(ids[1]));
  assert.equal(linksOf(b, ids[1]).length, 1, 'the note still has its link to the work');
  const waiting = b.t.table('note_cleanups').get(ids[1]);
  await updateDuty(b.c(human), { duty_id: s, status: 'queued' });
  assert.equal(await sweepNoteCleanups(clockCtx(b.t.store), waiting.due_at + 1), 0);
  assert.ok(b.exists(ids[1]), 'the retry finds the reopened work and keeps the note');
  assert.ok([...b.t.table('threads').values()].some((entry) => entry.duty_id === ids[1] && entry.message === 'Original note history.'));
  assert.equal(b.t.table('duties').get(s).status, 'queued');
  assert.ok(!b.t.table('note_cleanups').has(ids[1]));
  const kept = saidOn(b.t, s).find((e) => e.metadata.kept_note_ids);
  assert.deepEqual(kept && kept.metadata.kept_note_ids, [ids[1]], 'and says on the duty that it stayed after all');
  await b.complete(s);
  assert.ok(!b.exists(ids[1]), 'and goes when that work is done again');
  assert.deepEqual(linksOf(b, ids[1]), []);
}
// Finding 2: every call after the failed delete fails too, and the retry still finishes the job.
{
  const { b, ids, s } = await twoNoteWork();
  const original = { ...b.t.store };
  let exhausted = false;
  for (const [name, method] of Object.entries(original)) {
    b.t.store[name] = async (...args) => {
      if (exhausted) throw new Error('the run is out of calls');
      // A note is deleted in a transaction with its lock (note-write.js).
      if (name === 'transaction' && args[0].some((op) => op.op === 'delete' && op.collection === 'duties' && op.key === ids[1])) { exhausted = true; throw new Error('note delete failed'); }
      return method(...args);
    };
  }
  await completeDuty(b.c(b.agent), { duty_id: s, outcome_summary: 'Done.' });
  Object.assign(b.t.store, original);
  const waiting = b.t.table('note_cleanups').get(ids[1]);
  assert.ok(waiting && waiting.announced, 'the intent was written, and marked as said, before anything was removed');
  assert.equal(await sweepNoteCleanups(clockCtx(b.t.store), waiting.due_at), 1);
  assert.ok(!b.exists(ids[1]), 'the run after removes it');
  assert.deepEqual(linksOf(b, ids[1]), []);
  assert.deepEqual(namedGone(b).sort(), [...ids].sort(), 'each note named once');
  assert.equal(b.t.table('note_cleanups').size, 0);
}
// And cut off at every call of the finish's clean-up in turn: what it got through stays done, the rest is
// finished by the clock, no note with open work goes, and each note is named exactly once.
{
  const { b: probe, s: probeDuty } = await twoNoteWork();
  const first = cutOff(probe.t.store, Infinity);
  await completeDuty(probe.c(probe.agent), { duty_id: probeDuty, outcome_summary: 'Done.' });
  first.restore();
  const finishAt = first.log.findIndex((c) => c.startsWith('transaction:') && c.includes('duties')) + 1;
  const intentAt = first.log.findIndex((c) => c === 'transaction:note_cleanups+note_cleanups') + 1;
  assert.ok(finishAt > 0 && intentAt > finishAt, first.log.join(' '));
  let points = 0;
  for (let at = finishAt + 1; at <= first.log.length; at++) {
    const { b, ids, s } = await twoNoteWork();
    const cut = cutOff(b.t.store, at);
    assert.equal((await completeDuty(b.c(b.agent), { duty_id: s, outcome_summary: 'Done.' })).status, 'done', `cut at ${at}`);
    cut.restore();
    if (at <= intentAt) {
      // Cut before the intent was written: nothing was removed, and the notes stay.
      assert.ok(ids.every(b.exists), `cut at ${at}, before the intent`);
      continue;
    }
    await drain(b);
    assert.ok(!ids.some(b.exists), `cut at ${at} (${cut.log[at - 1]}): the clock finished the job`);
    assert.deepEqual(ids.flatMap((id) => linksOf(b, id)), [], `cut at ${at}: no link left behind`);
    assert.deepEqual(namedGone(b).sort(), [...ids].sort(), `cut at ${at}: each note named exactly once`);
    assert.equal(b.t.table('note_cleanups').size, 0);
    points++;
  }
  assert.ok(points >= 15, `cut at ${points} points of the clean-up`);
  // The same for a run of the clock: twelve notes, two left to it, the run cut off at each of its calls.
  const twelve = async () => {
    const b = await tidyBoard();
    const ids = [];
    for (let i = 0; i < 12; i++) ids.push(await b.note(`Twelve ${i}`));
    const { ids: [s] } = await b.review(['From twelve', ids]);
    await b.approve(s);
    await b.complete(s);
    assert.equal(b.t.table('note_cleanups').size, 2);
    return { b, ids };
  };
  const { b: clockProbe } = await twelve();
  const whole = cutOff(clockProbe.t.store, Infinity);
  assert.equal(await sweepNoteCleanups(clockCtx(clockProbe.t.store), Date.now()), 2);
  whole.restore();
  let clockPoints = 0;
  for (let at = 1; at <= whole.log.length; at++) {
    const { b, ids } = await twelve();
    const cut = cutOff(b.t.store, at);
    await sweepNoteCleanups(clockCtx(b.t.store), Date.now()).catch(() => 0);
    cut.restore();
    await drain(b);
    assert.ok(!ids.some(b.exists), `clock cut at ${at} (${cut.log[at - 1]}): a later run finished the job`);
    assert.deepEqual(ids.flatMap((id) => linksOf(b, id)), [], `clock cut at ${at}: no link left behind`);
    assert.deepEqual(namedGone(b).sort(), [...ids].sort(), `clock cut at ${at}: each note named exactly once`);
    clockPoints++;
  }
  console.log(`Cut short passed: a finish's clean-up cut off at each of its ${points} calls after its intent is written, and a clock run cut off at each of its ${clockPoints}, are finished by the clock.`);
}
// A note whose accepted deletion takes more than one run. Its thread of 2,500 entries goes a
// thousand at a time, and reopening related work during cleanup cannot bring back a truncated note.
{
  const { b, ids: [short, long], s } = await twoNoteWork();
  const threadOf = (id) => [...b.t.table('threads').values()].filter((e) => e.duty_id === id);
  for (let n = 0; n < 2500; n++) await b.t.store.putOne('threads', `${long}-entry-${n}`, { project_id: 'tidy', duty_id: long, created_at: n, message: 'Context' });
  await completeDuty(b.c(b.agent), { duty_id: s, outcome_summary: 'Done.' });
  assert.ok(!b.exists(short), 'the short one goes at once');
  assert.ok(!b.exists(long), 'the long note was removed from the board before cleanup');
  assert.equal(threadOf(long).length, 1500, 'a thousand of its entries went');
  assert.equal(linksOf(b, long).length, 1, 'and its link to the work stays');
  const waiting = b.t.table(DUTY_DELETIONS).get(long);
  assert.ok(waiting?.deletion_started_at <= Date.now(), 'accepted cleanup is due again at once');
  assert.ok(!b.t.table('note_cleanups').has(long), 'an accepted deletion no longer needs judgment');
  await updateDuty(b.c(human), { duty_id: s, status: 'queued' });
  assert.equal(await sweepNoteCleanups(clockCtx(b.t.store), Date.now()), 0);
  assert.ok(!b.exists(long) && b.t.table(DUTY_DELETIONS).has(long), 'reopened work leaves the accepted deletion intact');
  assert.ok(!saidOn(b.t, s).some((entry) => entry.metadata.kept_note_ids), 'the removal notice is not retracted');
  assert.equal(await sweepDutyDeletions(clockCtx(b.t.store)), 0);
  assert.equal(threadOf(long).length, 500, 'a second pass removed another thousand');
  assert.equal(await sweepDutyDeletions(clockCtx(b.t.store)), 1, 'the next pass is through');
  assert.ok(!b.exists(long));
  assert.deepEqual(threadOf(long), []);
  assert.deepEqual(linksOf(b, long), []);
  assert.equal(b.t.table('note_cleanups').size, 0);
  assert.equal(b.t.table(DUTY_DELETIONS).size, 0);
  assert.deepEqual(namedGone(b).sort(), [short, long].sort(), 'each accepted deletion was announced once');
}
// 4. Waiting notes on a board that turned the setting off stay, and so does a note deleted by hand: their rows go.
{
  const b = await tidyBoard();
  const ids = [];
  for (let i = 0; i < 12; i++) ids.push(await b.note(`Twelve ${i}`));
  const { ids: [s] } = await b.review(['From twelve', ids]);
  await b.approve(s);
  await b.complete(s);
  assert.deepEqual(ids.slice(10).map(b.exists), [true, true]);
  await deleteDuty(b.c(human), { duty_id: ids[10] });
  await updateProfile(b.c(human), { project_id: 'tidy', profile: { notes: { delete_when_done: false } } });
  assert.equal(await sweepNoteCleanups(clockCtx(b.t.store), Date.now()), 0);
  assert.ok(b.exists(ids[11]), 'the setting is off by the time the clock comes');
  assert.equal(b.t.table('note_cleanups').size, 0);
}

// 5. Work done while the review that was given its note still runs: the note goes when the review ends.
for (const end of ['complete', 'cancel', 'delete']) {
  const b = await tidyBoard();
  const n = await b.note(`Quick approver (${end})`);
  const review = await processNote(b.c(human), { project_id: 'tidy' });
  await claimDuty(b.c(b.agent), { duty_id: review.duty_id });
  const { duty_id: s } = await suggestDuty(b.c(b.agent), { title: 'Quick', brief: 'Quick', source_note_ids: [n] });
  await b.approve(s);
  const builder = { kind: 'agent', projectId: 'tidy', defaultAgentId: 'builder' };
  await claimDuty(b.c(builder), { duty_id: s });
  await completeDuty(b.c(builder), { duty_id: s, outcome_summary: 'Done.' });
  assert.ok(b.exists(n), 'kept while the review that was given it runs');
  const waiting = b.t.table('note_cleanups').get(n);
  assert.ok(waiting.due_at > Date.now() + 3500e3, 'left for an hour on, in case the review never ends');
  assert.equal(await sweepNoteCleanups(clockCtx(b.t.store), waiting.due_at), 0);
  assert.ok(b.exists(n));
  assert.ok(b.t.table('note_cleanups').get(n).due_at >= waiting.due_at + 3600e3, 'still held: an hour more, not every minute');
  if (end === 'complete') await completeDuty(b.c(b.agent), { duty_id: review.duty_id, outcome_summary: 'Suggested one.' });
  if (end === 'cancel') await cancelDuty(b.c(human), { duty_id: review.duty_id, reason: 'Enough.' });
  if (end === 'delete') await deleteDuty(b.c(human), { duty_id: review.duty_id });
  assert.ok(!b.exists(n), `judged again when the review ends (${end})`);
  assert.deepEqual(saidOn(b.t, s).map(e => e.metadata.removed_note_ids), [[n]]);
  assert.equal(b.t.table('note_cleanups').size, 0);
}

// 6. A sibling suggestion deleted, not rejected, after the other was done: the note goes, as on a rejection.
{
  const b = await tidyBoard();
  const n = await b.note('One done, one deleted');
  const { ids: [first, second] } = await b.review(['Done', [n]], ['Deleted', [n]]);
  await b.approve(first);
  await b.complete(first);
  assert.ok(b.exists(n), 'kept while a sibling waits for approval');
  await deleteDuty(b.c(human), { duty_id: second });
  assert.ok(!b.exists(n), 'deleted when the sibling is deleted after the first was done');
  assert.deepEqual(saidOn(b.t, first).map(e => e.metadata.removed_note_ids), [[n]], 'said on the duty that was done');
  // Deleting the only done duty from a note leaves the note: nothing done from it remains.
  const kept = await b.note('Done, then deleted');
  const { ids: [only] } = await b.review(['Only', [kept]]);
  await b.approve(only);
  await claimDuty(b.c(b.agent), { duty_id: only });
  await deleteDuty(b.c(human), { duty_id: only });
  assert.ok(b.exists(kept), 'deleting open work from a note never deletes the note');
}
// Rule 1 and 2 decide on every path alike: a duty from before a clear neither lets a note go nor, once ended, keeps it.
{
  const b = await tidyBoard();
  const n = await b.note('Cleared, then done again');
  const { ids: [old] } = await b.review(['Before the clear', [n]]);
  await b.approve(old);
  await clearNoteSuggestions(b.c(human), { note_id: n });
  const { ids: [current] } = await b.review(['After the clear', [n]]);
  await b.approve(current);
  await b.complete(current);
  assert.ok(b.exists(n), 'kept while the duty from before the clear is open');
  await b.complete(old);
  assert.ok(!b.exists(n), 'gone once that ends: the current suggestion is done and nothing is open');
  assert.deepEqual(saidOn(b.t, current).map(e => e.metadata.removed_note_ids), [[n]]);
}
console.log('Delete when done, deferred passed: boards made on are due, a failing board waits an hour, a backlog behind a running review waits an hour, ten notes a finish and ten a clock run, the entry before the removals, a failed removal retried once, the setting off and deleted notes dropped, a review ending judges what it held, and a deleted sibling counts.');
