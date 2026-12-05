# Post-deploy checks: combined acceptance

Duty: `duty_01M8THXQDH5SC2K5CQPSNQA2K9` (design), pieces 1–4 of
[post-deploy.md](../design/post-deploy.md) with the wait of [post-deploy-wait.md](../design/post-deploy-wait.md).
Baseline: `acc2/postdeploy` at `1d8ac7c7a32d7b6d5b57adef24ff752efc8513bd` (the fix for F1, and a
held complete's report carried through the hold), on `a8abb6a` (a delivery seal fix, judged here only
for regressions) and `c74d313`, over the first check's baseline `f9873fdd210616f053cf23c54aaefae374e7c7ae`
on `origin/main` `d8b9b239be6574de91cce99ccbc98ca6830aca89`.
Checked on 2026-12-04 on the emulator, with the real daemon, bare Git remotes and `scripts/fake-gh.mjs`.

**Combined acceptance passes**, with three Low findings (L1–L3), all since fixed in `98c6ba7` (see
"Findings"), and no High or Medium one. The first
check, on `f9873fd`, did not pass, on F1 (Medium): a failed deploy a wait gathered was filed as an
`immediate_blocker` in the lane's name and parked whatever that lane held. **F1 was found, then fixed
in `1d8ac7c`**: on the fixed stack both reproductions now end as they should, and the new filing rule
held against every way of filing tried. Everything the design asks of the boundary between landing and
finishing holds within a duty: in every race tried, the later landing was either checked before the
duty was done, or refused with the remote unchanged. A complete held with `report: true` ends as a
done report, unread for the board's person. No product code was changed by this check.

## Acceptance list

From the design's life with the box ticked, wake text, failure, timeouts and restarts, Tests 1–4,
Risks, and *Landing and finishing are one at a time*:

1. With the box ticked a landing CI deploys is held: Blocked · Deploying, `waiting_on: deploy`, the
   session's summary as `pending_outcome`, no agent or lane held, other duties worked meanwhile.
2. The session is answered the held text, and every later complete the same; nothing more lands.
3. When every followed repository settles, the same conversation is resumed with the report, the
   check note and its earlier summary; its complete with nothing new landed finishes the duty.
4. No workflow started anywhere: done with `pending_outcome` and "Nothing to deploy", no session.
5. A failed deploy wakes the duty with the log's tail and files no fix duty; its fix is held again.
6. Still running at `Within`: woken, saying so, with the run's address.
7. Two repositories: one wait, both followed, woken only when both have settled.
8. A restart mid-wait takes the wait up from `RunRecord.Deploy`, whatever the profile says by then.
9. A person moving or cancelling the duty ends the wait; a failure gathered and never told is filed.
10. Box unticked: the complete is passed on and the deploy only noted, as before.
11. A team board: the reviewer (QA) lands, and QA's own conversation is woken.
12. The clock wakes a wait no machine reports at `wake_at`, for any machine.
13. Races: a hold whose answer is lost, a late hold, a complete passed on racing a second integrate,
    a complete whose answer is lost, a late complete after a refused retry. Each ends with the later
    landing checked before Done, or refused with the remote unchanged.
14. The console: the box, what to check and the update line in Settings; Deploying on the card and
    the duty; the report on the thread once woken.
15. The function's routes: machine-only, REST-only, idempotent, fenced (Tests 1).
16. (Re-check, `1d8ac7c`.) A failure filed when a wait ends interrupts nobody: neither the duty's own
    next session (repro A) nor an unrelated duty on the freed lane (repro B); an agent's own
    `immediate_blocker` still parks its duty.
17. (Re-check.) A held complete's `report: true` is kept through the hold as `pending_report`, and the
    duty finishes as a report — unread for the board's others — whether its woken session's complete
    or the deploy report itself finishes it; an explicit `report: false` at the finish wins.
18. (Re-check.) The `Running` line says how long the deploy was really followed.

## Combined behavior

A throwaway harness (`dist/verification/post-deploy/acc.mjs`, with its own agent `acc-agent.mjs`
written apart from `scripts/fake-claude.mjs`'s deploy branches, and a `gh` wrapper over
`scripts/fake-gh.mjs` whose runs are scripted per landed commit) made a board with two repositories
on bare remotes, paired a machine and ran the real daemon behind a stand-in that can drop, delay,
park or refuse one request. The deploy settings were saved through the console's own mapping
(`profileDraft`/`profilePayload`), and the box and "What to check" were ticked in the console's
Settings page in a real browser.

