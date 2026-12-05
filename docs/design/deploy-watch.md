# Following every deploy workflow, in every repository

Design for duty `duty_01M8TE4R3KN4A58E13W6Z2ZAE4`, from note `duty_01M8QE9VY7XCC0MPCKZVN4EJ25`. Four
duties build it (see [The pieces](#the-pieces)). When what is built differs from what is written
here, change this file in the same commit.

## Goal

After a duty lands, the board says what the landing actually shipped:

1. **More than one workflow.** A repository can name several workflows (`deploy-site.yml` and
   `release.yml` here). Each one that starts for the landed commit is followed to its end and
   reported; each one that fails gets a fix duty, as one workflow does today.
2. **"Nothing to deploy" is not a failure.** A named workflow that does not start for a commit (its
   path filter left it out) is not waited on for an hour. When none starts, the duty says so plainly.
3. **A run that deployed nothing is not "Deployed".** A run that ends `success` with its deploy
   jobs skipped (a superseded, stale run) is reported as skipped.
4. **Each repository has its own deploy process.** The owner's answer on the duty: *"Maybe each
   repo should support each deploy process."* Every entry of `profile.repos` gets its own deploy
   settings, and the daemon follows the commit it landed in each repository.
5. **Adding a repository is easier.** The same answer: *"clean up the UI on there too, the adding
   repo is not user friendly."*

Out of scope, and why:

- **Following a run across a daemon restart.** A watch lives in the daemon's memory, as today. A
  daemon that restarts mid-watch says nothing more about that commit. Left as a Note on the board.
- **A queued run cancelled by GitHub's concurrency group** (a third landing while one run is going
  and one is waiting cancels the waiting one). It ends `cancelled` and is filed as a failed deploy,
  as today. This repository's history has no cancelled run, so the rule is not designed blind.
- **Per-repository altengine targets.** `deploy.altengine_targets` stays one allowlist for the
  board: a session may already deploy a folder from any of its duty's worktrees to those instances
  (`inWorktree` in `cli/internal/daemon/ship.go`).
- **Waking the agent after a deploy** (`duty_01M8THXQDH5SC2K5CQPSNQA2K9`). This design leaves it
  one place to hook into: see [Outcomes](#outcomes-and-what-the-duty-is-told). Its design is
  [post-deploy.md](post-deploy.md), which also adds a `settled` report to `Follow`.
- **Finding workflows without the profile naming them.** See the rejected alternatives.

## What exists, and is reused

| What | Where |
| --- | --- |
| The watch after landing: notes on the duty, an `immediate_blocker` with the failing log on failure | `watchDeploy` in `cli/internal/daemon/ship.go`, called from `execute` in `cli/internal/daemon/run.go` |
| Asking GitHub through the machine's own `gh`, in the clone's folder | `gh`, `Available`, `Dispatch`, `FailedLog` in `cli/internal/deploy/watch.go` |
| Words that mark a job or step as deploying | `deployWords` in `cli/internal/deploy/detect.go` |
| Reading a workflow's triggers for the setup duty | `Detect`, `triggers` in `cli/internal/deploy/detect.go`; `in.Detected` in `run.go` |
| A legacy field read beside its replacement through one method | `Deploy.Targets()` in `cli/internal/board/client.go` (`altengine_instances` + `altengine_targets`) |
| Landing several repositories in order | `integrateAll`, `repoSpec` in `cli/internal/daemon/repos.go` |
| What survives a session or a daemon restart for a duty | `RunRecord` in `cli/internal/state/workspaces.go` |
| Profile validation, partial saves, per-repository fields kept by name | `mergeProfile`, `proposeProfile` in `functions/src/profile.js`; `str`, `oneOf`, `list` from `functions/src/http.js` |
| The profile form and its draft/payload mapping | `app/src/components/ProfileForm.vue`; `profileDraft`, `profilePayload`, `DEPLOY_METHODS` in `app/src/lib/runners.js` |

No new route, collection, index or readiness item.

## What is wrong today

Read from the code and from this repository's real runs (`gh api repos/altlimit/dutyboard/actions/runs`):

- `watchDeploy` passes the one `deploy.workflow` to `deploy.Watch`, which lists
  `gh run list --workflow W --commit SHA` every 20 s for 60 minutes. A workflow whose path filter
  skipped the commit never appears, so the duty gets `Did not see … finish` an hour later.
- `Watch` answers the run's conclusion only. `success` with every deploying job `skipped` reads as
  `Deployed`.
- A run still going after 60 minutes falls through to the failure branch and files
  `… finished in_progress` as a failed deploy.
- Only the main repository's commit is watched. `run.integration()` keeps the main result only, and
  the other repositories have no deploy settings at all.
- **A second `duty_integrate` loses the watch.** `setIntegrated(main)` replaces the result each
  time. Once a duty has landed, integrating again answers `NoOp` ("already has everything"), and
  `execute` then skips `watchDeploy` because `res.NoOp` is true. This happens whenever a session
  integrates twice (a refused `duty_complete`, or a second repository that failed the first time),
  and after any daemon restart between landing and completion.

## Profile shape

All new fields are optional. A board without them behaves as today. No migration: stored profiles
are read with a fallback and rewritten only when their owner saves.

```
profile.deploy                      the main repository, as today, plus:
  workflows   string[] 0..5         workflow files to follow, most important first
  workflow    string                kept: always workflows[0], or "" (what an older daemon reads)

profile.repos[i].deploy             new, for each other repository
  method      none | ci | ci-dispatch | command        (not altengine: see out of scope)
  workflows   string[] 0..5
  command     string, max 500
```

A workflow entry is a workflow **file name** (`release.yml`): required, at most 200 characters, no
control characters, not starting with `-` (it reaches `gh workflow run` as an argument), and no two
alike in one list. "Alike" is by base name, as a daemon matches runs: `deploy.yml` and
`.github/workflows/deploy.yml` are one workflow, and listing both would report its run twice. The
same rule now applies to `deploy.workflow`, which may also be empty.

### Rules in `mergeProfile`

`profile.deploy` is still replaced whole when sent. For its two workflow keys:

1. `workflows` sent: validate it; `workflow = workflows[0] || ""`. A `workflow` in the same body is
   ignored.
2. only `workflow` sent, and it equals the stored `workflows[0]`: keep the stored `workflows`. This
   is an older console tab, an older setup prompt or an API caller re-sending what it read; it must
   not shrink the list to one.
3. only `workflow` sent, and it differs (or nothing is stored): `workflows = workflow ? [workflow] : []`.
4. neither sent: both empty, as `workflow` is today.

`profile.repos[i].deploy` follows the rule `test_command` and `worktree` already follow: validated
when the item names it, otherwise kept from the stored repository of the same name, otherwise
`{ method: "none", workflows: [], command: "" }`. So a console or caller that does not know the key
erases nothing.

`proposeProfile` lets a setup duty record `deploy` for a repository the owner already named, beside
`test_command` and `worktree`. It still adds and removes none. `functions/src/mcp.js` gains
`workflows` in the `deploy` schema of `board_profile_propose` and `deploy` in its `repos` items;
`workflow` stays, described as the single-workflow form.

`profileView` does not rewrite anything on read.

### Who reads what

| Reader | Board function | What it follows |
| --- | --- | --- |
| New daemon | new, `workflows` set | every entry |
| New daemon | old, or profile not saved since | `[workflow]`, with the new reporting |
| Old daemon | new | `workflow`, which is `workflows[0]`; other repositories not at all |
| Console (ships with its function) | — | `workflows`, else `[workflow]` |

So the order of the list matters: the first entry is the one an older machine still follows. No
daemon ability is gated on a version, and nothing is refused to an older daemon.

## Daemon

### Which workflows started for a commit

Observed, not predicted. For one repository and one landed commit, one request lists every run
GitHub made for it:

```
gh api "repos/{owner}/{repo}/actions/runs?head_sha=<commit>&per_page=100"
```

`gh` fills `{owner}/{repo}` from the clone it runs in, as `gh run list` does today. Each run carries
`path` (`.github/workflows/release.yml`), `status`, `conclusion`, `event`, `html_url`, `id` and `created_at`. A run
belongs to a named workflow when the base name of its `path` equals the base name of the entry
(so `.github/workflows/x.yml` in an old profile still matches). With several runs of one workflow
for the commit, the newest counts. For `ci-dispatch` only `workflow_dispatch` runs count, as today.

New in `cli/internal/deploy/watch.go`, replacing `Watch`:

```go
// GitHub is what following a commit needs from GitHub. Tests give a scripted one.
type GitHub interface {
	Runs(ctx context.Context, repo, commit string) ([]Run, error)
	Jobs(ctx context.Context, repo string, run int64) ([]Job, error)
}

type Options struct {
	Dispatched bool
	Poll, Grace, Late, Within time.Duration // 20s, 3m, 20m, 60m; tests pass milliseconds
	Since time.Time // when the commit landed, for a watch taken up again: the deadlines count from then
}

// Follow reports one Outcome per workflow as each is known, and returns when nothing is left to follow.
func Follow(ctx context.Context, gh GitHub, repo, commit string, workflows []string, o Options, report func(Outcome)) error
```

The loop, every `Poll`:

1. List the runs. An error on the **first** listing returns at once: the remote is not on GitHub, or
   `gh` cannot reach it (this is the case `npm run smoke:runner` checks). After one good listing, up
   to three listings in a row may fail before `Follow` gives up with the error.
2. For each workflow not yet reported, find its run. A completed run is classified (below), reported
   and dropped.
3. At `Grace` (3 minutes) with **no** named workflow started: report one `none` outcome, then keep
   looking every 2 minutes until `Late` (20 minutes) in case GitHub was slow to start runs. A run
   that appears in that time is followed and reported like any other. Pushes normally get their runs
   within seconds: here all three workflows of a commit share one `created_at`.
4. At `Grace` with at least one started: the ones that did not start are dropped at `Late`, with
   nothing said. When the watch is only looking for unstarted workflows after `Grace`, it also
   switches to the late-look interval.
5. At `Within` (60 minutes): each run still going is reported `running`, and `Follow` returns.
6. Dispatched workflows are started by the daemon, so a missing one is not "nothing to deploy": at
   `Grace` it is reported `missing`.
7. One more report, `settled`, says that nothing more is expected soon. It names no workflow and is
   never written as a note: [post-deploy.md](post-deploy.md) uses it to wake a duty held for its
   deploy. It comes before `Follow` returns without an error: as soon as every named workflow has
   been reported; else after `Grace`, once every run that started has been reported (with `none`,
   right after it); else at `Within`. A watch that ends in an error may not have said it. Unstarted
   workflows are still looked for until `Late`. So `settled` can be said more than once: every run
   a listing shows for the first time after `settled`, going or already finished, is reported as
   `started` (no note either) as soon as the listing is read — all of them, before the jobs of any
   are asked for — then with its outcome like any other, and `settled` is said again once each has
   been reported.

`Options.Since` is for a watch taken up again after the daemon restarted while a duty waited for its
deploy: `Grace`, `Late` and `Within` count from then, not from now. However long ago that was, the
runs are listed at least once, so what finished meanwhile is reported at once. A time yet to come
counts as now.

Cost: one request per poll for a repository however many workflows it names, and one `Jobs` request
per completed run whose conclusion is `success`. The watch uses one page of up to 100 runs or jobs
per request. A truncated run list is a listing error. A truncated job list uses the same fallback
as a failed jobs request. Each request has a 20-second deadline within the one-hour watch.

Rejected:

- **Predicting from `on.push.paths` and the landed diff.** Exact when it is right, but it means
  re-implementing GitHub's path-filter globs, negations and 300-file limit, and a wrong guess either
  hides a failed deploy or waits an hour for nothing.
- **Following every workflow that ran for the commit, named or not.** A test workflow would be
  reported as a deploy and file blockers nobody asked for. An owner who wants `ci.yml` followed can
  name it.
- **One `gh run list --workflow` per workflow.** Works, costs a request per workflow per poll, and
  answers the workflow's display name, not its file.

### Outcomes, and what the duty is told

`Classify(run, jobs)` is a pure function:

| State | When |
| --- | --- |
| `failed` | the run's conclusion is anything but `success`, `skipped` or `neutral` |
| `skipped` | the conclusion is `skipped` or `neutral`; or it is `success` and the jobs say nothing deployed |
| `deployed` | the conclusion is `success` otherwise |

"The jobs say nothing deployed": take the jobs whose name matches `deployWords` (here `publish` and
`deploy` in `deploy-site.yml`; `release` and `publish` in `release.yml`). If there are any, the run
deployed when at least one of them concluded `success`, and was skipped when all of them concluded
`skipped`. If no job name matches, the run was skipped only when every job was. This keeps a
workflow with an optional skipped job (`notify-on-failure`) as `deployed`, and the already-published
rerun of `deploy-site.yml` (`publish` skipped, `deploy` success) too. If `Jobs` fails, the run is
reported `deployed`, as today.

`watchDeploy` turns each outcome into what it writes now, through one function
(`d.deployOutcome(run, repo, outcome)`). That function is the single place the post-deploy duty can
later hook into. `<commit>` is the first 12 characters, followed by `` in `<name>` `` for a
repository other than the main one. `<workflows>` is the names joined with `, `.

| Outcome | Note on the duty | Fix duty |
| --- | --- | --- |
| `deployed` | `Deployed: release.yml passed for <commit> — <url>` (unchanged) | no |
| `skipped` | `Not deployed: deploy-site.yml passed for <commit> but skipped publish, deploy — usually because a newer commit superseded this one. <url>` (run-level skip: `… was skipped for <commit>.`) | no |
| `none` | `Nothing to deploy for <commit>: neither deploy-site.yml nor release.yml started for this commit.` One workflow: `…: deploy.yml did not start for this commit.` Three or more: `…: none of a.yml, b.yml, c.yml started for this commit.` | no |
| `failed` | `release.yml failed for <commit> (<url>). Filed <id> to fix it.` (unchanged) | yes |
| `running` | `release.yml was still <status> for <commit> after <Within, 60 minutes unless shortened>; the runner stopped following it — <url>` | no (was: yes) |
| `missing` | `Did not see release.yml start for <commit> after dispatching it.` | no |
| `Follow` returned an error | `Did not see <workflows> finish for <commit>: <error>` (unchanged for one workflow) | no |
| no `gh` | `CI (<workflows>) deploys <commit>; not watched, because …` (unchanged for one) | no |
| no workflow named | unchanged | no |

One note per workflow, when it finishes: a failed release is on the board while the site deploy is
still running.

**Fix duties** are filed per failed workflow exactly as today (`immediate_blocker`, `spawned_by`
the duty, the failing log's tail from `FailedLog`), with three differences: the title names the
workflow (`Fix the failed deploy of <sha> (release.yml)`), since one commit can now fail twice; the
brief names the repository and says to open it with `duty_repo_open` when it is not the main one;
and `external_ref` is `deploy-failed:<run id>` (GitHub's id of the run; the board allows 128
characters, which a workflow name could pass), so a fix is never filed twice for one run. A fix is
filed by the machine, with no `agent_id`: by the time a deploy fails the lane that landed it may hold
another duty — or the same one, claimed again after its wait ended — and an `immediate_blocker` in an
agent's name parks whatever that agent holds. The board, too, parks only the duty the filing is
`spawned_by` (or any held one, when the filing names none), so a fix from a runner that still sends
the lane's id interrupts no other duty the lane has moved on to. It does still park the failing duty
itself when that lane has claimed it again, until the runner is updated. For the same reason the
daemon always sets a session's own `immediate_blocker` to be `spawned_by` the session's duty, so an
agent's blocker parks the duty it comes from whatever `spawned_by` it passed. The fix stays in the failing duty's lineage (`spawned_by`) and
first in the queue.

### What landed, in each repository

`Run` keeps what each `duty_integrate` landed, and never forgets it:

```go
// in state.RunRecord
Landed map[string]string `json:"landed,omitempty"` // repository name ("" is the main one) → commit pushed
```

`duty_integrate` (`cli/internal/daemon/mcp.go`) records a repository's commit when its result is
`OK`, not `NoOp`, and its mode is push or squash, and saves the record. A later `NoOp` leaves the
entry alone. `Run` is filled from the record when a duty resumes. `execute` watches from this map
when the duty is `done`, in place of the `res.OK && !res.NoOp` test, which stays only for
`keepBranch`. A record from an older daemon has no map: nothing to watch, which is what that daemon
would have done.

`watchDeploy` then starts one watch per landed repository whose own deploy method is `ci` or
`ci-dispatch`: the main one with `profile.deploy`, another with `profile.repos[i].deploy`, each in
its own clone (`run.Spec`, `d.repoSpec`), each with its own `Available` check and its own base
branch for a dispatch. Watches are independent: one repository without `gh` access does not stop
another's.

Also for other repositories:

- `board.Repo` gains `Deploy`; `board.Deploy` gains `Workflows` and a `Watched()` method that
  answers `Workflows`, else `[Workflow]`, else nothing.
- The system prompt names every workflow (`Deploys by: ci (deploy-site.yml, release.yml)`), and each
  line under "The board's other repositories" says how that repository ships (`prompt.Repo`,
  `cli/internal/prompt/templates/system.md`).
- The `gh` readiness item (`cli/internal/readiness/readiness.go`) counts a board when any of its
  repositories deploys by `ci` or `ci-dispatch`.
- `Dispatch` refuses a workflow name starting with `-`.

### What setup finds

`Detect` returns the first workflow that deploys on push. It now collects all of them
(`Detection.Workflows`, in file-name order; `Workflow` stays the first), and `Describe` names them
all. `run.go` runs it for each opened repository of a setup duty, and `ready.md` tells the session
to record `deploy` with `workflows`, for the main repository and under `repos` for the others. The
setup session still confirms against what each workflow runs.

## Console

### Deploy fields

In `ProfileForm.vue`, "Workflow file" becomes "Workflow files", one input, comma-separated like
Stack: placeholder `deploy.yml, release.yml`, hint *"Each is followed after a duty lands. One that
does not start for a commit is left out. A machine on an older dutyboard follows only the first."*
`profileDraft` reads `workflows`, else `[workflow]`; `profilePayload` sends both `workflows` and
`workflow` (the first). In the input, write a literal comma as `\,` and a literal backslash as
`\\`. The console displays saved filenames with those escapes, so appending a file does not split
an existing filename.

### Repositories

What is unfriendly today (`ProfileForm.vue`, "More repositories"):

- **Add a repository** appends four bare inputs. Nothing says they are not saved until **Save** at
  the bottom of the whole page.
- **Name** comes first, is required, and must match `[a-z0-9][a-z0-9-]*`. It is a folder name the
  person has to invent, and the browser's "match the requested format" is the only help.
- Renaming a repository silently drops the test command and preparation setup recorded for it, and
  now its deploy settings: they are kept by name. **Remove** does the same without asking.
- Every repository is always open: four of them are sixteen inputs.
- The main repository's fields are laid out differently, and how it ships is in another section.

It becomes one **Repositories** section: the main repository first, then the others in the order
they land. Each is one row of a new `app/src/components/RepoFields.vue`, used for both kinds.

- **A saved repository is one line**: its name, URL and how it ships (`cli ·
  git@github.com:you/project-cli.git · CI: release.yml`), with **Edit** and, for the others,
  **Remove**. **Edit** opens its fields in place.
- **Fields, the same for every repository**: Repository URL; Main branch; Test command; Ships by
  (`DEPLOY_METHODS`, without altengine for the others) with its workflow files or command. The
  main repository keeps Stack and the altengine targets, which are the board's.
- **Add a repository** opens a new row with one required field, the URL, focused. The folder name
  is filled in from the URL as it is typed (`git@github.com:you/Project.CLI.git` → `project-cli`:
  last path segment without `.git`, lowercased, other characters to `-`, at most 32, `-2` added if
  taken) until the person edits it. Branch, test command and deploy sit under a closed `<details>`
  *"Branch, tests and how it ships — setup fills in what it finds"*.
- **A new row says "Not saved yet"** until the page is saved, and Save is refused with a message
  under the field (not a browser tooltip) for an empty URL or a name already in use.
- **The folder name is read-only once saved**, with the hint *"To rename, remove it and add it
  again; what setup recorded for it is not kept."*
- **Remove** on a saved repository asks first with `confirm()`, as removing a board secret does:
  *"Remove cli from this board? Machines stop cloning it, and its test command, preparation and
  deploy settings are forgotten."* A row not saved yet is removed at once.

The save stays the form's one **Save** (`saveProfile`), and `repos` is still sent whole. The create
form (`Boards.vue`) uses the same component. If `duty_01M8TE67BQ3KD7TNPQDYPFPHSQ` (save only the
changed section) has landed first, build on what it left.

Rejected: saving a repository the moment it is added. The create form has nothing to save to yet,
and the profile form would then have two kinds of save.

## Security, performance, failure

- **Trust.** No new entry point. `/projects/profile` stays owner-only and `/board/profile/propose`
  stays the holder of an active setup duty; both go through `mergeProfile`. The outsider matrix in
  `scripts/smoke.mjs` needs no new case. Workflow names are data from the profile: they are compared
  with what GitHub answers and passed to `gh` as arguments, never through a shell.
- **Bounds.** Five workflows per repository, eight other repositories (`MAX_REPOS`), one listing per
  poll per repository, one hour per watch.
- **Partial failure.** Each workflow and each repository reports on its own. A fix duty is filed
  once per failed run (`external_ref`).
- **Compatibility.** See [Who reads what](#who-reads-what) and the `mergeProfile` rules.

## The pieces

Each lands and is useful alone. In order:

1. **Profile** (`functions/`, `scripts/`) — `deploy.workflows`, `repos[].deploy`, the propose path
   and the MCP schema. Senior Engineer: a public interface.
2. **Daemon, main repository** (`cli/`) — `Follow`, `Classify`, the outcomes and wording, the
   `Landed` record. Senior Engineer. Does not need piece 1: with only `workflow` it already fixes
   "nothing to deploy" and the stale run.
3. **Daemon, every repository** (`cli/`) — `repos[].deploy`, a watch per landed repository, the
   prompt, readiness, `Detect` and setup. Senior Engineer. Needs piece 2.
4. **Console** (`app/`) — workflow files and the Repositories section. Engineer. Needs piece 1.

## Tests

Piece 1 — a new `scripts/deploy-profile-check.mjs` calling `mergeProfile` (run by the board's test
command), and cases in `scripts/smoke.mjs`:

- each of the four `mergeProfile` rules, including an old client re-sending `workflow` and keeping
  a list of two;
- refusals: six workflows, a duplicate, an empty entry, a leading `-`, 201 characters, `altengine`
  as a repository's method;
- a `repos` save without `deploy` keeps the stored one; a renamed repository starts from none;
- `proposeProfile` records `deploy` for a known repository and refuses an unknown one;
- a stored profile with only `workflow` is returned unchanged.

Piece 2 — `cli/internal/deploy/watch_test.go` with a scripted `GitHub`, and
`cli/internal/daemon/ship_test.go` with the tests' fake board and the same scripted `GitHub`,
asserting the notes and the duties filed. With `workflows: [deploy-site.yml, release.yml]`:

- a CLI-only commit, `release.yml` passing: one `Deployed` note, nothing about `deploy-site.yml`,
  no duty;
- the same with `release.yml` failing: one fix duty naming `release.yml`, with its `external_ref`;
- a site-only commit;
- a commit touching both, one passing and one failing: two notes, one duty;
- a commit touching neither: one `Nothing to deploy` note at `Grace`, no duty, and a run that
  appears before `Late` is still reported;
- a stale run (`success`; `publish`, `deploy` skipped): `Not deployed`, no duty; and the
  already-published rerun (`publish` skipped, `deploy` success): `Deployed`;
- `Classify` with no job matching `deployWords`, with a run-level `skipped`, and with `Jobs` failing;
- a run still going at `Within`: a note, no duty;
- an error on the first listing, and three errors in a row after a good one;
- a profile with only `workflow`; `ci-dispatch` with a missing run;
- integrating twice (the second a `NoOp`) still watches the commit; a `Landed` record read back
  after a restart does too.

Piece 3 — in the same files: two repositories landed, each followed in its own clone with its own
workflows; one without `gh` access does not stop the other; a repository whose method is `none` or
`command` is not watched; a fix duty for another repository names it; `Detect` with two deploying
workflows; the prompt lines (`cli/internal/prompt/prompt_test.go`).

Piece 4 — in the browser on the emulator (`npm run demo`, `npm run dev`), at desktop and 390 px,
light and dark, with a new `scripts/repos-browser.mjs` in the style of
`scripts/notes-settings-browser.mjs`: add by URL alone and see the name filled in; the "Not saved
yet" mark; a duplicate name refused in place; save, reload, one-line rows; edit deploy settings of
a second repository and read them back from `/board/profile`; remove with and without confirming;
keyboard focus lands in the new URL field; a profile with only `workflow` shows it and saves
`workflows`.

Every piece: the full command from `board_profile`. Pieces 2 and 3: `npm run smoke:runner`, whose
push-to-deploy check (`Did not see deploy.yml finish for <sha>: …`) must pass unchanged. Pieces 1
and 4: `npm run smoke`.

## Risks

| Risk | How it is met |
| --- | --- |
| GitHub is slow to start a run, and "Nothing to deploy" is said of a commit that deploys | the late look until 20 minutes follows and reports the run anyway; tested |
| A workflow whose deploying jobs have names `deployWords` does not know | it is `deployed` unless every job was skipped, which is today's answer |
| An older console tab or setup prompt saves `deploy` without `workflows` | rule 2 of `mergeProfile`; tested |
| An older daemon on a board with two workflows | it follows the first, as now; the console hint says so |
| `gh api` placeholders or fields differ on an older `gh` | checked here on gh 2.46 against this repository; the first-listing error says what failed on the duty |
| A profile names a workflow by display name, not file | it never matches a run, and the duty says "Nothing to deploy … did not start"; the console's placeholder and hint ask for the file |

## Rollout

Landing is publication on this board: pieces 1 and 4 publish a site release (boards upgrade from
their deploy link), pieces 2 and 3 a CLI release (machines need `alt update altlimit/dutyboard &&
dutyboard --service`). Nothing is on until an owner names a second workflow or gives a repository a
deploy method, except the new reporting in piece 2, which every board with `ci` gets when its
machines update.

For this board, after all four have landed and it has been upgraded: in Settings, set the main
repository's workflow files to `deploy-site.yml, release.yml`.

Rollback is a revert of the piece. Stored `workflows` and `repos[].deploy` are then ignored; the
next save of `deploy` by a reverted function drops `workflows` and keeps `workflow`.
