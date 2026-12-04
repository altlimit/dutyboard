# Report duties: a flag, an unread list, and their own notification

Design for duty `duty_01M8TJ4WT39C1V91ZKWXEYRCVP`. **Status: accepted, split into the
[pieces](#the-pieces) below.** When what is built differs from what is written here, change this
file in the same commit.

## Goal

The owner: *"I want to create a report flag, if the duty is only outputting a report, they can mark
that flag, then Notifications we can check to notify reports separately. Then in our dashboard, we
should have unread report list. Potentially in Boards column too and Office view."*

1. **A flag on a duty** saying its whole output is a report for people to read. Nothing in the
   project is expected to change.
2. **Unread reports, per person.** A report that reaches `done` is unread for everyone on its board
   until that person opens it. The Dashboard lists them, newest first.
3. **A notification of its own.** On the Notifications page a person can tick "Reports, when one is
   ready". It is a separate kind of notification from "Needs you", with its own title and link.
4. **The Boards page and the Office** show them too: a Reports column (unread per board) and an
   In tray.

Out of scope:

- Sending a report anywhere outside DutyBoard (email, Slack). Webhooks already carry every `done`;
  piece 1 adds `report` to their payload, so an integration can do it.
- Choosing who on a board receives a report. Everyone on the board does (see
  [Decisions](#decisions-taken)).
- Marking a report unread again, an unread badge in the top bar, and a report icon in the Office
  building's pixel rooms. Each is a follow-up once this has been used.
- Keeping an unread report on the board past its "Once it is done" removal. See
  [Risks](#risks).

## Decisions taken

None of these spends money, publishes anything or is hard to undo, so they are taken here. Any can
be changed by writing on this duty or on the piece that builds it.

| Question | Decision | Why |
| --- | --- | --- |
| Who sets the flag? | Whoever files the duty (the form, a token, an agent's `duty_enqueue`, a note suggestion), a schedule for every duty it files, a person editing the duty, and an agent at `duty_complete` (it can add the flag, not remove it). | The filer usually knows. Sometimes only the agent finds out that the answer was all there was to do. Most reports will come from schedules: a daily check that writes up what it saw. |
| What is the report? | The `outcome_summary` (markdown, up to 4000 characters), plus any files attached to the duty for anything longer. | It is already the permanent record of a finished duty, rendered by `app/src/lib/markdown.js`. Files boards already attach `out/` on completion. |
| Read per person or per board? | Per person. | "Unread" is personal, as in any inbox. On a board nobody shares, the two are the same. |
| Who gets it unread? | The board's owner and every member, except a person who marked it done themselves. | The same people `notifyNeedsYou` tells today. |
| What marks it read? | Opening the duty (its page or the panel), "Mark read" on a list item, or "Mark all read". | Opening is the act of reading it. The buttons are for clearing a list without opening each one. |
| Report notifications on by default? | Off. Each person turns them on on the Notifications page. | "Notifications we can check": a box the person ticks. Nobody starts getting a new kind of notification without asking. |
| How long does a report stay unread? | Until it is read, it leaves `done`, it stops being a report or it is removed from the board. After 90 days the clock drops it from the unread list. The duty itself is not affected. | Keeps the per-person rows bounded. A report nobody opened in 90 days is not going to be read. |
| "Boards column" | A **Reports** column on the Boards page table (unread count per board). On a board's own page each report's card gets a `report` badge. | The Boards page is a table of per-board counts. A board page's columns are statuses, and a report is a `done` duty. |
| Office | An **In tray** room on a board's office, beside the Out tray, and an Unread reports list under the building on the all-boards Office. | It mirrors the Out tray and the Waiting on you list that are already there. |

## What exists, and is reused

| What | Where |
| --- | --- |
| Filing, finishing, reopening, editing and removing a duty | `enqueueDuty`, `finishDuty`, `reopenDuty`, `updateDuty`, `removeDuty` in `functions/src/duties.js` |
| What an agent, `duty_get`, `duty_list` and `duty_changes` see of a duty | `briefOf` in `duties.js` |
| Work done after a transition's transaction that must not be able to fail it | `indexFinished`, `noteScheduleOutcome` and `notifyNeedsYou`, called after `ctx.store.transaction` in `finishDuty` |
| Everyone on a board (owner plus `memberships`, at most `MAX_MEMBERS` = 25) | the first lines of `notifyNeedsYou` in `functions/src/notify.js` |
| Live and push notification to one person | `liveTo`, `pushTo`, `userChannel` in `notify.js`; `app/public/sw.js`; `start()` in `app/src/lib/notify.js` |
| A schedule's fields copied onto each duty it files | `scheduleFields`, `updateSchedule`, `scheduleView` and the `seedDuty(..., { fields })` call in `functions/src/schedules.js` |
| A webhook's copy of the duty | `snapshotOf` in `functions/src/webhooks.js` |
| Calls a run may still make | `affordable`, `canAfford` in `functions/src/budget.js`; `REMOVAL_CALLS` in `duties.js`; `scripts/budget-check.mjs` |
| The clock forgetting rows past an age | `sweepOldFinishes` in `duties.js`, called from the cron branch of `functions/src/index.js` |
| Deleting a board's rows with it | `sweep()` in `deleteProject`, `functions/src/projects.js` |
| A member leaving a board | `removeMember` in `functions/src/members.js` |
| The browser reading rows under a rule | `backend/access.json`; `query`, `getDocs`, `aggregate` in `app/src/lib/altengine.js` |
| Per-board counts in one aggregate | `COUNTS_REQUEST`, `countsByBoard` in `app/src/lib/boards.js`, read by `useBoards.loadStatus` |
| A list across boards on the Dashboard | the "Needs you" and "Recently finished" panels in `app/src/views/Dashboard.vue` |
| Telling other parts of a page that this tab changed a duty | `useDutyWrites` in `app/src/lib/useDutyPanel.js` |
| A duty read in a panel over a page | `DutyDrawer.vue`, which renders `app/src/views/Duty.vue` |
| A routes table that must cover every route | the outsider matrix in `scripts/smoke.mjs` (`outsiderArgs`) |

Nothing in the console has an unread state yet. `notes_seen_at` in `duties.js` is a session's
watermark for a person's notes on a duty, not a person's read state, so it does not fit.

## Data model

### `duties.report` and `schedules.report`

A boolean. It is stored as `report: true` or `false` on rows written from piece 1 on. A row without
it is not a report, so nothing is migrated. It is only allowed on `kind: "work"`: anything else asking
for it is answered 400 `only work duties can be reports`. A value that is not a boolean is answered
400 `'report' must be true or false`.

### `unread_reports`: one row per person per unread report

```
key   "<uid>:<duty_id>"
data  { uid, project_id, duty_id, finished_at, created_at }
```

- **Ids only, no title or outcome.** The console reads the duty through the `duties` rule, so a
  person who has left the board reads nothing through a row left behind. The duty's current title
  and outcome are always the ones shown.
- **The key makes every write idempotent.** A retried finish, or a report reopened and finished
  again, rewrites the same rows. The new `finished_at` puts it back at the top.
- **A duty's rows are written after the duty, in the duty's order.** A finish files them, and a
  reopen or an edit clears them, after the transaction that moves the duty row, and cannot fail it.
  Each such write carries the revision that transition left on the duty row and is applied only
  when it is newer than the report's mark (`unread_marks`, below). See [Concurrency](#concurrency).
- **Bounded:** at most 26 rows per report (owner plus 25 members). The clock drops rows whose
  `finished_at` is more than 90 days old (`UNREAD_KEPT_MS`, the same age as `FINISHES_KEPT_MS`).
- **The browser may read its own rows.** In `backend/access.json`:
  `"unread_reports": { "read": { "any": [[{ "field": "uid", "op": "=", "value": "$auth.uid" }]] } }`,
  with a `_comment` line saying why it is scoped to the reader. Writes go only through the function,
  like every other collection.

### `notify_settings`: one row per person

```
key   "<uid>"
data  { reports: boolean, updated_at }
```

Function-only, with no browser grant. It is read and written through `/notify/settings`. A missing
row means reports are off.

### Indexes (`backend/indexes.json`)

| Collection | Fields | For |
| --- | --- | --- |
| `unread_reports` | `uid`, `finished_at:desc` | console: Unread reports across your boards, newest first; the function's "mark all read" |
| `unread_reports` | `uid`, `project_id`, `finished_at:desc` | console: one board's In tray, and unread counts per board; the function: one member's rows when they leave a board, and "mark all read" for one board |
| `unread_reports` | `duty_id` | the function: one report's rows, when it is reopened, unflagged or removed |
| `unread_reports` | `project_id`, `finished_at` | the function: a deleted board's rows up to its deletion, oldest first, in its request and then by the clock |
| `unread_reports` | `finished_at` | the function's clock: forgetting rows older than 90 days |
| `unread_marks` | `project_id` | the function: deleting a board's marks with it |
| `member_exits` | `project_id`, `uid` | the function: whether a removal of this person from this board is still being settled |

`duties` needs no new index: nothing queries duties by `report`.

### `unread_marks`: one row per report whose rows were ever filed or cleared

```
key   "<duty_id>"
data  { project_id, gen, at, rev }
```

Function-only. `gen` is the duty row's revision after the transition whose rows were settled last.
Every filing, clearing and expiry of a report's rows is one transaction that also writes this row
under its own revision (`row-write.js`, with its locks in `duty_writes`). Removed with its duty,
with its board, and by the clock with rows whose duty is gone.

### `unread_sweeps`: one row per board deletion with unread rows left

```
key   "<project_id>:<ulid>"
data  { project_id, before }
```

Function-only. Written before a board's row is deleted, and deleted by whichever worker reads the
last page of that deletion's rows. One row for each deletion, so finishing an earlier deletion of a
board never retires a later deletion's row. `before` is when the board was deleted.

### `member_exits`: one row per removal of a member that is not settled

```
key   "<project_id>:<uid>:<membership id>"
data  { project_id, uid, started_at, at, rev }
```

Function-only. Written in the transaction that deletes the membership row. What the removal still
owes is settled from it (the member's machines unlinked, their claim rewritten, their unread rows
on the board deleted), by the request and then by the clock, and it is deleted when no unread row
is left. While one exists that person cannot be added to that board again. A membership row gets
an id of its own (`joined_id`) when it is made; a row from before uses its `created_at`.

## Interfaces

### The flag (piece 1)

| Surface | Change |
| --- | --- |
| `/duty/enqueue`, MCP `duty_enqueue`, `duty_suggest` | optional `report: boolean`, stored on the duty. Submit and cross-board tokens may set it on what they file. |
| `/duty/update` (people) | optional `report: boolean`. Turning it off on a `done` duty clears its unread rows (piece 2). Turning it on for a duty that is already `done` does not make it unread for anyone. |
| `/duty/complete`, MCP `duty_complete` | optional `report: boolean`. `true` sets the flag in the same write that finishes the duty. `false` or absent leaves the flag as it was. Read only on the `done` path. |
| `/schedules/create`, `/schedules/update`, MCP `duty_schedule_create`, `duty_schedule_update` | optional `report: boolean` on the schedule. Each duty it files carries it. `scheduleView` answers it. |
| `briefOf` | `report: true` when set, so poll, claim, `duty_get`, `duty_list` and `duty_changes` show it. |
| Webhook payload (`snapshotOf`) | `report: true/false`. |

MCP descriptions. For filing and schedules: *"true when this duty's whole output is a report for
people to read, with findings in outcome_summary and anything longer attached, and nothing in the
project is to change. Once done it waits, unread, for everyone on the board."* For `duty_complete`:
*"true only when the outcome summary and any attached files are this duty's whole output: nothing was
changed, landed or deployed. It then waits, unread, for everyone on the board. A duty filed as a
report already is one."*

### Unread rows (piece 2)

A new module, `functions/src/reports.js`:

| Function | What it does | Calls |
| --- | --- | --- |
| `boardPeople(ctx, project)` | The owner's uid plus every member's. Moved out of `notifyNeedsYou`, which then calls it. | 1 |
| `fileUnread(ctx, project, duty, { gen, except, now })` | One transaction: the mark at `gen`, a row for each person but `except`, and a delete of `except`'s own row. Skipped when the mark is already at `gen` or later, or the run cannot afford it. Answers the uids it filed for. Never throws. | 3 to 4; twice when another write of the mark wins first |
| `clearUnread(ctx, projectKey, duty, { gen })` | One transaction: the mark at `gen`, and a delete of each of the report's rows (a query by `duty_id`, limit 60). The mark is written even with no rows, so an older finish that files late is refused. Same skips. Never throws. | 3 to 4; twice likewise |
| `removeUnread(ctx, dutyKey, { rows })` | For a duty whose row is gone: deletes its rows (when it was a report) and its mark. Never throws. | 1 to 3 |
| `dropUnreadOf(ctx, projectKey, uid, commit)` | One page of 200 of a person's rows on one board, deleted by `commit` (the member's exit, below). | 2 |
| `sweepStaleUnread(ctx, now, limit = 100)` | The clock: rows with `finished_at` older than 90 days. Rows whose duty is gone are deleted with their marks. The others are read again after their marks and deleted in a transaction that writes each mark under its revision. The duty row is not written. Guarded by `affordable(ctx, 8, 1)`. | 1 idle, at most 8 |
| `markBoardUnread(ctx, projectKey, now)` | Writes the deletion's `unread_sweeps` row. Never throws. | 1 |
| `sweepBoardUnread(ctx, record, pages = 20)` | Deletes rows of the board with `finished_at` up to `before` whose duty is gone, a page of 200 at a time while `canAfford(ctx, 4)`, and the record after the last page. Never throws. | 3 per page, 1 to finish |
| `sweepDeletedBoardsUnread(ctx)` | The clock: up to 5 `unread_sweeps` rows, 20 pages between them in one run. | 1 idle, at most 66 (1, 60 for pages, 5 to finish) |
| `readReports(ctx, body)` | The route below. | 1 by ids; 2 for all; 4 for one board as a member (the board, the membership, the rows, the delete) |

In `functions/src/members.js`: `removeMember` commits the removal (`commitExit`), then `settleExit`
unlinks the member's machines and rewrites their claim (at most 64 calls for 20 machines), and only
then deletes unread rows, 2 calls a page for up to 20 pages while `canAfford(ctx, 4)`.
`sweepMemberExits` is the clock's turn: up to 5 exits a run, each taken only when the run can
afford 68 calls.

Where they are called. Every call comes after the transition's transaction, cannot fail it, and
comes before `removeFinishedSourceNotes`, which takes whatever the run has left:

| Where | When | Call |
| --- | --- | --- |
| `finishDuty` | `terminal === "done"` and the duty is (now) a report | `fileUnread(..., { gen: rev + 1, except: human caller's uid })` |
| `updateDuty` | status moves to `done` on a report | `fileUnread(..., { gen: rev + 1, except: caller.uid })` |
| `updateDuty` | a `done` report leaves `done`, or its `report` is turned off, or `report` is turned on for a duty already `done` (which clears what a failed clear left) | `clearUnread` |
| `reopenDuty` | the duty was a done report | `clearUnread` |
| `removeDuty` | any work duty (deleted or expired) | `removeUnread`, in `cleanRemovedDuty`, after the duty row is gone: the mark always, the rows when it was a report. `REMOVAL_CALLS` goes up by 3. |
| `deleteProject` | always | `unread_marks` swept with the board's other rows; then, last, `markBoardUnread` before the board row is deleted and `sweepBoardUnread` for what the request can afford |
| `removeMember` | always | `dropUnreadOf`, from `settleExit`, after the membership row is deleted and the machines and claim are settled |
| cron in `index.js` | each run, after `sweepOldRoleEvents` | `sweepStaleUnread(ctx, at)`, `sweepDeletedBoardsUnread(ctx)`, `sweepMemberExits(ctx)` |

`rev + 1` is the revision the transition's own write gives the duty row.

**`POST /reports/read`**: people only (`requireHuman`). It is not offered over MCP and not in
`SUBMIT_ROUTES`.

```
{ duty_ids: ["duty_…", …] }            1–50 ids, each str max 64
  → deletes "<caller.uid>:<id>" for each           → { ok: true, removed }
{ all: true, project_id?: "board" }    every unread row of the caller's, or of one board
  → keys-only query (uid [+ project_id]), limit 200, then a delete
                                                    → { ok: true, removed, more }
neither, or both → 400 "send duty_ids, or all: true"
```

`removed` is the datastore's own count of what it deleted, so of two requests for the same rows only
one counts them. `project_id` must be a string of at most 64 characters, checked before the board is
looked up. A body that is not a JSON object is answered 400 `body must be a JSON object` by the
function's dispatcher, for every route.

A `duty_ids` that is `null` counts as absent. One that is not a list of 1 to 50 is answered 400
`'duty_ids' must be a list of 1 to 50 duty ids`, and a bad id by its position (`'duty_ids[1]' must
be a string`).

With `duty_ids` no board is read, and that is on purpose: the keys come from the caller's own uid,
so nothing but the caller's rows can be touched, and someone who has left a board can still clear
theirs. With `project_id` the board is resolved with `resolveProject` (member access), as the rules
ask. The console repeats `all` while `more` is true, at most 10 times per click.

### Notifications (piece 4)

- **`POST /notify/settings`**: people only, and acts on the caller alone. `{ reports?: boolean }`
  writes the setting when present. It answers `{ reports }`. Not offered over MCP.
- **`notifyReport(ctx, project, duty, uids)`** in `notify.js`, called after the finish's transaction
  commits with the uids `fileUnread` answered. It never throws. It does a `getMany("notify_settings", uids)` and keeps those with
  `reports: true`. Then it reads the board's name once, the same way `notifyNeedsYou` does. For each
  person it can afford, it does `liveTo` and `pushTo` (topic: the duty id) with:

  ```
  { t: "report", title: "Report ready · <board name>",
    body: clip("<title>: <first line of the outcome, as plain text>", 240),
    project_id, duty_id, url: "#/b/<board>/d/<duty>" }
  ```

  **Budget:** `affordable(ctx, 2 + 2 * MAX_DEVICES, n)` people. That is one publish, one device
  query, and a send and a possible delete per device. Push sends are counted here as well, because
  the hosted platform may count outgoing requests against the run. Anyone past what the run can
  afford still has the unread row; the skip is logged.
- **Console:** `app/src/lib/notify.js` shows `t === "report"` as well as `needs_you` and `test`.
  `app/public/sw.js` already shows any payload, tagged by duty, and needs no change beyond a check.
  Notifications.vue gets a section on what you are told about: "Questions waiting on you", always
  on, and a checkbox "Reports, when one is ready" that saves as it changes (`SaveFeedback.vue`).

### Console

`app/src/lib/reports.js` (piece 3) holds what every surface shares:

- `unreadReports({ limit, projectId })`: queries `unread_reports` (`finished_at` desc, plus
  `project_id` when given), then `getDocs("duties", keys)`. It keeps only duties that are `done` and
  `report`, in the rows' order, so a stale row is never shown.
- `UNREAD_COUNTS_REQUEST` (group by `project_id`, count, limit 500) and `unreadByBoard(groups)`. The
  aggregate is read in `useBoards.loadStatus` beside `COUNTS_REQUEST` and exposed as `unread`.
- `markRead(ids)` and `markAllRead(projectId?)`.
- `useReportsRead({ changed })`, shaped like `useDutyWrites`. A read anywhere in the tab (the
  drawer, a button) re-reads every list showing unread reports.

| Surface | Piece | What |
| --- | --- | --- |
| `DutyForm.vue` | 1 | Checkbox "Its output is a report", beside "Once it is done", with a hint that it waits unread for everyone on the board once done. It is added to the form's summary of chosen options. |
| Settings → Recurring (`Settings.vue`), `ScheduleDrawer.vue`, `lib/schedules.js` | 1 | The same checkbox on a schedule. The schedule's line says "a report each time". |
| `DutyCard.vue`, `Duty.vue` | 1 | A `report` badge. `Duty.vue`'s edit fields turn it on or off through `/duty/update`. |
| `Dashboard.vue` | 3 | An "Unread reports" panel in `overview__main`, between "Needs you" and "Recently finished". Up to 8 items, newest first: title, board badge, "finished …", the outcome's first lines (`plain`), the file count, and a "Mark read" button outside the link. The head shows the count badge (from `unread`) and "Mark all read". Empty: "No unread reports. A duty marked as a report lands here when it is done." |
| `Duty.vue` | 3 | After loading a `done` report, `getDocs("unread_reports", ["<uid>:<duty>"])`. When that row exists, `markRead([duty])`. Best-effort. |
| `BoardTable.vue`, `Boards.vue` | 5 | A "Reports" column after "Needs you", from `unread`. `rowInfo` merges it into `c` as `c.reports`. Sorting is unchanged. |
| `Office.vue` | 5 | An "In tray" room above the Out tray: this board's unread reports (6). Each opens in the panel. It is re-read with the duties and on `useReportsRead`. |
| `OfficeAll.vue` | 5 | Under `WaitingOnYou`: the Dashboard's list component with board names, up to 8. |

## The agent's side (piece 6)

A session is not told today that its duty is a report: the prompt is the CLI's
(`cli/internal/prompt/templates/work.md`). Piece 6 adds `Report bool \`json:"report,omitempty"\`` to
`board.Duty` (`cli/internal/board/client.go`). Under `{{if .Duty.Report}}` it adds a short block: the
outcome summary is what people read in Unread reports, so lead with the answer, then the evidence,
within 4000 characters. Anything longer is attached (`duty_attach`, or written to `out/` on a board
without a repository). Nothing in the project is changed; changes the report finds are filed as the
brief allows. An older daemon simply leaves the block out. Nothing is gated on a CLI version.

## Security, performance, failure, compatibility

**Security**

- Two new routes, `/reports/read` and `/notify/settings`. Both go through `identify`, both are
  people-only, and each acts only on rows keyed by the caller's uid. Neither is offered over MCP or to
  submit tokens. Each gets an outsider case in `scripts/smoke.mjs`. Like `/push/unsubscribe`, an
  outsider can only touch their own rows; the case asserts that the owner's row survives. A
  `project_id` the caller cannot see is refused by `resolveProject`.
- The browser can read only its own `unread_reports` rows, and they hold only ids. The duty behind a
  row is read through the existing `duties` rule. `notify_settings` has no browser grant.
- `report` is validated as a boolean on every write, and only on `work` duties. A token setting it
  decides only whether the board's own people see the result as unread, which is no escalation.
- No secrets are involved.

**Performance**

- Finishing a report costs at most 4 more calls (the mark, the members query, the lock index on a
  cold start, one transaction of at most 29 operations), or 8 when another write of the same mark
  wins first. Reopening or unflagging one costs the same. Notifying costs at most
  `1 + (2 + 2 * MAX_DEVICES)` per person told, bounded by `affordable`.
- Removing a duty costs up to 3 more calls (`REMOVAL_CALLS` + 3). The clock costs 3 more per idle
  run (one query each for stale rows, deleted boards and member exits), at most 8 for the 90-day
  sweep, 66 for deleted boards' rows, and 68 for each member exit it takes up.
- Deleting a board costs 2 more calls, a page or more for its marks, and 3 for each page of unread
  rows up to 20 pages. Removing a member with nothing unread costs 2 more (a query for their rows and
  retiring the exit; the lock index too on a cold start), and 2 for each page of unread rows up to
  20. Adding one costs 1 more.
- The Dashboard costs 2 more browser reads per refresh (unread query of 8, `getDocs` of at most 8),
  plus one aggregate shared with the Boards page. Opening a `done` report costs one `getDocs`, and one
  function call only when it was unread.
- No new duty index, no full-board scan, and no follow-up read per row beyond the batched `getDocs`.

**Failure**

- Unread rows are written after the transition's transaction and can never fail it, the same rule
  as indexing. Whether the read behind them fails, the transaction that writes them fails, or the
  run cannot afford them, the duty, its holder and its outcome are as they would be for a duty that
  is not a report.
- A finish whose filing failed leaves the report readable in Done and in "Recently finished".
- A clear that failed leaves a stale row. The console never shows one, because it keeps only
  duties that are `done` and `report`. The next finish rewrites the same keys and deletes the row of
  the person who finished it; turning `report` back on for a done duty clears them; and the clock
  drops them at 90 days.
- A removal of a member either commits or changes nothing: the membership row goes in one
  transaction with its exit row, and unread rows are deleted only after it. A request that fails or
  runs out of calls after that leaves the exit row; the owner removing them again, or the clock,
  settles it. Machines and the claim come before unread rows.
- Unread cleanup cannot fail a board's deletion. A board with more rows than its request deletes
  (20 pages, 4,000 rows) leaves its `unread_sweeps` row and the clock takes 20 pages a run. If that
  row could not be written the rows age out at 90 days.
- Mark-all-read is paged.

<a id="concurrency"></a>**Concurrency**

- *Finish, reopen and edit of one report.* Each one's unread write is a transaction of its own,
  after the duty's. It reads the report's mark, does nothing if the mark's `gen` is already at or
  past its own, and otherwise writes the mark at its `gen` with its rows, under the mark's revision.
  Of two that overlap, one commits; the other is refused by the lock, reads the mark again and
  either finds itself overtaken or goes again. So however late a write lands, the rows are those of
  the newest transition that settled: a late reopen cannot delete a newer finish's rows, and a late
  finish cannot overwrite them or put back a row someone acknowledged. `gen` is the duty row's
  revision, not a time, so the same holds within one millisecond.
- *The 90-day sweep.* It reads old rows, then their marks, then the rows again, and deletes those
  still old in a transaction that writes each mark again under the revision read. A filing before
  the second read shows in it; a filing after it has moved the mark, and the sweep's write is
  refused and tried again by the next run. It never writes the duty row, so a reopen or any other
  transition of the duty that overlaps it is not refused.
- *Two removals of one member in flight.* The delete of the membership row takes a lock on that
  membership's own id. One removal commits; the other finds the lock, deletes nothing, and so cannot
  remove a membership the person was given since.
- *A member removed and added again.* Nobody is added while an exit of theirs on that board exists,
  so the rows an exit deletes are never a new membership's. Each page is deleted in a transaction
  that writes the exit row under its revision, and retiring the exit takes the same lock: a page
  read before the exit was retired is refused after it. A report finished during the removal can
  leave them a row, which they cannot open and which ages out.
- *A board deleted and made again under the same id.* The sweep deletes only rows whose duty row is
  gone. A duty's id is never reused, so such a row can never be filed again, and a row of the new
  board is kept even if finished in the millisecond the old board went. Each deletion has a record
  of its own, so a worker retiring an earlier one leaves a later one for the clock.
- *Accepted.* `/reports/read` deletes by key without the mark. A person's "mark read" that overlaps
  the same report being finished again can clear the newer finish for that one person.
- *Not changed here.* `setMemberAgents` rewrites a membership row it read without a lock, as before.

**Compatibility and rollback**

- Old duties and schedules have no `report`, so they are not reports. Nothing is migrated.
- All new API fields are optional. Daemons pass MCP arguments through unchanged (`callTool` in
  `cli/internal/daemon/mcp.go`), so no daemon change is needed for the flag.
- Console, function, access rules and indexes ship together in one site release.
- Rollback is the previous site release. It ignores `report` and never reads `unread_reports`, whose
  rows sit inert until the next upgrade.

## The pieces

Each piece is its own duty, filed in this order with its role. Each lands on its own, and each later
piece checks that the earlier ones are on `origin/main` before it starts. The board works one duty at
a time (`runner.parallel: 1`), so they run in this order.

| # | Piece | Role | Needs |
| --- | --- | --- | --- |
| 1 | The report flag: stored, filed, shown | Senior Engineer | — |
| 2 | Unread reports: per-person rows and `/reports/read` | Senior Engineer | 1 |
| 3 | Dashboard "Unread reports", and reading one marks it read | Engineer | 2 |
| 4 | Report notifications, opt-in on the Notifications page | Senior Engineer | 2 |
| 5 | Reports column on the Boards page, In tray in the Office | Engineer | 3 |
| 6 | Tell an agent session its duty is a report (CLI prompt) | Engineer | 1 |

## Tests

Check scripts (`scripts/*-check.mjs`) run in the board's test command, against `testStore`. Smoke
suites run on the emulator (`npm run smoke`). Browser checks run against `npm run dev` with the
emulator seeded, at desktop width and at 390 px.

| Piece | Unit (check scripts) | End to end |
| --- | --- | --- |
| 1 | `scripts/report-check.mjs`: enqueue with `true`, `false`, absent, a non-boolean, and a non-work kind; update on and off; complete adds and never removes; a schedule's create, update and firing carry it; `briefOf`, `getDuty` and the webhook snapshot show it | `smoke.mjs`: enqueue and complete with `report` over REST and over MCP; a schedule with `report`. Browser: tick the box, and the card and duty page show `report`. |
| 2 | `scripts/reports-check.mjs`: a report finished gives rows for the owner and two members; marked done by hand, the person who did it is left out; a non-report or a failed one gives no rows; reopen clears, and re-finish files again; unflagging a done one clears; delete and expiry clear; member removal clears only theirs; board deletion clears all; `/reports/read` by ids touches only the caller's rows; `all` with and without a board, and `more`; an agent caller is refused; bad bodies are refused; the 90-day sweep. `budget-check.mjs`: a report finished on a board with 25 members (with the notes case) stays within `RUN_CALLS`, a report's removal stays within `REMOVAL_CALLS`, and the clock with stale rows stays in budget. | `smoke.mjs`: the full flow on the emulator, including the browser rule (owner and member each read only their own rows, an outsider reads none) and the outsider case for `/reports/read`. |
| 3 | `dashboard-check.mjs`: `unreadByBoard`; `unreadReports` drops rows whose duty is not a done report | `scripts/reports-browser.mjs`: the Dashboard lists two unread reports; opening one in the panel takes it off the list; "Mark read" and "Mark all read" empty it; keyboard focus moves to the next item after a "Mark read"; dark theme; 390 px. `demo.mjs` seeds report duties. |
| 4 | `webpush-check.mjs` or a new check: settings validation and its default; `notifyReport` tells only opted-in people, skips past the budget, and never throws | `smoke.mjs`: `/notify/settings` round trip, and its outsider case. Browser: tick the box; a report finished on the emulator shows a tab notification (Playwright with notification permission granted). |
| 5 | `dashboard-check.mjs`: the Reports count merges into a board's row | Browser: the Boards page column on desktop and at 390 px (the row folds with its label); the Office's In tray opens a report in the panel and loses it. |
| 6 | `cli/internal/prompt/prompt_test.go`: the block appears only for a report duty | `go test ./...` in `cli/`. |

## Risks

| Risk | How it is checked |
| --- | --- |
| A rule on a field other than `owner_uid` or `project_id` might not be honoured by the datastore. | Checked by piece 2 on the emulator (altengine 0.2.23) before anything was built on it, and kept in `smoke.mjs`: the rule is honoured. The owner and a member each read only their own rows, by query with or without a filter, by key and by aggregate, and a stranger reads none. The `/reports/unread` fallback was not needed. The hosted datastore is first exercised when piece 3's console reads it. |
| A finish and a reopen of the same report overlap, and their unread writes land out of order. | Each write carries its transition's revision and is applied only when newer than the report's mark. See Concurrency. |
| Re-adding a member is refused for a while after removing one with thousands of unread rows. | Accepted: the request takes 4,000 rows and the clock 4,000 a minute, and the 409 says to try again in a minute. |
| A report removed by its "Once it is done" setting leaves Unread reports unread. This board's default is 7 days. | Accepted: the form already says when a duty goes. Piece 3 shows "removed from the board in N days" on an unread item with `expires_at`. Keeping unread reports would make the expiry sweep read rows per duty. |
| Agents mark ordinary work as reports and fill the list. | The flag can only be added at completion, the MCP description says when, and a person can turn it off, which clears the rows. |
| A finish on a large shared board runs out of calls. | Every new step asks `canAfford` at its upper bound, and `budget-check.mjs` covers it. |
| Counts include a stale row now and then. | The count says "unread"; the list, which filters stale rows, is the truth; the 90-day sweep clears them. |

## Words that become wrong

- `functions/src/notify.js` header: "Telling people a duty needs them". Reports are told too.
- `app/src/lib/notify.js` header, and `Notifications.vue`'s intro, which says only questions are
  notified.
- README: the routes table (`/duty/enqueue`, `/duty/update`, `/duty/complete`, the schedule routes,
  and the two new routes), and the notifications section.
- `agent/OPERATING.md`: one line on report duties, where the report goes, and `report: true` on
  `duty_complete`. Note that this file is part of the site release.

## Rollout

Each piece lands through `duty_integrate`. Pieces 1 to 5 touch `functions/`, `app/` or `backend/`,
so each landing publishes a site release by itself. Piece 6 touches `cli/` and publishes a CLI
release. Hosted boards get each piece when they upgrade their deployment. Nothing has to be switched
on: a board without report duties looks exactly as it did, and report notifications stay off until a
person ticks the box.