- **Unticked**: the landing completed in one session, never Deploying, and `Deployed: deploy.yml
  passed for …` was noted on the thread.
- **Ticked**: the machine reported `deploy_checks` naming the board. The duty went Blocked with its
  wait on this machine and the summary pending; the session was told *"Not done yet: this board checks
  each deploy before a duty is done. The runner is following deploy.yml for <12> and will wake this
  conversation with its outcome. Stop now."*, the same again on a second complete, and its
  `duty_integrate` was refused. The console showed Deploying on the board and the duty page's
  Deploying panel with the pending summary. When the run passed, the same session id was resumed
  with `Deployed: deploy.yml passed for <12> — <url>`, the check note and its earlier summary; it
  integrated (a no-op) and completed: done, two sessions, the thread saying it waited and how the
  deploy went once each, and the console showing the report on the thread.
- **Nothing deployed**: done in one session, outcome = summary + `Nothing to deploy for <12>:
  deploy.yml did not start for this commit.`
- **Failed**: woken with `deploy.yml failed for <12> (<url>). Failing steps (tail): …` including the
  scripted error; the fix landed, was held for the fix commit, and the duty was done after its
  deploy passed: three sessions, one conversation, no fix duty filed.
- **Two repositories**: held following `deploy.yml for <main>; tools.yml for <tools> in \`tools\``;
  still waiting with only main settled; woken with both lines once tools settled.
