# Parent–child delivery: combined acceptance

Design: `docs/design/parent-child-delivery.md` (duty `duty_01M8WNGSQ3M0A3796TAAWNZK5Z`), slice 5.

Tested commit: `1d8ac7c7a32d7b6d5b57adef24ff752efc8513bd` on branch `acc2/parent`. That is
`origin/main` (`d8b9b239be6574de91cce99ccbc98ca6830aca89`, which holds slices 1 and 2) plus 32
commits. The first acceptance run tested `f9873fd`, which has slice 3 (`175d2f2` … `f9873fd`),
slice 4 (`d4adc8b`), post-deploy piece 3 with the landing fence, and `duty_set_blocker`. Since then
the branch gained these commits:

- `f37726f` and `0af476c`: report duties.
- `a8abb6a`: the fix for F1 below, plus Lows 1 and 5.
- `c74d313`: Lows 2–4.
- `1d8ac7c`: a post-deploy fix, regression-checked here only.

This report's first version sits on top as `c4990f7` and changes documentation only. Everything was
checked on 2026-12-04 on the local altengine emulator (`127.0.0.1:9403`), with a fresh data directory
for this run and the console on `:5403`. The toolchain was Go 1.25.1 and Node 22.18.0 under WSL2
Linux.

**Combined acceptance passes.** No High or Medium finding remains open.

- F1, the Medium finding of the first run, was fixed in `a8abb6a`. With the daemon's half of that
  fix, a lost `unseal` answer no longer lets the parent publish while the group is open. Lost
  `seal`, `result` and `abandon` answers, and a daemon stopped between seal and publish, each still
  lead to exactly one push and a correct `delivery_result`.
- One new **Low** finding (F2): the board's half of the F1 fix did nothing on the emulator's
  runtime. The daemon's half covers every case on its own. F2 was fixed after this check, in
  `b7c0bfb`.
- All five Lows of the first run are resolved.

This duty changes only this report. No product code was changed.

## Findings

### F1, Medium: a lost `unseal` reply let the parent publish an open group (found, then fixed in `a8abb6a`)

**Found at `f9873fd`.** The combined tests failed before anything was pushed, so `publishGroup`
unsealed the group. If the `unseal` answer was lost after the board applied it, the run record kept
naming the old seal. The next `duty_integrate` then went wrong in three steps:

1. It found the group `open` and asked for the same seal ID again.
2. The board replayed the settled seal's start step as `200 phase: "sealed"` and left the group open.
3. The daemon pushed with no fresh read. The `result` was refused (409). The retry sealed under a
   new ID and recorded the pushed repository as `no_changes`.

Reproduced at board level (`seal-replay.mjs`) and end to end (the `ACC-SEAL` probe). The observed
order was: `seal s-94a3…` 200; `unseal` 200 with its answer lost; `seal s-94a3…` 200 again while the
group was open; a push to `main`; `result` 409. The board then recorded
`delivery_result.repos[_main].mode = "no_changes"`.

**Fixed in `a8abb6a`, daemon side (`cli/internal/daemon/delivery.go`):**

- A seal is *spent* once its `unseal` is sent (recorded before sending), once the board refuses it,
  or once the board is found not to hold it. `sealGroup` never asks for a spent ID again.
- `holdsSeal` reads the duty fresh before any publication. It goes on only if the board holds
  exactly this seal: phase `sealed`, the same operation ID, generation and heads.
- A record replaced for a new seal carries forward the earlier pushes. A carried commit that the
  base already has, and that holds the worktree's work (`holdsWork`), is recorded as that push,
  never as `no_changes`.

**Fixed in `a8abb6a`, function side:** a replayed `begin` or `seal` whose settlement gave it back
is refused with 409 `rolled_back`. A `seal` replayed after its `result` answers `delivered`. On the
emulator these two changes have no effect (F2).

**Verified fixed on the real daemon.** This run's `ACC-SEAL` probe repeated the original
reproduction unchanged. The order was:

1. `seal s-b79e…` 200
2. `unseal s-b79e…` 200, answer lost
3. `seal s-0039…` 200, a **new ID**
4. one push to `main`
5. `result s-0039…` 200

The board recorded `_main` as mode `push` at `main`'s head. The group was `delivered`, the parent
`done`, with one push. The new `smoke-runner` case 4 (“a lost unseal answer…”) passed as well.
`seal-replay.mjs` still sees the board answer a replayed rolled-back seal with `200 sealed`
(`sealAgainSameId: [200, "sealed", 1]`). That is F2, and the daemon no longer sends that request.

