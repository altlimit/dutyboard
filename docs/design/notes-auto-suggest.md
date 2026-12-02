# Notes: automatic suggestions, and deleting a note when its work is done

Design for duty `duty_01M8T1M8QBV87FF7N6GD36D748`. One duty builds it. When what is built differs
from what is written here, change this file in the same commit.

## Goal

Two board settings, both off by default, both the owner's to change, in a new **Notes** tab of board
settings:

1. **Automatic suggestions.** On a clock the owner picks, the board starts the same review that
   **Suggest duties** on the Notes page starts, with no person asking. This is for boards whose
   notes pile up because nobody opens the Notes page.
2. **Delete a note when its work is done.** When a duty made from a note is done, the note is
   deleted. It applies to duties from an automatic review and from a review a person started.

Out of scope, and why:

- **Skipping approval.** A suggestion from an automatic review waits in Needs you for a person, as
  every suggestion does. Agents write notes (`note_add`), so a board that also approved its own
  suggestions would let an agent's note become work with no person in between. The owner asked for
  "auto suggest"; nobody asked for auto approve. If it is wanted, it is a third setting and a
  separate decision by the owner. Nothing here makes it harder to add.
- Retroactive clean-up when delete-on-done is turned on. Only a finish that happens after it is on
  deletes anything.