- **Within**: a run left `in_progress` woke the duty after `Within` with "still in_progress … Look at
  it yourself: `gh run view <url>`" (first check). On the re-check the duty was woken at `Within`
  both times, but with "Did not see deploy.yml finish for <12>: context deadline exceeded … `gh run
  list --commit`" instead — see L1; the new "after 1 minute" wording could not be seen end to end
  for that reason, and rests on the Go test of `followedFor`.
- **Hard restart**: the daemon was killed with SIGKILL mid-wait and the run finished while it was
  down; the restarted daemon took the wait up and woke the same conversation, then done.
- **Moved by a person** (to queued, with main failed and tools still running): the wait ended
  `by: moved`, the failure was filed as `Fix the failed deploy of <12> (deploy.yml)`, and the duty
  finished without a deploy report. On `f9873fd` the session started after the move ran on a duty the
  daemon had just parked behind that fix duty (F1). On `1d8ac7c` (repro A, runs 4 and 5): the fix is
  filed `spawned_by` the moved duty, `immediate_blocker`, in no lane's name; the moved duty is never
  parked; its one session after the move integrates (nothing new) and completes — done after two
  sessions, as the design has it.
- **A lane that took another duty** (repro B, runs 4 and 5): `[acc-two]` held with main failed and
  tools running; a fresh duty Y claimed on the freed lane and its session started; a person cancelled
  the held duty, then tools passed. The fix was filed, Y stayed `active` throughout, and Y's session
  landed and completed as usual (nothing to deploy: done, one session).
- **Report through a hold** (runs 4 and 5): a session completed with `report: true` and was held —
  `pending_report: true`, not yet a report, unread for nobody; a second complete saying nothing kept
  it. Its deploy passed, the same conversation was woken and completed saying nothing of a report: the
  duty was done with `report: true`, `pending_report` cleared, and one unread row for the board's
  person carrying this finish's `report_id`. With nothing deployed, the deploy report itself finished
  it the same way (a done report, unread, one session). A woken complete with `report: false` ended
  not a report, unread for nobody.
- **The filing rule, attacked** (runs 4 and 5): through the daemon, an agent's own
  `immediate_blocker` (the daemon filling `spawned_by`) still parked its duty behind the new one, the
  blocker ran, then the parent finished. Straight at the function with the daemon stopped and a lane
  holding a duty: an old daemon's filing (`agent_id` the lane, `spawned_by` another duty) parked
  nothing; the new daemon's (no `agent_id`) parked nothing, whatever it named as `spawned_by`; an
  agent's own filing with no `spawned_by` or `spawned_by` its held duty parked it; `spawned_by` a duty
  that does not exist parked nothing. An agent naming another duty as `spawned_by` is not parked — L2.
- **Cancelled mid-wait**: stayed failed, never woken, no second session; the worker let go.
- **Team board**: `npm run smoke:team` — the reviewer lands, its complete is held with the QA role,
  and QA's own conversation is the one woken; a delivery parent's QA is woken once, no piece.
- **Clock**: a hold taken over REST with no daemon running, its `wake_at` moved into the past, was
  woken by the function's cron: queued, affinity cleared, `deploy_wait.by: clock`, and a report saying
  the machine did not report back, with `gh run list --commit`.

### The races

- **Hold, answer lost** (the stand-in sent the hold on and answered 503): the session was told the
  answer is not known. It committed in tools and integrated: the fence found the duty waiting, so the
  hold was confirmed and nothing landed — the tools remote unchanged. Completing again was answered
  held, following main only. Woken, the session landed tools (fence raised first) and was held again
  for it; done only after the tools deploy was checked.
- **Late hold** (answered 503, sent on later): tools landed after the fence was raised; the late hold
  reached the board and was refused `409 fenced` with the duty still active; the next complete was
  held following main and tools, and the duty was done after both were checked.
- **Complete passed on racing a second integrate** (a clean tree, the complete delayed three seconds
  on its way from a second client while the first integrated tools): the integration waited for the
  complete's answer, then was refused "this duty is complete on the board"; the tools remote unchanged.
- **Complete, answer lost after the board took it**: the duty was done; integrating tools after it was
  refused, the remote unchanged.
- **Late complete after a refused retry** (first complete parked, second refused as an unread note
  would be): tools landed only after the fence; the late complete arrived and was refused with
  `structuredContent.error.details.reason: fenced`, the duty still active; the next complete was held
  for tools, and the duty done after it was checked.

Harness, first check (`f9873fd`): run 1 found harness bugs only (asserting the wrong field, missing
board header, a race in arming the stand-in); run 2 passed **45 checks, 0 failed**; run 3, with the
lane case added, **45 passed, 2 failed**: the lane case (F1), and "woken in the same conversation" — a
harness race, not the product (the check read the agent's `acc-woken` event before the agent wrote
it; the event shows the same session id, `resumed: true` and the exact report). F1's own-duty path
reproduced in all three runs.

Harness, re-check (`1d8ac7c`, a fresh emulator data dir), with repro A and B turned into checks that
the duty is *not* parked, and the report-through-hold, blocker and filing-rule cases added: run 4,
**57 passed, 5 failed** — three harness bugs (the unread check compared against `report_id`, which
`/duty/get` does not return — the row was there, for the owner, one; a check that took the deploy
hold for a park; a lane freed with a status the API does not have) and the two Within checks (L1);
run 5, with those fixed, **64 passed, 2 failed** — the two Within checks (L1) only.

## Runs

Re-check on `1d8ac7c`:

- The full `board_profile` command: web, function and site builds; `build-deploy`; all 38
  `scripts/*-check.mjs`; syntax checks; CLI `go vet`, `go test ./...` and build; desktop build; host
  vet and tests; Windows vet — **all passed**. `go test ./...`: **1,406 tests and subtests passed, 0
  failed, 2 skipped** (the same two runner tests), 20 packages.
- `go test -race` on `daemon`, `deploy`, `state`, `board`: **1,049 passed, 0 failed** (daemon 911,
  deploy 55, state 23, board 60; 226 top-level), no race reported.
- On a fresh emulator data dir at `127.0.0.1:9402`: `npm run smoke` **658 passed, 0 failed**;
  `npm run smoke:runner` **239 passed, 0 failed** (with its new case: the lane's duty stays active);
  `npm run smoke:team` **74 passed, 0 failed**.

First check on `f9873fd`:

- The full `board_profile` command — **all passed**; `go test ./...`: **1,379 tests and subtests
  passed, 0 failed, 2 skipped** (two runner tests that need installed agent CLIs), 20 packages.
- `go test -race` on the same four packages: **1,023 passed, 0 failed**, no race reported.
- `npm run smoke` **658/0**, `smoke:runner` **236/0**, `smoke:team` **74/0**.
- `scripts/deploy-check-browser.mjs` (piece 4): passed at 1280 and 390 px in light and dark — the box,
  what to check, two secrets by keyboard, the ten-secret cap, the old machine's update line, a new
  board, and Deploying on the card and drawer until woken. Screenshots inspected. (Not re-run: the
  console changed by one line, in `app/src/lib/reports.js`, since.)

## Review

Read: `cli/internal/daemon/deploywait.go`, `mcp.go`, `run.go`, `ship.go` (the outcome hook),
`cli/internal/state/workspaces.go` (the record), and in `functions/src/duties.js` the deploy-wait,
deploy-report and fence routes, `finishDuty`'s refusals, and their routing in `index.js` and `mcp.js`.
On the re-check, all of `1d8ac7c`'s product changes: the filing in `ship.go`, `stillHeld` in
`run.go`, `raiseFence`'s answers, `holdReport` and `HoldForDeploy`, the enqueue rule and
`pending_report` in `duties.js`, `followedFor`.

- **The fix.** `ship.go` files the fix with no `agent_id`, `spawned_by` the failing duty; the board
  parks a lane's held duty for an `immediate_blocker` only when it names no `spawned_by` or names that
  duty (`duties.js:2486`), so even an old runner's filing with the lane's id leaves an unrelated duty
  alone. `execute` reads the duty again after `endWait` closed a held wait, at the start and before a
  later session, and starts nothing on a duty no longer the lane's active one (a failed read starts
  it, as before). `raiseFence` now refuses to land on an answer below the fence asked, and takes the
  board's fence as given otherwise — the first check's observation about `raised: false` is settled.

- **One at a time.** `callTool` takes the run's `holdMu` from deciding hold-or-pass-on to the board's
  answer (`passedOn` runs before the deferred unlock); `duty_integrate` takes it before `landsNoMore`.
  The daemon writes `landing_fence` into every complete it passes on and every hold, over anything a
  session sent. Every complete or hold sets `fenceDue`; the next landing raises the fence first and
  lands only on `raised`; `finished` and `waiting_for_deploy` (confirmed and widened when it is the
  wait on record) land nothing; an unknown answer lands nothing and the next try asks one higher, and
  what a complete carries meanwhile (`completeFence`) is never below what the board may hold. A run on
  a duty a session ran before starts with the fence due (`sentBefore`), and its fence comes from the
  claim or a fresh read. The only landing path is `duty_integrate`; a delivery child's contribution
  lands nothing deployable and is not fenced, by design.
- **The record.** Written asked before the hold; `Followed` only on confirmation; every change
  conditional on the wait id; a displaced worker writes nothing (`owned`); `takeUp` confirms and
  registers in one step. `closeWait` is the single end, under `endMu`, once per id.
- **The function.** All three routes are REST-only (`identify` allowlist, not MCP tools), need a
  machine key (403 otherwise), resolve the duty's board first (404 across boards), and check the
  agent id against the machine's prefix. `/duty/fence` also needs the duty active, `work` and held by
  that agent, only rises, and is one guarded write retried on conflict (503 after three); a finish or
  a hold is also one guarded write, so the board takes one before the other. A hold names its wait
  before anything else is looked at; a report answers `other_wait` and ended waits from the row
  alone, is pinned to its hold by `waiting_rev`, and checks the holding machine before applying. An
  agent's `/duty/complete` and `/duty/fail` on a waiting duty are refused, with `structuredContent`
  over MCP only for that refusal and `fenced`.
- **Observations, not findings.** An agent's complete is not required to find the duty active (as
  before this split); the fence and the waiting refusal are what keep a late one from finishing past a
  landing. With repro A fixed, the moved duty's next session and the fix duty can both be worked at
  once, on two lanes, about the same failure; the moved session is not told of the failure (the
  design's choice: it is filed, not told). An old runner against the new function still parks the duty
  its lane just claimed again when it files that duty's own gathered failure with the lane's id
  (`spawned_by` equals the held duty — the REST case "agent_id the lane, spawned_by the duty it holds"
  is that shape) and, having no `stillHeld`, still runs a session on it: repro A persists for runners
  older than `1d8ac7c` until they update; the unrelated-duty case (repro B) does not.

## Findings

L1–L3 were fixed after this check in `98c6ba7`, each with a test that fails without its fix; the
emulator suites passed again on that commit.

### L1 — Low: a deploy wait's follow ends on the wall clock, its context on the monotonic one

`cli/internal/deploy/watch.go:231-236`: for a wait, `Since` is the hold's time read back from
milliseconds (`deploywait.go:1155,1178`), so it carries no monotonic reading, and `start`, then
`end = start + Within`, are wall-clock times. `watchCtx` is `context.WithDeadline(ctx, end)`, whose
timer runs on the monotonic clock from when it was made. When the wall clock steps back during the
follow, the context expires while `time.Now().Before(end)` (`:260`) still holds: each poll fails at
once with `context deadline exceeded`, three of them return the error (`:277`), and the duty is woken
with *"Did not see deploy.yml finish for <12>: context deadline exceeded"* (`ship.go:169`) instead of
*"deploy.yml was still in_progress for <12> after 1 minute; … `gh run view <url>`"*.

Reproduced in re-check runs 4 and 5, on a WSL2 machine whose wall clock stepped back by 0.4–1.9 s
about every 30 s (26 backward steps in run 5's `gh` log; none in the first check's run 3, which passed
the same case). The duty is still woken at `Within`, and told to look for itself with `gh run list
--commit`, so nothing is lost; the line is wrong and the run's address is missing. Not from `1d8ac7c`
(the code is the same on `f9873fd`). Expected fix: decide "past Within" by the follow's own context
(a `Runs` error with `watchCtx` past its deadline means Within was reached: report `Running`), or
give `end` a monotonic reading (`time.Now().Add(time.Until(end))`). A Go test with a `GitHub` whose
`Runs` returns `context.DeadlineExceeded` while `end` is still ahead.
**Fixed in `98c6ba7`:** `watchStart` carries `Since` as an offset from now, so every deadline runs on
the monotonic clock (`TestWatchStartIsMonotonic`), and a listing cut off by Within after one that
showed the run reports it still running (`TestFollowListingCutOffByWithinReportsRunning`).

### L2 — Low: an agent's `immediate_blocker` naming another duty as `spawned_by` no longer parks its duty

`functions/src/duties.js:2486` parks a lane's held duty only for a filing with no `spawned_by` or
`spawned_by` that duty. The daemon fills `spawned_by` only when a session leaves it out
(`cli/internal/daemon/mcp.go:336`), and its `duty_enqueue` description still tells a session that
`immediate_blocker` "parks your assigned duty behind the new one: stop this session"
(`mcp.go:533`). Reproduced (runs 4 and 5): `[acc-blocker]` filed `immediate_blocker` with
`spawned_by` a finished duty and stopped as told; the answer said `blocked_duty_id: null`; the daemon
logged "the session stopped without finishing … attempt 1 of 3" and ran it again at once, and the
duty landed and was done before the blocker it had filed was worked. Before `1d8ac7c` the same filing
parked the duty. A session that names a wrong `spawned_by` is rare, but the blocker it meant to wait
for is then worked after it. Expected fix: for an agent's own filing (the caller's `agent_id`, the
lane's session), park the held duty whatever `spawned_by` says, or have the daemon set `spawned_by`
to the run's duty for `immediate_blocker` unless it names that duty; or say in the tool's text that
naming another duty files without parking.
**Fixed in `98c6ba7`:** the daemon always sets a session's `immediate_blocker` to be `spawned_by` the
session's duty (`TestEnqueueBlockerNamesTheSessionsDuty`); `deploy-watch.md` says so, and what a
runner older than `1d8ac7c` still parks.

### L3 — Low: `pending_report` outlives a person ending the wait

`functions/src/duties.js:3250` makes a finish a report when `pending_report` is set and the complete
says nothing; `pending_report` is cleared only when the duty finishes (`:3279`, `:4459`). Moving a held
duty back to queued (the wait ends `moved`) keeps it (observed, runs 4 and 5: `true` before and after
the move), so a later session's complete that says nothing — after a person sent the duty back to be
done again — finishes it as a report, unread for everyone. `pending_outcome` also outlives the move,
but nothing reads it then; `pending_report` decides the finish. Expected fix: clear `pending_report`
(with the hold) when a person moves a waiting duty, or decide and document that the move keeps it.
**Fixed in `98c6ba7`:** any change of status by a person clears `pending_report`, and the summary
stays for the next session; `deploy-wait-check` finishes a moved duty as no report, and
`post-deploy-wait.md` says so.

### F1 — Medium, found, then fixed in `1d8ac7c`: a failure filed when a wait ends parked whatever duty the lane's agent held

*As found on `f9873fd`; on `1d8ac7c` both reproductions end as they should (see Combined behavior),
and the Go tests `deployfiling_test.go` cover them.*

`cli/internal/daemon/ship.go:238-246` files a failed deploy as
`{priority: "immediate_blocker", spawned_by: run.DutyID, agent_id: run.Agent}`. On the board
(`functions/src/duties.js:2460-2470`) an `immediate_blocker` from an agent means "I cannot continue":
the duty that agent holds active is parked behind the new one. Deploy-watch only filed after a duty
was done; piece 3 files from `closeWait` (`deploywait.go:1442-1444`) whenever a wait ends without a
report that told the failure — a person's move or cancel, the clock, an unknown end — and from
`endWait` at the start of a session (`run.go:332`). By then a hold has freed the lane, so its agent
id (`<prefix>/1`) is in use again:

- **The duty's own next session** (reproduced in runs 1 and 2): `[acc-two] [acc-move]` held with
  main failed and tools running; a person moved it to queued. The daemon claimed it, `endWait` filed
  the fix duty in the name of the agent that had just claimed it, the board parked the duty behind it,
  and the daemon launched the session anyway (`resuming … ; parked …` in its log). That session's
  `duty_integrate` answered *"nothing was landed: duty '…' is not an active work duty that
  '<prefix>/1' holds"*, its `duty_complete` *"call duty_integrate first"*; the fix duty ran, then a
  third session finished the duty. The same holds for a duty the clock woke.
- **An unrelated duty** (run 3): `[acc-two]` held with main failed and tools running; a fresh
  `[acc-slow]` duty Y was claimed on the freed lane `<prefix>/1` and its session started; a person
  cancelled the held duty and tools then passed. The wait's worker filed `Fix the failed deploy of
  <12> (deploy.yml)` with `agent_id: <prefix>/1`, and the board parked Y (`active` → `blocked`,
  `blocked_by` the fix duty) under a session that knew nothing of it. Y's session went on: its
  `duty_integrate` pushed its commit to `main` (Y's run had sent no complete, so no fence was due),
  then its complete was refused — *"this board checks each deploy before a duty is done, and it did
  not take this duty to wait for its deploy … is not an active work duty that '<prefix>/1' holds"* —
  and the daemon logged `duty <Y> left its deploy wait, and the board did not say how`. Y's work is
  on `main` while Y sits blocked behind another duty's fix, with no wait following its deploy. What
  happens when Y is next run was not observed (the harness ended there).

Nothing is lost, and no duty is marked done past an unchecked landing, but a session is spent on a
duty already parked and told something false about why; a duty nobody touched is interrupted by
another duty's deploy; and its work can land on `main` after the board parked it, with its hold
refused and no wait following that deploy. The same filing (`ship.go`, `agent_id: run.Agent`) is
on `origin/main` for deploy-watch's late failures, so the unrelated-duty case predates piece 3; piece
3 makes it common, since every wait ended by a person or the clock with a gathered failure files. Expected fix: file a deploy failure without interrupting anyone — no `agent_id` (or
a board-level filing) so `immediate_blocker` only orders the queue — and, in `execute`, read the duty
again after `endWait` before launching a session. A Go test: a wait ended `moved` with a gathered
failure while the run's agent holds another active duty; that duty stays active.

**Fixed in `1d8ac7c`** as expected: no `agent_id` on the filing, the board's park limited to a filing
from the held duty (or naming none), and `execute`'s fresh read after `endWait`. Re-checked end to end
in runs 4 and 5 (repro A and B pass), by the function attacks above, and by `smoke:runner`'s new case.

## Limits

- GitHub is scripted (`scripts/fake-gh.mjs` behind a wrapper); no real workflow, `gh` or Actions
  run was followed, and `ci-dispatch` was exercised only by the Go tests and smokes.
- Native Windows was not run: only the Windows `go vet` of the desktop app. No dutyboard binary ran
  on the Windows side.
- Emulator only; no production board, function or machine was touched, nothing was pushed.
- The clock case set `wake_at` in the past directly in the emulator's datastore, then let the real
  cron wake it.
- A board whose function predates fences (`fenceless`) was covered by the Go tests' `noFence` board
  only, not end to end.
- Throwaway harness, logs and screenshots are under ignored `dist/verification/post-deploy/` in
  this worktree; none is committed.
- The re-check's new `Running` wording ("after 1 minute") was not seen end to end (L1 took its place
  on this machine's stepping clock); a mixed-version machine (a runner older than `1d8ac7c` against
  the new function) was tried only by its filing over REST, not with an old binary.