### F2, Low (new): the board's rolled-back and delivered replay answers depend on object identity, which the emulator's runtime does not keep

`replayDeliveryOperation` (`functions/src/duties.js:1036-1049`) picks
`step = entry.start.action === action ? entry.start : entry.end`. It then applies the new rules only
`if (step === entry.start && entry.end)`. The emulator runs functions in goja. goja turns a datastore
row into Go-backed objects, and each property read returns a fresh wrapper, so `entry.start === entry.start`
is false. A scratch goja program with the emulator's pinned version printed `[false false]` for
`step === entry.start` and `entry.start === entry.start` on a row decoded the same way
(`cli/internal/functions/bindings.go:233`, `vm.ToValue(decoded)`).

The condition is therefore never true on the emulator. `dist/verification/parent-child/abandon-probe.mjs`
and `seal-replay.mjs` observed the old answers:

| Replay | Design says | Emulator answered |
|---|---|---|
| `seal` after its `unseal` | 409 `rolled_back` | `200 phase: "sealed"` |
| `begin` after its `abort` | 409 `rolled_back` | `200 phase: "open"` |
| `seal` after its `result` | `phase: "delivered"` | `200 phase: "sealed"` |

None of these replays writes anything. The stored ledger holds the `end` step as designed.

`scripts/delivery-check.mjs` passes because its in-memory test store hands back the same JS objects.

**Impact:** none end to end with this daemon. It never repeats a spent seal ID, never repeats a
`begin` after its `abort` (each reservation gets a fresh ID), and only seals in phase `open`.
`holdsSeal` independently refuses publication when the board does not hold the seal. That is why
`ACC-SEAL` passes. What is lost is the second line of defense the design and `a8abb6a` describe, on
any runtime that behaves like the emulator. I could not check whether hosted altengine does.

**Expected fix:** decide by value, not identity, for example
`const isStart = entry.start.action === action` and then `if (isStart && entry.end)`. Make the
test store return a fresh copy on every read, so `delivery-check` catches identity-dependent code.

**Fixed in `b7c0bfb`**, as expected: the replay is decided by its action. `scripts/test-store.mjs`
now hands back a fresh object for every read of a row and of each nested field, as goja does.
`delivery-check` fails on the old comparison (the rolled-back replay is not refused), and every
`*-check` passes with the new store.

### What became of the first run's Lows

- **Low 1, copy.** A failed test on a grouped parent said “after rebasing”. Fixed in `a8abb6a`:
  every grouped failure in this run said “failed after merging origin/main” (4 occurrences in the
  agent log).
- **Low 2, `smoke-runner` parked-cancel note and cancel `concurrent_write` race.** Fixed in
  `c74d313`, which retries the cancel and accepts either note. It did not recur in this run's
  `smoke:runner` or harness (results below).
- **Low 3, `smoke-team` review event race.** Fixed in `c74d313`, which now waits for the event.
  `smoke:team` results are below.
- **Low 4, `delivery-browser` read token.** Fixed in `c74d313`. The first run on a fresh data
  directory passed all four passes.
- **Low 5, a prepared parent with no child was stuck.** Fixed in `a8abb6a`. The new machine route
  `/duty/delivery/abandon` gives up the empty group, and the parent integrates as an ordinary duty.
  Verified end to end and at board level (below).

### Unrelated observation

The first `npm run smoke` of this run failed 2 checks (656/2): “two claimers at expiry have exactly
one winner” and the dependent “expired delayed duty has one holder and lane”. Both claimers got 409
for being early. A probe of the same race (`delay-probe.mjs`, 6 rounds) showed:

- 5 rounds: one winner, and one `concurrent_write` refusal, as designed.
- 1 round: the client woke 1.66 s before `eligible_at` by its own clock, so both claims were early.

The cause looks like a WSL2 clock step under load. The rerun passed 658/0. This has nothing to do
with delivery. The smoke now races again while both claimers are refused as early (`98c6ba7`).

## Lost answers and restarts, end to end (real daemon, bare remotes, stand-in proxy)

`dist/verification/parent-child/runner-acc.mjs` is the current `smoke-runner.mjs` with additions:
a console group, the `ACC-SEAL` probe, and the `ACC-LOST` probes. It adds two stand-in modes:

