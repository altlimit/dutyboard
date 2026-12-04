# Parent–child delivery

Design for `duty_01M8WNGSQ3M0A3796TAAWNZK5Z`. This document specifies work to build;
the function contract is implemented in slice 1. A daemon must opt into protocol 1 before a group can be created.

## Goal and scope

A parent divides one deliverable into children. Each child is built and reviewed in its
own worktree, and contributes to a private Git accumulator. Children never publish to
the delivery branch, open delivery PRs, dispatch deploys, or wait for post-deploy checks.
The parent reviews the combined result and uses the existing delivery flow once.
“Once” means one parent landing per changed repository, with the normal eligible
workflows for that landing; this repository can legitimately publish both a site and
a CLI release. Retrying the same successful landing must not publish again.

First version: a flat group of at most 50 children, on one board and one machine,
covering its configured repositories. Children can run in parallel on that machine.
The parent can add another batch before delivery. Nested delivery groups, reparenting
existing work, cross-board groups, automatic machine migration, and atomic deployment
across repositories are out of scope. Artifact-only boards keep their existing behavior;
the new grouping operation requires a repository. These limits must be explicit in MCP
and the console, rather than silently falling back to standalone delivery.

## Existing behavior to preserve

- `functions/src/duties.js`: `enqueueDuty` stores `parent_id`; an immediate blocker
  sets it to the held duty and parks that duty with `blocked_by`. `unblockParent`
  wakes that one duty, including when its blocker fails. This is a dependency link,
  not a promise about delivery. `spawned_by` is provenance, including note reviews.
- Role-directed splits set `split_from`. `acceptanceOps` files a later “Check the
  whole” duty after the split parent and pieces finish. Today those pieces ship
  independently. Existing rows and legacy callers retain this behavior.
- `cli/internal/daemon/repos.go:integrateAll` calls
  `cli/internal/worktree/integrate.go:Manager.Integrate`, then records push/squash
  results in `RunRecord.Landed`. `ship.go:watchDeploy` follows those actual landings.
  PR and branch-only modes do not become push landings.
- Both `.github/workflows/deploy-site.yml` and `.github/workflows/release.yml`
  publish matching pushes to `main`; their dispatch inspect jobs also require
  `refs/heads/main`. Suppressing the daemon watcher cannot suppress these releases.
- Affinity is currently soft: `claimBlocker` permits another machine after the grace
  period. It is insufficient for a private accumulator.
- The revision guards now live in `functions/src/duty-write.js`, called by
  `duties.js`. Use `putDuty`, `putAgent`, `writeDutyOps` and the existing row guard;
  never depend on emulator-only transaction checks.

## Model and invariants

Use a new immutable `delivery_parent_id`, not a reinterpretation of `parent_id`.
The console calls it **Parent** and labels an old `parent_id` **Blocking dependency**.
The parent has `delivery_group` with protocol `1`, phase (`open`, `sealed`,
`delivered`, `cancelled`), immutable `machine_id`, a monotonic `generation`, a bounded
member-ID list, counts, and at most one pending contribution operation. Repository
identity/base and accumulator receipts belong in a daemon journal; the server stores
only bounded repository names, object IDs, generation and operation IDs needed to
validate receipts. Never accept arbitrary paths, refs or executable commands from these
fields. Reuse the board's repository-name limit and cap serialized receipt data at 16 KiB.

Each child carries its group protocol/machine, `delivery_parent_id`, and
`delivery_contribution`: `pending`, `integrated`, `no_changes`, or `excluded`, with
the accepted generation/operation and per-repository receipt. A parent's
`delivery_result` identifies the sealed generation and final per-repository landing/PR/
branch outcome. Existing `status` still describes work: a child can be Done with
contribution Integrated but the parent is not yet delivered. Root rows have a null
`delivery_parent_id`; children cannot themselves own a group.

Invariants:

1. Every reference is on the same authorized board; both ends are kind `work`.
   No notes, suggestions awaiting approval, schedules, setup/rules work or acceptance
   duties join a group. No self-link, cycle, nesting or attach of an existing duty.
2. Membership and machine binding never change. A terminal/sealed parent accepts no
   new members. At most 50 membership slots, including excluded children, for bounded
   progress and audit. No expiry/deletion may remove group evidence while it is open
   or sealed; deletion after closure uses normal durable removal.
   Initial preparation refuses a parent that has already integrated, opened a delivery
   PR or deployed in this attempt; split before delivery, not after a first publication.
3. Child claims, completion and contributions require this group's machine and an
   explicit request `delivery_protocol: 1`. Readiness alone is not enough: a downgraded
   daemon might leave a stale readiness report. Poll skips ineligible group rows and
   claim rejects them independently. Never relax this binding after an offline grace.
4. Every membership change, child status/contribution change, seal, exclusion, and
   reopen contends on the parent revision, as well as affected child/agent revisions,
   in one guarded transaction. Ordinary thread edits need not rewrite the group.
   Counters are exact transactional summaries, not a query followed by an unlocked write.
5. Parent integration/completion requires every member Done with an accepted receipt,
   or explicitly excluded by the owner before any contribution. Failed/cancelled children
   do not count as successful work. A parent's own zero diff is not a no-op if children
   contributed. Receipts never substitute for testing the combined tree.
6. Delivery children do not set `split_from`; the parent's final QA review is acceptance.
   `acceptanceOps` skips delivery groups and their members. Other legacy splits still
   get their existing acceptance duty. Preserve `spawned_by` for provenance.

