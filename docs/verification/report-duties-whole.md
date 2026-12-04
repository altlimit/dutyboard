# Report duties: combined acceptance

Design: [docs/design/report-duties.md](../design/report-duties.md), pieces 1 to 6.
Baseline: `f9873fdd210616f053cf23c54aaefae374e7c7ae` (branch `acc/report`). Pieces 1, 2, 3 and 6
were already on `origin/main` (`d8b9b23`). Pieces 4 and 5 are `65ba6bc`, `2cda669`, `cdf3d76` and
`b44a48b` in the stack above it. The stack also carries duty links, the deploy hold and grouped
delivery work, which were exercised only as far as the full profile runs them.
Checked on 2026-12-04 on the local emulator (ports 9401 and 5401). Nothing ran against production.

**Combined acceptance passes.** The six pieces together deliver what the design asks for. Review
found two Low findings and no High or Medium ones; both were then fixed in `f37726f` (see
"Findings, resolved"). The acceptance itself changed no product code.

## Combined behavior

A throwaway harness (`dist/verification/report-duties/accept.mjs`, ignored) drove the real
function and the real console in Playwright. It used four new accounts: an owner O, members A and B,
and C, who was added later. It also used an agent token. A ticked "Reports, when one is ready", and
B and O did not. It passed **69 checks with no failures**. The harness assertions themselves were
fixed twice before this run: shared boards are named by owner rather than id on the Boards page,
and a fresh account needs `/projects/list` before its `boards` claim exists. No product behavior
changed between runs.

- **An agent finishes it.** A duty filed without the flag was finished over MCP `duty_complete`
  with `report: true`, using the agent token. The flag was set and a `report_id` was minted in the
  same write. O, A and B each got one row keyed `<uid>:<report_id>`, carrying the board's
  `created_at` as `board_at`. A plain finish minted nothing. `report: false` at completion did not
  clear a filed flag. `report` on a note was refused with 400.
- **It is finished by hand.** `/duty/update` to `done` and a person's `/duty/complete` with
  `report: true` both minted a finish. Each was unread for everyone but the person who finished it.
- **Notifications.** A's tab showed `Report ready · Acceptance readings` with the body
  `Morning gauges: Gauges`: the title, then the first plain line of a markdown outcome. Its tag was
  the duty id. B's tab and O's tab showed nothing. A was told again for a finish by hand and for
  a second finish. The setting starts off, round-trips, refuses a non-boolean and refuses an agent
  token.
- **Surfaces.** For A, the report showed on the Dashboard (count 1), in the Boards page's Reports
  column, in the board Office's In tray and in the all-boards Office list.
- **Reading.** Opening the duty page deleted A's row only. B's and O's rows stayed. A's Boards
  column went back to "none". B opened it from the In tray in the panel, and it left the tray
  while the panel was open.
- **Mark read and Mark all read.** Mark read on the Dashboard, by keyboard, removed only A's row
  and moved focus to the next report. Mark all read emptied A's list and left B's rows alone.
- **Reopen and finish again.** A reopen cleared `report_id` and the old finish's rows. The next
  finish minted a new id and was unread again for A, who had read the first one. A late mark-read
  of the first id left the second finish unread.
- **Unflag.** Turning `report` off on a done report cleared its rows. Turning it on for a duty
  that was already done minted nothing.
- **Members joining and leaving.** C, added after a finish, had no row for it, and got the next
  finish. When B was removed with 3 unread rows, no rows were deleted. B's Dashboard, which still
  had a board of B's own, and B's all-boards Office showed none of them, and B could not read the
  duties. When B was added back, all 3 showed again on the Dashboard and in the Boards column.
- **A deleted board.** Deleting the board deleted no rows, and B's Dashboard showed none of them.
  A board made again under the same id showed none on the Dashboard, the Boards column or the In
  tray. Mark all read with that `project_id` cleared the old board's 3 rows, as designed.
- **Route guards.** `/reports/read` refused an agent token, a board the caller is not on, and a
  body with both forms. No page raised an error.

## Verification

- **Full board profile: passed, exit 0.** It ran `npm run build`, `build-deploy.mjs`, all
  **38** `scripts/*-check.mjs`, `node --check` of every script and `functions/build.mjs`,
  `go vet`, `go test` and `go build` in `cli/` (**20** packages `ok`), the desktop build, and
  `go vet`, `go test` (`host` `ok`) and Windows `go vet` in `cli/desktop`. TMPDIR was an ignored
  directory in the worktree. The report checks:
  - `report-check`, `reports-check` and `notify-check` all passed.
  - `dashboard-check` passed **24** checks, including the merged Reports count, the one-query In
    tray, and the join that drops rows whose finish is over.
  - `budget-check` passed: a report on a 26-person board within `RUN_CALLS`, a removal in 27
    calls against `REMOVAL_CALLS` 40, 250 stale rows forgotten in 2 clock runs, and board and
    member deletes costing the same with 50,000 unread rows as with none.
- **API smoke (`npm run smoke`): 658 passed, 0 failed** on this emulator after `npm run setup` and
  `npm run demo`.
- **`scripts/reports-browser.mjs`: passed** at 1280 px light, 390 px dark, 1280 px dark and 390 px
  light. It covers the Dashboard list, failed and held reads, the panel read, Mark read with
  focus, late answers, Mark all read, the Boards column (folded with its label on a phone, "none"
  in words), the In tray (by keyboard and pointer, focus kept after a panel read, and live for a
  report finished while it is open), the all-boards Office list, and text contrast ≥ 4.5.