- `stopAfter`: the request reaches the board, but its answer is withheld while the test stops the
  daemon.
- `refuseEnqueue`: one session `duty_enqueue` is answered with a board refusal.

Every agent wrapper runs `fake-acc.mjs`, which is `fake-claude.mjs` plus a `[group-empty]` parent.
A `pre-receive` hook and the stand-in write one ordered log of delivery calls and pushes. Each group
had one child. Each probe asserted these points:

- the exact order of `seal`/`result` against the push to `main`;
- one push to `main`;
- `delivery_result.operation_id` equal to the only seal;
- `_main` recorded as `push` at `main`'s head;
- the group `delivered` and the parent `done`.

1. **Lost seal answer.** `seal s-d88a…` 200, answer lost. The session was told “the board did not
   seal the combined work, so nothing was published”. On the retry the daemon found the group
   `sealed`, published under the board's seal, and recorded the result. Order: seal (lost), push to
   `main`, `result s-d88a…` 200. There was one seal and no second seal ID.
2. **Lost result answer.** Order: `seal` 200, push to `main`, `result` 200 with the answer lost. The
   session was told “published, but the board did not record it”. The retry answered the delivered
   group (`ok`, `push`, `no_op: true`) without a second push or result.
3. **Daemon stopped between seal and publish.** The board took `seal s-7416…`. The daemon was then
   stopped with SIGTERM before any answer and restarted. **No push happened before the stop.** The
   resumed parent found the group sealed and passed `holdsSeal`. It pushed once and recorded
   `result s-7416…` 200 (`push`).
4. **Lost abandon answer on an empty group.** The `[group-empty]` parent committed its own work and
   filed one piece, which the stand-in refused. The daemon had already prepared the group
   (`prepare` 200), so the group existed with no child. On `duty_integrate` the daemon sent
   `abandon x-c62b…`, and the board answered 200 but the answer was lost. The session was told
   “giving it up failed, so nothing was integrated … Call duty_integrate again”. The retry found no
   group, integrated as an ordinary duty, and pushed once, with `empty-own.txt` on `main`. The
   parent went Done. No seal or result was ever sent.

The original F1 reproduction, `ACC-SEAL`, passed as described under F1. **Harness total: 244
passed, 0 failed** (`ACC_SEAL=1 ACC_LOST=1`). This includes all of the current `smoke-runner`'s
grouped checks and its new lost-unseal case.

An earlier harness run with the console group (`ACC_STATE`) passed all 247 checks up to probe 4. Probe 4
did not run as intended: the board's agent combination had moved to Codex/Cursor stand-ins, whose
wrappers still pointed at the unmodified `fake-claude.mjs`, so the `[group-empty]` duty was worked
as an ordinary one. After all wrappers pointed at `fake-acc.mjs`, the full run above passed. This
was a harness error, not a product defect.

## `abandon` at board level

`dist/verification/parent-child/abandon-probe.mjs` drove the emulator's function directly, with one
board, two paired machines, and readiness and protocol 1.

**Refusals.** Abandon succeeds only for an open, empty group, by its own machine and holder:

| Request | Answer |
|---|---|
| Another machine | 403 “bound to another machine” |
| Another holder | 409 “must be active and held” |
| A person's token | 403 “require a board-linked machine” |
| No `delivery_protocol` | 409 |
| Wrong generation | 409 |
| On the child's duty ID | 409 |
| Group with one child | 409 “only an open delivery group no child has joined can be abandoned” (counts still `total: 1`) |
| Group whose only child was excluded | 409 |
| Sealed group | 409 |
| Delivered group | 409 |

**A lost answer.**

- After an abandon, the group is `null`, `delivery_retained` is `false`, and the ledger holds only
  the abandonment.
- The same operation ID replays `200 abandoned` and writes nothing.
- A fresh ID answers 409 “prepare a delivery group first”, and so does a later `seal`.
- A child filed afterwards is refused with 409 “a prepared same-board delivery parent is required”.
  Nothing can join a group that no longer exists.
- The parent then completed as an ordinary duty (200).

**Racing a child's filing.** 20 rounds each sent an abandon and a child filing at the same moment:

| Outcome | Rounds |
|---|---|
| Abandon won (child refused with `concurrent_write`, group `null`) | 19 |
| Child won (abandon refused, group open with `total: 1` and the child pointing at it) | 1 |
| Both won | 0 |
| Neither won | 0 |
| Child left pointing at a missing group | 0 |