Add an indexed child query: equality on `project_id, delivery_parent_id`, ordered by
`created_at` with the existing stable keyset cursor convention. Add server, owner and
member variants to `backend/indexes.json` for any direct browser use. Return 20 children
by default, at most 50; cap cursor and ID inputs. Get/list/poll return clipped summaries
and parent IDs, not entire child lists. The queue stays on its current index. Use one
bounded `getMany` of members for seal validation, never a full-board scan or N+1 reads.

No backfill: missing fields mean legacy standalone behavior. Do not infer delivery
membership from `parent_id`, `spawned_by` or `split_from`, even when they look similar.

## Tools and server contracts

The daemon advertises readiness item `parent_child_delivery_v1` only after the entire
protocol, local accumulator and deploy exclusions are supported. Gate server group
creation on this item and machine identity. Also send the explicit protocol on every
group-sensitive request; an old function returning 404/ignoring new fields is an error,
never permission to run the old standalone integration path.

- Extend `duty_enqueue` with optional `delivery_parent_id`. An ordinary root session
  names the duty it actively holds. The daemon first checks all currently open parent
  repositories are committed/clean, initializes the durable group journal and private
  refs, and calls a machine-only prepare endpoint. Only after the acknowledged server
  group matches protocol/machine/repositories does it forward enqueue. A retried
  `external_ref` must match its original group; mismatches are 409, not a returned
  unrelated duty. Role selection uses the existing split authorization.
- New `duty_wait_children {duty_id, message}` parks the held parent with
  `status: blocked, waiting_on: children`, releases agent/holder/lane atomically and
  ends its session. It does not complete or integrate the parent. Before forwarding,
  the daemon requires its committed HEADs still equal the group's recorded seed:
  finish planning/committing before filing the first child. Changes after filing
  require explicit reconciliation into the accumulator, never a silent reset.
- New read-only `duty_children {duty_id, limit?, cursor?}` returns an authorized parent
  summary, exact counts, children and next cursor. `duty_get` on either end exposes
  relationship/contribution/delivery status and links. Archived/missing parents must
  have an honest unavailable label, never be mistaken for standalone work.
- `duty_integrate` remains the one local tool. A child returns
  `{ok, destination: parent, parent_id, generation, contribution_id, repos, no_op}`
  after private integration and an acknowledged receipt. No `Landed` entry or delivery
  PR. A root with a group seals, imports, verifies and lands the combined tree, returning
  the normal integration result plus destination, generation and included-child IDs.
- `duty_complete` on a child requires the current acknowledged receipt (including an
  explicit tested no-change receipt), reviewed-role permission and unread-note checks.
  Its outcome says “Integrated into parent; not deployed.” The root cannot finish with
  unfinished children or an incomplete publication. Existing handoff rules still apply.
- Owner-only `POST /duty/child-exclude {duty_id, reason}` is available to the console,
  not agents. Only an unintegrated terminal child without a pending contribution may
  be excluded. Preserve its link, reason and history. Integrated work requires a
  corrective child/parent commit and review; exclusion never silently removes code.

Machine-only REST operations (not public agent MCP tools) implement prepare, begin
contribution, acknowledge/abort contribution, seal and record delivery. Put shared
domain handlers in `functions/src/duties.js`; extract pure helpers if needed. Each
operation takes duty/agent, protocol, expected generation, stable operation ID and
bounded receipts. Begin reserves the group's next generation; acknowledgment advances
it and writes the child's receipt. Seal verifies all members, no pending operation,
and the parent's active holder/reviewer. Replies include authoritative protocol and
generation. Repeated identical operations return the same result; mismatched reuse
returns 409. A seal is durable until delivery or an explicit pre-publication abort.

Use the `/duty/delivery/` route namespace: `prepare`, `begin`, `ack`, `abort`, `seal`,
`unseal`, `result`, and `abandon`. `abort` only clears an operation proven to have moved no refs;
`unseal` requires proof that no repository was published. The public wait/read routes
are `/duty/wait-children` and `/duty/children`. Implement MCP and REST through the same
handlers. Document precise body/reply schemas in the contract slice's tests before
the daemon slice consumes them; no unbounded generic metadata envelope.

Security for every new route: `identify`, submit-token exclusion, `readJson`, `str`,
`oneOf`, `intIn`, `resolveProject`/`projectOfDuty`, caller kind, holder and machine checks.
Machine receipts are accepted only from the bound machine on behalf of the held duty;
session-supplied receipt fields are stripped by `callTool`. The server cannot prove a
Git test ran; this is the same machine trust boundary as existing integration.

`functions/src/board-access.js`: add `duty_children` as READ and validate
`delivery_parent_id` among secondary references. WRITE may still file independent work
only. Refuse delivery-group mutation through FULL too in v1: linked calls have no
target machine/workspace authority. Read links within the target only. Submit tokens
and generic agent credentials without the bound machine cannot create/join/claim a
group or submit its receipts. Owner actions remain owner-only; members retain their
normal authorized reads and edits that do not override delivery invariants.

Advertise verbatim in enqueue, integrate, complete, wait, and daemon prompt guidance:
**“Delivery children never deploy. Their verified changes accumulate in their parent's
private work; only the parent delivers the combined result.”** Explain that a legacy
blocking dependency is not a delivery child. In a child session all newly enqueued
work defaults to the same delivery parent (including an immediate blocker); reject an
explicit different group or cross-board filing. This prevents child-discovered work
from escaping the delivery scope. Blockers also retain `parent_id`/`blocked_by` for
their local wake behavior. Nested decomposition is flattened into sibling children;
if more than 50 slots are needed, ask for a new deliverable instead of bypassing the cap.

