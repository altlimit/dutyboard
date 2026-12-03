# Office: every duty in reach, and what the Duties page says about it

Design for duty `duty_01M8TJ6WK4S8VF24JVETKXGTJB`. **Status: accepted, split into the
[pieces](#the-pieces) below.** When what is built differs from what is written here, change this
file in the same commit.

## Goal

The owner: *"Investigate missing information in office view that is in Board view. We need to
expose a lot of the actions in our office view, so people wanting to stay in office view should be
able to do good amount of things. Just around duties."*

Someone who stays in the Office (one board's at `/b/:projectId/office`, or every board's at
`/office`) can see and act on every duty the Duties page (`Board.vue`) can, without switching to it.
The Office stays a picture of the team at work. It gets no status columns. Instead, every duty it
counts can be opened in two clicks or fewer, and the lists beside it say what the Duties page's
cards say.

Out of scope:

- **Reports.** The In tray and the unread list belong to `docs/design/report-duties.md` piece 5
  (`duty_01M8VKHQAQQAKD8QVR4F85JQWM`). See [Overlap](#overlap-with-report-duties).
- **Quick actions on a row** (changing priority, cancelling, or deleting without opening the duty).
  The Duties page has none either: every action is in the duty panel. This is a follow-up if
  wanted once the pieces below have been used.
- **Searching every board at once** from `/office`. `/duty/search` takes one board, so this needs
  an API change. One board's Office gets search (piece 3).
- **The agents strip, the Refresh button, notes.** The office draws its agents as people, it is
  live, and notes have their own tab.

## What exists today

The **duty panel** (`DutyDrawer.vue`, which embeds `Duty.vue`) already gives the Office every
per-duty action the Duties page has, because the Duties page uses the same panel. Its cards
(`DutyCard.vue`) have no actions of their own except **Retry now** (`QuotaRetry.vue`). So the gap is
reach, and what the lists say. It is not missing actions.

| Duty information or action | Duties page (`Board.vue`) | One board's Office (`Office.vue`) | Every board's Office (`OfficeAll.vue`) | The Office gets | Piece |
| --- | --- | --- | --- | --- | --- |
| Needs you: the question, answering, approving | Column; card shows the question | `WaitingOnYou`, answered in place; "?" desks | Same | No change. Answerable at the desk too | 1 |
| In progress, with what the machine is doing | Column; card with activity line | Desk bubble. Only the **first** duty at a desk opens; the 2nd and later are only named on hover | Same | Desk panel lists all of them | 1 |
| Retry now, after a usage limit | On the active card | Only inside the duty panel | Never: `runsByDuty` drops `machine_id`/`owner_uid` | On the desk panel's working cards | 1 |
| Queued, in the order agents take it | Full column; priority, delay and sent-back badges | Tray count. Only the **first** opens; the rest are named on hover, not links | Same | Desk panel: the whole tray in order, as cards | 1 |
| Blocked | Column | "Waiting room": first 4 titles, no more | **Never read**, so the room plate's "N blocked" is always missing (a bug) | Every one, saying what it waits behind; read on `/office` | 2 |
| Failed | Column whenever it is not empty | Absent | Absent | A Failed room when there is one; "N failed" on the plate | 2 |
| Done | Column, paged, total count | Out tray: newest 6, title and time only | Not listed | Out tray pages back, shows the outcome; `/office` gets an Out tray | 2 |
| Card details: priority, delay, kind, role, sent back ×N, filed by, from notes, agent, files, updated, reopen note, outcome | Every card | Titles only | Titles only | Same `DutyCard` in the desk panel; outcome and reason lines in the rooms | 1, 2 |
| Machines | Runner pill, linked to settings | "N of M machines online", not a link | — | Linked to settings, as on the Duties page | 2 |
| Search finished work, and index old work | Per board | Absent | Absent | One board's Office: same search, results in a panel | 3 |
| Add a duty (full form, files) | `DutyForm` in a panel | `QuickDuty` (same form) | Same, with a choice of board | No change | — |
| Every per-duty action: answer, approve or reject, note, edit, priority, status, models, expiry, files, cancel, delete, send back | Duty panel | Duty panel (the same one) | Duty panel | No change; every duty can now reach it | — |
| Open any duty | Any card | Only one named in a list, or first at a desk | Same | Any duty it counts | 1, 2 |

## Decisions taken

None of these spends money, publishes anything or is hard to undo, so they are taken here. Any of
them can be changed by writing on this duty or on the piece that builds it.

| Question | Decision | Why |
| --- | --- | --- |
| Does the Office get status columns or a list view? | No. It gets a **desk panel** and fuller rooms. | Columns would be the Duties page again. A desk is the Office's own unit: "what is this role doing and what is waiting for it". |
| What does selecting a cubicle do? | It opens that desk's panel. Today it opens the desk's first duty directly. | A desk holds many duties, and only the first was reachable. The working duty is the first thing in the panel, so reading it takes one more click. |
| Where do the actions live? | In the duty panel, opened from any card, over the desk panel. | One place for every action, the same as the Duties page. No second copy of `Duty.vue`'s checks (confirmations, `canDelete`, approvals). |
| Is the desk panel kept in the address? | Yes: `?desk=<project_id>:<role_id>`, beside `duty`/`schedule`/`on`. | Back closes it, a reload reopens it, and a middle click opens it in a new tab, as with the duty panel. |
| Does `/office` read blocked and failed duties? | Yes. Two more reads of the shape it already uses, each bounded at 200. | It already reads active, queued and needs_decision that way. Without these, its plates leave out blocked work (a bug) and failed work stays hidden. |
| Where does search go? | One board's Office only, in a panel. | The API searches one board. |

## What exists, and is reused

- `useDutyPanel.js`: the duty and schedule panels kept in the address, `useOpenDuty`, and
  `useDutyWrites`. The desk panel joins the same address handling.
- `SidePanel.vue`: a native modal `<dialog>`. Two panels open at once stack: the one shown later is
  on top, Escape closes only that one, and focus goes back to what opened it. The dialog closes
  before unmounting so the browser can restore focus. Query-only navigation keeps focus in the panel
  flow.
- `DutyCard.vue`: the Duties page's card, with every badge, the activity line and `QuotaRetry`. Its
  link opens the duty panel through `useOpenDuty`. It needs no `team` injection: on a desk the role
  is known.
- `AnswerCard.vue`: answering in place, as `WaitingOnYou` does.
- `team.js`: `buildingFloor` builds every desk's `asking`, `working` (with activity) and `tray`
  (sorted in scheduler order), and `onCall`. All of it is pure and checked by
  `scripts/team-ui-check.mjs`.
- `DutyLink.vue`: a link that opens in the panel on a plain click.
- Board.vue's search (`/duty/search`, `/board/reindex`, `res.search` from `/board/open`). It is
  moved out of Board.vue, not copied.

## Design

### Piece 1: the desk panel

**Address.** `useDutyPanel` also answers `readingDesk` (the `desk` query string, or null),
`openDesk(key)` (a `router.push` that keeps the other query keys), and `closeDesk()` (a
`router.replace` that drops `desk`, `duty`, `schedule` and `on`). The duty and schedule panels
share one history entry above the desk. Closing that panel goes back when the previous entry
resolves to the desk's address, including URL-encoded desk keys. The next Back returns to the
cubicle. A direct link without that entry
closes the upper panel in place. Both paths keep `desk`.
The key is the desk's own `desk.key`, `<project_id>:<role_id>` (a board with no team has
`<project_id>:`). It names its board, so `/office` needs no `on` for it.

**The building** (`OfficeBuilding.vue`). Every cubicle becomes an `<a>` whose `href` is the
current page with `desk` set. A plain click (`plainClick`) calls `preventDefault` and emits
`desk` with `{ key }`. Any other click is left to the browser. The cubicle's own `ask`, `open` and
`schedule` emits go: what they opened is in the panel now. The plate keeps its "? N need you"
(`ask`) and "+ Duty" (`add`). Each cubicle's `aria-label` (`deskSays`) ends with ", open desk". The
hover strip under the building stays as it is.

**`team.js`** gets `deskOf(floor, key)`, which returns `{ room, desk }` or null.

**New `app/src/components/DeskDrawer.vue`**, a `SidePanel` labelled with the role's name. Props:
`boards`, `duties`, `activity`, `next` (the same ones the building takes), `deskKey`, and `single`.
It computes `deskOf(buildingFloor(...), deskKey)` and draws, top to bottom:

1. The role: its name, `levelLabel(level)`, its `summary`, the board's name with its `boardColor`
   (only on `/office`), and `roleTraits` as small badges.
2. **Waiting on you**: an `AnswerCard` for each `desk.asking`. It re-emits `answered` and `open`.
   The card shows the question immediately and reuses options already read by the floor. For an
   uncached question, “Show answer options” loads them on demand. The floor and drawer block repeat
   submissions during the write and while an accepted answer is still waiting for the Office to
   refresh. A failed write can be retried. A later question on the same duty can be answered.
   If the focused card leaves, focus moves to the desk's Close button.
3. **Working**: a `DutyCard` for each `desk.working`, with `:activity="w.activity"`. That card
   carries Retry now.
4. **On call**: when `desk.onCall` is set, "“title” is due in 3h" (`until`) as a button that emits
   `schedule` with `{ projectId, scheduleId }`. An older server that omits the schedule ID shows
   the due time as text.
5. **In tray · N**: a `DutyCard` for each of the first 20 in `desk.tray`, then "Show all N". These
   rows are already in hand, so showing them all asks the server nothing and moves focus to the
   first newly visible card.
6. When the desk has none of these: "Nothing at this desk. <Role> is on a break."
7. When `deskOf` answers null (including an Office with no boards): "This desk is not in the office
   now." The panel stays open until dismissed.

It updates live from its props, so a duty that is handed on leaves the panel. An answer that lands
after the panel closes still refreshes the Office through `useDutyWrites`.

**The pages.** `Office.vue` and `OfficeAll.vue` render `<DeskDrawer v-if="readingDesk && <loaded>">`
**before** `DutyDrawer`/`ScheduleDrawer`, as a sibling, **not** in their `v-if`/`v-else-if` chain.
A duty opened from a desk then opens over the desk panel. Closing the duty shows the desk again,
with focus on the card that opened it or on Close if a live update removed that card. A reload with
both `desk` and `duty` mounts both, the duty
on top. The panel's `answered` re-reads the duties (`loadDuties` / `loadOfficeDuties`), and its
`open`/`schedule` go to the page's `openDuty`/`openSchedule`. `OfficeAll`'s `openAsking` and the
building's `@ask` keep serving the plate's "? N need you".
The desk and any panel above it wait for a successful initial Office read. If that read fails, the
page alert stays accessible. A successful empty board list still lets a stale desk link show the
missing-desk message.

**Retry now on `/office`.** `runsByDuty` in `boards.js` adds `machineId: l.machine_id` and
`machineOwnerUid: l.owner_uid`. `/projects/runners` already sends both. Then `QuotaRetry` shows
there under the same rule as on the Duties page.

### Piece 2: the rooms

**New `app/src/components/OfficeRoom.vue`**, the `.room` markup and styles moved out of
`Office.vue`. Props: `title`, `sub`, `rows`, `shown` (how many show before "Show all N"), `empty`,
`more` (a boolean that shows "Show more", which emits `more`), `loading`, and `tone` (`''`, `you`,
`done` or `fail`, for the border). Each row is `{ key, projectId, dutyId, title, note, noteTone,
board }`. `noteTone` is `''`, `back` or `fail`. `board` is `{ name, color }` or null. Its link is
`DutyLink`, so a plain click opens the duty panel. `Office.vue`'s existing rooms (Waiting room,
Across the floor, Out tray) move onto it unchanged.