Abandon cannot strand or delete a real group: any member, pending contribution, seal or delivery
makes it refuse, and the write is guarded against concurrent changes.

## Combined behavior (unchanged scenario, current code)

`npm run smoke:runner` runs the grouped scenario on the emulator. It uses the binary built from this
checkout, bare `main` and `tools` remotes with push-counting hooks, the scripted agent and fake
GitHub. It re-confirmed everything the first run observed:

- The parent files children after preparing its group and parks waiting on them. An old daemon
  without the protocol is offered no child.
- Children integrate only into the parent with acknowledged receipts. They are refused direct
  deploys and early completes, are offered no deploy tools, and reach no remote.
- The parent lands once. Across a daemon restart under that landing it pushes nothing more. Its
  complete waits for the one combined deploy, and only its commit is followed.
- Exactly one wake reaches the parent, and the group makes one push to `main` and none to `tools`.
- A standalone duty afterwards still lands and is checked.
- Conflicting children with a moving base work, and so does `check_after` off.
- A failed child wakes the parent to decide, then is excluded. A partial two-repository landing
  retries only `tools`.
- New: a lost `unseal` answer. The results are below.

The console group in the harness (`ACC_STATE`) behaved as in the first run:

- A failed and a done child led the parent to ask the owner, with nothing pushed.
- After the console exclusion, the group landed once and was held for the combined deploy
  (`check_after: true`).
- Then came one combined wake, Done, and still one push.

**Regression check of `1d8ac7c`.** The runner smoke's new deploy-failure case passed in both
harness runs. A failure filed when a wait ends is `immediate_blocker`, queued, `spawned_by` the
failing duty, and parks nothing, so the lane's other duty stays active and held. Its
`deploy-wait-check` and the daemon's new filing tests also passed in the board profile and the race
run.

## Console against daemon-made groups

`dist/verification/parent-child/console-real.mjs` drove the console (Vite on `:5403`, Playwright
Chromium) against the groups the real daemon made in the harness run, signed in as the board owner.
It **passed all 17 checks**:

- **Live parent, keyboard.** The parent asking about its failed child showed its phase and progress
  (“1 of 2 integrated · 1 failed”), the Needs you badge, the child list and the bound machine
  online. From the keyboard I opened the failed child. Its panel said “Delivered with parent;
  never deploys separately” and linked the parent. The edit form explains its status instead of
  offering a picker. Excluding the child by keyboard moved focus to the confirmation. The function
  refused excluding the integrated sibling (409).
- **Live updates.** Without a reload, the parent's panel and badge followed the real daemon:
  Reviewing combined work / Needs you → Queued → In progress → Combined work delivered /
  Deploying → Queued → In progress.
- **Static views, at 1280 px and 390 px in light and dark.** These covered:
  - the delivered parent and its child, with keyboard navigation and Back;
  - the two-repository parent with the excluded child, the clash parent, and the standalone duty
    without a panel, all with no horizontal overflow;
  - the board cards.

  Screenshots are in `dist/verification/parent-child/shots/`.
- **Refusals.** The function refused reopen, edit, status and exclusion on the delivered groups.

`scripts/delivery-browser.mjs` (seeded through the machine routes) **passed on its first run** at
1280 px and 390 px in light and dark. This confirms the fix for Low 4. It covered cards, the waiting
parent, live progress, keyboard and Back, exclusion with close/Back during a late reply, delivery,
PR result, missing links, paging, loading, error, empty, legacy blocker, paged columns and search.

## Verification commands

All commands ran from `/home/altlimit/projects/dutyboard-acc-parent` on a fresh emulator data
directory, with `ALTENGINE_URL=http://127.0.0.1:9403 DUTYBOARD_PORT=5403
VITE_ALTENGINE_URL=http://127.0.0.1:9403`. Before them I ran `npm ci --no-audit --no-fund`,
`npm run setup`, `npm run demo` and `npm run dev`.