- **`scripts/notify-browser.mjs`: passed** at 1280 px light and 390 px dark. It covers the
  checkbox by keyboard with focus kept, failed and held reads, failed and overlapping saves,
  leaving mid-save, and a tab notification whose click opens the report.
- **Combined harness: 69 passed, 0 failed** (above).
- **Screenshots inspected** at 1280 and 390 px in both themes: the Boards page, the board Office's
  In tray, and the all-boards Office. Rows fit, the Reports count folds with its label on a
  phone, and the In tray sits above the Out tray.
- **Focus probe.** On the all-boards Office, a non-report duty was deleted from the panel, with
  and without an unread report listed. Focus went to the next Out tray item, not into the
  reports list.

Throwaway scripts and screenshots are under the ignored `dist/verification/report-duties/` in
the acceptance worktree. The emulator and Vite this check started were stopped.

## Findings, resolved

1. **Low: report notifications skipped opted-in people the run could afford.**
   `functions/src/notify.js` reserved 22 calls (ten push devices' worth) for every opted-in person
   before reading how many devices they had. On a full board where all 26 people opted in, only 20
   were told even when nobody had push on: a copy of `budget-check.mjs` with `DEVICES=0` and with
   `DEVICES=1` both printed 20 of 26 told, the finish using 59 calls of 500. The 6 skipped were
   always the end of the membership query's order; they still got the unread row.
   **Fixed in `f37726f`:** `notifyReport` hands everyone who asked to the shared `tell`, which pays
   for each step as it is taken (a live send each, then the devices actually found), as
   `notifyNeedsYou` does, and logs anyone the run cannot reach. `notify-check` and `budget-check`
   now assert that everyone is told in their tabs on the full board, with pushes bounded by the
   run; the design's budget paragraph says so.
2. **Low: the In tray's spare rows did nothing.** `app/src/lib/reports.js` queried each board for
   `limit` rows and then kept `limit + SPARE_ROWS`, so for the one-board In tray the spare rows
   were never read, and a row left by a failed delete (Accepted 3) made the tray show 5 instead of
   6 until the next re-read. **Fixed in `f37726f`:** each board is asked for `limit + SPARE_ROWS`;
   `dashboard-check` covers a stale row replaced by a spare in a six-row tray.

## Review

- **Function authorization.**
  - `/reports/read` and `/notify/settings` both go through `requireHuman`. Each acts only on keys
    built from the caller's uid. Neither is in `SUBMIT_ROUTES` or offered over MCP.
  - `/reports/read` with `project_id` resolves the board with `resolveProject` (member access).
    With `report_ids` it reads no board, by design.
  - `report` is validated as a boolean and allowed on `work` duties only. `report_id` is never read
    from a body.
- **Notifications.**
  - `notifyReport` runs only on the uids that `fileUnread` answered. A filing that was taken back,
    a removed member and the finisher are never told.
  - It never throws. It checks `canAfford(2)` for the settings and the board name, and pushes are
    counted with `countFetches`.
  - Push and tab notifications both carry `tag: duty_id`. A device with push on keeps its tabs
    quiet.
- **Budget.**
  - `fileUnread` checks `canAfford(5)` and `clearUnread` checks `canAfford(2)`. `removeUnread` is
    inside `REMOVAL_CALLS` (+2). The sweep is guarded with `affordable(2, 1)`.
  - All of it runs after the transition's write and before `removeFinishedSourceNotes`.
  - `deleteProject`, `removeMember`, `addMember` and `setMemberAgents` make no unread call. That
    was confirmed by `budget-check` and on the emulator.
- **Row rules.**
  - In `backend/access.json`, the `unread_reports` read rule is `uid = $auth.uid` at level `read`.
    `notify_settings` has no grant.
  - On the emulator each person read only their own rows, and a removed member could not read the
    duties behind theirs.
  - The four indexes listed in the design are declared.
- **Console: late answers and focus.**
  - `loadUnread`, the Office's `loadInTray` and the all-boards Office's `loadReports` each discard
    an answer older than the latest request. `UnreadReports` hides finishes marked read for good,
    since a finish never comes back.
  - `OfficeRoom` and `UnreadReports` move focus to the row that took a read row's place, or the one
    before it, or the empty line, both on Mark read and when the panel closes.
  - `Boards.vue` leaves the Reports cell blank until unread counts arrive, does not change the
    sort order, and neither dims nor folds a board with a report waiting.
- **Words that become wrong.** All four are updated:
  - the `functions/src/notify.js` and `app/src/lib/notify.js` headers;
  - the `Notifications.vue` intro;
  - the README routes table and notifications section;
  - the `agent/OPERATING.md` line on `report: true`.

  Piece 6's prompt block is in `work.md`, and `TestReportDutyPrompt` covers it.

## Limits

- **A read is live only within its tab.** Another tab of the same person catches up on its
  60-second refresh or when it becomes visible. The design says this in "Console"
  (`useReportsRead` is per tab).
- **The Dashboard does not update live.** A report finished while it is open appears on the next
  refresh. The board Office's In tray and the all-boards Office list are live.
- **Push was not tested end to end.** The emulator has no Web Crypto for VAPID keys, so push to a
  real push service was not exercised. Tab notifications were exercised with a stand-in
  `Notification`, because headless Chromium denies the real one.
- **A held `report: true` is dropped.** When the daemon holds a session's `duty_complete` because
  something landed and is deploying (`/duty/deploy-wait` takes no `report`), a `report: true`
  passed to that complete is lost. A duty filed as a report keeps its flag. The MCP description
  limits `report: true` to work that landed nothing, so the cases do not overlap.
- **The hosted datastore was not checked.** The rule on `uid`, the grouped aggregate and the
  `uid` + `project_id` keys-only query were exercised only on the emulator.