**`team.js`:**

- `buildingFloor` counts `room.failed` the way it counts `room.blocked`. A failed duty sits on no
  desk.
- `roomSays` in `OfficeBuilding.vue` adds "N failed".
- New `waitingBehind(duty, byKey)` returns `behind “<title>”` when `byKey` has the duty named by
  `duty.blocked_by`. Otherwise it returns `behind another duty`.

**One board's Office** (`Office.vue`):

- `LIVE_STATUSES` adds `failed`. This is the same `project_id = X, status in […], updated_at desc`
  read and index as the Duties page's working set, which already includes `failed`. It adds no
  query.
- The rooms beside the building, in this order:
  1. Waiting on you (unchanged).
  2. **Failed** (only when there is one; `tone="fail"`): first 4, then "Show all N". The note is
     `ago(finished_at || updated_at)` followed by the first lines of `plain(outcome_summary)`. "Did not
     work?" and Delete are in the duty panel it opens.
  3. **Waiting room** (blocked): first 4, then "Show all N", each noted `waitingBehind`.
  4. Across the floor (unchanged).
  5. Report duties' In tray goes here.
  6. **Out tray**: the 6 most recently updated finished duties. "Show more" appends the next 6 from the `done` read's `cursor`, as
     `Board.vue`'s `loadColumn(…, { append: true })` does, up to 60 rows. A refresh re-reads as deep
     as is shown. Both trays keep the datastore's `updated_at desc` order, including after a
     finished duty is edited. The note is the finish time followed by the outcome's first lines.
