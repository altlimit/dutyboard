# The deploy wait: how a machine and the board agree on it

Design for the rebuild of piece 3 of [post-deploy.md](post-deploy.md)
(`duty_01M8VP1G844GJVQ3DQ1PJ4ZK30`). **Status: chosen by the Architect after three QA returns.**
It replaces how the daemon and the board talk about a held duty. What the owner sees, and what a
session is told, do not change. Where this file and post-deploy.md disagree about the two routes,
the record or the daemon's steps, this file is right. Change it in the same commit when what is
built differs.

## Why the first build did not converge

The ordinary flow worked from the first hand-off. Every one of QA's 23 findings after that was one
shape: **the daemon guessed what the board had done from an answer that was lost, late or
ambiguous**, and each fix closed one ordering and opened the next.

- A hold had no name the daemon knew beforehand. After a lost reply it could not tell "my hold was
  taken" from anything else, and a new session or a restart could not name the earlier attempt.
- A report was not idempotent. A retry of a report that had been taken answered 409, the same as
  "a person moved it", so the daemon could not learn what the woken session had been told or
  whether the duty had finished.
- `/duty/complete` finishes a duty that waits, so every path that passed a complete on was a way to
  skip the check.
- Four places (`holdForDeploy`, `execute`, `resumeDeployWaits`, `reportWait`) each reconciled on
  their own.

So the fix is not a fourth round of patches. Three rules:

1. **The machine names the wait before it asks**, and the name is a function of what landed. Any
   retry, by any session, after any restart, names the same wait.
2. **The board remembers the duty's last wait and how it ended**, and every answer about a wait says
   so. Asking twice is safe, and the second answer is as good as the first.
3. **One worker per waiting duty drives it from its record**, and one function ends it. A session
   only asks for the hold.

## Goal and scope

- In: the two routes' contract, `deploy_wait` on a duty, the refusal of an agent's complete on a
  waiting duty (`functions/`); the daemon's record, hold, worker and end (`cli/`); tests.
- Out, unchanged: when a completion is held (the five conditions), what a session is answered, the
  report's wording and fitting (`renderReport`), `Follow`'s outcomes, the prompts, the readiness item,
  the console, the function's clock and its budget.
