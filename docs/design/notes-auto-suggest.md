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
| Whether a note has a current suggestion link, and every duty linked to a note | `hasNoteSuggestions`, `noteSuggestions` |
| Filing a duty from the server with no caller | `seedDuty`; used by `fireSchedule` in `functions/src/schedules.js` |
| The function's clock, every minute, and its fallback on a machine's poll | the `x-ae-trigger: cron` branch in `functions/src/index.js`; `pollMachine` in `functions/src/machines.js` |
| A due stamp read by one indexed query that usually finds nothing | `sweepExpiredDuties` (`expires_at > 0 and <= now`) |
| Removing a note with its thread, files, links and search entry | `removeDuty` |
| Partial, validated, owner-only profile saves | `mergeProfile`, `updateProfile` in `functions/src/profile.js`; `profileDraft`/`profilePayload` in `app/src/lib/runners.js`; `saveProfile` in `app/src/views/Settings.vue` |
| A missing source note shown as "Deleted or unavailable note" | `app/src/views/Duty.vue` |

No new route, collection, status or daemon behaviour.

## Data model

All new fields are optional. A board without them behaves as today. No migration.

```
projects/<board>
  profile.notes.auto_suggest_hours   int 0..720, 0 = off        (owner, via /projects/profile)
  profile.notes.delete_when_done     boolean                     (owner, via /projects/profile)
  notes_auto_due_at                  ms, or null when off        (server only)
  notes_reviewed_through             ms: created_at of the newest note any board review has looked at
                                                                 (server only)
```

`profile.notes` is merged like the rest of the profile: only the keys present are touched.
`proposeProfile` keeps its allowlist, so no agent can set either.

Indexes to declare in `backend/indexes.json` (function-only, so no owner/member variants):

- `projects`: `["notes_auto_due_at"]` — the tick: boards whose automatic review is due.
- `duties`: `["project_id", "status", "created_at"]` — notes newer than the mark, oldest first. It
  also serves `listNotes`, which has relied on auto-indexing.

## Setting 1: automatic suggestions

### The trigger: a cadence, evaluated by the function's clock

The owner picks how often: off, every hour, every 6 hours, every day, every week
(`auto_suggest_hours` 1, 6, 24, 168; the function accepts 0..720). When the time comes, the board
starts a review **only if there are notes no board review has looked at yet**. A note therefore
waits at most one interval, related notes arrive together, and there is at most one automatic
review per interval.

`updateProfile`: when `auto_suggest_hours` changes, set `notes_auto_due_at` to `now` (so turning it
on reviews what is waiting within a minute) or to `null` when it becomes 0. A save that does not
change the value leaves the stamp alone.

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
2. `notes_review_duty_id` names an unfinished duty: a review is running. Write
   `notes_auto_due_at: now + interval`. Stop.
3. Read up to 51 notes: `project_id`, `status = "note"`, `created_at > notes_reviewed_through`,
   oldest first. Keep 50 (`AUTO_REVIEW_NOTES`); a 51st means truncated. When truncated, notes that
   share the 51st's `created_at` are left for the next batch with it (unless all 50 do), because the
   mark is a time and a note at the mark is never read again. None: advance the stamp. Stop.
4. Any of them carries a legacy `review_duty_id` that is unfinished (one `getMany`): advance the
   stamp. Stop.
5. Drop the ones `hasNoteSuggestions` says are linked. `through` is the `created_at` of the last
   note read in step 3, linked or not.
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

Bounds: 2 boards per tick; per board at most 1 + 1 + 1 + (50 × 2) + 1 + 1 + 1 datastore calls,
against the function's 500 per run. Boards still due go on the next tick, a minute later.

### Never two reviews

Step 2 covers the running review; the shared `api_ref` under the unique index covers a race between
the clock, a machine's poll and a person; step 8 narrows the window for the project row, which has
no compare-and-set.

## Setting 2: delete a note when its work is done

### The rule

When a `work` duty with `source_note_ids` reaches `done` or `failed`, and
`profile.notes.delete_when_done` is on, each of its source notes that still exists on this board is
deleted when all of these hold:

1. At least one *current* suggestion of the note is `done` (the one finishing counts). A duty
   from before a person cleared the note's link does not count: they asked for more from it.
2. No other duty linked to the note, of any round, is unfinished (`queued`, `active`,
   `needs_decision`, `blocked`). A suggestion still waiting for approval keeps the note: its
   session will need the note and its files.
3. The finishing duty is a *current* link of the note: the note's link has not been cleared since
   (the test `hasNoteSuggestions` applies to one duty; extract it). Someone who cleared a link
   asked for new suggestions from that note.
4. The note is not in a review that is still running.

So: one duty from a note, done → deleted. Two duties from a note → deleted when the second ends,
provided one of them was done. A duty that fails, or a suggestion that is rejected, with nothing
done from that note → the note stays, still linked, so the clock does not suggest it again; a
person can clear the link and ask again. The rule is evaluated on `failed` as well as `done` so the
result does not depend on which sibling ended first.

Rejected: **delete on the first done.** A sibling duty still waiting loses the note it is told to
read, and the note's files.

The `note_review` duty itself also carries `source_note_ids` (every note it reviewed). It is never
`work`, so completing a review deletes nothing. This is the case most worth a test.

### Where

`removeFinishedSourceNotes(ctx, project, duty, terminal)` in `functions/src/duties.js`, called:

- from `finishDuty`, after the transaction and after `noteScheduleOutcome`, inside a `catch` that
  logs: like indexing, it must not be able to fail a finish;
- from `updateDuty`, when a person moves a duty to `done` or `failed` by hand.

It reads the project row (the finish only holds `{ key, owner_uid }`), and only for a `work` duty
with source notes. It treats the finishing duty as `terminal` whatever a query returns for it. For
each source note (at most 50) it pages `noteSuggestions`, stopping at the first open sibling, and at
most 8 pages (200 linked duties, `MAX_LINK_PAGES`): a note it could not read to the end is kept.
Running reviews are one `getMany` of the board's review and any legacy `review_duty_id`s. Deleting is
`removeDuty(ctx, note, project.key)`.
Afterwards, when anything was removed: one thread entry on the finished duty, authored like the
schedule's own notes (`author_type: "agent"`, `author_id: "DutyBoard"`, `kind: "note"`), naming the
removed notes by title, with their ids in `metadata.removed_note_ids`; a `{ t: "thread" }` event
on the duty (not `t: "duty"`, which would send its webhook a second time); and
`publish(project.key, null, { t: "notes" })` so an open Notes page reloads.

Two siblings finishing at the same moment may each still see the other open: the note then stays,
which is the safe way round.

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
| A note someone still needs is deleted | Rule 2 to 4; reviews are never `work`; off by default | The sibling, cleared-link, running-review and review-completion tests |
| The tick exhausts the function's 500 calls and starves recurring duties | 2 boards and 50 notes per tick; runs after schedules, in a `catch` | The call-count test |
| A lost update on the project row | Re-read before the write; the stamp is written once per interval | Review of step 8 |
| Clean-up dies half way | The note stays; nothing else depends on it | The throwing-`removeDuty` test |

## Rollout

Both settings are off until an owner turns them on. Landing publishes a site release (function,
console and `agent/OPERATING.md`); no CLI release and no daemon update. A deployment gets the two
declared indexes when it is next provisioned or upgraded; until then auto-indexing serves the
queries. Rolling back: turn the settings off, or revert the commit. The extra fields on project rows
are ignored by older code. A deleted note cannot be brought back.
