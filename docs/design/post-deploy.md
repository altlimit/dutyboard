# Checking a deploy before a duty is done, and giving a deploy its secrets

Design for duty `duty_01M8THXQDH5SC2K5CQPSNQA2K9`. **Status: chosen.** The owner picked option A
on that duty: hold the duty until its deploy is checked, with one checkbox per board; the deploy
command gets board secrets through `with-secrets`; CI keeps its GitHub secrets. Four duties build it
(see [The pieces](#the-pieces)). When what is built differs from what is written here, change this
file in the same commit.

How the machine and the board agree on a wait — the two routes, the record, the daemon's steps and
their tests — was redesigned after piece 3's reviews and is in
[post-deploy-wait.md](post-deploy-wait.md). That file is right where the two differ.

It builds on [deploy-watch.md](deploy-watch.md). That design leaves one hook for this one:
`d.deployOutcome(run, repo, outcome)`.

The planned [parent–child delivery](parent-child-delivery.md) protocol adds a strict
exclusion: private child contributions are never landings, never enter a deploy wait,
and never start a watcher, dispatch or deploy tool. Only the parent's combined landing
uses the flow below. Its daemon slice builds after `duty_01M8VP1G844GJVQ3DQ1PJ4ZK30`
and adds this guard before complete interception; legacy blocker/split links keep their
current behavior. This is a future contract, not a claim that grouping is implemented.

## Goal

The owner: *"I do want to wake the agent after deploy, so the duty itself is not done after deploy.
Maybe a checkbox, so that agent gets an opportunity once a deploy is ran, to do a post deployment
checks."* And: *"the deploy should potentially inject our secrets too, so we don't have to rely on
files for it."*

1. **One box to tick.** With it ticked, a duty whose work lands and deploys is not done when it
   lands. It waits for the deploy. Then the same conversation is woken with the deploy's outcome, so
   it can check the deployed work before it completes.
2. **A deploy gets its credentials from the board's secrets** ([board-secrets.md](board-secrets.md)),
   not from a file kept on the machine.

Out of scope:

- **Boards that land by pull request** (`git.mode: pr`). Nothing deploys until a person merges.
- **Following a duty that is already done across a daemon restart.** That gap belongs to
  deploy-watch. Only a duty *waiting* for its deploy is picked up again after a restart.
- **Copying board secrets into GitHub Actions.** See [Secrets](#secrets-for-each-deploy-method).
- **A check script that saves the session.** Listed as option D, for later.

## What exists, and is reused

| What | Where |
| --- | --- |
| Following a landed commit's workflows; outcomes `deployed`, `skipped`, `none`, `failed`, `running`, `missing` (to be built) | `Follow`, `Classify`, `d.deployOutcome` in deploy-watch.md, piece 2; `watchDeploy` in `cli/internal/daemon/ship.go` today |
| What each `duty_integrate` landed, per repository, kept across restarts (to be built) | `RunRecord.Landed` in deploy-watch.md, piece 2; `cli/internal/state/workspaces.go` |
| The daemon answering a session's tool call itself, before it reaches the board | `callTool`, `guard`, `localTool` in `cli/internal/daemon/mcp.go` (the `Files` branch of `duty_complete` already does this) |
| Parking a duty for the machine that has its worktree, keeping its conversation | `checkpointDuty` with `affinity` in `functions/src/duties.js`; `afterPark` in `cli/internal/daemon/run.go` |
| Waking a parked duty at the front of the queue, for the same machine, resuming its conversation | `resolveDuty`, `claimBlocker` (affinity) in `functions/src/duties.js`; `prepareSessions` in `run.go`; the `.Duty.UnblockedContext` block in `cli/internal/prompt/templates/work.md` |
| A daemon-only REST route, not offered over MCP | `/duty/quiet` (`quietDuty`), with its outsider case in `scripts/smoke.mjs` |
| The function's clock sweeping rows by a time field | `sweepExpiredDuties` on the `expires_at` index (`backend/indexes.json`), called from the cron in `functions/src/index.js` |
| Board secrets given to one command, its output masked | `dutyboard with-secrets` (`cli/internal/withsecrets`, `Daemon.Secrets` in `cli/internal/daemon/withsecrets.go`); the prompt section in `templates/system.md` |
| A capability said by a readiness item, not a version | `board_secrets` item (`requireBoardSecrets` in `functions/src/machines.js`) |

## What happens today

- A duty is `done` the moment the session calls `duty_complete`. Only then does `execute`
  (`run.go`) start `watchDeploy`. That writes a note when the run passes, or files a fix duty when
  it fails. Nobody looks at the deployed thing.
- `deploy.method: command` is never run by the daemon. The session is told the command
  (`Deploys by: command — \`npm run deploy\``) and nothing more, so whatever credentials it needs
  have to be on the machine already: in a `.env` or a key file.
- `altengine` deploys use the machine's own deploy key (`deployKey()` in `ship.go`). No file is
  involved.
- `ci` and `ci-dispatch` deploys run on GitHub, with GitHub Actions secrets.

## The options

| | Option | For | Against |
| --- | --- | --- | --- |
| **A** | **Hold the duty until its deploy is checked** (recommended) | Exactly what was asked: the duty is not done until its deploy is checked. The same conversation and role check it, knowing what changed. A failed deploy is fixed in the duty that broke it. | The function, daemon and console all change. One more session for each landing that deploys. |
| B | A follow-up duty per deploy | Smallest: the daemon only, with one profile flag. | The duty reads Done before anyone has looked at the deploy. The checker starts cold, from the thread. |
| C | The session waits for the deploy itself (`gh run watch`) | No new state at all. | Holds a lane and the agent for the whole deploy, and counts against the session's time. The board's rules forbid waiting in a session. |
| D | A check command the daemon runs after each deploy, which wakes an agent only when it fails (as a schedule's `check` does) | No session for a deploy that checks out. | Only catches what a script can. Best added to A later, not instead of it. |

Where the box lives:

- **One box per board** (recommended). It goes in Settings, beside how the board ships, and
  applies to every repository's deploys.
- **A per-duty box when filing, defaulting to the board's**, as "Once it is done" already defaults
  from the board's setting. Add it later if some duties should skip the check.

## Recommended design (option A)

### The opt-in

```
profile.deploy
  check_after  boolean, default false   owner only: a proposal keeps the stored value
  check_note   string, max 1000         owner only, likewise. What to check, e.g. a URL and what it should show
  secrets      string[], 0..10          names from profile.secrets that the deploy command needs. A proposal may set it
```

`mergeProfile` (`functions/src/profile.js`) still replaces `deploy` whole, except for these three.
Each one that is not sent is kept from the stored profile, as `altengine_targets` already is. So an
older console tab or setup prompt that saves `deploy` erases none of them. A `secrets` entry must
name a secret in the merged `profile.secrets`. A save that removes a secret from `profile.secrets`
also drops it from `deploy.secrets` in the same write, so removing a secret never fails because the
deploy names it, including when a full form save repeats the removed name in `deploy.secrets`.
Unknown names that were never declared are still refused. Once deploy-watch piece 1 has landed,
`repos[i].deploy` takes `secrets` under the same rule. `check_after` stays board-wide.

### A duty's life with the box ticked

```
active ──duty_complete, held by the daemon──▶ blocked · waiting_on: deploy
                                                 │
                                                 ├─ every started workflow reported ──▶ queued (immediate_blocker, same machine)
                                                 │                                       └─ claimed ──▶ active, same conversation, with the report
                                                 │                                            └─ duty_complete ──▶ done
                                                 ├─ no workflow started ("nothing to deploy") ──▶ done, with no session
                                                 └─ no word by wake_at (90 min) ──▶ queued for any machine: "the runner did not report back"
```

**While its deploy is pending, the duty is `blocked` with `waiting_on: "deploy"`.** The console
labels it "Deploying". It holds no agent and no lane, so other duties run meanwhile. It is not done:
no outcome, no finish count, no webhook ending, and no acceptance duty yet.

`duty_complete` is held, and not passed to the board, when all of these are true:

- the run's kind is `work`, and the board has a repository (not `Files`);
- `profile.deploy.check_after` is true;
- the duty has landed a commit (push or squash; `run.Landed`) in a repository whose method is `ci`
  or `ci-dispatch`, and that commit has not been followed for this duty yet;
- this machine can follow it: the profile names a workflow for that repository, it has a clone
  here, and `deploy.Available` in that clone;
- the board takes `/duty/deploy-wait`. A 404 means the board's function is older: once a read has
  shown the duty still active, the complete is passed on as today, and the daemon says so once per
  board. A complete is never passed on for a refusal: the session is answered the board's words as an
  error, or told to call `duty_complete` again when the answer is not known. The duty is neither
  completed unchecked nor lost. Every answer, and what follows from it, is in
  [post-deploy-wait.md](post-deploy-wait.md).

The machine names the wait before it asks, by what landed, and puts what it asks the board to hold
the duty for (each landing: repository, clone, commit, method, workflows) on record first. A retry,
a later session and a restart name the same wait and follow the same record, whatever the profile
says by then: unticking the box while a duty waits changes nothing for that duty, only for what
lands next. Once a completion is held, every later `duty_complete` of that session gets the same
answer and never reaches the board; and the board refuses an agent's complete on a duty that waits.
A `ci-dispatch` workflow is started only after the board has been asked, just before each one,
whether the duty still waits here in that wait: a dispatch cannot be taken back. A child of a
delivery is never held: its parent's landing is what deploys.

The summary goes to the board as the session gave it, masked: the board keeps 4,000 characters and
refuses more, as for any completion, and that refusal is the session's answer.

**Landing and finishing are one at a time, and the board's answer decides.** A session's
`duty_complete` — asked as a hold, or passed on to the board — and its `duty_integrate` (from any
client of the session) take turns: a landing waits for the board's answer to a complete in flight.
It then lands nothing when the duty is held, or when a complete passed on finished the duty. A
request whose answer was lost — or that was answered with a refusal by something in front of the
board — may still reach the board later, so after any complete was sent nothing lands until the
duty's **landing fence** has been raised past it: every complete and hold carries the fence its
machine knows, the next landing first raises the fence on the board, and the board refuses any
complete or hold sent under a lower one, whenever it arrives. The fence and a finish are each one
guarded write of the duty, so one is taken before the other: the fence first, and the late request
is refused; the request first, and the fence is refused and nothing lands. A run on a duty a session
ran before (a restart, a resume) raises the fence before its first landing too. On a function from
before fences a hold whose answer was lost is asked again under its name before anything lands, and
a complete whose answer was lost is resolved by the session calling `duty_complete` again. And a
hold the board took late, after more had landed, is confirmed only once it follows everything the
duty landed, under the board's name for it: the duty is never finished by a report of a wait that
leaves out a landing this machine knows of ([post-deploy-wait.md](post-deploy-wait.md), *The landing
fence* and *Built as written*).

The wait covers every landed repository this machine can follow. One it cannot follow (no `gh`
there, no clone, no workflow named) is left out of the wait, and is noted when the duty is done, as
deploy-watch notes it, also when the duty is finished for nothing deploying. If none can be
followed, nothing is held.

Otherwise `duty_complete` is passed on unchanged. With `command` and `altengine`, the session deploys
itself, so nothing is held. The prompt gives deploy steps to repository work sessions that can land
and complete in push or squash mode. For `altengine`, those steps apply when integration succeeds and
lands deployable changes. For `command`, the daemon decides which repository deploys: a successful
`duty_integrate` lists under `deploy` the worktree of each repository that deploys by `command` and
landed a commit it has not yet been told to deploy (`deploysOwed` in `cli/internal/daemon/ship.go`).
The prompt runs a repository's command only when its worktree is listed, the main repository's and
each other repository's alike, so a duty that changed only one repository never runs another's
deploy. What was told is kept in memory: after a daemon restart a landing may be listed once more,
never missed. A blank `command` is missing configuration. With the box ticked, the prompt asks the session
to check what it deployed (`check_note`) after a successful deploy, then complete.

The held call answers the session: *"Not done yet: this board checks each deploy before a duty is
done. The runner is following deploy-site.yml for 3f2a9c1b7d4e and will wake this conversation with
its outcome. Stop now."* The summary the session sent is kept on the duty as `pending_outcome`, and
on the thread.

### What wakes the agent, and what it is told

Deploy-watch's `Follow` reports each workflow as it finishes, but it returns only at `Late`
(20 minutes) when some named workflow never started. So it gains one more report, `settled`, which
is never written as a note. `settled` comes when `Grace` (3 minutes) has passed and every run that
started has been reported, or with `none`. It comes again after a late run: see below, and
deploy-watch.md. The daemon acts when every followed repository is settled:

| Followed repositories, together | What happens |
| --- | --- |
| No workflow started (`none` everywhere) | `/duty/deploy-report` with `complete: true`: done, with `pending_outcome` and "Nothing deployed for <commit>: …". No session. |
| Any workflow `deployed` or `skipped` (superseded) | Woken with the report |
| Any `failed` | Woken with the report and the failing log's tail (`FailedLog`). **No separate fix duty** while the duty is held: the duty that broke it fixes it, or hands it back as its role says. |
| `running` at `Within` (60 min), `missing`, or a `Follow` error | Woken with the report, which tells it to look at the run itself with `gh run view <url>` |

A run that shows up after the duty was woken or completed (a late run after `none`) is reported as
deploy-watch reports it: a note, and a fix duty if it fails.

The report goes in `deploy_report` (at most 4000 characters), and on the thread. Every outcome is
masked before any of it is cut, and a cut never splits a `[secret:NAME]` marker. Every workflow
keeps its line (a board may name five in each of nine repositories): what happened is always said,
and the room left is shared out, the lines that need least first, for each run's address (whole or
not at all) and the end of a failing log, where its error is. When even the lines themselves do not
all fit, each says how it went first ("failed: …"), then the workflow and the repository, each
keeping its start and its end, so that long names that differ at one end still differ.

A run first seen after its repository's watch had settled (`started`, in deploy-watch), going or
already finished, is a deploy known to have run. The watch says so the moment it reads the listing,
before it asks GitHub anything more. While the duty is still held, that repository is no longer
settled and the duty no longer counts as "nothing deployed": it waits for that run's outcome, or
for `Within`.

This machine answers for the duty's deploy until the board has said how the wait ended: by which of
its reports, by the clock, or by a person. The board says so in answer to any report for that wait,
however often it is sent, and in every read of the duty. While the board cannot be reached the
report is sent again, with growing pauses, for as long as it takes (the function's clock wakes the
duty at `wake_at`, and the next try is told so). Meanwhile every outcome is still gathered, the
next try's report says it, and no fix duty is filed apart. A failure the duty was never told of —
not in the report the board says it took, or gathered for a wait the clock or a person ended — is
then filed as any late failure is. The wake sets the duty `queued`, `immediate_blocker`, with affinity to the machine that
followed it. That machine claims it and resumes the same conversation (the record kept by
`afterPark`), as the same role. On this board that role is QA, which landed it. `work.md` gets a
block shown when resuming with a `deploy_report`:

> Your work landed, and the runner followed its deploy: <report>
> This board checks each deploy before a duty is done. <check_note>
> If it deployed, check that what this duty changed works where it was deployed, then
> `duty_complete`. Your earlier summary was: <pending_outcome>. Add what you checked.
> If it failed, or does not work when you check it, fix it here, or hand it back as your role says,
> and integrate again: the runner follows that deploy too. If the problem is not this duty's doing,
> `duty_enqueue` it and complete. Never wait for or poll a deploy yourself.

A second landing after the wake (a fix) is held and followed again on the next `duty_complete`. A
`duty_complete` with nothing new landed since the wake goes to the board as normal. As in any
session, `duty_complete` is refused until `duty_integrate` has succeeded in it, so the woken session
integrates first (a no-op when it changed nothing), which is also what shows nothing is left
unlanded. The wake block says so. The daemon keeps the commits a wait followed
(`RunRecord.Followed`), so a landing is waited for once, and the watch of a finished duty skips
them. Each round is
one session, counted against the duty's `duty_minutes`. A role that keeps sending work back meets the
team's bounce limit. So a deploy that never passes ends with a person asked.

### Failure, timeouts, restarts

| Case | What happens |
| --- | --- |
| The deploy fails | The duty is woken with the log tail (above) |
| Still running at 60 minutes | Woken with `running` and the run's URL |
| The daemon restarts while a duty waits, or before it learned whether the board took the hold | `RunRecord.Deploy` is written before the board is asked: the wait's id, when it was asked, whether the board is known to hold it, and each landing as it was asked to be held (repository, clone, commit, method, workflows). On start the daemon starts one worker per such record. It reads the duty, again until the board answers. If the duty waits on this machine in the recorded wait, it follows the recorded landings again with what is left of `Within` (`Options.Since`), whatever the profile says by then. `Follow` lists runs by commit, so runs that finished while it was down are reported at once. If the board never took the hold, the record is forgotten and its commits stay unfollowed: the next complete asks again. A `ci-dispatch` workflow whose dispatch was begun is **not** dispatched again; one that was not is dispatched now, after the board is asked. |
| The session is still running when the daemon stops, or the duty cannot be read when the session ends | The record has `Deploy`, so the worker takes it up: at once when only the read failed, at the next start otherwise. |
| A person moves or finishes the duty while it waits | That write clears the wait. The board answers the machine's next read or report that the wait ended, `moved`. The record is cleared, and a failed run gathered meanwhile is filed as any landing's is. |
| The board cannot be reached when the deploy has settled | `/duty/deploy-report` is sent again until the board answers; a restart takes it up from the record. A try that was taken though its answer was lost makes the next one answer the same result, with the report it took. The function's clock wakes the duty at `wake_at` at the latest, and the next try is told that. |
| A report or its answer is delayed until the duty waits for a later deploy | Each wait has its own id, which every report names. The board answers a report of another wait than the duty's latest with a 409 that changes nothing, and every change to this machine's record names the wait it is for. |
| The machine never comes back | The function's clock wakes the duty at `wake_at` (90 minutes after the hold) with *"The machine following this deploy (<name>) did not report back. Check it yourself: `gh run list --commit <sha>`"*. Affinity is cleared, so any machine may take it. |
| A session starts on the duty while this machine still follows its deploy | The claim says how the wait ended. The wait is ended here with that (`endWait`) before the session touches the duty's work: nothing more is reported for it, and what is still followed is noted as any landing's deploy is. |
| The board holds the duty for this machine in a wait the machine has no record of | Woken at once, with a report that says the runner does not know what that wait was following. |
| The daemon sends the same report twice | The second is answered as the first was |

### Secrets for each deploy method

| Method | Who deploys | How it gets its secrets |
| --- | --- | --- |
| `command` | The session, after `duty_integrate` | **New:** `deploy.secrets` names them, and the prompt gives the exact line: `<dutyboard> with-secrets NAME… -- sh -c '<command>'`. On Windows the shell is the one `worktree.Shell` picks: Git Bash uses POSIX quoting; the PowerShell fallback uses `-EncodedCommand` with UTF-16LE base64 to preserve quotes across the native `with-secrets` process. Executable paths use the selected shell's quoting. Each value is in that one command's environment, or a 0600 file for an `as: file` secret. Every board secret is masked in its output. Nothing is kept in a file between runs. |
| `altengine` | The session, through `altengine_deploy_*`. The daemon holds the key. | Already the machine's deploy key (`dutyboard --deploy-key`, or connected from the Machines page). Nothing to add. |
| `ci` | GitHub Actions, on push | GitHub Actions secrets, as now. Recommended: leave them there. Copying board secrets in would publish each value to GitHub (`gh secret set` needs repository-admin access on the machine's `gh`), and every machine's copy would then have to be kept in step with GitHub's. If wanted later, make it an explicit per-secret owner action, not something a deploy does by itself. |
| `ci-dispatch` | GitHub Actions, dispatched by the daemon | As `ci`. A secret is never passed as a workflow input: inputs show in the run's page and logs. |

PowerShell's encoded command is an implementation adjustment in piece 2: [Windows PowerShell's native argument passing](https://learn.microsoft.com/en-us/powershell/module/microsoft.powershell.core/about/about_parsing?view=powershell-5.1#passing-arguments-that-contain-quote-characters) can remove embedded double quotes. Encoding carries the configured script unchanged; it contains no secret values. The prompt still shows the original command in its `Deploys by` line.

The post-deploy check itself uses `with-secrets` like any work session, for example for a token to
read a protected health page. A session can already use any declared secret through
`with-secrets`, so `deploy.secrets` grants nothing new. It only says which names the command needs.

Rejected: **the daemon running `deploy.command` itself, with the secrets in its environment**. That
would be more reliable, since a session cannot forget to deploy. But it means a new process runner
with timeouts, masking, logs and cancellation. It would run a command that holds credentials outside
the agent's sandbox and permission mode, which board-secrets.md ruled out (its option D). And a
setup duty can propose `deploy.command`. Revisit it if sessions are seen to forget to deploy.

### Function (`functions/`)

Two REST-only routes, used by the daemon and not offered over MCP, as `/duty/quiet` is. Both go in
the `identify` allowlist in `index.js` and through `projectOfDuty`. Each body is read with `readJson`,
`str` and `intIn`. Their exact contract — the order of their checks, their idempotent answers, the
`deploy_wait` object they keep on the duty — is in [post-deploy-wait.md](post-deploy-wait.md). In
short:

- `POST /duty/deploy-wait` — `{ duty_id, agent_id, wait_id, outcome_summary (required, ≤ 4000),
  waiting_for (≤ 500, e.g. "deploy-site.yml, release.yml for 3f2a9c1b7d4e"), wait_minutes (15..180,
  default 90) }`. The caller is an agent on a machine (`ctx.caller.machineId`). The duty must be
  `active`, kind `work`, and held by `agent_id`, which must belong to that machine. Effect, in one
  transaction: `status: blocked`, `waiting_on: "deploy"`, `wake_at`, `pending_outcome`,
  `deploy_wait` with the machine's `wait_id`, affinity to this machine, holder and lane released, and
  the agent row freed (as `checkpointDuty` frees them). It applies the same reviewed-role and
  unread-human-note checks as completing the active duty, so holding a complete cannot bypass them.
  A thread entry says *"Landed; waiting for its deploy (<waiting_for>) before it is done. What it
  did: <summary>"*. It publishes the usual `duty` event. The same `wait_id` again, while the duty
  waits in it, answers the same and writes nothing; after that wait ended, it is refused.
- `POST /duty/deploy-report` — `{ duty_id, agent_id, wait_id, report_id, report (required, ≤ 4000),
  complete (boolean) }`. For the duty's latest wait only (else 409), from the machine that holds it.
  `complete: false` sets `queued`, `immediate_blocker`, `deploy_report: report`, a fresh affinity,
  and `waiting_on`/`wake_at` cleared, and adds a thread note. `complete: true` finishes it through
  `finishDuty(…, "done")`, with `pending_outcome` and the report as the outcome. So acceptance,
  schedule outcomes, note removal and webhooks behave as they do for any finish. If a person left an
  unread note while it waited, it wakes instead, so the next session receives the note. The combined
  outcome is capped at 4000 characters, retaining part of both the earlier summary and the report
  when necessary. A report for a wait that has already ended is answered with how it ended, and
  changes nothing.

`/duty/complete` and `/duty/fail` from an agent are refused for a duty that waits for its deploy.

New fields on `duties`: `waiting_on`, `wake_at`, `pending_outcome`, `deploy_report`, `deploy_wait`
(the latest wait and how it ended, kept after it), and `waiting_for` (the bounded workflow/commit
description, kept so the timeout report identifies the deploy). Every other write that changes the status of a waiting duty sets `waiting_on`, `waiting_for`
and `wake_at` to null: resolve,
update, a checkpoint with `set_status`, cancel and finish. `deploy_report` is cleared by any write
that takes the duty out of `active` (park, handoff, finish), so only the session it woke is shown it.
`pending_outcome` is cleared on finish. `briefOf`, `/duty/get` and the poll answer expose these
fields; queue previews clip the summary and report to 220 characters, while claims and active polls
carry them whole.

The clock: `wakeStalledDeploys(ctx, now, limit = 20)`, called from the cron beside
`sweepExpiredDuties`. It queries `wake_at > 0 && wake_at <= now`, soonest first, using a new
`wake_at` index in `backend/indexes.json`. It re-reads each row and skips any that are no longer
`blocked` and waiting. Stale deadlines left on nonwaiting rows by older functions are cleared,
so they cannot fill the first page forever. Each one it wakes gets the "did not report back" report,
with affinity cleared. The clock's run is metered (`functions/src/budget.js`): the sweep takes at most
`affordable(ctx, WAKE_CALLS, Math.min(limit, 20))` rows, where `WAKE_CALLS` is a true upper bound on one wake's
calls, as `sweepExpiredDuties` does with `REMOVAL_CALLS`. `scripts/budget-check.mjs` gets a busy
minute with stalled waits in it.

Each work duty and agent row carries a revision. An update or deletion claims the revision it
read under the unique `duty_writes.replaces` index, in the transaction that changes the state,
holder and thread. One competing writer commits. A report whose wait has moved returns 409.
The function may retry a report after a concurrent note or edit if the park's internal
`waiting_rev` still identifies the same wait on the same machine. After three attempts with
that wait still open it returns 503. The clock tries a conflicted wait again on a later tick
if it is still due. Its separate bounded lock sweep retains recent revisions, including
deletions. Older rows start at revision zero, and writes use the guard once their function
has been upgraded.

Deletion, including expiry, claims the same revision before removing any history or files.
The transaction removes the duty and records its cleanup in `duty_deletions`. If a reopen
commits first, the deletion loses and leaves the duty's data intact. An accepted deletion
immediately closes the duty. Its thread and files can be removed in bounded passes by the
owner's retry or the clock. Failed blob calls leave their attachment rows for retry.
Automatic Notes deletion also commits before cleanup. Reopening related work can keep a
note before its deletion is accepted. Once deletion commits, later work changes leave
the accepted cleanup in place.

No browser grant changes: the console already reads `duties` rows.

### Daemon (`cli/`)

- `board.Deploy` gains `CheckAfter`, `CheckNote`, `Secrets`. `board.Duty` gains `WaitingOn`,
  `WakeAt`, `PendingOutcome`, `DeployReport`. The client gains `Deploying` and `Deployed`.
- `callTool` holds `duty_complete` under the rules above, after `guard` and before the `Files`
  branch (`holdForDeploy` in `cli/internal/daemon/deploywait.go`). It writes `RunRecord.Deploy`,
  calls `/duty/deploy-wait`, and answers the session. It never follows and never reports.
- One worker per waiting duty (`driveWait`) does the rest from the record: it learns from the board
  whether the duty waits here in that wait, follows each recorded landing through deploy-watch's
  `followDeploy`/`Follow`, and when every repository has `settled` sends `/duty/deploy-report` until
  the board answers. It is started when a session of the duty has ended (`execute` sees `blocked`
  and calls `afterPark`, unchanged) and for every such record when the daemon starts. Each
  `d.deployOutcome` keeps deploy-watch's notes. While the duty is held, it also adds the outcome to
  the wait's report and skips the fix duty. `complete: true` is sent only when every landing said
  "nothing to deploy" and nothing said otherwise, and no run was seen going.
- One function ends a wait (`endWait`), with the board's word on how it ended: it files what the
  wait put off and was not told, clears `RunRecord.Deploy`, and, when the board answers `done`,
  notes each landing no wait could follow and leaves the duty's worktree and record to
  `sweepFinished`, which the loop that starts sessions runs: it never removes what a session is
  using. A session starting on the duty ends its wait first, with what its claim says.
- `DUTYBOARD_DEPLOY_SECONDS` shortens how long a deploy is followed, for the smoke suites: that many
  seconds for each of `Follow`'s minutes.
- `cli/internal/prompt/templates/work.md`: the wake block. For CI, `system.md` will say the duty
  waits for its deploy when `CheckAfter` is set. For `command` and `altengine`, `system.md` describes
  the method and gives eligible sessions the deploy steps after a successful landing, including a
  `with-secrets` line for commands that need secrets. A `command` deploy runs only for the
  worktrees `duty_integrate` lists under `deploy`. With `CheckAfter`, it asks them to check after
  deploying.
- A readiness item `deploy_checks` (`state: ok`, `needed: false`), present on a daemon that holds
  completes, with the boards that have the box ticked in `boards`. The console reads its absence to say which machines must be updated. Item keys are
  free strings, so the function needs no change for it.

### Console (`app/`)

- `ProfileForm.vue`, in "How it ships": a checkbox, *"Check each deploy before a duty is done"*,
  with the hint *"After a duty's work lands and its deploy finishes, the agent that landed it is woken
  to check the deployed work. One more session per deploy."* Next to it, an optional "What to check"
  field (`check_note`). For the `command` method, "Secrets it needs": checkboxes listing the board's
  declared secrets. `profileDraft` and `profilePayload` in `app/src/lib/runners.js` map the three
  fields. Build this after deploy-watch piece 4, which reworks the same section.
  As built: deploy-watch piece 4 made "how it ships" a per-repository panel that is closed on a saved
  board, so the board-wide checkbox and "What to check" are a section of their own, "Once it deploys",
  under the repositories. "Secrets it needs" is in the main repository's panel, under its command.
  With no secrets declared it points at the Secrets tab; on a board being made it is not shown.
- A waiting duty's card, and its drawer (`DutyDrawer.vue`), say "Deploying". The drawer adds *"Landed;
  waiting for its deploy before it is done. If the machine following it does not report back, it is
  woken at <wake_at>."*, with `pending_outcome` under it. The labels go in `app/src/lib/duties.js`.
- With the box ticked, a machine working the board that reports no `deploy_checks` item is named
  under the checkbox: *"<machine> runs an older dutyboard and completes duties without checking:
  update it."*

## Security, performance, compatibility

- **Trust.** Two new routes, both agent-only and machine-only: the holder's machine parks, the
  affinity machine wakes. They are not MCP tools, so a session cannot call them through the daemon's
  bridge. Each needs an outsider case in `scripts/smoke.mjs`. `check_after` and
  `check_note` are owner-only. `deploy.secrets` carries names only, and only declared ones.
- **Bounds.** One hold per landing. A wait is at most 180 minutes (default 90). The sweep takes 20
  rows per tick on an index. The daemon makes one `Get` per waiting record when it starts. Reports are
  at most 4000 characters.
- **Cost.** One more session for each landing that deploys, and only on a board with the box ticked.
  A landing that deploys nothing completes without one.

| Mix | What happens |
| --- | --- |
| New function, old daemon | `check_after` is ignored and duties complete on landing as today. The console names the machines to update. |
| New daemon, old function | `/duty/deploy-wait` returns 404, so the complete is passed on as today. A function that has only piece 1's `/duty/deploying` is old in this sense: nothing released ever called it. |
| Fencing daemon, function from before fences | `/duty/fence` returns 404: said once per board, and a complete or hold whose answer was lost is resolved by asking again before more lands, as before fences. A request delayed past a later refused try can still take effect there; upgrading the function closes it. |
| Function with fences, daemon from before them | Completes and holds carry no fence and are never fenced. As before. |
| Function rolled back while a duty waits | The sweep is gone: the duty stays Blocked, with its thread saying why, until a person answers it. Nothing is lost. |
| Daemon rolled back while a duty waits | The function's clock wakes it at `wake_at`, on any machine |

## The pieces

Each can be shipped and tested on its own. Filed in this order (`external_ref` in brackets):

1. **Function: the opt-in and the deploy wait** — `duty_01M8VP0RZDAJGH0AAKGYHV550W`
   (`post-deploy-1-function`), Senior Engineer. `functions/`, `backend/indexes.json`, `scripts/`. The
   three profile fields; `/duty/deploying`, `/duty/deployed`; the four duty fields and their
   clearing; `wakeStalledDeploys`. Needs nothing else.
2. **Prompt: deploy commands with their secrets** — `duty_01M8VP13ZBZR3YJZKPZRYKBJXC`
   (`post-deploy-2-prompt`), Engineer. `cli/internal/prompt`, `cli/internal/board`. The
   `with-secrets` deploy line, and "check after deploying" for `command` and `altengine`. Needs only
   the profile shape, so it can be built against the tests' fake board before piece 1 lands.
   Independent of deploy-watch.
3. **Daemon: hold, follow, wake** — `duty_01M8VP1G844GJVQ3DQ1PJ4ZK30` (`post-deploy-3-daemon`),
   Senior Engineer. Rebuilt in two pieces after its reviews, as [post-deploy-wait.md](post-deploy-wait.md)
   says: **3a**, the function's side of the wait (`post-deploy-3a-function`: `functions/`, `scripts/`),
   which lands first; then **3b**, the daemon (that duty: `cli/`, `scripts/`). Needs piece 1 and
   deploy-watch piece 2 (`duty_01M8TWTG1ANMQRP20XPNVBAVYW`). Other repositories are followed once
   deploy-watch piece 3 (`duty_01M8TWVAQNX4CRN5JV7GNQRYWX`) has landed.
4. **Console** — `duty_01M8VP1S868GAVVD24K10MHAN7` (`post-deploy-4-console`), Engineer. `app/`,
   `scripts/`. Needs piece 1 and deploy-watch piece 4 (`duty_01M8TWW6XEACQ2XP0QAMBG748B`), which
   reworks the same section of the settings form.

## Tests

1. A new `scripts/deploy-wait-check.mjs` (run by the board's test command), and cases in
   `scripts/smoke.mjs`:
   - park from `active`: agent, holder and lane freed, affinity set, `wake_at` bounds;
   - refused: not the holder, another machine, not `active`, not `work`, no summary, 4001 characters;
   - wake: `queued`, `immediate_blocker`, the report on the row and the thread, and the claim's brief
     carries it;
   - `complete: true`: done, with the same side effects as `/duty/complete` (acceptance duty, schedule
     outcome);
   - a 409 for a second wake, from another machine, or after a person moved the duty;
   - use transaction barriers to race park, wake and finish against cancellation or other
     moves, a late report against a subsequent claim, and report against the clock. Check
     that the winner's row, assignment and side effects stand. Send concurrent reports over
     REST and verify that one wakes or completes the duty;
   - race expiry and reopen in both orders, verify unavailable guards leave the data
     intact, and finish an interrupted deletion from both the owner route and the clock;
   - resolve, update and cancel each clear the wait;
   - the sweep wakes a duty past `wake_at`, skips one that has moved, and takes at most 20;
   - the merge rules for the three fields; removing a secret drops it from `deploy.secrets`;
   - both routes in the outsider matrix;
   - since 3a: the routes' new names and their idempotent answers, as listed in
     [post-deploy-wait.md](post-deploy-wait.md).
2. `cli/internal/prompt/prompt_test.go`: a `command` deploy with no secrets, with two, with a `'` in
   the command, and on Windows; the check line for `command` and `altengine`.
3. Go, with the tests' fake board and deploy-watch's scripted `GitHub`:
   - held when the box is ticked; not held when it is off, with nothing landed, in `pr` mode, for
     `none`/`command`, without `gh`, or on the board's 404;
   - `settled` after `Grace` once every started run is reported;
   - all `none`: completed with no session;
   - `failed`: woken with the log, and no fix duty filed;
   - `running` at `Within`: woken;
   - a restart: the duty is followed again from `RunRecord.Deploy`;
   - a second landing after the wake is held again; nothing new landed, the complete is passed on;
   - a late run after a `none` completion: a note, and a fix duty if it fails;
   - the protocol under lost, late and refused answers, and restarts: the table in
     [post-deploy-wait.md](post-deploy-wait.md).

   End to end, `scripts/smoke-runner.mjs` on the emulator, with a new `scripts/fake-gh.mjs` on
   `PATH` (as `fake-claude.mjs` stands in for the agent). It answers `auth status`, a scripted
   `actions/runs?head_sha=` list, the jobs list and the failed log. Check: land, held as Blocked,
   woken with the report, resumed in the same conversation, completed. A `none` landing completes
   with no second session. A failed deploy wakes the duty with the log, and its fix is held again.
   `scripts/smoke-team.mjs` checks that the reviewer lands and is the role woken.
4. A new `scripts/deploy-check-browser.mjs` on the emulator, at desktop and 390 px, light and dark:
   tick, add a note, pick secrets for `command`, save, reload; a waiting duty's card and drawer; the
   "update <machine>" line; keyboard focus.

Every piece: the full command from `board_profile`. Pieces 1 and 4: `npm run smoke`. Pieces 2 and 3:
`npm run smoke:runner`. Piece 3 also needs `npm run smoke:team`, because QA lands and is the role
that is woken.

## Risks

| Risk | How it is met |
| --- | --- |
| A duty stuck in Blocked | The clock wakes it at `wake_at`, and a person can answer it at any time. Tested. |
| The daemon wakes a duty a person has already moved | `/duty/deploy-report` changes nothing unless the duty is still waiting in that wait, and answers how the wait ended; the sweep re-reads each row. Tested. |
| Every landing waits up to 20 minutes because one named workflow never starts | `settled` comes at `Grace` once the started runs are reported, not at `Late`. Tested. |
| The woken session no longer knows what it claimed | `pending_outcome` is in the prompt and on the thread |
| A deploy that never passes loops | Each round is one session, counted against `duty_minutes`, and the bounce limit applies, so a person is asked |
| A deploy command prints a secret | `with-secrets` masks every board secret in its output. The daemon's backstops for the session log are board-secrets piece 5, not built yet. |
| A board's machines are older than its function | The complete goes through as today, and the console names the machines to update |

## Rollout

Pieces 1, 3a and 4 publish a site release. Pieces 2 and 3b publish a CLI release (landing on `main`
is publication). Nothing changes on a board until its owner ticks the box, its function is upgraded
from the deploy link (to one with 3a), and its machines run
`alt update altlimit/dutyboard && dutyboard --service`.
Piece 2's `with-secrets` line appears as soon as an owner names `deploy.secrets`.

For this board: once deploy-watch and these pieces have landed, set the workflow files to
`deploy-site.yml, release.yml`, tick the box, and give a `check_note`, for example: *"After a site
release, `/board/health` on www.dutyboard.com shows the new version; after a CLI release, its
assets are on the GitHub release."*

Rollback is a revert of the piece. Stored fields are then ignored, and a duty left waiting behaves as
in the table above.