- An archive of deleted notes. See [Hard delete](#hard-delete-not-an-archive).
- Any change to the daemon or the CLI. A review the board started is the same `note_review` duty
  the daemon already works.

## What exists, and is reused

| What | Where |
| --- | --- |
| Starting a board review: snapshot of notes without a current suggestion link, one review at a time, `api_ref` `notes-review:<board>:<previous review or round>` under a unique index | `processNote`, `enqueueDuty` (`internal.reviewNotes`) in `functions/src/duties.js` |
| Whether a note has a current suggestion link, and every duty linked to a note | the note's `suggestion_ids`, written only through `functions/src/note-write.js` (`noteSuggestionFlags`), `noteSuggestions` |
| Filing a duty from the server with no caller | `seedDuty`; used by `fireSchedule` in `functions/src/schedules.js` |
| The function's clock, every minute, and its fallback on a machine's poll | the `x-ae-trigger: cron` branch in `functions/src/index.js`; `pollMachine` in `functions/src/machines.js` |
| A due stamp read by one indexed query that usually finds nothing | `sweepExpiredDuties` (`expires_at > 0 and <= now`) |
| Removing a note with its thread, files, links and search entry | `removeDuty` |
| Partial, validated, owner-only profile saves | `mergeProfile`, `updateProfile` in `functions/src/profile.js`; `profileDraft`/`profilePayload` in `app/src/lib/runners.js`; `saveProfile` in `app/src/views/Settings.vue` |
| A missing source note shown as "Deleted or unavailable note" | `app/src/views/Duty.vue` |

No new route, status or daemon behaviour. One new function-only collection, `note_cleanups`, added
when QA found the first build's clean-up unbounded (below).

## Data model

All new fields are optional. A board without them behaves as today. No migration.

```
projects/<board>
  profile.notes.auto_suggest_hours   int 0..720, 0 = off        (owner, via /projects/profile)
  profile.notes.delete_when_done     boolean                     (owner, via /projects/profile)
  notes_auto_due_at                  ms, or null when off        (server only)
  notes_reviewed_through             ms: created_at of the newest note any board review has looked at
                                                                 (server only)

note_cleanups/<note>                 a note waiting to be judged once its work is done (function only;
                                     see "Where" under Setting 2)
  project_id, duty_id                the board, and the duty whose ending asked (once `announced`,
                                     the done duty whose thread says the note goes)
  due_at                             ms: when the clock may judge it
  announced                          true once that thread says so; decides nothing else
```

`profile.notes` is merged like the rest of the profile: only the keys present are touched.
`proposeProfile` keeps its allowlist, so no agent can set either.

Indexes to declare in `backend/indexes.json` (function-only, so no owner/member variants):

- `projects`: `["notes_auto_due_at"]` — the tick: boards whose automatic review is due.
- `duties`: `["project_id", "status", "created_at"]` — notes newer than the mark, oldest first. It
  also serves `listNotes`, which has relied on auto-indexing.
- `note_cleanups`: `["due_at"]` — the clock: notes waiting to be judged, longest waiting first; and
  `["project_id", "due_at"]` — a board's waiting notes when its review ends, and deleting a board.

## Setting 1: automatic suggestions

### The trigger: a cadence, evaluated by the function's clock

The owner picks how often: off, every hour, every 6 hours, every day, every week
(`auto_suggest_hours` 1, 6, 24, 168; the function accepts 0..720). When the time comes, the board
starts a review **only if there are notes no board review has looked at yet**. A note therefore
waits at most one interval, related notes arrive together, and there is at most one automatic
review per interval.

`updateProfile`: when `auto_suggest_hours` changes, set `notes_auto_due_at` to `now` (so turning it
on reviews what is waiting within a minute) or to `null` when it becomes 0. A save that does not
change the value leaves the stamp alone. `createProject` stamps `now` too when the board is made with
an interval already set (an API caller can; the console's form sends 0).

Rejected:

- **Start a review when a note is added.** One session per note, and related notes are no longer
  considered together.
- **A count threshold** ("when 5 notes wait"). Four notes wait for ever.
- **"Oldest note has waited X"**, with the due time set when a note is added. Same upper bound on
  waiting as a cadence, but every first note of a batch rewrites the project row.
- **A hidden row in `schedules`.** Reuses the tick, but every reader of that collection (the
  console list, the MCP schedule tools, the 10-schedule limit, history, time zones) would need to
  know about a row that is not a recurring duty.
- **Evaluating in the daemon.** The function already has the clock, and the daemon would need a CLI
  release.

### The mark that stops loops

`hasNoteSuggestions` alone cannot gate an automatic review: a note a review decided against has no
link and stays eligible, and a note whose suggested duty was deleted or expired becomes eligible
again. A clock that re-reviewed those would spend a session every interval for ever.

So the board keeps `notes_reviewed_through`. Every board review, automatic or started by a person,
moves it to the `created_at` of the newest note it looked at, in the transaction that files the
review. An automatic review considers only notes with `created_at` above the mark. Each note gets
at most one automatic review.

Consequences, all intended:

- A note a review made nothing from stays "ready" on the Notes page; **Suggest duties** by a person
  still includes it. The clock does not.
- **Clear link** does not bring a note back to the clock. The person who cleared it presses
  **Suggest duties**, as today.
- The mark moves when the review is filed, not when it ends. A review that fails is not retried by
  the clock; its notes are still there for **Suggest duties**. Retrying on failure is the loop this
  mark exists to prevent.
- A board that had reviews before this shipped has no mark: its first automatic review considers
  every note without a current link, once.

### The tick

New in `functions/src/duties.js`, beside `processNote`:

```
runDueNoteReviews(ctx, { now, project = null, limit = 2 })  →  { filed, checked }
```

Without `project` it runs one query: `projects` where `notes_auto_due_at > 0` and `<= now`, ordered
by it, `limit` rows. With `project` (the machine poll already holds the row) it runs none. For each
board, in this order, with `interval = auto_suggest_hours` hours:

1. Setting off (a stale stamp): write `notes_auto_due_at: null`. Stop.
2. `notes_review_duty_id` names an unfinished duty: a review is running. Read one note above the
   mark. If there is one — the rest of a backlog, or a note added since — write
   `notes_auto_due_at: now + 1 hour`, so it is reviewed within an hour of the running review ending;
   otherwise `now + interval`. Stop.
3. Read up to 51 notes: `project_id`, `status = "note"`, `created_at > notes_reviewed_through`,
   oldest first. Keep 50 (`AUTO_REVIEW_NOTES`); a 51st means truncated. When truncated, notes that
   share the 51st's `created_at` are left for the next batch with it (unless all 50 do), because the
   mark is a time and a note at the mark is never read again. None: advance the stamp. Stop.
4. Any of them carries a legacy `review_duty_id` that is unfinished (one `getMany`): advance the
   stamp. Stop.
5. Drop the ones that are linked: the note's own record, `suggestion_ids`, or its links for a note
   from before that record (`recordLegacyNotes`, which records it). If the run had no calls or time
   left to finish such a note, advance the stamp an hour and stop: the notes it did look at are
   recorded, a note partway keeps its place in its links (`suggestion_scan`), and the next run goes
   on from there. `through` is the `created_at` of the last note read in step 3, linked or not.
6. None left: write `notes_reviewed_through: through` and advance the stamp. Stop.
7. The board has `MAX_OPEN_DUTIES` unfinished duties: advance the stamp only. Stop.
8. Re-read the project row. If `notes_auto_due_at` or `notes_review_duty_id` changed since step 1,
   another tick got there: stop.
9. One transaction: the review duty from `seedDuty` (`kind: "note_review"`, `priority: "next"`,
   `source_note_id`, `source_note_ids`, `review_scope: "board"`, `approval_required: false`, and
   the same `api_ref` `processNote` would use), and the project row with `notes_review_duty_id`,
   `notes_reviewed_through: through` and the new stamp. Call
   `ensureUniqueIndex("duties", ["api_ref"])` first. A unique violation means a person pressed
   **Suggest duties** at the same moment: swallow it and advance the stamp.
10. Publish `{ t: "duty", id, status: "queued" }` and `{ t: "notes" }`.

"Advance the stamp" is `now + interval`, except after a truncated read, where it is `now + 1 hour`,
so a backlog of several hundred notes is worked through in hours and not weeks.

Every write that only moves the clock (steps 1, 2, 3, 4, 6, 7 and the swallowed unique violation in
9) re-reads the project row first and writes onto that, not onto the row the tick started from: the
row also holds the profile, and a tick spends a hundred calls between its first read and its write.
If `notes_auto_due_at` changed in between (the owner changed the setting, another tick moved it),
the write is skipped. `notes_reviewed_through` only ever moves forward, so a person's review filed
in between is not undone.

The title and brief come from one helper shared with `processNote`, so the two reviews cannot
drift. The automatic one's brief starts with a sentence saying the board started it under its Notes
setting. `processNote` (through `enqueueDuty`'s existing project write) also sets
`notes_reviewed_through` to the newest `created_at` among the notes it listed.

Callers:

- `functions/src/index.js`, cron branch: after `tickAllSchedules`, wrapped like the sweeps
  (`.catch` and log), so it can never stop recurring duties. The run's answer gains
  `note_reviews`, the number filed.
- `pollMachine`: for a linked board whose row has `notes_auto_due_at <= now`, call it with that
  `project`. No query when nothing is due. This is the same fallback recurring duties have for a
  deployment whose clock was never set.

A board whose turn throws has its stamp moved to `now + 1 hour` (through the same re-read as every
clock write, so a turn that got as far as moving it itself stands), and the error is logged. Left due,
it would be the longest overdue on every tick, and two such boards would take every turn from the rest.

Bounds: 2 boards per tick; per board at most 1 + 1 + 1 + 1 + 1 + 1 datastore calls, plus at most
`CLOCK_RECORD_CALLS` (100) and `CLOCK_RECORD_MS` (5 s) of reading to record notes from before
`suggestion_ids`, counted as 150 with its events and a lost race (`AUTO_REVIEW_CALLS`), inside the
function's 30 seconds a run. The tick takes only as many boards as the run can still afford (see "The
run's calls" below); boards still due go on the next tick, a minute later, first in line.

### Never two reviews

Step 2 covers the running review; the shared `api_ref` under the unique index covers a race between
the clock, a machine's poll and a person; step 8 narrows the window for the project row, which has
no compare-and-set.

## Setting 2: delete a note when its work is done

### The rule

When a `work` duty with `source_note_ids` reaches `done` or `failed`, or is deleted, and
`profile.notes.delete_when_done` is on, each of its source notes that still exists on this board is
deleted when all of these hold:

1. At least one *current* suggestion of the note is `done` (the one finishing counts). A duty
   from before a person cleared the note's link does not count: they asked for more from it.
2. No other duty linked to the note, of any round, is unfinished (`queued`, `active`,
   `needs_decision`, `blocked`). A suggestion still waiting for approval keeps the note: its
   session will need the note and its files.
3. The note is not in a review that is still running.

The first build also required the finishing duty itself to be a current link. That rule could only be
applied where something is finishing; the clock, a deleted sibling and a review's end judge a note with
nothing finishing, and two rules would make the answer depend on the path. Rule 1 already keeps a note
whose only done work is from before a clear, so the extra rule only ever kept a note whose current
suggestion was done and which had nothing open: it is dropped.

So: one duty from a note, done → deleted. Two duties from a note → deleted when the second ends,
or is deleted, provided one of them was done. A duty that fails, or a suggestion that is rejected,
with nothing done from that note → the note stays, still linked, so the clock does not suggest it
again; a person can clear the link and ask again. The rule is evaluated on `failed` as well as
`done`, and when a sibling is deleted, so the result does not depend on which sibling ended first,
or how.

Rejected: **delete on the first done.** A sibling duty still waiting loses the note it is told to
read, and the note's files.

The `note_review` duty itself also carries `source_note_ids` (every note it reviewed). It is never
`work`, so completing a review deletes none of its notes as such. This is the case most worth a
test. But work from a note can finish while the review that was given the note still runs (a quick
approver, a slow 50-note review): rule 3 keeps the note then, so when a review ends — completed,
failed, cancelled or deleted — the notes waiting for it are judged again.

### Where

`removeFinishedSourceNotes(ctx, projectKey, duty, status)` in `functions/src/duties.js`, called:

- from `finishDuty`, after the transaction and after `noteScheduleOutcome`, inside a `catch` that
  logs: like indexing, it must not be able to fail a finish;
- from `updateDuty`, when a person moves a duty to `done` or `failed` by hand;
- from `deleteDuty`, after the duty is removed, with `status` null.

It reads the project row (the finish only holds `{ key, owner_uid }`), and acts only for a `work`
duty with source notes or a `note_review`.

**A `work` duty.** Its source notes (at most 50) are read with one `getMany`, and every one of them
is written to `note_cleanups` in one transaction *before* anything is judged: as many as the request
can still afford at `NOTE_CALLS` each, 10 at most (`NOTES_JUDGED_PER_RUN`), due in 10 minutes (left
to this request), the rest due now (the clock's). Those are then judged: the finishing duty counts with its new status whatever a query returns
for it; for each note it pages `noteSuggestions`, stopping at the first open sibling, and at most 8
pages (200 linked duties, `MAX_LINK_PAGES`): a note it could not read to the end is kept. Running
reviews are one `getMany` of the board's review and any legacy `review_duty_id`s.

**A `note_review`.** The board's waiting notes in `note_cleanups` (up to 10, whatever their due
time) are judged: what the review was holding.

**Judging** (`judgeNotes`, shared with the clock). Every judgement reads all of a note's links
again (rules 1 to 3), whatever an earlier run decided: nothing carried over in `note_cleanups`
authorises a removal.

1. Every note to remove is named first: one thread entry per done duty that let notes go, written in
   one transaction *before* any removal, together with each note's row in `note_cleanups` marked
   `announced` (naming that duty, due in 10 minutes). A request cut short has then said what goes,
   and the run that finishes the removal does not say it again. Authored like the schedule's own
   notes (`author_type: "agent"`, `author_id: "DutyBoard"`, `kind: "note"`), naming the notes by
   title, with their ids in `metadata.removed_note_ids`, on the finishing duty when it is done,
   otherwise on a done current suggestion of the note; a `{ t: "thread" }` event on it (not
   `t: "duty"`, which would send its webhook a second time).
2. Each is removed with `removeDuty(ctx, note, board)`, if the run can still afford a removal at its
   most (`REMOVAL_CALLS`), asked before each. One that fails does not stop the rest. One with a
   thread longer than a removal deletes is not through (see "A removal is bounded").
3. A note judged to stay whose row is `announced` — an earlier run said it goes, was cut short, and
   its work was reopened since — gets a second entry on that duty saying it was kept after all
   (`metadata.kept_note_ids`).
4. One transaction settles `note_cleanups`: a note removed or kept loses its row; one a running
   review holds, or whose removal failed, is due again in an hour; one whose removal is not through,
   or that the run had no calls left to remove, is due again at once, `announced`, and is judged
   afresh when its turn comes.
5. `publish(board, null, { t: "notes" })` when anything went, so an open Notes page reloads.

**A note's links outlive it.** `removeDuty` deletes a duty's `note_sources` rows *after* the duty's
own row, not before as it did. While a note exists, so does every link to the work from it, and a
removal cut short at any point leaves a note that can be judged afresh: work reopened in between is
found and keeps it. A row is deleted only once its note is gone (and a clock run that finds a note
gone deletes whatever links it left behind) or the note is judged to stay. The first fix for a failed
removal (`removing: true`, trusting the earlier "done" because the links might be gone) deleted a
note whose work had been reopened, and, when the run was cut short before writing the marker, lost
the retry altogether; it is replaced by the above.

What a removal cut short, or not through, has already deleted stays deleted: if the work is reopened
before the retry, the note stays with its title and brief, but the part of its discussion and files
that went is gone. The "kept after all" entry names the note on the duty that said it went.

**A removal is bounded.** A thread has no length limit, so `removeDuty` deletes at most 5 pages of
200 entries (`THREAD_PAGES_PER_REMOVAL`) and answers `false` when more are left, before touching
anything else: the row, and with it every link, stays. Its links go at most 2 pages of 200 a side
(`LINK_PAGES_PER_REMOVAL`); a note's that are left are deleted by the clock, whose row for the gone
note stays due until they are. Files are at most `MAX_ATTACHMENTS`, one page. So one call costs at
most `REMOVAL_CALLS` (34: thread 10, files 3, search, usage and row 3, links 8, what it held up and
its holder 4, its event on two channels and a webhook 6; measured 24 at its most). Who comes back:

- a note: its row in `note_cleanups`, due again at once (above);
- an expired duty: it is still expired and due, and the next run's expiry sweep goes on with it;
- a person deleting a duty, and a scheduled duty whose check found nothing (`removeWholly`):
  removals go on while the request can afford one more; a thread longer than that is refused with
  `409` (`partial: true`, "delete the duty again to go on"), with what went gone and the duty still
  there. A 50,000-entry thread takes two requests (432 and 82 calls).

**The clock.** `sweepNoteCleanups(ctx, now)` runs last on the function's clock, after the expiry and
history sweeps, in its own `catch`: one indexed query for rows with `due_at <= now`, longest waiting
first, at most 10 per run and only as many as the run can still afford, grouped by board. A board
that is gone or has the setting off has its rows deleted; a row whose note is gone has the note's
leftover links and then the row deleted; the rest are judged. A board whose turn throws has its rows
moved on an hour, as they stand after the turn (so an `announced` it wrote is kept), and logged, so a
few failing notes cannot take every turn. The run's answer gains `notes_removed`.

Bounds: judging a note reads at most 8 pages of its links at 3 calls; with a removal and its share of
the reads and writes around it, a note is counted as 64 calls (`NOTE_CALLS`), an upper bound, not an
estimate. Measured on the test store: finishing a duty from 50 notes, 120 calls; each clock run of 10,
106 (neither metered there). Through the entry point, metered: a finish from 50 notes, the first ten
with 4,001-entry threads, 97 calls, the rest in 13 clock runs of at most 112. A deployment whose clock
never runs (provisioned before the cron existed) removes only what a finish affords, and what a
review's end picks up; expiry has the same limit there.

### The run's calls

The platform allows one run of the function 500 calls to its services in all — datastore, channels,
search, blob storage, tasks, auth — and stops the run at the next one, wherever it is. The clock's
work together could pass that: 25 recurring duties, two 50-note reviews, 20 expiries and 10 notes
measured 528 datastore calls alone, and the run was stopped in the seventh note, before the history
sweeps, while still answering `ok: true`.

So `functions/src/index.js` meters every run — the clock's, and every request but `/health` and
`/release` (`meterRun` in `functions/src/budget.js`): every method called on a service binding in
`env` is counted. Work that can wait asks `affordable(ctx, each, max)` how many pieces at `each`
calls the run can still take, and `canAfford(ctx, each)` again before each piece, keeping 40 back
(`RUN_RESERVE`) for the writes that settle what a run started. Each `each` is an upper bound for its
piece, because each piece is bounded (above); a fixed estimate of an unbounded sweep, as the first
version had (45 a note, 20 an expiry, both passed by a long thread), bounds nothing.

On the clock, in order: recurring duties (bounded on their own, first, never metered down),
automatic reviews (150 a board), expiry (`REMOVAL_CALLS` a duty), the two history sweeps (2 each),
note clean-up (`NOTE_CALLS` a note). In a request: the notes a finish judges, after the finish
itself. What a run cannot afford waits in its own queue and is first in line next time; the clock's
answer gains `calls`, what the run used. A handler called without a meter, as tests call them, is
bounded by the caps alone.

Two siblings finishing at the same moment may each still see the other open: the note then stays,
which is the safe way round. Or each may see the other done: then each removes the note and each
writes an entry on its own thread. Both are true. Saying it once would need a thread key derived from
the note, and thread keys are ULIDs that order a thread, so it is left.

### Hard delete, not an archive

A note is removed exactly as when a person deletes it. The finished duty keeps `source_note_ids`,
and the console already shows a missing one as "Deleted or unavailable note"; the thread entry
keeps the titles. A soft archive needs a new status through every lane, index and view, for a note
whose substance is already in the brief of the duty made from it. What is lost is the note's own
files and discussion; the setting's hint says so. A done duty that is later reopened no longer has
its note.

### Who is allowed

Only the owner turns it on. After that a note is deleted without the owner present, by whoever
finishes the duty: an agent, or a member moving a card. That is the owner's standing instruction,
and it cannot be aimed: `source_note_ids` is written only by the server, only for a suggestion
filed from a held review, only naming notes that review was given, and a suggestion cannot be
worked until a person approves it.

## Console

- `app/src/lib/runners.js`: `profileDraft` gains `notes_auto_hours` and `notes_delete_done` from
  `profile.notes`; `profilePayload` sends `notes: { auto_suggest_hours, delete_when_done }`.
- `app/src/views/Settings.vue`: a **Notes** tab after Recurring, a form on `saveProfile` like the
  Project tab, disabled for a member with the same "only the owner can change it" line.
  - Select "Suggest duties from notes": "Only when someone asks" (0), "Every hour", "Every 6
    hours", "Every day", "Every week". Reuse the `expiryChoices` pattern so a value set another way
    still shows. Hint: the board starts the same review as **Suggest duties** by itself when there
    are notes it has not reviewed; each review is one agent session; suggestions still wait in Needs
    you for approval.
  - Checkbox "Delete a note when the work from it is done". Hint: the note goes with its files and
    discussion, once no other duty from the same note is still open; a duty that failed or was
    rejected keeps its note; applies to reviews you start and to automatic ones.
- `app/src/views/Notes.vue`: when `board.profile.notes.auto_suggest_hours` is set, one hint line
  saying the board also suggests duties from new notes by itself and how often, linking to the
  setting. `/board/open` already returns the profile.

## Words that become wrong

Change them in the same commit, in the function and docs only:

- `functions/src/mcp.js`: the instructions paragraph ("People trigger each review…"), and the
  `note_add` and `note_list` descriptions ("until a person asks…").
- `agent/OPERATING.md`: *Leaving a note for later* and the note-review section.

A review is started by a person, or by the board when its owner turned that on; a person still
approves every suggestion; a note may be deleted once work from it is done. The same sentences in
`cli/internal/daemon/mcp_instructions.go` and `cli/internal/prompt/` are left as they are: they say
a person approves, which stays true, and changing them publishes a CLI release for wording.

## Tests

`scripts/notes-check.mjs`, on `scripts/test-store.mjs`, one assertion group per line:

Settings
- `mergeProfile`: absent → off; a partial `notes` keeps the other key; hours outside 0..720 or not
  an integer refused; a non-boolean `delete_when_done` refused.
- `updateProfile`: turning on stamps `notes_auto_due_at`; an unchanged save leaves it; off clears
  it; a member is refused; `proposeProfile` cannot set `notes`.

Automatic review
- Nothing due → nothing written. Due, no notes → stamp advanced, nothing filed.
- Due, three notes, one already linked → one `note_review`, `review_scope: "board"`, the two
  unlinked notes as sources; pointer, mark and stamp written; it can be claimed and
  `duty_suggest` from it files an `approval_required` suggestion.
- Due again while that review is unfinished → nothing filed, stamp advanced.
- Review done with no suggestion for a note → the next due tick files nothing (the loop case).
- A suggested duty deleted afterwards → still nothing filed.
- A new note → the next due tick reviews only that note.
- A person's review moves the mark: `processNote`, finish it, due tick → nothing filed.
- The clock and a person in the same round → one review (the shared `api_ref`).
- 60 new notes → 50 in the review, stamp one hour out; after it finishes, the other 10.
- Board at `MAX_OPEN_DUTIES` → nothing filed, mark unmoved.
- Setting off with a stale stamp → stamp cleared, nothing filed.
- The 50-note case makes fewer than 150 store calls (count them with a wrapper). Measured: 108,
  not counting an empty `getMany`, which the real store answers without a call.
- `pollMachine` on a linked board that is due files the review; on one that is not, makes no
  extra query.

Delete on done
- Off → completing leaves the note.
- On → completing deletes the note, its thread, files and `note_sources` rows; the duty keeps
  `source_note_ids`; a thread entry names the note; `{ t: "notes" }` is published.
- Completing the `note_review` itself deletes nothing.
- Two duties from one note: first done keeps it; second done deletes it. Sibling rejected after
  the first is done → deleted. Sibling failed, then the other done → deleted. A lone duty failed →
  kept.
- A duty with several source notes → each note judged on its own.
- Link cleared after the suggestion → kept. Note in a running review → kept.
- Moved to done by hand (`updateDuty`) → same result as `duty_complete`.
- `removeDuty` throwing does not fail `completeDuty`.
- A source id that no longer exists, or is not a note → skipped.

Gaps found in QA (`duty_01M8TE6SBJVSS8BNA1N3CABTBK`), each failing before its fix:
- A board made through `/projects/create` with an interval is due at once; one made with 0 is not.
- Three due boards, two whose turn throws: the third is reviewed by the second tick; the two are
  moved on an hour, logged, and reviewed once they work.
- 60 notes, weekly: with the first review still queued an hour on, the stamp moves an hour, not a
  week; with nothing above the mark, a week.
- A duty from 50 notes: the finish removes 10 in under 250 calls (measured 120), one entry names them,
  40 rows wait; four clock runs of under 250 calls each (measured 106) remove the rest, each named once.
- A removal that fails: the entry was already written, the other notes still go, the clock retries in
  an hour without a second entry; a retry keeps a note that has open work by then.
- Waiting rows on a board that turned the setting off, or for a note deleted by hand → dropped.
- Work done while its review runs → kept, retried hourly while the review runs, deleted when the
  review is completed, cancelled or deleted.
- A sibling suggestion deleted after the other is done → the note goes, the entry on the done one.
  Deleting a note's only (open) work → kept.
- Link cleared, the new suggestion done while the old one is open, then the old one ends → deleted.

Sent back by QA on `7531497`, each failing before its fix:
- Two notes, one suggestion from both; removing the second fails at its own row. Its link is still
  there; the suggestion is reopened; the retry keeps the note, says so on the duty, and the note goes
  when the work is done again.
- The same, with every call after the failed delete failing too (a run out of calls): the row was
  already written and marked `announced`; the next clock run removes the note, each note named once.
- The finish's clean-up cut off at each of its calls in turn (24 points after the intent is
  written), and a clock run of two waiting notes cut off at each of its calls (26): later clock runs
  finish the job, no link is left behind, and each note is named exactly once. Cut before the intent
  is written, nothing is removed.
- `scripts/budget-check.mjs` (first `clock-budget-check.mjs`): the cron entry point of
  `functions/src/index.js` with every service counted and refused past 500 calls; 25 due recurring
  duties on three boards, two due 50-note reviews, 20 expired duties, history past the fortnight and
  10 waiting notes. Every run stays within 500, the recurring duties and history sweeps are all
  reached in the first run, everything left waits in its queue, and all of it is done within three
  runs (measured 398, 211, 131). The run's own `calls` matches the count. Before: the first run was
  stopped at call 501.

Sent back by QA on `bab0b63` (the estimates were not bounds: a removal deleted a thread of any
length), each failing before its fix, in `scripts/budget-check.mjs` through the real entry point:
- The busy minute with 2,401 entries in each expired duty's thread: every run within 500, history in
  the first, every run further on than the one before, done in 7 (413, 211, 207, 191, 76, 86, 81).
  Before: stopped at call 501.
- `/duty/complete` for a suggestion from 50 notes, the first ten with 4,001-entry threads: 97 calls,
  6 notes started; then 13 clock runs of at most 112 remove the rest. Each note keeps its link while
  it is there; at the end no note, thread entry or link is left, and each note is named once. Before:
  stopped at call 501 (503 attempted).
- `/duty/delete` by the owner of a duty with a 50,000-entry thread: `409` after 432 calls, then
  `200` after 82. Before: stopped at call 501.
- One removal at its most (999 thread entries, 20 files, 49 links, usage, search and a webhook),
  measured against the same clock run with nothing to remove: 24 calls, within `REMOVAL_CALLS` (34).
- In `notes-check.mjs`: a note with a 2,500-entry thread goes a thousand at a time, keeping its link
  and due again at once; reopened in between, it is kept and said so; done again, the next run is
  through, and it is named each time its work was done. Before: removed in one go.
- QA's note on a stale retry (`duty_01M8VG7A00C03V6E81CCGXFMYG`): a board whose turn fails moves its
  rows on as they stand, so a note said to go in that turn is not said again.

Emulator (`npm run smoke`): the owner saves `profile.notes` and reads it back; a member is refused.
No route is added, so the outsider matrix does not change. End to end, on a board of its own: turn
the setting on, add a note, and wait for the emulator's own one-minute clock (a test cannot send
`x-ae-trigger: cron`) to file the review; claim it, suggest from the note, approve and complete the
suggestion; see the note gone and the thread entry naming it. The machine-poll fallback is covered
in `notes-check.mjs`.

Browser (`scripts/notes-settings-browser.mjs`, optional like the other `*-browser.mjs`): the Notes
tab at 1280 and 390 px in both themes, keyboard through the tab list, both controls and Save, save
feedback, reload keeps the values, a refused save shown as an error, a member's disabled view, and
the Notes page hint linking back to the tab.

## Risks

| Risk | How it is held | How it is checked |
| --- | --- | --- |
| The clock spends sessions for nothing | One review per interval, never while one runs, each note once | The loop, running-review and deleted-suggestion tests |
| A note someone still needs is deleted | Rules 1 to 3, read afresh from all links on every judgement; a note's links are deleted after it; reviews are never `work`; off by default | The sibling, cleared-link, running-review, review-completion and reopened-after-a-failed-removal tests |
| A finish from many notes runs out of calls, or is cut short | The request is metered and judges only the notes it can afford at their most; every note written to `note_cleanups` before anything is removed and its row kept until it is gone or kept; the entry and its `announced` mark before the removals | The 50-note finish through `/duty/complete`, the failing-removal and cut-at-every-call tests |
| A long thread makes one removal unbounded | 5 pages a removal, the row and links kept until the thread is gone; whoever removes comes back (a note's row, expiry, or the person deleting again) | `budget-check.mjs`, the 2,500-entry note in `notes-check.mjs` |
| A note that keeps failing, or a board whose turn keeps failing, starves the rest | Each is moved on an hour | The failing-board and failed-removal tests |
| A run passes the platform's 500 calls and is stopped half way | Every run is metered; each piece of work that can wait is bounded and asked for before it starts, 40 kept back; what waits is first next time | `budget-check.mjs` through the real entry point |
| The clock starves recurring duties | They run first and are never metered down | `budget-check.mjs` |
| A lost update on the project row | Re-read before the write; the stamp is written once per interval | Review of step 8 |
| Clean-up dies half way | The note stays with its links and its row in `note_cleanups`; the clock finishes or keeps it | The cut-at-every-call tests |
| A long expiry backlog delays note clean-up | Notes go last; they wait, durably, and are never removed without being judged | Accepted: expiry drains 20 a minute |
| A very long thread takes many runs to go | A thousand entries a run for each duty or note in turn; a person's delete refuses part way and says to delete again | Accepted: a thread that long is rare, and nothing is lost meanwhile |

## Rollout

Both settings are off until an owner turns them on. Landing publishes a site release (function,
console and `agent/OPERATING.md`); no CLI release and no daemon update. A deployment gets the two
declared indexes when it is next provisioned or upgraded; until then auto-indexing serves the
queries. Rolling back: turn the settings off, or revert the commit. The extra fields on project rows
are ignored by older code. A deleted note cannot be brought back.