- In the header, "N of M machines online" becomes a `router-link` to the board's settings, as the
  Duties page's runner pill is.

**Every board's Office** (`OfficeAll.vue`):

- `loadOfficeDuties` adds `read("blocked", "desc")` and `read("failed", "desc")`. Both use the
  `status = X, updated_at` shape and the `PER_STATUS` limit it already uses for the other
  statuses. Their rows join `officeDuties`, so the plates count them.
- Under `WaitingOnYou`, a row of rooms (`grid-template-columns: repeat(auto-fill,
  minmax(min(100%, 18rem), 1fr))`): **Failed** and **Waiting room** (each only when not empty),
  and **Out tray** (8 of the 30 most recently updated `done` rows, "Show all" up to those 30). Every
  row carries its board's name and `boardColor`. For boards outside the loaded projects page, the
  console reads their names by key in authorized batches of up to 100 distinct boards.

### Piece 3: search in one board's Office

- New `app/src/lib/useFinishedSearch.js`. `useFinishedSearch(projectId)` (a ref) answers
  `{ query, searching, hits, reindexing, reindexed, error, run, clear, reindex, drop(dutyId),
  patch(duty) }`. It moves the Duties page's `limit: 25` and the `/board/reindex` cursor loop,
  followed by another search. Each request has a deadline. Changing boards or leaving the
  page cancels pending requests and stops any remaining reindex pages.
