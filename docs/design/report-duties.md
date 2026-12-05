# Report duties: a flag, an unread list, and their own notification

Design for duty `duty_01M8TJ4WT39C1V91ZKWXEYRCVP`. **Status: accepted, split into the
[pieces](#the-pieces) below.** When what is built differs from what is written here, change this
file in the same commit.

**Piece 2 was redesigned on 2026-12-04**, after three rounds of review in which each fix added a
record to coordinate the last one. What changed, and why, is in
[Why unread rows are immutable](#why-immutable). Pieces 3 to 5 were briefed before that: where a
brief and this file differ (the row's key, `report_ids`, how the Dashboard builds its list), this
file is right.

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
| A report sent back and finished again? | Unread again for everyone, including people who read the first one. Each finish is a report of its own (`report_id`). | The outcome they read is not the outcome that is there now. |
| Someone removed from a board, then added again? | What they had not read when they left is unread again, if it is still a done report and under 90 days old. Nothing is deleted when they leave. | It is still true that they have not read it. Deleting on the way out is the one cleanup that can hit a later membership. |
| "Boards column" | A **Reports** column on the Boards page table (unread count per board). On a board's own page each report's card gets a `report` badge. | The Boards page is a table of per-board counts. A board page's columns are statuses, and a report is a `done` duty. |
| Office | An **In tray** at the top of a board's office, with its count and "Mark all read", a notice and panel of the same on its Board page, and an Unread reports list under the building on the all-boards Office. | It mirrors the Out tray and the Waiting on you list that are already there. |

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
| A new id that sorts by time | `ulid` in `functions/src/ids.js` |
| When a board was made, which the console already has for every board it lists | `created_at` in `listProjects` and `sharedBoards` (`functions/src/projects.js`, `members.js`) |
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

### `duties.report_id`: which finish of a report is waiting to be read

A ULID (`ulid(now)`), or absent. It names one finish of one report duty, and is never used twice.

- **Minted** by the write that takes a report duty into `done`: `finishDuty` with `done` on a duty
  that is, or with this call becomes, a report; and `updateDuty` moving a report to `done` (also
  when the same edit turns `report` on).
- **Set to null** by any write that takes the duty out of `done` or turns `report` off:
  `reopenDuty` and `updateDuty`.
- **Left alone** by every other write. Turning `report` on for a duty that is already `done` mints
  nothing, so that duty is unread for nobody (see [Decisions](#decisions-taken)).
- It is part of the transition's own guarded write (`putDuty`, `writeDutyOps`), so the row either
  has the new id with the new status or neither. It is never read from a request body, and
  `briefOf`, MCP and webhooks do not show it. The console reads it on the duty row.

`reportIdFor(before, after, now)` in `functions/src/reports.js` is the one place that decides it:

```
after is not (status "done" and report true)   → null
before.status is "done"                        → before.report === true ? before.report_id ?? null : null
otherwise (it has just reached done)           → ulid(now)
```

The transition writes the field only when the answer differs from what the row holds, so a duty
that is not a report gains no field. A report finished before this shipped has no `report_id` and is
unread for nobody.

### `unread_reports`: one row per person per unread report

```
key   "<uid>:<report_id>"
data  { uid, project_id, board_at, duty_id, report_id, finished_at }
```

`board_at` is the board row's `created_at`. A board's id is its slug, which can be used again after
the board is deleted; `project_id` with `board_at` names the board that was there.

Two rules make every ordering of every write safe without a lock or a record of who wrote last:

1. **A row never changes.** Everything in it is fixed at the finish its key names, so two writes of
   one key write the same thing, and a row is only ever put by the request that committed that
   finish, once.
2. **A row is deleted only for a reason that stays true.** Its reader read it; its report is over
   (the duty's `report_id` is no longer this one, or the duty is gone), and a `report_id` never
   comes back; or it is more than 90 days old. Every delete names exact keys taken from rows that
   met the reason, so nothing can delete a row of a later finish, however late it runs.

What is unread is decided by joining a row to its duty, not by the row alone: **a row counts only
while its duty is a `done` report whose `report_id` is the row's, on a board whose `created_at` is
the row's `board_at`, which the reader can open.** A row left behind by a failed delete, a removed
member or a deleted board fails that test and shows nothing.

- **Ids only, no title or outcome.** The console reads the duty through the `duties` rule, so a
  person who has left the board reads nothing through a row left behind.
- **Filed after the duty's write, and unable to fail it** (see [Interfaces](#unread-rows-piece-2)).
- **Bounded:** at most 26 rows per finish (owner plus 25 members). The clock drops rows whose
  `finished_at` is more than 90 days old (`UNREAD_KEPT_MS`, the same age as `FINISHES_KEPT_MS`).
- **The browser may read its own rows.** In `backend/access.json`:
  `"unread_reports": { "read": { "any": [[{ "field": "uid", "op": "=", "value": "$auth.uid" }]] } }`,
  with a `_comment` line saying why it is scoped to the reader. Writes go only through the function,
  like every other collection.

There is no other collection: no marks, no sweep records, no member exits. `memberships` and
`projects` rows are not changed, and neither are `removeMember`, `addMember`, `setMemberAgents` or
`deleteProject`.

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
| `unread_reports` | `uid`, `project_id`, `board_at`, `finished_at:desc` | console: one board's unread reports newest first, and the count per board; the function: "mark all read" for one board |
| `unread_reports` | `uid`, `finished_at:desc` | the function: "mark all read" |
| `unread_reports` | `duty_id` | the function: one duty's rows, when it is reopened, unflagged or removed |
| `unread_reports` | `finished_at` | the function's clock: forgetting rows older than 90 days |

`duties` needs no new index: nothing queries duties by `report` or `report_id`.

## Interfaces

### The flag (piece 1)

| Surface | Change |
| --- | --- |
| `/duty/enqueue`, MCP `duty_enqueue`, `duty_suggest` | optional `report: boolean`, stored on the duty. Submit and cross-board tokens may set it on what they file. |
| `/duty/update` (people) | optional `report: boolean`. Turning it off on a `done` duty clears its unread rows (piece 2). Turning it on for a duty that is already `done` does not make it unread for anyone. |
| `/duty/complete`, MCP `duty_complete` | optional `report: boolean`. `true` sets the flag in the same write that finishes the duty. `false` or absent leaves the flag as it was — absent, after a hold that said `true` (`pending_report`), sets it. Read only on the `done` path. |
| `/duty/deploy-wait` (machine) | optional `report: boolean`, from the held complete. `true` is kept as `pending_report` until the duty's finish. |
| `/schedules/create`, `/schedules/update`, MCP `duty_schedule_create`, `duty_schedule_update` | optional `report: boolean` on the schedule. Each duty it files carries it. `scheduleView` answers it. |
| `briefOf` | `report: true` when set, so poll, claim, `duty_get`, `duty_list` and `duty_changes` show it. |
| Webhook payload (`snapshotOf`) | `report: true/false`. |

MCP descriptions. For filing and schedules: *"true when this duty's whole output is a report for
people to read, with findings in outcome_summary and anything longer attached, and nothing in the
project is to change. Once done it waits, unread, for everyone on the board."* For `duty_complete`:
*"true when the outcome summary and any attached files are what people should read of this duty: its
findings, not only a record of a change. Once done it waits, unread, for everyone on the board; a
complete held while what it landed deploys keeps this, and the duty is a report when it is done. A
duty filed as a report already is one."*

A `duty_complete` the machine holds for its deploy ([post-deploy-wait.md](post-deploy-wait.md)) passes
`report` on to `/duty/deploy-wait`, which keeps it on the row as `pending_report` beside
`pending_outcome` (shown on `/duty/get`). The duty's finish — by the deploy report, or by the woken
session's `duty_complete` that says nothing of it — sets `report: true`; an explicit `report: false`
then wins. A later hold that says nothing keeps it; any finish, or a person marking the duty done or
failed, clears it.

### Unread rows (piece 2)

A new module, `functions/src/reports.js`. Nothing in it throws to its caller except `readReports`,
and nothing in it takes a lock or writes any collection but `unread_reports`.

| Function | What it does | Calls |
| --- | --- | --- |
| `boardPeople(ctx, project)` | The owner's uid plus every member's. Moved out of `notifyNeedsYou`, which then calls it. | 1 |
| `reportIdFor(before, after, now)` | The `report_id` a duty row carries after a write (see [Data model](#data-model)). Pure. | 0 |
| `fileUnread(ctx, project, duty, { reportId, except, now })` | Files one finish, in this order: reads the board row and `boardPeople` together; puts a row for each person but `except`, in one `put`, once; then reads the duty again, and if it is no longer a `done` report with this `reportId` (or is gone) deletes the keys it has just put. Files nothing when the board row is gone or `removing`, or when the run cannot afford all five calls. Answers the uids it filed for, none when it filed nothing or took its rows back. | at most 5 |
| `clearUnread(ctx, duty)` | A finish is over. `duty` is the row as read before the write that ended it. Queries the duty's rows (`duty_id`, limit 60) and deletes those whose `report_id` is `duty.report_id`, and no others. Does nothing when `duty.report_id` is empty or the run cannot afford two calls. | 0 or 2 |
| `removeUnread(ctx, duty)` | The duty row is gone. Deletes every row of the duty, of any finish. Only for a duty with `report: true`. | 0 or 2 |
| `sweepStaleUnread(ctx, now, limit = 200)` | The clock: a keys-only query for rows with `finished_at` older than 90 days, and a delete of those keys. Guarded by `affordable(ctx, 2, 1)`. | 1 idle, 2 at most |
| `readReports(ctx, body)` | The route below. | 1 by ids; 2 for all; 4 for one board as a member (the board, the membership, the rows, the delete) |

Why `fileUnread` reads the duty again: its `put` comes after the finish's transaction and can land
after a later reopen, edit or removal has already looked for rows to clear. The filing puts and
then reads the duty; whatever ends the finish writes the duty and then queries the rows. One of the
two always sees the other, so a filing that lands late takes its own rows back. This needs no
record: the keys it deletes are of a finish that is over.

Where they are called. Every call comes after the transition's transaction, cannot fail it, and
comes before `removeFinishedSourceNotes`, which takes whatever the run has left. A filing also comes
before the duty's event: a console reads its unread reports when that event arrives, and must find
the new rows there (the Office's In tray is live only through it):

| Where | When | Call |
| --- | --- | --- |
| `finishDuty` | `terminal === "done"` and the duty is (now) a report | the write carries `report_id`; then `fileUnread(..., { reportId, except: a human caller's uid })` |
| `updateDuty` | status moves to `done` on a report | the write carries a new `report_id`; then `fileUnread(..., { reportId, except: caller.uid })` |
| `updateDuty` | a `done` report leaves `done`, or its `report` is turned off | the write sets `report_id: null`; then `clearUnread(ctx, duty)` |
| `updateDuty` | `report` is turned on for a duty already `done` | nothing: no `report_id`, no rows |
| `reopenDuty` | the duty had a `report_id` | the write sets `report_id: null`; then `clearUnread(ctx, duty)` |
| `removeDuty` | a report (deleted or expired) | `removeUnread(ctx, duty)` in `cleanRemovedDuty`, after the duty row is gone. `REMOVAL_CALLS` goes up by 2. |
| cron in `index.js` | each run, after `sweepOldRoleEvents` | `sweepStaleUnread(ctx, at)` |

The `reportId` handed to `fileUnread` is the one in the row that was committed. A transition that
is refused (409) files nothing.

**Not called from `deleteProject`, `removeMember` or `addMember`**, which stay as they are on
`main`. A deleted board's rows and a removed member's rows fail the join in
[Data model](#data-model), are never shown or counted, and go at 90 days. See
[Why unread rows are immutable](#why-immutable).

**`POST /reports/read`**: people only (`requireHuman`). It is not offered over MCP and not in
`SUBMIT_ROUTES`.

```
{ report_ids: ["01J…", …] }            1–50 ids, each str max 64
  → deletes "<caller.uid>:<id>" for each           → { ok: true, removed }
{ all: true, project_id?: "board" }    every unread row of the caller's, or of one board id
  → keys-only query (uid [+ project_id]), limit 200, then a delete of those keys
                                                    → { ok: true, removed, more }
neither, or both → 400 "send report_ids, or all: true"
```

`removed` is the datastore's own count of what it deleted, so of two requests for the same rows only
one counts them. `project_id` must be a string of at most 64 characters, checked before the board is
looked up. A body that is not a JSON object is answered 400 `body must be a JSON object` by the
function's dispatcher, for every route.

A `report_ids` that is `null` counts as absent. One that is not a list of 1 to 50 is answered 400
`'report_ids' must be a list of 1 to 50 report ids`, and a bad id by its position (`'report_ids[1]'
must be a string`).

With `report_ids` no board is read, and that is on purpose: the keys come from the caller's own
uid, so nothing but the caller's rows can be touched, and someone who has left a board can still
clear theirs. Because the key names one finish, marking a report read can never clear a later finish
of the same duty. With `project_id` the board is resolved with `resolveProject` (member access), as
the rules ask, and every row of the caller's under that board id goes, whatever its `board_at`. The
console repeats `all` while `more` is true, at most 10 times per click.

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

  **Budget:** paid step by step, as `notifyNeedsYou` does (the shared `tell`): one publish for each
  person who asked, as many as `affordable(ctx, 1, n)`; then one device query each; then a send and a
  possible delete per device actually found, bounded by `affordable(ctx, 2, devices)`. Push sends are
  counted here as well, because the hosted platform may count outgoing requests against the run.
  Anyone past what the run can afford still has the unread row; a skip is logged. As built, this
  replaced an earlier reservation of `2 + 2 * MAX_DEVICES` calls for every person up front, which
  left people without devices untold on a full board (combined acceptance, 2026-12-04).
- **Console:** `app/src/lib/notify.js` shows `t === "report"` as well as `needs_you` and `test`.
  `app/public/sw.js` already shows any payload, tagged by duty, and needs no change beyond a check.
  Notifications.vue gets a section on what you are told about: "Questions waiting on you", always
  on, and a checkbox "Reports, when one is ready" that saves as it changes (`SaveFeedback.vue`).

### Console

`app/src/lib/reports.js` (piece 3) holds what every surface shares. The console only ever looks at
the boards it lists (`/projects/list`, which gives each one's `created_at`), so rows of a board the
person has left, or of a deleted board, are never read or counted.

- `UNREAD_COUNTS_REQUEST`: group by `project_id` and `board_at`; count as `n`, and the newest
  `finished_at` as `last`; limit 500. `unreadByBoard(groups, boards)` answers
  `{ [project_id]: { n, last } }`, keeping for each board only the group whose `board_at` is that
  board's `created_at`. The aggregate is read in `useBoards.loadStatus` beside `COUNTS_REQUEST` and
  exposed as `unread`. The Dashboard's count is the sum of `n` over the person's boards.
- `unreadReports({ limit, boards, unread })`: the list across boards, built from the counts so that
  rows which do not count can never crowd out ones that do. It takes the boards with `n > 0`, the
  `limit` with the newest `last` first (no other board can hold one of the newest `limit`), and
  queries each: `project_id` and `board_at` equal to the board's, `finished_at` descending, `limit + 4`
  rows (the spare rows asked of each board, so one board's In tray has them too). It merges them
  newest first, takes the first `limit + 4`, reads their duties with one
  `getDocs("duties", keys)`, and keeps a row only when its duty came back `done`, `report`, and with
  the row's `report_id`. With one board (the Office's In tray) it is one query and one `getDocs`:
  `unreadOn(board, limit)` asks the board it is given with no count first, since the page has no
  count of its own to ask by and reading the rows costs what counting them would.
- A row whose duty came back and is not that report any more is one a failed delete left behind:
  `unreadReports` passes those to `markRead`, best-effort, so the count stops including them. A row
  whose duty did not come back is only hidden.
- `unreadCountOn(board)`: the same grouped count with `project_id` and `board_at` added to `where`,
  for one board's page, served by the index its rows are read through. `useBoardReports(board, { limit })`
  (`lib/useBoardReports.js`) reads that and `unreadOn` together for the Board and the Office: the
  latest read wins (an answer asked for before a newer read or "Mark all read" is dropped), a failed
  list read keeps what was shown and says why, a count that failed beside a list that did not is dropped, and the total is never below the list's length. A reset (another board) also drops a "Mark all read" still on its way. The Board re-reads when a duty it holds no row for may have been unread: one the list shows, or any when the count is above what the list holds (an older report outside the done column's first page, reopened or removed).
- `markRead(reportIds)` and `markAllRead(projectId?)`.
- `useReportsRead({ changed })`, shaped like `useDutyWrites`. A read anywhere in the tab (the
  drawer, a button) re-reads every list showing unread reports.
- `useBoards().loadUnread()` counts the unread reports alone. `loadStatus` calls it beside the duty
  counts; the all-boards Office calls it by itself when a read or a live duty event has changed what
  is unread and nothing else needs counting.

| Surface | Piece | What |
| --- | --- | --- |
| `DutyForm.vue` | 1 | Checkbox "Its output is a report", beside "Once it is done", with a hint that it waits unread for everyone on the board once done. It is added to the form's summary of chosen options. |
| Settings → Recurring (`Settings.vue`), `ScheduleDrawer.vue`, `lib/schedules.js` | 1 | The same checkbox on a schedule. The schedule's line says "a report each time". |
| `DutyCard.vue`, `Duty.vue` | 1 | A `report` badge. `Duty.vue`'s edit fields turn it on or off through `/duty/update`. |
| `Dashboard.vue` | 3 | An "Unread reports" panel in `overview__main`, between "Needs you" and "Recently finished". Up to 8 items, newest first: title, board badge, "finished …", the outcome's first lines (`plain`), the file count, and a "Mark read" button outside the link. The head shows the count badge (from `unread`) and "Mark all read". Empty: "No unread reports. A duty marked as a report lands here when it is done." |
| `Duty.vue` | 3 | After loading a `done` report that has a `report_id`, `getDocs("unread_reports", ["<uid>:<report_id>"])`. When that row exists, `markRead([report_id])`. Best-effort. |
| `BoardTable.vue`, `Boards.vue` | 5 | A "Reports" column after "Needs you", from `unread` (`n`). `rowInfo` merges it into `c` as `c.reports` (`rowCounts` in `lib/boards.js`): null until the unread reports are counted, so the cell stays blank rather than saying "none". Sorting is unchanged. |
| `Office.vue` | 5 | The "In tray" (`BoardReports.vue`) at the top of the details, above Failed, Waiting room and Across the floor: this board's unread reports (8, `unreadOn`), newest first, in the Dashboard's list component (`UnreadReports.vue`, no board badge, each with "Mark read"). The heading carries the count (`unreadCountOn`) and "Mark all read" for the board. Read through `useBoardReports`: with the duties (so live, when one is finished) and on `useReportsRead`. A report read in the panel leaves the tray; when the panel closes, focus goes to the report that took its place, or the one before it, or the empty line. A failed read says so and is never shown as empty. |
| `Board.vue` | 5 | Under the header, "N unread reports on this board" with a "Read them" button, shown while the count is above nought. It opens a panel (`SidePanel`, "Unread reports") with the same `BoardReports.vue`: up to 20, the count, "Mark all read", and a line for how many more there are. A report opens in the duty panel over it and is read; Escape closes the top panel only, and focus goes to the report that took the link's place. Read through `useBoardReports` once the board is known, again whenever a refresh touches the done column, and on `useReportsRead`. Closing the panel with the notice gone puts focus on the board's heading. |
| `OfficeAll.vue` | 5 | Under `WaitingOnYou`: an "Unread reports" heading with the count, and the Dashboard's list component (`UnreadReports.vue`) with board names, up to 8, and its "Mark read" and focus handling. "Mark all read" stays on the Dashboard. Re-read with the office's duties and on `useReportsRead`. |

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

- Finishing a report costs at most 5 more calls: the board row and the members query, one `put` of
  at most 26 rows, the duty read again, and a delete only when the filing landed late. Reopening or
  unflagging one costs 2 (a query and a delete). Notifying costs a publish and a
  device query per person told, and two per device pushed, each bounded by `affordable`.
- Removing a report costs 2 more calls (`REMOVAL_CALLS` + 2); removing any other duty costs none.
  The clock costs 1 more per idle run and 2 at most.
- Deleting a board, and adding or removing a member, cost exactly what they cost on `main`: they
  make no unread call at all, however many rows there are.
- The Dashboard costs, per refresh, one aggregate shared with the Boards page, one small query for
  each board that has unread reports (at most 8, usually one or two), and one `getDocs` of at most
  12 duties. Opening a `done` report costs one `getDocs`, and one function call only when it was
  unread.
- No new duty index, no full-board scan, and no follow-up read per row beyond the batched `getDocs`.
- Rows of deleted boards and removed members are stored until they are 90 days old. That is at
  most 26 rows for each report finished in 90 days, and the clock deletes 200 a minute.

**Failure**

- Unread rows are written after the transition's transaction and can never fail it, the same rule
  as indexing. Whether a read behind them fails, the write of them fails, or the run cannot afford
  them, the duty, its holder and its outcome are as they would be for a duty that is not a report.
- Nothing about unread rows can fail or slow a board's deletion or a member's removal, because
  neither touches them.
- A finish whose filing failed, or could not be afforded, leaves the report unread for nobody. It
  is readable in Done and in "Recently finished". A `put` that fails is not tried again: a second
  `put` could land after someone read the report and make it unread for them again.
- A clear or a removal whose delete failed leaves rows of a finish that is over. They fail the join
  in [Data model](#data-model), so no list shows them. A board's count includes them until the
  reader's own console deletes them (when the duty still exists), the reader marks all read, or 90
  days pass.
- Mark-all-read is paged.

<a id="concurrency"></a>**Concurrency**

The datastore has no conditional delete. Nothing here needs one, because of the two rules in
[Data model](#data-model): a row never changes, and it is deleted only for a reason that stays
true, by exact key. So each of these holds in every ordering, including a request paused between
any two of its calls and two events in the same millisecond (ids are compared, never times):

- *A reopen, edit or removal that clears late, after the duty was finished again.* It deletes rows
  whose `report_id` is the finish it ended. The new finish has another id and other keys.
- *A finish that files late, after the report was reopened, unflagged, removed, finished again or
  its board deleted.* It puts rows for its own `report_id`, reads the duty, finds another id or no
  duty, and deletes the keys it put. If instead its read came before the write that ended its
  finish, then its `put` did too, and that write's own clear finds the rows.
- *The 90-day sweep and a finish.* The sweep deletes the keys of rows it read as old. A row's
  `finished_at` never changes, and a new finish has new keys. The sweep never writes a duty, so it
  cannot refuse a transition.
- *"Mark read" and a new finish.* The key names the finish that was read.
- *Two "mark all read" at once.* Each deletes exact keys; `removed` is what the datastore deleted.
- *A member removed, added again, or removed twice at once.* No unread row is written or deleted by
  any of it.
- *A board deleted, or made again under the same id.* The same. The old board's rows carry its
  `board_at` and name duties that no longer exist.

**Accepted.** Each of these is a decision, not an oversight; a review that finds one of them has
found nothing new.

1. *Someone opens a report in the instant between its finish and its filing.* They had no row to
   clear, so it is still unread for them afterwards. They open it again or mark it read.
2. *Membership changes between the filing's read of the board's people and its `put`.* Someone
   added in that gap does not get that one report as unread. Someone removed in it gets one row,
   which holds ids of a duty they can no longer read.
3. *A delete that fails, or a clear the run cannot afford,* leaves rows as described under Failure:
   never listed, counted until healed, gone at 90 days.
4. *A removed member keeps their rows for up to 90 days* and can still read them (ids only, of
   reports they could open while they were on the board). Added again, what is still unread is
   unread again.
5. *Two boards of one id whose rows say the same `created_at`.* That takes two requests creating the
   same board id in the same millisecond, one of them delayed past the whole life of the other's
   board. The second board's count would then include rows the first left; "Mark all read" on that
   board clears them. No list shows them.
6. *The hosted datastore answering a query without a row another request has just put.* The
   handshake in `fileUnread` assumes a query sees committed writes, as the rest of the function
   does (locks, unique indexes). If it did not, the result is (3).
7. *Newest first is by the clock each finish read.* `finished_at` is the wall clock of the request
   that finished, so a clock stepped back between two finishes a moment apart lists the later one
   below the earlier. Nothing but the order depends on it. `scripts/smoke.mjs` checks the order
   against the times the duties recorded for that reason: a WSL2 clock that runs fast is pulled back
   about half a second every 32 seconds, and one such step made the check fail once.

**Compatibility and rollback**

- Old duties and schedules have no `report`, so they are not reports. Nothing is migrated.
- All new API fields are optional. Daemons pass MCP arguments through unchanged (`callTool` in
  `cli/internal/daemon/mcp.go`), so no daemon change is needed for the flag.
- Console, function, access rules and indexes ship together in one site release.
- Rollback is the previous site release. It ignores `report` and `report_id` and never reads
  `unread_reports`, whose rows sit inert until the next upgrade. A finish made under the older
  release mints no `report_id`, so it is unread for nobody.
- No earlier shape of `unread_reports` ever shipped, so there are no rows to migrate.

## <a id="why-immutable"></a>Why unread rows are immutable

The first design keyed a row `<uid>:<duty_id>` and asked seven places to keep rows in step with the
duty, the board and its members. That key is used again by every later finish of the duty, every
later membership of the person and every later board of the same id, and the datastore cannot delete
"this row, if it is still the one I read". So every cleanup that deleted by key could delete a newer
row, and each needed a guard. Over three reviews the guards became records with lives of their own:
a mark for each report, a record for each board deletion, a record for each member's removal, an id
on each membership, and locks. Every later finding was about one of those records.

What replaced it:

- **The finish is in the key** (`report_id`). A row can only ever mean one finish, so a late delete
  cannot touch a newer one, and no write needs to know who wrote last.
- **Deletes only for reasons that stay true**, by exact key.
- **Unread is a join, not a row.** A row counts only against the duty and the board it names, so
  what a failed or skipped cleanup leaves behind shows nothing.
- **No cleanup where the reason could stop being true.** A member can be added again and a board id
  used again, so nothing is deleted when a member leaves or a board is deleted. Age takes those rows.

Alternatives, and why not:

| Alternative | Why not |
| --- | --- |
| Keep `<uid>:<duty_id>` and fix the open findings | Each fix so far added a record that needed its own cleanup; nothing suggests the next would not. |
| Write the rows inside the transition's transaction | A report's bookkeeping could then fail the finish, which review rejected, rightly. |
| Record reads instead of unreads (one row when a person reads a report) | Nothing to write at a finish, but the list and every count become "reports with no read", which the datastore cannot ask. Counts would need a scan of every done report, and a read left behind would hide an unread report instead of showing a read one. |
| Delete a removed member's rows, or a deleted board's | Not a reason that stays true (see above), and both made a removal or a deletion depend on rows it does not need. Guarding them is what `member_exits` and `unread_sweeps` were. |
| Keep the duty's revision or `finished_at` as the finish's name | A revision changes on every edit, and two finishes can share a millisecond. A minted id depends on neither. |
| One query across boards for the Dashboard list | Rows of boards the person left or deleted sort among the others and can fill the page. Asking each board with unread reports cannot be crowded. |

Membership writes (`addMember`, `setMemberAgents`, `removeMember`) are as they are on `main`. That
`setMemberAgents` rewrites a row it read without a guard is older than this work and is not part of
it; it is on the board as a note.

### What review holds piece 2 to

1. No unread call can fail, refuse or delay a duty transition, and `deleteProject`, `removeMember`,
   `addMember` and `setMemberAgents` make none.
2. In any ordering of requests, with any of them paused between two calls, and at equal
   timestamps: no row of a finish that is still waiting is deleted by anything but its reader or
   its 90 days, and no row is put for a finish other than the one its request committed.
3. A row that fails the join in [Data model](#data-model) is never shown by the console.
4. A person reads and deletes only their own rows.
5. Every step is within the run's budget at its upper bound.

Rows left behind by a failed call, and the six cases under [Accepted](#concurrency), are not
defects.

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
| 2 | `scripts/reports-check.mjs` and `budget-check.mjs`: see [Piece 2's tests](#piece-2-tests) below. | `smoke.mjs`: the full flow on the emulator through REST: finish, read by id, reopen, finish again (a new `report_id`, unread again for someone who read the first), unflag, remove; the browser rule (owner and member each read only their own rows by query, by key and by aggregate, an outsider reads none); the two reads piece 3 will make, answered under that rule (the aggregate grouped by `project_id` and `board_at`, and one board's rows newest first); 201 rows cleared by `all` in two pages with another reader's rows left; the 400s; and the outsider case for `/reports/read`. |
| 3 | `dashboard-check.mjs`: `unreadByBoard` keeps only the group with the board's `created_at`; `unreadReports` asks only boards with unread reports, newest first, drops rows whose duty is missing, not a done report or on another `report_id`, and hands the ones whose duty came back to `markRead` | `scripts/reports-browser.mjs`: the Dashboard lists two unread reports; opening one in the panel takes it off the list; "Mark read" and "Mark all read" empty it; forty rows of a board the person has left do not hide an older unread report on another board; keyboard focus moves to the next item after a "Mark read"; dark theme; 390 px. `demo.mjs` seeds report duties. |
| 4 | `webpush-check.mjs` or a new check: settings validation and its default; `notifyReport` tells only opted-in people, skips past the budget, and never throws | `smoke.mjs`: `/notify/settings` round trip, and its outsider case. Browser: tick the box; a report finished on the emulator shows a tab notification (Playwright with notification permission granted). |
| 5 | `dashboard-check.mjs`: the Reports count merges into a board's row, blank until counted, and leaves the order alone; the In tray is one query and one `getDocs` | `scripts/reports-browser.mjs`, at 1280 and 390 px in both themes: the Boards page column (the row folds with its label, a board with none says "none" and folds it away); the Office's In tray opens a report in the panel and loses it, by keyboard and by pointer, with focus on the report that took its place, and gains one finished while it is open; the all-boards Office lists them with board names under Waiting on you, and loses them by panel and by "Mark read" with focus kept; text contrast of each in the theme. |
| 6 | `cli/internal/prompt/prompt_test.go`: the block appears only for a report duty | `go test ./...` in `cli/`. |

<a id="piece-2-tests"></a>**Piece 2's tests.** `scripts/reports-check.mjs` runs the real handlers against `testStore`, with a
barrier or a fault at the datastore call named. Each ordering is run once with distinct times and
once with every `now` equal.

| Case | Expected |
| --- | --- |
| A report finished by an agent, on a board with an owner and two members | Three rows, key `<uid>:<report_id>`, each with the board's `created_at` as `board_at`; the duty row has that `report_id`. |
| Marked done by hand | No row for the person who did it. |
| A duty that is not a report; a report that failed | No `report_id`, no rows, and no unread call. |
| Reopen; `/duty/update` out of `done`; `report` turned off | `report_id` null; that finish's rows gone. |
| Finished again | A new `report_id`; rows for everyone, including someone who read the first. |
| `report` turned on for a duty already `done`; a `done` report with no `report_id` reopened or removed | No `report_id` minted, no rows, nothing deleted. |
| `report_id` sent in the body of `/duty/enqueue`, `/duty/update` or `/duty/complete` | Ignored. |
| A clear paused before its query, and again before its delete, while the duty is finished again | The new finish's rows all remain. |
| A filing paused before its `put`, then: reopened; reopened, marked done by Ann and read by Bob; unflagged; the duty removed; the board deleted | When released it leaves no row of its finish, changes no row of a later one, and answers no uids. |
| A filing paused between its `put` and its read of the duty, then the duty reopened or removed | The reopen's or the removal's own clear deletes the rows. |
| A clear's delete fails, then a person finishes the duty again | The old rows remain under the old `report_id`; the duty has a new one. |
| The 90-day sweep paused between its query and its delete, while the duty is reopened and finished again | The new rows remain; the old ones go. The sweep writes no duty: a reopen overlapping it in either order succeeds. |
| Every `unread_reports` call, and the board and duty reads inside `fileUnread`, made to throw in turn, for a finish, a manual done, a reopen, an unflag and a removal | The transition stands: the duty, its holder and its outcome are asserted. |
| A run with no calls to spare | Files, clears and sweeps nothing; the transition stands. |
| A member removed, added again, and removed by two requests at once; `setMemberAgents` | No call to `unread_reports`. The person's rows are unchanged. |
| A board deleted with unread rows; one made again under the same id | No call to `unread_reports`. The new board's rows carry another `board_at`. |
| `/reports/read` by ids | Only the caller's rows go, for crafted ids too; a second finish of the same duty is untouched; `removed` is the datastore's count. |
| `/reports/read` with `all`, with and without a board; two at once | Pages of 200 and `more`; another reader's rows stay; of two overlapping requests only one counts a row. |
| An agent token, a submit token, a machine key; a board the caller is not on | Refused. |
| Bad bodies: both forms, neither, 0 and 51 ids, a non-string id, `project_id` as `{}`, `[]` or 65 characters, a body of `null`, `[]` or `7` | 400, and no row touched. |

`scripts/budget-check.mjs`, at the full function entry point under the hard cap:

- A report finished on a board with 25 members and fifty notes stays within `RUN_CALLS`.
- A report's removal stays within `REMOVAL_CALLS`.
- The clock with 250 stale rows forgets them over its runs, in budget.
- `/projects/delete` of a board with 2,000 finished reports costs the same number of calls with
  52,000 unread rows as with none.
- Removing a member with 20 machines costs the same with 50,000 unread rows as with none.

## Risks

| Risk | How it is checked |
| --- | --- |
| A rule on a field other than `owner_uid` or `project_id` might not be honoured by the datastore. | Checked by piece 2 on the emulator (altengine 0.2.23) before anything was built on it, and kept in `smoke.mjs`: the rule is honoured. The owner and a member each read only their own rows, by query with or without a filter, by key and by aggregate, and a stranger reads none. The `/reports/unread` fallback was not needed. The two reads piece 3 makes (the aggregate grouped by `project_id` and `board_at` with a count and the newest `finished_at`, and one board's rows newest first) are answered under the rule on the emulator too, and are in `smoke.mjs`. The hosted datastore is first exercised when piece 3's console reads it. |
| A finish and a reopen of the same report overlap, and their unread writes land out of order. | A row's key names its finish, and a late filing takes its own rows back. See Concurrency, and the barrier tests in [Piece 2's tests](#piece-2-tests). |
| A write path into or out of `done` is added later and forgets `report_id`. | Into `done`: the report is unread for nobody, which fails safe. Out of `done`: its rows fail the join, because the console also asks for `status: done`. `reportIdFor` is the one place that decides, and both existing paths (`finishDuty`, `updateDuty`) are tested. |
| Rows of deleted boards and removed members pile up. | Bounded by 90 days and 26 rows a finish; never read by the console. The clock's 200 a minute is 288,000 a day; if a deployment ever files more than that, raise the limit. |
| A report removed by its "Once it is done" setting leaves Unread reports unread. This board's default is 7 days. | Accepted: the form already says when a duty goes. Piece 3 shows "removed from the board in N days" on an unread item with `expires_at`. Keeping unread reports would make the expiry sweep read rows per duty. |
| Agents mark ordinary work as reports and fill the list. | The flag can only be added at completion, the MCP description says when, and a person can turn it off, which clears the rows. |
| A finish on a large shared board runs out of calls. | Every new step asks `canAfford` at its upper bound, and `budget-check.mjs` covers it. |
| A count includes a row a failed delete left behind. | Only after a failed datastore call. The list, which joins each row to its duty, is the truth; the console deletes such a row when it meets one; the 90-day sweep clears the rest. |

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