| Command | Result |
|---|---|
| Full board profile: `npm run build`, `node scripts/build-deploy.mjs`, every `scripts/*-check.mjs`, `node --check` on every script, `cli` `go vet`/`go test ./...`/build, `node cli/desktop/build.mjs`, desktop host vet/test, Windows vet | **passed** (`PROFILE OK`), including `delivery-check`, `delivery-ui-check`, `deploy-wait-check`, `budget-check` and `workflow-guard-check` |
| `go test -race -count=1` on `board`, `state`, `readiness`, `worktree`, `prompt` and `daemon` | **all passed** (worktree 62 s, daemon 60 s) |
| `npm run smoke` | **658 passed, 0 failed** on rerun; first run 656/2, the unrelated clock observation above |
| `npm run smoke:runner` | **239 passed, 0 failed**, first run, including the new lost-unseal case and “and says that too” |
| `npm run smoke:team` | **74 passed, 0 failed**, first run |
| `scripts/delivery-browser.mjs` | **passed** in all four width/theme passes, first run |
| `runner-acc.mjs` with `ACC_SEAL=1 ACC_LOST=1 ACC_KEEP=1` | **244 passed, 0 failed** |
| `runner-acc.mjs` with `ACC_STATE` (console group), plus `console-real.mjs` | console **17 passed**; the harness passed all 247 checks before probe 4 (harness error above) |
| `seal-replay.mjs` | `seal` 200, `unseal` 200 `open`, same-ID `seal` 200 `sealed` (F2), group `open` with no seal, `result` under it 409 |
| `abandon-probe.mjs` | as reported above |

Workflow guards are unchanged since the first run. `deploy-site.yml` and `release.yml` publish from
`main` alone, and `workflow-guard-check` passed.

The throwaway harnesses, logs and screenshots are under ignored
`dist/verification/parent-child/`: `runner-acc.mjs` (and `runner-acc-f9873fd.mjs`, the first
run's copy), `acc-section.mjs.part`, `acc-lost.mjs.part`, `fake-acc.mjs`, `console-real.mjs`,
`seal-replay.mjs`, `abandon-probe.mjs`, `delay-probe.mjs` and `shots/`. I stopped the emulator,
Vite, the daemons and the browsers I started.

## Review

- **Child deploy entry points, claims and binding, fence.** These are unchanged since the first run
  and were re-confirmed by the runner smoke and the harness. A child is routed to `contributeChild`
  before `landsNoMore`/`integrateAll`. Its deploy tools are filtered out and guarded, and
  `deployRefusal` reads the board fresh. Deploy waits, holds and follows exclude children. The
  function requires the bound machine, readiness and the protocol on every request.
- **Seal and publication journal, after `a8abb6a`.**
  - `spendSeal` runs before the `unseal` is sent (`delivery.go`, `publishGroup`) and on any
    4xx to a seal. `sealGroup` reuses an ID only if it is neither spent nor published.
  - `holdsSeal` compares phase, operation ID, generation and every sealable repository head against
    a fresh `duty/get` before `publishGroup` reads its record.
  - A replaced record carries `Pushes()`, meaning its intents plus its `push`/`squash` outcomes.
    `Integrate` takes a carried commit as already pushed only if the base has it and `holdsWork`
    agrees, either through history or, for a squash, a `merge-tree` that changes nothing.
  - An intent written before a push that never happened is not in the base, so it is pushed, not
    mistaken for done.
- **`abandon`.** The daemon abandons only from `integrateGroup` when the board reads `open` with
  `total == 0`, using a fresh operation ID each time. A lost answer is harmless, because the next
  integration reads no group and goes the ordinary way. If the board's version check or the
  emptiness test refuses, the duty stays grouped and integrates nothing. The function refuses
  anything but an open, empty, unsealed group with no pending contribution. It clears the group and
  its retention in one guarded write, and resets the ledger so that a later prepare starts a fresh
  group.

## Not verified here

- **Hosted runtime.** Whether hosted altengine keeps object identity for datastore rows was not
  checked; since `b7c0bfb` the board no longer depends on it.
- **Real GitHub.** The push hooks, `gh` and workflow runs were local and scripted
  (`fake-gh.mjs`). PR and branch modes for a grouped parent are covered only by Go tests.
- **Native Windows.** The daemon ran under WSL2 Linux. Windows got only `GOOS=windows` vet.
- **Real agents.** Every session was scripted. Real Claude, Codex or Cursor sessions following
  the grouped prompts were not observed.
- **Production.** Hosted function and production boards were not touched: emulator only, and no
  deploy.
- **Crash boundaries.** A daemon crash at each Git journal/ref boundary is covered by the Go
  worktree tests, not end to end. The one end-to-end crash point tested here is the stop between
  seal and publish. A new daemon against a pre-`abandon` function relies on the 404 message in
  `abandonGroup`, which was not exercised.