- New `FinishedSearchBox.vue` (the `role="search"` form) and `FinishedHits.vue` (the results
  section: heading, the empty state with "Index this board's finished duties", and the `DutyLink`
  cards). Both are moved from `Board.vue`'s template.
- `Board.vue` uses all three. Its `onDeleted`/`onChanged` call `drop`/`patch`. **Nothing a person
  sees on the Duties page changes.**
- `Office.vue` reads `searchable` from `/board/open`'s `search`. When it is set, the search box sits
  in the header row beside "Add a duty". Results open in a `SidePanel` labelled "Finished work".
  The panel shows pending searches and errors. Closing it clears the search, cancels pending
  requests and returns focus to the search field. A hit opens the duty panel over it. The page's
  `useDutyWrites` handlers also `drop`/`patch` hits. The search stays out of the address.
- Result titles and agent IDs wrap inside the Office panel. The empty state shows indexing
  progress until all pages and the follow-up search succeed. If a page or the search fails, the
  panel shows the error and keeps the index action available for retry.

## Security, performance, failure, compatibility

- **Security.** The console only reads and calls what it already reads and calls: datastore reads
  under the existing row rules, and `/duty/search`, `/board/reindex` and `/machines/retry`, each
  checked by the function. Nothing new is rendered as HTML. Outcomes and briefs go through
  `plain()` in lists, and `markdown()` stays in `Duty.vue`. No new route, grant or secret.