- Out, not built: following a finished duty across a restart (deploy-watch's gap).

## The contract (`functions/`)

Nothing released calls `/duty/deploying` or `/duty/deployed`: only this unreleased daemon would. They
are **replaced** by two routes with new names, so that a daemon built on this contract gets a 404
from a function that only has the old ones, and holds nothing there. A function from piece 1 would
otherwise take a hold it cannot be asked about.

### `deploy_wait` on a duty

```
duties.deploy_wait        the duty's latest deploy wait; kept when the wait ends, replaced by the next hold
  id          string      the machine's name for the wait: /^[a-z0-9]{16,64}$/
  machine_id  string      the machine that holds it
  by          null | "report" | "clock"     what ended it, written by the write that ended it
  report_id   string | null                 the report that ended it, when by is "report"
  status      string | null                 what the duty became then: "queued" or "done"
  at          number                        when it was held, then when it ended
```

Only three writes touch it: the hold, an applied report, and the clock's wake. Every other write that
takes a duty out of its wait leaves it alone, and a reader derives the rest (`deployWaitOf(duty)`, one
helper, used by every answer below):

```
{ id, machine_id, waiting, by, report_id, status }
  waiting   waitingForDeploy(duty) && deploy_wait.by == null
  by        the stored one; or "moved" when it is not waiting and none was stored (a person, a checkpoint, a cancel)
  status    the stored one; or the duty's status now, when moved
```

`/duty/get`, the poll and the claim (`briefOf`) answer it as `deploy_wait` whenever the row has one;
a duty that never waited has no such field. While it waits, `by`, `report_id` and `status` are null.

`waiting_rev` stays what it is on `main`: written by each hold, cleared by whatever ends it, internal
to the report's own retry, never answered or taken. It is what tells two holds of one name apart
(below).

**The row keeps one wait, the latest.** That bounds what the board can say, and the daemon must not
assume more:

- "Never held again" holds for a name only while it is the duty's latest wait. After a later wait
  under another name, the earlier name is unknown to the board and a hold under it is a new wait
  (A, then B, then A again is three waits). A machine's names come from what landed, so this needs
  the same landings to be waited for twice with others between.
- A report already in flight is pinned to the hold it first read (`waiting_rev`). The pin stops a
  stale *write*, and only while the replacement hold is open: when the report's write loses and the
  duty waits again under the same name in a later hold, it is refused (`other_wait`, with
  `details.held_again: true`) and nothing is applied.
- When that replacement hold has itself ended before the report's retry reads the row, the retry is
  answered as any report for an ended wait: `200`, `applied: false`, with the row's latest receipt.
  That receipt is the *replacement's* (its `by`, `report_id`, `status`). It does not say how the
  instance the report was sent for ended, and the board has nothing that would.
- A report that *arrives* after the name was held again cannot be told from a report for the new
  hold: it is read against the hold that is there, and applied. The name says the landings are the
  same; it does not say the outcome is. What a machine saw of a workflow at one time can differ from
  what it sees later (see *One frozen report per wait* under Rejected), so an old report applied to
  the new hold may say something a fresh one would not.
- So for 3b: a `deploy_wait` answer names a wait, not one hold of it. `report_id` in it is the last
  report applied under that name; a daemon matches it against what it sent (`Sent`) and treats one it
  did not send as "not known", as `endWait` already does. Do not reuse a name for landings that
  differ, and do not read `applied: false` as "my report was the one taken" without that match.
- How an earlier wait ended is not kept once a later hold under another name replaces it: a report
  for it is `other_wait`.

### `POST /duty/deploy-wait`

`{ duty_id, agent_id, wait_id, outcome_summary, waiting_for?, wait_minutes?, report?, landing_fence?, delivery_protocol? }`.
REST only, agent on a machine, through `identify`'s allowlist and `projectOfDuty`, as
`/duty/deploying` was. Who is asking comes first, as on every route: a caller that is not a machine
gets 403 and a duty on another board 404, whatever the wait. Then, in this order:

1. `wait_id` is required and matches the pattern (400), exactly as sent: it is not trimmed.
2. **The same wait again.** `duty.deploy_wait.id === wait_id`:
   - it waits, on the caller's machine: `200 { ok, duty_id, status: "blocked", wake_at, repeated: true, deploy_wait }`.
     Nothing is written, no thread entry, the summary is not looked at.
   - otherwise: `409`, `details: { reason: "wait_ended", status, assigned_agent_id, deploy_wait }`. A
     wait that ended is not held again while it is the duty's latest (see above). `status` and `assigned_agent_id` are the duty's now. Another
     machine naming a wait that still waits gets the same refusal, with `deploy_wait.waiting: true`.
3. Everything `/duty/deploying` checked, unchanged: active, `work`, held by `agent_id` on this
   machine, the delivery rules, the reviewed-role refusal, a person's unread note. A 409 carries
   `details.deploy_wait` (the duty's other wait, or null) and `details.status`.
4. The hold, as now, plus `deploy_wait: { id, machine_id, by: null, report_id: null, status: null, at }`.
   Answer `{ ok, duty_id, status: "blocked", wake_at, repeated: false, deploy_wait }`. A `report: true`
   from the held complete is kept as `pending_report` beside `pending_outcome` (false or absent leaves
   an earlier hold's): the finish by a `complete: true` report, or the woken session's complete that
   says nothing of it, makes the duty a report ([report-duties.md](report-duties.md)). A person's
   change of status clears it, as a finish by hand also clears `pending_outcome`.
5. A write that loses to a concurrent one is read again: if the duty's wait is now `wait_id`, answer
   as 2 (held, or `wait_ended` when it was reported in between). Five holds at once answer five times
   `200`, one of them `repeated: false`, with one thread entry. A hold that lost to anything else (a
   person's move, a hold under another name) gets the plain `409` with `details.concurrent_write`,
   and nothing of it is written.

### `POST /duty/deploy-report`

`{ duty_id, agent_id, wait_id, report_id, report (≤ 4000), complete?, delivery_protocol? }`. Both ids
required, same pattern. First who is asking and for which wait: the two ids (400), a caller that is
not a machine (403), a duty on another board (404). Steps 1 and 2 are then answered from the row
alone, before `report`, `complete` or the delivery rules are looked at, so a machine whose first
answer was lost learns how the wait ended whatever has changed since (its readiness, the protocol
on the request) and whatever else the repeat says. Any machine on the board gets those two answers.
A delivery child never has a wait, so a report for one is `other_wait`. In this order:

1. `duty.deploy_wait?.id !== wait_id`: `409`, `details: { reason: "other_wait", status, deploy_wait }`.
2. It no longer waits in that wait: **`200 { ok, duty_id, status, applied: false, deploy_wait }`**,
   whoever ended it. `status` is the duty's now; `deploy_wait` says how the wait ended and by which
   report. Nothing is written.
3. It waits, and the caller is not `deploy_wait.machine_id`: 403. Then what applying needs, as
   `/duty/deployed` checked it: the delivery rules for a grouped duty (409), `report` required and at
   most 4000 characters, `complete` a boolean (400). Nothing is written when one fails. The delivery
   rules are checked again on every try of step 5 that can still write.
4. Applied as `/duty/deployed` applied it (`recordDeployReport`: wake, or finish when `complete` and no
   person wrote meanwhile), and the same write sets `deploy_wait.by: "report"`, `report_id`,
   `status` (`"queued"` or `"done"`), `at`. Answer `{ ok, duty_id, status, applied: true, deploy_wait }`.
5. In the existing retry after a concurrent write the duty is read again and steps 1 to 4 run on what
   it says now: a duty that left the wait meanwhile is answered as 2, not 409, and one held again
   under another name as 1. One that waits again under the same name, in a later hold than the one
   this request first read, is refused `409`, `details: { reason: "other_wait", held_again: true,
   status, deploy_wait }`: the hold the report was for has ended, and the row no longer says how.
   When that later hold has ended too, the answer is 2, with the later hold's receipt (see *The row
   keeps one wait*). Five identical reports at once: one `applied: true`, four `applied: false` with
   the same `deploy_wait`. A wait that is still there after three tries, because the duty keeps
   being edited, answers 503 and nothing is written; a duty removed meanwhile answers the 409 of the
   lost write.

The clock (`wakeStalled`) sets `deploy_wait.by: "clock"`, `status: "queued"`, `at` in its wake.

### An agent cannot finish a duty that waits for its deploy

`/duty/complete` and `/duty/fail` (REST and MCP) from an agent, for a duty that `waitingForDeploy`:
`409`, `details: { reason: "waiting_for_deploy", deploy_wait }`, for any agent: the session that held
it, another on its machine, a board token. Over MCP the tool answers as any refused tool does
(`isError: true`, the message as text) and also `structuredContent: { error: { code, message,
details } }`, the body REST answers. Only this refusal and the fenced one (below) carry it: every
other tool refusal, with details or without, stays the text alone, as on `main`.

### The landing fence: `POST /duty/fence`

A request can be held by the network for longer than a later try of it takes to be refused, and
then still take effect. For a complete that matters: the session completes, the answer is lost,
it completes again and is refused (a person's note, say), so the daemon lets the next landing go
ahead — and then the first complete arrives and finishes the duty with that landing unchecked. A
read cannot rule it out; the board can.

Each duty row has `landing_fence`, a whole number, 0 when absent, shown on `/duty/get` (and the
poll and claim) once it is set.

- `POST /duty/fence` `{ duty_id, agent_id, landing_fence }`, machine only (403 for any other caller,
  404 for a duty on another board, 400 for a fence that is not a whole number from 1). It sets
  `landing_fence = max(stored, n)` in one guarded write of the row, read again and retried on a
  concurrent write, 503 after three. Answers `{ ok, duty_id, landing_fence, raised }`; the same or a
  lower fence again answers `raised: false` and writes nothing. Refused, 409 with `details.reason`:
  `finished` (done or failed), `waiting_for_deploy` (with `deploy_wait`), `not_held` (not an active
  work duty this agent holds).
- `/duty/complete` (REST and MCP) and `/duty/deploy-wait` take an optional `landing_fence`. One below
  the stored fence is refused: 409, `details: { reason: "fenced", fence, status }` (and `deploy_wait`
  on a hold), the message saying the request was sent before its machine landed more and to call
  `duty_complete` again. Over MCP it carries `structuredContent` as the waiting refusal does. A
  complete or hold with no `landing_fence` is not looked at: an older daemon's requests are taken as
  they always were. `/duty/fail` and the deploy report's own finish are not fenced.

The fence and a finish (or a hold) are each one guarded write of the same row, so the board takes
one before the other. Fence first: the earlier request, whenever it arrives, is refused. The
request first: the fence is refused — `finished`, or `waiting_for_deploy` — and the daemon lands
nothing.

### Compatibility

| Mix | What happens |
| --- | --- |
| This function, a released daemon | Never calls either route. Unchanged. |
| This daemon, a function with only `/duty/deploying` | 404 on `/duty/deploy-wait`: nothing is held, said once per board (below). |
| This function, a daemon from before fences | Its completes and holds carry no `landing_fence` and are never fenced; it never calls `/duty/fence`. As before. |
| This daemon, a function from before fences | 404 on `/duty/fence` with the duty there (a read says): the daemon says once per board that its DutyBoard has no landing fence and decides as it did before fences (a complete or hold with no answer is resolved by asking again before more lands). The `landing_fence` it sends is ignored. |
| A row from before `deploy_wait` | No machine holds one: nothing released ever called the old routes. A row that waits without it is woken by the clock. |

No index, no grant, no budget change: one small object and one number on a row the console
already reads.

## The daemon (`cli/`)

### Names

- **Wait id**: the first 32 hex characters of SHA-256 over the duty id and, for each followed
  landing sorted by repository name, `name NUL commit`. The same landings always give the same id.
- **Report id**: the first 32 hex characters of SHA-256 over `complete` and the report's text. The
  report is rendered from lines sorted by landing, then workflow, so the same outcomes give the same
  text and id, also after a restart.

### The record

`RunRecord.Deploy` (`cli/internal/state/workspaces.go`) becomes:

```go
type DeployWait struct {
    ID         string          // the wait id
    Since      int64           // first asked, Unix ms: Follow's deadlines count from here
    Held       bool            // the board has said it holds the duty in this wait
    Landings   []DeployLanding // as first asked: repository, clone, base, commit, method, workflows
    Dispatched []string        // "repository NUL workflow" a dispatch was begun for
    Sent       []DeployReport  // each distinct report sent: its id, and the failed run ids it told
}
```

- Written **before** the board is asked (`Held: false`). Confirming it writes the whole record again
  with `Held: true` and adds its commits to `Followed`: an upsert, so a record removed meanwhile is
  put back. **`Followed` gets a commit at no other time.**
- Every change names the wait id and is refused for another: forgetting applies only to a record
  that is not `Held`; ending only to that id. `SaveRunRecord` keeps `Deploy` and `Followed`, as now.
- `Rev`, `Commits` and the `since`-as-identity are gone. A record of the old shape (no `ID`: only a
  machine that ran this branch has one) is cleared at start; the clock wakes its duty.

### Asking for the hold: `holdForDeploy`

Called from `callTool` as now. One `duty_complete` at a time per run (`holdMu`). It asks; it never
follows and never reports.

1. The record is `Held`: answer the held text, built from the record. No setting is read.
2. The record is asked, not held:
   - its commits are still what the run has landed: ask again for exactly that record (step 4),
     whatever the profile says now;
   - they are not (the session landed more since): read the duty first. It waits here in that id:
     confirm the record, answer held. It does not: forget the record and go on. The read failed:
     answer "call `duty_complete` again".
3. No record: the five conditions as today (`checksDeploys`, `followable(landings)`). Nothing to
   follow: pass the complete on. Otherwise write the record.
4. `POST /duty/deploy-wait`, and by its answer:

| Answer | Means | Then |
| --- | --- | --- |
| 200 | held, now or already | Confirm the record. Answer the held text. |
| 409 `wait_ended` | this landing's wait was held and has ended | Add its commits to `Followed`, clear the record. If `details` says the duty is active and this agent's: pass the complete on. Otherwise answer the board's words as an error. |
| any other 400, 403, 409 | refused | Answer the board's words as an error. The record stays asked. Never passed on. |
| 404 | no such route, or no such duty | Read the duty. Gone: the board's words. Active and this agent's: forget the record, say once per board that its DutyBoard is too old to hold, pass the complete on. It waits here in this id (a function rolled back since an earlier try): confirm, answer held. Anything else: an error, in words. The read failed: "call `duty_complete` again". |
| 408, 425, 429, 5xx, no answer | not known | "The runner could not learn whether the board holds this duty; call `duty_complete` again." The record stays asked. |

A complete is passed on in exactly three cases: nothing to follow, `wait_ended` on an active duty,
and a 404 confirmed by a read that shows the duty active. The function now refuses an agent's
complete on a waiting duty, so a complete passed on by mistake is refused too.

### The worker: `driveWait`, one per duty

Started by `startWait(duty)`, which does nothing when a worker already runs for the duty
(`d.waits`) or a session of the duty is running in this daemon. It is called from two places:

- `launch`, when `execute` has returned and the run is forgotten (`endRun`): every path on which
  `execute` returns after a session ran, in one place, and never where it loops to start another
  session. It does nothing when the record has no `Deploy`, or the daemon is stopping;
- `Daemon.Run` at start, for every record with `Deploy` (this replaces `resumeDeployWaits`).

`heldAtExit`, `followHeld`'s callers in `execute`, `stillWaits`, `reportWait`, `reportUnknown` and the
`Run.held`/`attempt`/`heldReply` fields go. The worker reads only the record and the board:

1. **Learn where the board is.** `Get`, again with growing pauses until it answers (a 404: the duty
   is gone, clear the record, stop).
   - It waits on this machine in the record's id: confirm the record if it was only asked.
   - It waits on this machine in an id the record does not have: see [a wait nobody
     follows](#a-wait-nobody-follows). Then forget or end this record, as below.
   - Anything else: the record's wait is over, asked or held. It is closed (`closeWait`) with the
     duty's `deploy_wait` when that names this id, else as unknown. A record only asked has
     gathered nothing, so this only clears it.
2. **Follow** each recorded landing with `Options.Since`, through `followDeploy`. For `ci-dispatch`,
   each workflow not in `Dispatched`, one at a time: read the duty; it still waits here in this id,
   or nothing is dispatched and the wait ends by what the read says; write the workflow to
   `Dispatched`; dispatch. A read that fails is tried again, until `Within` says `missing`. A
   workflow already in `Dispatched` is followed, never dispatched again. (At most once: a stop
   between the write and the dispatch reports `missing`.)
3. **Report** when every landing has settled. `deployWait.snapshot()` answers, under one lock, whether
   every landing is settled and, if so, the report, `complete`, and the failed run ids it tells:
   never two looks. Write the report to `Sent` if its id is new, then `POST /duty/deploy-report`.
   A landing unsettled again (`started`) before the answer: wait for it, then the next report is a
   new text and a new id.

| Answer | Means | Then |
| --- | --- | --- |
| 200 | applied, or the wait had ended already | `endWait` with the answer's `deploy_wait` |
| 409 `other_wait`, 401, 403, or 404 with the duty gone (a read says) | not this machine's wait any more | `endWait` as unknown |
| any other 409 | not the board's word on this wait (the contract answers a wait that ended with 200) | Again, as below |
| 400, 413 | the report itself is refused | Once: send a fixed short report (`gh run list --commit …`, not complete). Refused again: `endWait` as unknown, logged; the clock wakes it. |
| 404 with the duty there, 408, 425, 429, 5xx, no answer | not known | Again, with pauses growing to ten times `retryDelay()`, for as long as it takes. What is seen meanwhile is in the next report. |

4. The worker stops at `endWait`, or when the daemon stops: the record is the next start's.

### Ending a wait: `closeWait(duty, id, how)`, and `endWait` for a session

`closeWait` is the only code that closes a wait, files what it put off, and clears its record. One
runs at a time (`endMu`), and it does nothing unless the record still names `id`. `endWait(run, how)`
is what a session calls: it stops the duty's worker (it does not wait for it: every write the worker
makes names its wait, and a wait is closed once), forgets a record that was only asked, and closes
one that was held. Below, "`endWait`" in the worker's tables is `closeWait`.

The only code that closes a wait, files what it put off, and clears its record. `how` is the
board's `deploy_wait` for this id, or unknown. It is called by the worker (above) and by `execute`
when a session starts on the duty, with the claimed duty's own `deploy_wait` (no extra call), and
again where it loops to another session because the duty is still active, with the `deploy_wait` of
the duty it just read. It
runs once per wait; a second call does nothing.

| How the board says it ended | Told to the duty | Failed runs gathered and not told |
| --- | --- | --- |
| `by: "report"`, a `report_id` in `Sent` | what that report said | filed as any late failure is |
| `by: "report"`, an id not in `Sent` (record lost) | not known | nothing filed, logged |
| `by: "clock"` or `"moved"` | nothing | every one filed, as deploy-watch files a failed deploy |
| unknown (another wait replaced it, the duty is gone, refused) | not known | nothing filed, logged: a later wait or a person has it |

Then, in this order: close the in-memory wait (outcomes after this take deploy-watch's ordinary
path: a note, and a fix duty for a failure); file what the table says; end the record for this id;
when `status` is `"done"` and `by` is `"report"`, note each landing no wait could follow
(`watchDeploy`) and set `sweepDue`; `d.wake()`.

A session and a worker of one duty never run together in a daemon: a session starting calls
`endWait` first, and `startWait` refuses while one runs. A record that was only asked is forgotten
when a session starts: that session asks again, under the same name, and the board's answer
(`repeated`, or `wait_ended`) says what became of the earlier try. Every record write the worker makes is
conditional on its id (above), so a worker that lost that race changes nothing.

### A wait nobody follows

The board has the duty waiting on this machine in an id this machine has no record of: the record
was forgotten after a read said "not held" and the request arrived later, or the state file was
lost. Wherever a read shows it — `execute`'s read after a session when the record has no wait at
all (`wakeIfUnknown`), and the worker's first step when it has another — the duty is woken at once: `/duty/deploy-report` with the board's id, not complete, saying the runner
does not know which workflows that wait was following and to look with `gh run list --commit`.
Without this it waits for the clock.

### Built as written, with these notes

- A worker with no session masks with the board's secrets and those of its MCP servers
  (`waitRun`), as a session's run does.
- `unsettle` only takes the landing's settling back. That something deployed is said by the run's
  outcome, which comes before the landing settles again.
- A report is put in `Sent` before it is sent, and is sent whether or not that write could be made:
  a report missing from `Sent` only means a failure is not filed apart (the "record lost" row).
- `DUTYBOARD_DEPLOY_SECONDS` still shortens `Follow` for the smokes. Go tests set `Daemon.follow`.
- The record also keeps `Seen`: everything the duty had landed, in every repository, when the hold
  was first asked for. "Its commits are still what the run has landed" (step 2 of `holdForDeploy`)
  is `Seen` equal to what is landed now, so a landing in another repository since makes the record
  stale too, and the hold then asked for covers all of it. What is asked to be held and `Seen` come
  from one reading of the run's landings (`Run.commits`), taken before anything slow is asked.
- `duty_integrate` and `duty_complete` are one at a time for a run (`holdMu`), from deciding whether
  the complete is held or passed on to the board's answer to it — the pass-through included: a
  landing is in what the decision saw, or lands after the board's answer, and is then decided by it
  (`landsNoMore`). Otherwise a landing beside a hold would be in no wait, and the duty done without
  its deploy checked. `duty_integrate` lands nothing:
  - while the duty is held: it says the duty waits;
  - once a complete passed on has been answered as taken: the duty is done (`passedOn`). Nothing of
    it lands again in that session;
  - after any complete was sent — passed on, or asked as a hold, whatever its answer — until the
    duty's landing fence has been raised past it (`raiseFence`). Every complete and hold carries the
    run's fence (`completeFence`: the highest it knows or has asked for); the next landing first asks
    `/duty/fence` for one more. Raised: the earlier requests can no longer take effect, so neither a
    lost complete nor a lost hold keeps anything from landing. `finished`: the duty is done, nothing
    lands. `waiting_for_deploy` on the wait on record: the hold is confirmed, widened (below). Any
    other refusal: the board's words. No answer, or 408/429/5xx: nothing lands, "call
    `duty_integrate` again", and the next try asks one higher — what a complete sent meanwhile
    carries is never below the fence the board may have taken. A run whose duty ran a session here
    before — a restart, a resume — starts with the fence due, since that session may have sent a
    complete whose answer it never had. A refusal `fenced` (the fence was raised by an earlier run)
    teaches the run the board's fence; the next complete carries it.
  - on a function from before fences (404 on `/duty/fence`, said once per board), as before them:
    while a complete passed on has no answer (none arrived, or the board's "internal error") the
    session calls `duty_complete` again, a refusal of that one is followed by a read, and only a duty
    that is not done lets a landing go ahead; while a hold's answer is not known (`holdUnsure`) the
    hold is asked again under the same name, with the summary of the last try, and that answer
    decides: held (nothing lands, the hold is confirmed), not known again (nothing lands, "call
    `duty_integrate` again"), `wait_ended` with the duty this session's, a refusal or no such route
    (it lands). A hold that was answered with a refusal is read for, as before: a request the board
    took between the refusal and now is confirmed.
- A hold is confirmed only naming every landing this machine knows of (`adopt`, `widened`). A
  request can be taken after more landed — its answer was lost and a later try refused, or the
  record outlived what the session landed — and the board then holds the duty in a wait whose name
  says less than what landed. Before it is confirmed, by the session (`holdForDeploy`, `landsNoMore`)
  or by the worker (`takeUp`, `state.WidenRunDeploy`), the asked record is made to follow every
  followable landing since, under the board's name; a repository that landed again is followed at
  its latest commit. Its report then finishes the duty only when none of them deployed anything, and
  otherwise wakes it with all of them. A held record is never widened: nothing lands while it is held.
- The worker confirms an asked record and registers its wait in one step, under the daemon's lock,
  only while it is still the duty's worker and the record still names the wait (`takeUp`,
  `state.ConfirmAskedRunDeploy`). Only the session that asked uses the confirmation that puts a
  removed record back. A worker a session displaced restores nothing and follows nothing. A record
  confirmed already is not written again, and a write the state file refuses is tried again while
  the wait is the worker's.
- A session that takes the duty marks its worker displaced before it touches the record (`endWait`).
  Everything a worker, or a watch of its wait, does to the record — clearing it for a duty that is
  gone, `closeWait` — is done only while it is not displaced, in one step with that check (`owned`):
  a later hold of the same landing has the same name, and a read from before the session must not
  end it. A worker that ended by itself is not displaced.
- Once the worker has taken a wait up, its landings are followed for the worker's run too, so the
  watch of a duty finished for nothing deploying skips them.
- The replacement for a refused report is masked and cut like any report before it is named.
- A wait nobody follows is woken by a worker of its own, which sends the same report until the
  board answers or refuses, or a session takes the duty. It is not on record: after a restart the
  board's clock is the backstop. Its report is answered by the rules of any report (`reportRefused`):
  a `409` that names no other wait is asked again, and a `404` ends it only when a read says the duty
  is gone.
- Before each dispatch, the reads, the pauses between them and finding the branch to start it on
  are inside what is left of `Within`, and the time is looked at again last, before the dispatch is
  recorded. A workflow not started by then is not started, and the report says so ("Did not
  start …"), instead of `missing`. The start itself runs inside that time too: one cut off by it is
  reported as "may or may not have started".
- A daemon stopped between recording a dispatch and sending it never sends it; that workflow is
  reported `missing`. So across a restart a workflow is dispatched once or not at all.
- A failure a wait gathered and nobody was told of is filed when the wait ends (`closeWait`) as
  deploy-watch files any failed deploy: by the machine, `spawned_by` the duty, interrupting nobody
  ([deploy-watch.md](deploy-watch.md), *Fix duties*). Ending a held wait as a session starts on the
  duty (`endWait`, in `execute` and before each later session of the run) is followed by a read of the
  duty: one that is no longer this lane's active duty gets no session.
- A duty parked or moved mid-session whose landing went ahead has its hold refused (it is not
  active), so no wait follows that deploy then. The landing stays on the run record, unfollowed, and
  the duty's next complete is held following it. A duty finished by hand meanwhile has it noted as
  any finished duty's landings are.

## What the findings become

| QA's last return | Under this design |
| --- | --- |
| 1. A hold never taken left its commit `Followed`; the retry completed unchecked | `Followed` is written only on confirmation. The retry names the same wait. |
| 2. Lost reply, lost read, then 404: the complete was passed on. Lost reply and both reads: no one recovered | A 404 passes on only after a read shows the duty active. The worker reads until the board answers. |
| 3. One check before several dispatches | A read before each, recorded before it is sent |
| 4. Settled check and report under two locks | `snapshot()`, one lock |
| 5. A 429 ended the wait | Only the answers in the table end it |
| 6. Duplicate fix duty when the wake outran its reply, or a second report's reply was lost | The board says which report ended the wait; `Sent` says what that report told |
| 7. Auto-finish whose reply was lost: unfollowed landings never noted | The retry is answered `200` with `status: "done"`, the same path |
| The `first` predicate in `watch.go` no test needs | After `settled`, every pending workflow has no run: it is always true. Remove it. |

| QA's seventh return | Now |
| --- | --- |
| 1. A hold answered 503 reached the board after a read said "active"; tools landed meanwhile, and the late hold of main alone finished the duty | A lost hold is asked again, not read for, before anything lands; a hold taken late is confirmed only widened to every landing |
| 2. A complete passed on was delayed; a second client landed tools; the complete finished the duty | The pass-through is inside `holdMu` up to the board's answer; a landing after it is refused when the duty finished, or while that is not known |
| Left open by those: a complete passed on, delayed past a later try that was refused, finished the duty after tools landed | The landing fence: nothing lands after a complete was sent until the board's fence is past it, and the board refuses a complete or hold sent under a lower one |

## What stays possible, and is accepted

- A person moves the duty between the read and a dispatch: the workflow runs. A dispatch cannot be
  taken back; its outcome is noted as any landing's.
- A run GitHub first lists after the board has taken the report is a late run: a note, and a fix duty
  if it failed, as deploy-watch does for any duty.
- After a restart the outcomes already noted on the thread are noted again (the notes are at least
  once; fix duties are deduplicated by `external_ref`).
- A machine that stays down: the clock wakes the duty at `wake_at`, for any machine.
- On a board whose function is from before fences, a request held by the network for longer than a
  later try of it takes to be answered with a refusal still takes effect when it arrives. For a hold,
  what landed since is then followed with it (`widened`), or the duty is woken as a wait nobody
  follows; for a complete passed on, the duty is done with what had landed when its session decided
  to finish, and a landing after that refusal is unchecked. With fences, neither can happen: the
  late request is refused. Upgrading the function closes it.
- A complete or hold that reaches the board before the fence does takes effect, as it should: the
  fence is then refused, and nothing lands after it.

## Rejected

- **Patch the seven findings where they are.** A fourth round of the same shape.
- **The board names the wait (`waiting_rev`).** The name is unknown to the daemon exactly when the
  reply is lost.
- **A random attempt id.** A new session or a restart cannot name the earlier attempt, and a late
  request makes a wait nobody knows.
- **One frozen report per wait.** It would finish as "nothing deployed" a duty the machine has since
  seen deploying, when the first try was not taken.
- **Wake always, never finish without a session.** A session for every landing that deploys nothing
  (on this board, every `docs/` change); the owner chose otherwise. With an idempotent report the
  finish is the same path as the wake, so it costs no edge case of its own.
- **The board's clock retries the report.** The board cannot reach a machine. The machine retries;
  the clock stays the backstop it is.
- **Keep the route names.** See the contract.

## Tests

### Function (piece 3a): `scripts/deploy-wait-check.mjs`, `scripts/smoke.mjs`

- hold: taken once; the same `wait_id` again answers `repeated: true` with no second thread entry,
  also with a summary of 4001 characters; five at once; from another machine; after the wait ended
  by report, by clock and by a person (`wait_ended`, never held again); a different `wait_id` while it
  waits (409, with the other wait in `details`); every refusal `/duty/deploying` had;
- report: applied once; the same again answers `applied: false` with the same `deploy_wait`, after a
  wake, after a finish, after the clock, after a person moved it (`by: "moved"`); a second report with
  another `report_id` after the first was applied answers the first's id; `other_wait` after the duty
  was held again; five at once; a concurrent note during the write;
- `deploy_wait` in `/duty/get`, the poll and the claim, waiting and ended;
- an agent's `/duty/complete` and `/duty/fail` on a waiting duty: 409, the duty still waits, over REST
  and MCP; a person's cancel and the report's own finish still work;
- the old route names answer 404; both new routes and `/duty/fence` in the outsider matrix;
- the fence: machine only; validation; raised and idempotent; on `/duty/get`; a complete under a
  lower fence refused over REST and MCP (structured details), one at the fence or with none taken;
  a fenced hold refused with `deploy_wait`; the fence refused `finished`, `waiting_for_deploy`,
  `not_held`; a fence and a finish at once, and a fence and a hold at once: one wins, never both;
- everything piece 1's tests already check about parking, waking, finishing and the clock, on the new
  routes.

### Daemon (piece 3b): Go

The tests' fake board implements the contract above as written (the stored object, the derived
view, both idempotent answers, the refused complete), with three hooks on every call: drop the
reply after applying, hold the request until released, answer a given status.

- **One table drives the whole protocol under faults**: for each step (hold, the worker's read, each
  dispatch read, the report, the retry) and each fault (reply lost after it applied, request never
  arrived, 404, 409, 429, 503, the request arriving after the daemon gave up), alone and in pairs,
  with and without a restart after the step. After each run it checks, from the fake board and the
  state file, not from the daemon's reply:
  1. the duty is `done` only by a `complete: true` report or by a session's complete passed on in one
     of the three allowed cases;
  2. no failed run has two fix duties, and none that the applied report told;
  3. every wait the board holds on this machine has a worker, or was woken as unknown;
  4. each `ci-dispatch` workflow was dispatched at most once, and only after a read that showed the
     wait;
  5. the record has no `Deploy` once the board says the wait ended; `Followed` has a commit only if
     its hold was confirmed.
- QA's reproducers, committed: every `TestThirdQA*` in `dist/verification/qa3/qa.go` and
  `pause.go`, and the eight of the second return (`TestReturnQA*`), rewritten for the new contract.
- The existing cases that still describe behaviour stay (the five conditions, `none`, failure with
  its log, `running` at `Within`, two repositories, the report's fitting, masking, the late run).
  Those that pinned the old reconciliation (`waiting_rev`, `heldAtExit`, three tries) go.
- The fence (`deployfence_test.go`): a complete delayed past a refused retry, the fence raised
  before the landing, the late complete refused at the board and tools followed; the same across a
  restart; a complete taken before the fence (nothing lands); a late hold fenced off and the next
  hold naming both; every answer to the fence (raised, lost and asked one higher, never arrived, 404
  from an old function said once, gone, moved, another machine's wait); a run taught the board's
  fence by a refusal. The cases of a board before fences run with the fake board's `noFence`.
- `go test -race` on `daemon`, `deploy`, `state`, `board`.

### End to end, on the emulator

`npm run smoke`, `npm run smoke:runner`, `npm run smoke:team` as the brief says. The runner smoke
keeps its cases (held, woken in the same conversation, `none`, a failure whose fix is held again, a
repeated complete, the restart with the profile changed) and adds: a restart while a hold's answer
is not known (the request held by a stand-in in front of the board, as QA's `restart.py` did); a
hold answered 503 and sent on after tools landed — refused at the board as fenced, then held again
naming both — once as it is and once with the daemon restarted while the hold is on its way; and a
complete answered 503, a retry refused, tools landed, the late complete refused as fenced, and the
duty held for tools and woken.

## The pieces, and rollout

1. **3a, the function** (`post-deploy-3a-function`, Senior Engineer): the contract above and its
   tests. `functions/`, `scripts/`. Lands first, publishes a site release. Safe alone: nothing calls
   the routes yet.
2. **3b, the daemon** (this duty, Senior Engineer): on this branch, rebased onto 3a. `cli/`,
   `scripts/`. Publishes a CLI release.

Nothing is held on a board until its owner ticks the box, its function has 3a, and its machines run
3b. Rollback is a revert of either: a 3b daemon against a function without 3a holds nothing; a
function with 3a and no 3b daemon is never called.