### Protocol 1 wire contract

All eight `/duty/delivery/` machine routes take `{duty_id, agent_id, delivery_protocol: 1,
generation, operation_id}`. Use a board-scoped machine key and the active holder's agent ID.
`generation` is a non-negative safe integer, initially zero. `operation_id` is 1–64 ASCII
letters, digits, underscores or hyphens. A stable ID belongs to one logical operation within
the group. Object IDs are lowercase full SHA-1 or SHA-256 values. Use `_main` for the primary
repository and profile names for the additional repositories. Receipts are canonicalized by
repository name and limited to 16 KiB of UTF-8 JSON and nine repositories. Paths, refs, and
commands have no wire fields.

| Route | Duty | Additional body fields and effect |
| --- | --- | --- |
| `prepare` | Parent | `unpublished: true`, `repos: [{name, head}]` for all configured repositories. Use `head: null` for a repository the parent has not opened. At least one seed is required. Prepare again with a fresh ID and the current generation to record a changed committed seed before a new batch. A changed seed advances the generation. Preserve existing non-null seeds and the configured name set. |
| `begin` | Child | Reserve the next generation against the supplied current generation. Keep the same operation ID for `ack` or `abort`. Only one contribution can be pending inside the group. |
| `ack` | Child | `no_changes: boolean`, `repos: [{name, base, head}]`. Send changed repositories and any newly seeded repositories. `base` is the old accumulator HEAD or the validated initial seed for a lazy repository. For a tested no-change contribution use `no_changes: true` and an empty array or newly seeded repositories with equal base and head. Use the generation passed to `begin`. Acknowledgment advances the generation. |
| `abort` | Child | `refs_unchanged: true` attests that the reservation moved no refs. Use the generation passed to `begin`. Aborting keeps the current generation. |
| `seal` | Parent | `repos: [{name, head}]` for every non-null accumulator HEAD at the current generation. Keep the seal's operation ID and generation for `unseal` or `result`. |
| `unseal` | Parent | `unpublished: true` attests that no repository was published and there is no unresolved publication intent. |
| `result` | Parent | `repos: [{name, head, mode, number?}]` has one outcome for each sealed repository. Modes are `push`, `squash`, `pr`, `branch`, and `no_changes`. A PR requires its positive `number`. Use the actual outcome commit for delivery and the sealed HEAD for `no_changes`. Only an acknowledged `push` or `squash` can enter the parent's deploy wait. |
| `abandon` | Parent | No extra fields. Gives up an open group that no child ever joined: no members, no pending contribution, no seal. The parent's `delivery_group` is cleared and its retention released, so it integrates, completes and deploys as an ordinary duty. The group's replay history is replaced by this operation alone, so a later group starts afresh (its deterministic prepare ID is not mistaken for the abandoned group's). Replies with phase `abandoned`. A child filed first wins the race on the parent's revision, and the abandon is refused. |

Each success replies with `{ok: true, duty_id, parent_id, delivery_protocol: 1,
generation, operation_id, phase}`. For a parent operation, `parent_id` equals `duty_id`.
`begin` also returns `reserved_generation` while `generation` still names the current
generation. An identical retry returns the original reply, including after settlement, with
two exceptions that keep a replay from claiming what the group no longer holds. A start step
(`begin` or `seal`) whose settlement gave it back (`abort` or `unseal`) is refused with 409 and
`details: {reason: "rolled_back", settled_by}`; it writes nothing. A `seal` replayed after its
`result` answers the group's true phase, `delivered`, which a machine reads as "not sealed".
A different step payload using the same ID returns 409. A valid settlement uses its start's
ID and endpoint. The current holder can recover an operation after a lane change.
The replay history is bounded to 64 preparations, 256 contribution reservations and 64
seals per group. Settlement for each reserved operation uses its existing history slot.

`/duty/claim`, `/duty/poll` and `/machine/poll` require explicit `delivery_protocol: 1`
to claim or offer grouped work. Send it with grouped enqueue, wait, handoff, status
checkpoints, completion, failure and deployment calls. Send it with `/duty/notes`
alongside the current holder's `agent_id` to acknowledge new notes, and with `/duty/usage`
alongside `duty_id` and `ms` to record the bound machine's usage, including after its
session ends. `duty_children` is a read and takes no protocol field. It returns
`{parent_id, parent, counts, children, cursor}`. The parent and counts are null when the group is unavailable. `duty_get` exposes
`delivery_heads`, `delivery_pending`, `delivery_seal` and `delivery_result` on a
parent. A child reports `delivery_parent_available` and its detailed contribution
receipt. The counts are `total`, `terminal`, `integrated`, `no_changes`, `excluded`, and
`failed`. Contribution counts advance on acknowledgment, even if a child is still active.
`failed` counts failed children that have not been excluded. Counts retain the original
membership and outcomes after individual rows expire.

`duty_wait_children` replies with `{ok: true, duty_id, delivery_protocol: 1, generation,
status, ready}`. `ready: true` leaves the held parent active. `ready: false` parks it
as `blocked` with `waiting_on: children`. An immediate child blocker filed by the
parent enters the same wait atomically, while an immediate sibling blocker preserves the
legacy interrupt between siblings. Exclusion replies with `{ok: true, duty_id, parent_id,
state: "excluded"}`.

Opt in before using the legacy role-directed split flow. A duty in such a split keeps
its existing acceptance path. During closure, finish or abort an outstanding contribution
and record or explicitly unseal a pending publication before canceling or failing the
parent. Their attestations require the bound machine still holding the work. If a
person needs to resolve an ambiguous operation, the holder can park it in Needs you
with the reservation or seal intact. Resolution queues it for the bound machine to
reconcile. Once the operation settles, an owner can cancel the parent and all unfinished
children in one transaction.
Completed child rows have no expiry deadline during retention. Terminal parent closure
starts each completed child's configured expiry period. Reopening a child requires its
owner and invalidates its current completion receipt while preserving the latest prior
accepted receipt. Handing an acknowledged child to another role also resets its current
receipt to pending while the accumulator retains its commits. The server keeps one prior
receipt under `previous`, including after a fresh acknowledgment. A fresh reservation and
acknowledgment are required before completion.
Begin and seal use the roster currently in force, including when the claim predates it.
Child row edits contend with seal. They require an open group with no pending
reservation for that child. Reopen a delivered parent as corrective work. File a fresh duty if a
canceled group needs more work.

## Lifecycle and local Git protocol

1. First child filing prepares an `open` group while the parent is active. Children
   are queued but cannot be claimed until `duty_wait_children` parks the root. This
   allows filing a complete batch even on a busy multi-lane board.
2. Child sessions use ordinary isolated duty branches, seeded from the current
   accumulator for each repository. Pin configured repo identities/base branches in
   the journal; refuse changed settings until reconciled. Lazy `duty_repo_open` seeds
   a missing repository accumulator from its base under the group lock and records it
   before use. Parent initial changes in already-open repositories are the seeds.
3. Use private refs such as `refs/dutyboard/groups/<parent>/<repo-key>` in the local
   clone, outside session worktrees. Do not set `Spec.Base` to a private ref and call
   today's `Integrate`: it constructs remote targets and pushes. Add a distinct
   `Manager.Contribute` operation with no network/push/PR capability. Derive safe ref
   names from validated IDs; keep the existing ref/path validation and secret checks.
4. Serialize contributions per group/repository using existing worktree lock patterns,
   backed by a durable journal and atomic compare-and-swap `git update-ref <new> <old>`.
   An in-memory lock alone does not survive restarts. The group journal records old
   accumulator HEAD, child HEAD, operation ID, candidate HEAD, test result, and receipt
   acknowledgment. Write intent before moving refs; preserve Git objects through refs.
5. Merge the accumulator into the child's clean worktree, preserving ancestry rather
   than rebasing away sibling receipt commits. On conflict, leave the conflict in this
   child's worktree with normal resolve/commit guidance; do not advance the accumulator.
   Abort the server reservation when nothing moved so other siblings can continue.
   Retry against the latest accumulator, rerun tests and secret checks on the exact
   candidate HEAD, then CAS the private ref. CAS loss requires refresh and retest.
   Bound automatic contention retries to three; return an actionable retry afterward.
6. Acknowledgment follows durable local ref updates. A lost response retries the same
   operation. A restart reconciles intent, actual refs and server receipt before any
   new contribution or root seal. Once a ref moved, do not automatically expire the
   reservation and assume it failed. Missing objects/ambiguous history park for a
   decision with exact recovery facts, without pushing. Keep normal tool cancellation
   and command timeouts; do not hold server transactions while Git/tests run.
7. Multi-repository child contributions have one operation with per-repo progress.
   A partial success retains the successful private refs and resumes remaining repos;
   it does not mark the child integrated/done. No parent seal until all receipts agree.
   This matches the retry style of `integrateAll` without treating private changes as
   production landings. No external atomicity is promised across repositories.
8. When all children are terminal, wake the parent once. Done children must have their
   contribution receipts. Failures/cancellations wake it to assess the blockers, not to
   deliver. Reuse guarded wake/release patterns, but `waiting_on: children` has no deploy
   deadline or deploy timeout. Last-child completion and new membership race on the
   root revision. If all children were already finished when wait was requested, return
   ready without parking. While a root is active, new child claims are paused.
9. On resume the daemon imports each accumulator into the parent's clean worktree,
   preserving any legitimate parent commits through a merge, before the agent reviews
   it. A dirty/conflicted parent is preserved and given resolution instructions.
   The prompt lists included children, failures and receipts. The root may add a batch
   by recording its new committed accumulator seed before enqueue, only when no child
   is active and no contribution is pending. Existing contributions remain included.
10. QA on the parent tests the whole and calls integrate. Seal snapshots generation,
    receipts and exact repository HEADs. The daemon imports every changed repository
    (including ones only a child opened), then runs normal `integrateAll` against the
    real base. It must do this BEFORE today's ahead/no-op check. Full tests and secret
    scan run on the final rebased/squashed candidate. Only real parent push/squash
    results enter `RunRecord.Landed`; PR mode makes only parent PRs and branch mode
    retains the parent's combined branch. Describe those modes honestly as awaiting
    merge/manual delivery, not as deployed.
11. Persist root publication intent before push; after a lost response reconcile the
    exact proposed commit against the remote before repeating. Reuse a recorded
    successful landing when later calls see no diff. A partial multi-repo landing
    remains sealed: retry only unresolved repos, retaining landings for deploy watch.
    Freeze child edits/reopen/membership after sealing. A failed test/conflict before
    any publication may abort the seal through the bound machine and resume children;
    ambiguous/partial publication must be reconciled first, never blindly unsealed.
12. Preserve group refs/journal and child contributions through child completion,
    handoffs, cleanup, retries, and parent deploy checks. Release retention only after
    root terminal closure and no pending publication. Owner cancellation of a root
    atomically cancels queued children, stops active child sessions and retains evidence;
    it never undoes published work. Bound this to 50 children and budget worst-case
    calls. A pending Git operation must settle before refs are eligible for cleanup.
    Root failure follows the same stop-and-retain rule; reject generic status edits
    that would strand runnable children. Retain unpublished refs after failed/cancelled
    roots for the existing retained-branch recovery policy, rather than deleting them
    as if they had reached the delivery branch.

### Local Git contract for daemon orchestration

`Manager.PrepareDelivery` pins the configured clone, remote and base for every
repository, then records clean parent seeds. An unopened extra is `null` in the
prepare payload. If the parent branch exists without its checkout at the configured path,
restore that checkout and resolve any drafts before preparing. This also applies to a
checkout moved with Git. `EnsureDeliveryChild` opens worktrees from the private accumulator.
When the child is first to open a repository, this uses the pinned local base ref.
The daemon may refresh that remote-tracking ref before opening the repository. A lazy
seed can exist locally before the server knows about it. The first acknowledged receipt
for that repo announces the seed, including equal `base` and `head` for a no-change
contribution. An unannounced seed is omitted from root seal inputs.

The bound machine uses one OS file lock per group journal. It serializes the group's
per-repository ref updates and gives the parent a consistent snapshot. This matches
protocol 1's single outstanding reservation. Different groups have independent locks.
The journal is kept under daemon state, outside worktree and run records. It persists
the initial receipt base, each repository's CAS precondition, child and tested candidate
commits, applied steps and server settlement. The journal saves the tested intent before
the ref moves. Git holds the candidate on the child branch before CAS and the group ref
preserves its ancestry afterward. Group operations do not use snapshots on a remote.

Reserve on the server before calling `Contribute`. On restart, `RecoverDelivery`
returns the pending operation and its repository progress, or an exact receipt ready
for replay. If the local journal did not record the reservation yet, use the server's
pending operation. A ref still at its old head requires retesting before a retry. A
ref at the tested candidate completes the local step. A monotonic competing advance
that excludes the candidate can be merged and retested against the same receipt base.
An ambiguous advance or missing contribution object requires recovery on the bound
machine. Use `AbortDelivery` before sending an abort, then `AcknowledgeDelivery`
only after verifying the server reply for the original operation, including its
generation. A reservation with any ref movement must finish with an acknowledgment.
On a partial retry, keep each applied head and its receipt base. If the child's
branch moved in an applied repository, retest the new candidate against the current
accumulator before processing the unfinished repositories. Replace the applied head
with CAS after verification. Check applied checkouts for drafts before and after
finishing the remaining repositories, including checkouts Git knows have moved.
Once every step has applied, the receipt is fixed for replay. `RecoverDelivery`
reports newer commits in `Drift` and checkout problems in `WorktreeIssues` alongside
that receipt. An acknowledgment records the frozen snapshot. Resolve the reported
checkout problems before treating the child's current work as ready. Keep later
commits and reopen the child with a new reservation to contribute them.
An absent checkout with a retained child branch requires restoring that checkout
before it can contribute. `EnsureDeliveryChild` can reopen a retained branch in an
existing reservation. Recover a missing branch before reopening its worktree.

`DeliveryHeads` and `ImportDelivery` require all operations settled. Compare the
sorted seal inputs with the server's authoritative heads. Import returns the names of
all included worktrees, including repositories opened only by children. Root merge
conflicts and dirty worktrees stay on disk for resolution. Before the first seed CAS,
record its common ancestor with the configured base tip as the history baseline. A
lazy seed uses its own base commit. Later movement of the delivery branch leaves this
baseline fixed. Before returning a receipt for submission or replay, verify its full tip
tree and the history since that baseline, including unpublished parent commits in the
first seed. Settled recovery, seal inputs and import use the same check.
Object loss blocks submission and replay. Restore the objects to recover the same receipt.
Recording a verified server reply settles the saved operation even if tip contents have
since disappeared. Further replay and sealing still require the objects.
Without a recorded baseline, check all reachable history. Both paths have a deadline
per repository and cover a parent that already has the commit checked out.
The caller owns the server prepare/seal/publication transitions and their
retry IDs. `CleanupDeliveryWorktree` is local and refuses to discard unmerged commits
or a branch checked out at a moved worktree path. Record the current path before retrying.
Use its retained-branch option for failed or cancelled work. Worktree cleanup never
removes group refs or journals. Keep the group's recovery evidence through publication
and post-deploy checks. Any eventual purge needs the root's acknowledged terminal
disposition and no pending publication.

Slice 3 must preserve the reviewed tree when integrating the sealed parent against
the live base. The ordinary push path's plain `git rebase` can discard the resolution
recorded in a child merge commit. For grouped push or squash, merge the live base
into the reviewed root before testing the final candidate. Run the combined tests
for PR and branch results too. Assert that a child's manual conflict resolution
survives parent publication after the delivery base moves.

Reopen: before seal an owner can reopen a child, invalidating its completion receipt
for readiness while retaining already-accumulated code. Its new contribution includes
the prior code and new fix, never duplicates or removes it. Waking a completed child
while the root was ready makes the root unready in the same guarded transaction.
After seal/delivery, child reopen is refused with guidance to file a new follow-up;
membership is immutable. Reopening a delivered parent is ordinary corrective work:
retain its frozen group as history, do not reopen/import old children again, and give
new delivery attempts distinct landing IDs. Further decomposition uses a new group
on a new duty, not a mutation of a published generation.

## Deployment exclusions and post-deploy coordination

Apply one authoritative delivery classification in `daemon/mcp.go`, `repos.go`,
`run.go`, `ship.go` and prompts. Carry it in `board.Duty`, `Run` and durable records;
refresh authorized server state before side effects, failing closed on missing state.
Validate machine/holder/generation again when recording results. A moved/cancelled
session is refused before integration or deploy, as `byBoard` does today.

- Children cannot reach ordinary `Manager.Integrate`, push/squash/PR code, watcher,
  dispatch, or deploy retry/fix scheduling. Classify destination explicitly so a
  successful private result cannot accidentally populate `RunRecord.Landed`.
- Hide `altengine_deploy_static` and `altengine_deploy_function` in child tool lists,
  AND reject direct invocation at `ship.go:altengineDeploy` before key lookup, file
  reads, locks or upload. Tool filtering is not authorization. Also gate
  `watchDeploy`, `followDeploy` and dispatch paths for recovered records.
  A grouped root also needs its acknowledged combined integration result before a
  direct deploy tool is allowed; merely having no parent is not sufficient. Enforce
  this in the handler, not only its prompt. Refuse an unsealed or partially integrated
  group and retain the existing target allowlist and reviewed-role checks.
- Omit command/with-secrets deploy instructions and post-deploy prompts from children;
  their operating instructions forbid manual deploy/push. The guarantee is for
  DutyBoard-managed delivery, not a new sandbox against arbitrary shell commands
  from a person or an agent independently holding production credentials. Do not
  weaken existing sandbox or secret controls, or invent a blanket credential grant.
- `deployWaitDuty` and `deployReportDuty` reject delivery children. A root is eligible only
  after its combined generation landed. The daemon never intercepts a child's complete
  into a deploy wait, even if its record has stale `Landed` data. A private contribution
  is not “nothing deployed” to be followed for a grace period: do not watch it at all.
- Coordinate with `docs/design/post-deploy.md` and daemon duty
  `duty_01M8VP1G844GJVQ3DQ1PJ4ZK30` (`post-deploy-3-daemon`). At design time its thread
  says blocked on prerequisites; `origin/main` now contains the function wait endpoints
  and deploy-watch helpers, but not the daemon complete interception. The group daemon
  slice depends on that duty landing and must re-read its final implementation. Add the
  child exclusion after ordinary role/holder guards and before complete interception.
  Root-only `RunRecord.Deploy` follows all parent landings, and wakes the same QA
  conversation with the combined children and deploy report. No per-child post-deploy
  acceptance/fix duty; parent failures follow the existing post-deploy policy.
- Preserve the main-only trigger and dispatch guard in BOTH release workflows.
  Add a regression check that private refs/child branches cannot match release
  triggers and that dispatch jobs remain main-only. A local accumulator emits no
  remote push event, so an unrelated standalone `main` push cannot include its work.
  Do not use commit-message skip markers, path exclusions for children, or suppress
  CI only temporarily. Test both workflows, not just the profile's watched workflow.

## Console and documentation

In `app/src/views/Duty.vue` (shared by `DutyDrawer.vue`), show the parent link and
“Delivered with parent; never deploys separately” on children. Show parent progress as
“2 of 3 integrated”, separately from work statuses, with a paginated child list, role,
status, contribution state, failures and links. Make Done child versus deployed parent
unambiguous. A root waiting on children says “Waiting for children”; a sealed group
says “Delivering combined work”; offline bound machines say which machine is required.
Read-only visibility is required in v1; creating groups starts from the agent/MCP flow.
Owners can exclude eligible children and get reasons for forbidden reopen/delete.

Reuse `app/src/lib/altengine.js`, `lib/duties.js`, `useDutyPanel.js`, existing links,
buttons, tokens and Markdown rendering. Board cards show cached parent/count summaries
without per-card reads. Cover columns, search results and paged columns. Use small
authorized live events to refresh the open relationship list, not an event containing
every child. New writes use `announceDutyWrite`/`useDutyWrites`; a late exclusion reply
after Back/close must refresh the saved row without losing unrelated drafts or focus.
Update `functions/src/mcp.js`, daemon tool overrides, prompt templates, `agent/OPERATING.md`
and relevant public documentation together; the legacy team “finish the plan” text
must explicitly distinguish grouped delivery's “wait, then review the combined work”.

As built in slice 4: `app/src/lib/delivery.js` holds the pure wording and rules, and
`components/DutyDelivery.vue` draws the panel inside `Duty.vue`. A child reads its parent
row with the board's own read rules and applies the `delivery_parent_available` test
(same board, still a group). A parent pages its children through `/duty/children`, 20 at
a time, and a refresh re-reads as deep as the list goes (at most 50, one request).
“N of M integrated” counts `integrated + no_changes` against `total − excluded`; no-change,
excluded, failed and unfinished children are listed beside it. A full list shorter than
`total` reports the missing children honestly. Phase labels are Group open, Waiting for
children, Reviewing combined work, Delivering combined work, Combined work delivered,
Closed without delivery and Earlier delivery (a reopened parent). Only push and squash
results read as delivered to a branch; PR and branch results say they await merge or
manual delivery. The bound machine is named while the group can run, with an offline
or unlinked warning from `/board/runners`.
The page re-reads relationships only on a live event naming the duty, its parent or a
listed child. Every count change already publishes the parent's id, so no new event type
was needed. Exclusion goes through `/duty/child-exclude` and the usual `announceDutyWrite`
path. Forbidden reopen, delete, cancel, edit and status changes are replaced by the reason
the function would give. The function still refuses them. Cards draw from the row alone.
Finished search documents carry a `delivery` atom (`child`, `parent` or empty), so a hit
labels a done child without reading it. Documents indexed before this have no atom and
show no label until a reindex.
`scripts/delivery-ui-check.mjs` checks the wording against the function's count helper.
`scripts/delivery-browser.mjs` drives seeded groups on the emulator through the machine
routes. Real worktrees, private refs and landings arrive with slice 3, and only then can
the full end-to-end UI run be exercised.

## Verification and risks

Every implementation slice runs the full `board_profile` command. Runtime suites use
only the local emulator, with no production deployment. Tests should use the actual
domain handlers and real temporary Git repositories, not duplicate their algorithms.

| Area | Required evidence |
| --- | --- |
| Domain | Enqueue/read/wait/contribute/seal/complete/exclude/reopen/cancel/delete; 50/51 children; wrong board, member/owner, machine, holder, role, submit token, linked READ/WRITE/FULL; unknown protocol; external-ref mismatch; same operation retry; old legacy links unchanged. Add every new route to the smoke outsider matrix. |
| Concurrency | Barrier races for last-child completion vs enqueue/reopen, seal vs receipt/cancel, exclusion vs begin, parent deletion vs child completion, and duplicate acknowledgment. One guarded winner, consistent counters/holders/lanes, no missing accepted contributions. |
| Git | Two parallel children from the same seed, conflict and retest, CAS contention, dirty parent, only-child changes, child-opened extra repo, no-change child, parent push/squash/PR/branch modes, base movement, lost push reply, partial multi-repo success, and restart at every journal/ref/ack boundary. Assert remote base unchanged after each child. |
| Deployment | Direct hidden-tool calls cause zero key/upload/dispatch calls; stale recovered child landings cause zero watchers or wait requests; both CI workflows remain main-only; root recorded landing retries cause no extra push/dispatch; command prompts exclude children. |
| Compatibility | Old daemon cannot poll/claim/mutate a group even with stale readiness; new daemon plus old function refuses group creation; missing fields preserve ordinary standalone/blocker/split flows; offline machine never falls back to a new empty worktree elsewhere. |
| Bounds | Indexed pages and getMany validation; cap child count and receipt bytes before writes. Any cron/cleanup change uses the shared 500-call budget and a backlog larger than one run; prove durable progress under the cap, including a group retained throughout expiry. |
| UI | Desktop and 390 px, light/dark, keyboard parent/child navigation, focus return, loading/error/empty/pagination, live progress, all Board row modes, close/Back during exclusion and reopen the same duty. |

End-to-end addition to `scripts/smoke-runner.mjs` / `smoke-team.mjs`: use a bare remote,
emulator, scripted agents and the deploy-watch fake GitHub adapter. Create a parent with
no source changes and two children A/B. Run and QA both, each adding a different
observable change. Assert Done children with receipts, remote `main` still unchanged,
no child PR/push/dispatch/watcher/deploy-wait/upload. Resume parent QA, observe both
changes, land once, then observe one parent deployment cycle and one combined
post-deploy wake when enabled. Retry integrate/complete across a daemon restart and
assert no duplicate publication. Follow with a standalone duty that still lands and
deploys normally. Repeat the group scenario with conflicting children, a failed child,
and `check_after` off; no child delivery in any variant. CI simulation must exercise
both repository workflow configurations. Real GitHub publication and native Windows
behavior are not proven by these emulator tests; report that limitation explicitly.

## Rollout and rollback

Ship backend first with group creation unavailable to machines lacking readiness and
per-request protocol. Ship local Git primitives next, with no readiness advertisement.
Then ship the fully guarded daemon, enabling the feature only after it confirms the
server protocol. Console follows. No backfill, owner setting, new dependency, manual
release or deploy is needed. Existing users continue standalone delivery.

Backend and console changes publish the site track; daemon/worktree changes publish
the CLI track. Machine operators need the updated CLI; hosted instances need the
updated function bundle. No product-version comparison is the capability gate.

Rollback disables NEW group creation first. Keep the server claim/mutation/deploy
guards while existing groups finish or are parked and recovered. Reverting to a
function that ignores group fields is unsafe; do not call that a supported rollback.
A daemon downgrade leaves groups blocked by protocol checks. Retain journals and refs
for recovery on their bound machine. A bad published result is reverted through a
new normal corrective duty, with the usual release flow; never rewrite published
history or force-push private children to recover it.

Rejected alternatives: legacy `parent_id` changes would silently alter existing blocker
delivery; children landing on `main` with CI skips leak into the next unrelated release;
remote accumulator branches require assumptions about every board's push-triggered
CI; sharing the parent's live worktree races edits; distributed accumulator coordination
and automatic machine migration add more failure modes than this first version needs.

## Implementation slices

Each slice is independently testable and can land without exposing an unsafe partial
feature. File in this order, with stable external refs; dependencies must be checked
on `origin/main`, not inferred from queue order. Builders hand their work to QA.

1. **Function contracts and lifecycle** — Senior Engineer, `parent-delivery-1-domain`.
   Duty `duty_01M8Y4ENAWV9FVBMBJ0WGA6B7J`.
   Model, guarded transitions, capability checks, read API, MCP schema/text, indexes,
   board-access checks, deploy-wait exclusions, retention. Pure handler checks and
   emulator `smoke`. No machine advertises capability yet. Roughly 1–2 days.
2. **Private Git accumulation and recovery** — Senior Engineer,
   `parent-delivery-2-git`, duty `duty_01M8Y4FJ2XBN5X5D8ZRV10QYGW`.
   Worktree/state primitives, per-repo journal, merge/test/CAS,
   recovery and cleanup retention. No production call path/readiness yet. Temporary
   Git tests including crash and parallel conflicts. Roughly 1–2 days.
3. **Daemon orchestration and parent-only delivery** — Senior Engineer,
   `parent-delivery-3-daemon`, duty `duty_01M8Y4GKVAWJF5T2WYRQF279H6`.
   Depends on 1, 2 and post-deploy daemon duty above.
   Group prepare/enqueue/wait, claims, receipts, parent import/seal/landing, retries,
   all deploy exclusions, MCP/prompt advertising, capability activation, workflow
   guard regression checks. `smoke:runner` and `smoke:team`. Roughly 2 days.
   As built, the daemon also settles these details:
   - The daemon sends `delivery_protocol: 1` on every request it makes for a duty (claim, both
     polls, checkpoint, usage, notes, deploy wait/report) and on every tool call it passes on for
     a session it runs. It drops the field from what a session sends; an interactive session in a
     linked folder never sends it, so it can never create or join a group.
   - A group needs a profile that names its main repository (`repo_url`), and a clone on the
     bound machine of every configured repository. Prepare is refused otherwise; nothing is filed.
   - The prepare operation ID is derived from the generation and seed heads, so a lost reply is
     replayed. `duty_wait_children` records committed parent changes since filing as new seeds
     with the same prepare call; a dirty parent or one that diverged from its accumulator is refused.
   - A child that finds a sibling's contribution pending waits for it, for up to three minutes, and
     then asks the session to integrate again. A begin whose reply was lost is adopted from the
     parent's `delivery_pending`. A conflict or failed test before any ref moved aborts the
     reservation, so siblings continue; the conflict stays in the child's worktree.
   - The seal operation ID is written to the parent's run record before it is sent, and reused
     until it is known to have been taken, unless it is spent. A seal is spent (never asked for
     again under its ID) once an unseal of it was sent (written before sending, as its answer may
     be lost after the board applied it), once the board refused it, or once the board was found
     not to hold it. Before anything is published, the parent reads the duty again and goes on
     only if the board holds exactly this seal: phase `sealed`, the same operation ID, generation
     and heads. Otherwise nothing is published and the next integration seals afresh. Seal inputs
     are the accumulator heads. The parent's own
     reviewed commits since its import are published on top of them; each sealed head must be in
     the published history. A repository the parent opened after filing is refused at seal.
   - Publication intents and per-repository outcomes are kept in `RunRecord.Delivery` until the
     duty's record ends. A failure before any intent was recorded unseals the group at once; after
     one, the group stays sealed and a retry integrates only the repositories without an outcome.
     A record replaced for a new seal carries forward what the earlier one pushed or meant to push
     (its intents and its `push`/`squash` outcomes). A carried commit the base already has, and
     which holds everything the worktree now holds (in its history, or, for a squash, merging the
     worktree into it changes nothing), is recorded as that push, never as `no_changes`; work it
     does not hold is pushed.
   - A parent that prepared a group but never filed a child (every filing refused, say) is not
     stuck: its `duty_integrate` abandons the empty group and integrates as an ordinary duty. If a
     child joined in the meantime, the abandon is refused and nothing is integrated.
   - A claim's brief carries only the group summary, so a parent resumed after its children reads
     the duty for the announced heads before importing. Resumed while sealed or delivered (a restart
     under its landing), it is told so and nothing is imported again.
   - A pull request without a number (no GitHub CLI, so only a compare link) is recorded as `branch`.
   - Once delivered, `duty_integrate` answers the delivered commit with `no_op: true`, so nothing
     is deployed twice; the record's landings are restored from the board's result if missing.
   - Children keep the board's general secrets section, which a test command may need, and are told
     never to use a secret to deploy, push or publish. Deploy commands, deploy targets, CI watch
     lines and post-deploy instructions are omitted for them.
   - `scripts/workflow-guard-check.mjs` checks both release workflows and the publisher's ref check.
   - **Landing fence** (docs/design/post-deploy-wait.md). A grouped parent is a duty like any other
     here: its completes and holds carry the run's fence, and its `duty_integrate` raises the fence
     past every complete it sent (after a restart or resume, or a complete whose answer was lost)
     before it reads the group, seals or publishes. A refused or unknown fence answer seals and
     publishes nothing. A delivery child's `duty_integrate` is a private Contribute: nothing anyone
     deploys or waits for lands, so it raises no fence and is never held. Its completes still carry
     the fence like every complete, and a child the board has finished contributes nothing more.
   - **Bridge**. The protocol is stamped on the tool call the bridge decoded and checked (readRPC),
     which is the message it forwards. Every spelling of `delivery_protocol` a session wrote is
     dropped first, so only the daemon's exact field reaches the board.
4. **Console relationship and progress** — Engineer, `parent-delivery-4-console`.
   Duty `duty_01M8Y4HDND9MZWSVZSTXV721PK`.
   Depends on 1 and uses 3 for complete browser exercise. Parent/child detail and row
   states, paging/live refresh, owner exclusion and transition guidance; browser
   checks and `smoke`. Roughly 1 day.
5. **Combined acceptance** — QA, the automatic legacy `acceptanceOps` duty for this
   design duty's four implementation pieces. Do not file a duplicate acceptance duty.
   Depends on all four.
   Exercise the complete two-child/one-parent delivery and standalone scenarios,
   failure/compatibility paths, both workflow contracts and post-deploy interaction.
   Record exact tested commits, commands, observations and unverified real-platform
   behavior in `docs/verification/parent-child-delivery.md`. Fix findings through the
   appropriate builder and require a passing final combined run. Roughly 1 day.