- **Performance.**
  - One board's Office: no new query (failed rides on the working set). Out tray paging is one
    bounded indexed read per "Show more".
  - `/office`: two more indexed reads per coalesced live event, each at most 200 rows, with the
    same shapes as today's three. `backend/indexes.json` has them already: `owner_uid, status,
    updated_at` for owners, and the member branch as for today's reads. Check that the network
    response has no `auto_indexed`. Only room rows whose boards are missing from the projects list
    need point reads for their tags.
  - The desk panel computes its list from rows in hand and makes no thread reads when it opens.
    The first eight floor questions warm a shared page cache with their existing bounded reads.
    Other cards fetch their options on demand. Departed or changed questions leave the cache.
- **Failure.** Search errors show in the panel, as on the Duties page. A desk that no longer exists
  says so. Office duty reads time out after 10 seconds. A failed refresh leaves the lists as they
  were and shows the page's error. The single-board Out tray appears after its first successful
  read. Only the latest `/office` duty refresh may update its rows, plate counts, or error.
- **Compatibility.**
  - Old links to `/b/:id/office?duty=…` still open the duty.
  - A bookmarked `?desk=` for a removed role says it is not there.
  - There is no data or API change, so older daemons and CLIs are unaffected.

## The pieces

Each piece is its own duty, filed in this order. Each lands on its own; they touch different parts
of `Office.vue`/`OfficeAll.vue`, so a later one rebases over an earlier one. All are console-only,
so each goes to the Engineer.

| # | Piece | Duty | Role | Needs |
| --- | --- | --- | --- | --- |
| 1 | The desk panel: every duty at a desk, answerable and openable; Retry now on `/office` | `duty_01M8VQ0WESYJZ7WHWCG1SGZN64` | Engineer | — |
| 2 | The rooms: Failed, every blocked duty, Out tray paging and outcomes; `/office` reads blocked and failed | `duty_01M8VQ19R7FPCX90ZSVHZSDR9R` | Engineer | — |
| 3 | Search finished work from one board's Office (moved out of `Board.vue`) | `duty_01M8VQ1J1DY898SYBXJQ4KNZR4` | Engineer | — |

## Tests

The full command from `board_profile` runs every `scripts/*-check.mjs`. Every piece is a console
change, so the rules also want the browser: `npm run demo`, then `npm run dev`. Check desktop and
390 px, keyboard focus, light and dark themes, and the loading and error states.

| # | Unit (`scripts/*-check.mjs`) | Browser |
| --- | --- | --- |
| 1 | `team-ui-check.mjs`: `deskOf` finds a desk in any room, answers null for an unknown key, and finds the `<project>:` desk of a board with no team. `dashboard-check.mjs`: `runsByDuty` carries `machineId`/`machineOwnerUid`. | Select a desk with a queued duty 2nd in its tray and open it from the panel. The duty panel is over the desk panel. Escape returns to the desk panel with focus on that card; Escape again returns to the office with focus on the cubicle. Reload with `?desk=…&duty=…`: both open, the duty on top. Middle-click a cubicle: a new tab at the desk. Answer a question in the desk panel: the floor moves. Use Tab and Enter only. Do the same on `/office` (with `on`). Retry now needs a limited run: say if it was not seen. |
| 2 | `team-ui-check.mjs`: `buildingFloor` counts `failed` per room and puts it on no desk; `waitingBehind` names a blocker in hand and falls back when it is not. | Cancel a duty and send it back. Expand blocked and finished rows. Verify an edited finished duty has the same order in both trays and paging preserves the existing rows. A live refresh retains the tray's depth. A failed initial read never displays an empty tray. A delayed `/office` refresh cannot replace newer rows or raise an old error. Boards beyond the first projects page have named tags. Check the plate counts, the original building room borders, and the 390 px layout. |
| 3 | — (no pure logic changes). | Search on one board's Office finds a finished duty, and a hit opens over the results. "Index this board's finished duties" works on a board indexed before search existed. **The Duties page's search works exactly as before** (regression). |

`npm run smoke` is not needed: no function, auth, datastore rule or API changes.

Piece 1's browser check counts requests for repeated Enter before and after the response and for a
12-question desk. It checks Back after Escape from an encoded desk, Escape after a live update
removes the opener, a failed working-set read, and a stale bookmark in an Office with no boards.

## Risks

| Risk | How it is checked |
| --- | --- |
| Someone used to one click on a desk to read its duty now needs two. | The working duty is the first thing in the panel. The decision is recorded above and is easy to change. |
| Two stacked `<dialog>`s mishandle focus or Escape. | Piece 1's browser check walks open, Escape and Escape again with the keyboard. |
| `/office` gets slower on big accounts. | Two bounded indexed reads. Check for no `auto_indexed`, and compare the time to first floor before and after on the demo data. |
| Report duties piece 5 adds a room to `Office.vue` at the same time. | Whichever lands second uses `OfficeRoom.vue` for the In tray ([below](#overlap-with-report-duties)). |
| Moving search out of `Board.vue` changes the Duties page. | Piece 3's regression check, and `onDeleted`/`onChanged` still patch hits. |

## Overlap with report duties

`report-duties.md` piece 5 adds an **In tray** room to `Office.vue`, above the Out tray, and an
unread list under `WaitingOnYou` on `/office`. This design leaves that slot free (room 5 above).

- If piece 2 here lands first, report piece 5 draws its In tray with `OfficeRoom.vue`.
- If report piece 5 lands first, piece 2 here moves its In tray onto `OfficeRoom.vue` with the other
  rooms.

## Rollout

Console only. `duty_integrate` lands each piece on `main`, which publishes the site release and
the hosted console (see the team memory). To roll back, revert the piece's commit. No data, API or
index changes, so nothing needs migrating.

## Whole-feature acceptance, 2026-12-02

Duty `duty_01M8WP0VNBFMYRFSAPH71NAGHN` exercised the combined landed features at
`9f2318070597c1571c7992a69286f24dde069b5f`. People can manage the tested duty lifecycle
from the Office, with one remaining finished-search consistency defect filed below.

The independent browser journey ran at 1280 px/light and 390 px/dark, using a real local
emulator, the seeded demo account, and a board with the software team:

- Filed a duty with a text attachment from Office and opened it from the intake desk.
- Reloaded its bookmarked desk and duty drawers, changed its priority, then cancelled it.
- Verified it left the desk and appeared in Failed with the cancellation reason; found and
  opened the same duty from finished search.
- Sent it back with a reason, closed the duty drawer, and verified it returned to the desk
  and left Failed. The search result inconsistency below was reproduced at both widths.
- Opened the same duty from the all-boards Office, marked it done, and verified it appeared
  in both Offices' Out trays.
- Indexed the manually finished duty using the Office search panel, opened the result,
  deleted the duty, and verified both the result and Out tray row disappeared.
- Observed no JavaScript errors or page overflow during this journey; inspected mobile
  screenshots of the Office and the inconsistent search panel.

The full registered build/check/vet/test command passed, including the desktop TypeScript
check and Windows compilation. The local API smoke suite passed **425 checks**, including
owner/member access, outsider REST/MCP calls, submit tokens, search scoping, and attachment
privacy. No new server routes or data migrations are introduced by these Office pieces:
their reads retain owner/member grants, writes use the existing authorized duty handlers,
and displayed Markdown uses the shared renderer. Duty writes commit independently of search;
an interrupted reindex can be retried, and failed Office reads retain their previous snapshot.

All three existing browser scripts also passed against this combined build:
`office-desk-browser.mjs`, `office-rooms-browser.mjs`, and `finished-search-browser.mjs`.
They covered desktop/mobile themes, keyboard and Back/Escape navigation, on-call schedules,
Retry now, repeated/interrupted answers, empty/missing desks, lazy question reads, room paging,
overlapping refreshes, errors/timeouts, real search/reindex, and the Duties search regression.

Follow-up **`duty_01M8WVQJAE2SG03T89N5YSVVXV`**: remove reopened duties from finished
search results in both Office and Duties. Reproduce by cancelling a duty, searching for it
in Office, opening the hit, using **Send back to the queue**, and closing the duty drawer.
The panel still says **1 finished duty** while the hit has a **queued** badge and the previous
cancellation outcome. The desk and Failed room have already reconciled correctly.
`useFinishedSearch.js` patches the hit's title/status without dropping nonterminal duties.
The follow-up requires browser regressions for reopening and status editing, terminal-to-terminal
updates, counts, and focus after the opening search hit disappears.

This acceptance record changes documentation only and triggers neither release workflow.
Hosted-runtime behavior and production deployment were not exercised by this check.
