# Stacked pull requests: a duty that builds on another duty's open pull request

**Status: built.** Change this file in the same commit when what is built differs.

## The problem

On a board that delivers by pull request, every duty's worktree starts from a fresh fetch of the
board's base (`origin/<default branch>`), and its pull request merges into that base. When a
scheduled triage run fixes something and opens PR #1, and the next run's fix needs that fix, the next
run cannot see it until a person merges #1.

## What a session can do

`duty_stack` is a daemon tool. It is offered only to a session building a work duty that has a
repository, outside any delivery group, on a board whose `git.mode` is `pr`, and never to a run that
shares its schedule's one pull request ([one-pull-request.md](one-pull-request.md)). Intake roles and note
reviews never get it. The session decides; nothing stacks by itself.

- **`duty_stack {}`** lists the open pull requests of other duties (`duty/duty_*` branches, or a schedule's `duty/sch_*`, not from
  forks, not this duty's own, not one already built on this duty), most recently updated first, at
  most 20. It also says the board's base and what the duty builds on now.
- **`duty_stack {pr: N}`** builds on #N. The daemon checks the pull request with `gh pr view` and
  refuses it if it is not open, comes from a fork, is not a duty's, is this duty's own, or merges into
  this duty's branch. The worktree must be clean and not mid-rebase. The board then records the
  stack, and the worktree moves onto `origin/duty/<other>`. With no commits of its own it is reset
  there; otherwise its own commits are rebased onto it, and conflicts are left for the session to
  resolve.
- **`duty_stack {pr: 0}`** goes back onto the board's base and carries only the duty's own commits.

Each change leaves a note on the duty's thread, so the console shows it.

## What follows from a stack

The board stores `stack: { pr, branch, base, head, at }` on the duty row (`POST /duty/stack`, machine
only, holder only, refused for a delivery group's duty). `briefOf` passes it on, so every claim, poll
and read carries it.

The daemon sets `Spec.Base` to `stack.branch` for the duty's main repository (`stacked` in
`cli/internal/daemon/stack.go`). Everything keyed on the base follows from that: a worktree made fresh
on another machine or for a reviewer, catch-up, the secret scan's range, "nothing to integrate", and
`gh pr create --base`. Other repositories on a multi-repo board are not stacked.

`Restack` (`cli/internal/worktree/stack.go`) works out where the duty's own commits start. It takes
the merge-base of `HEAD` with each candidate (the board's base, the stack's branch and head, a merged
pull request's final head) and uses the one with the fewest commits after it. That makes the move
correct in either direction and safe to repeat after a lost answer.

## When the pull request it builds on ends

The daemon asks `gh` about the stacked pull request at two points: when a session starts (before its
worktree is made or reused) and at `duty_integrate`.

- **Open:** nothing changes.
- **Merged into the board's base:** the duty's own commits are rebased onto the base, the stack is
  dropped on the board, and a note says so. This holds for squash merges too, because only commits
  after the old head move. At session start a move that would conflict is abandoned and left for
  `duty_integrate`, which shows the conflicts to a session.
- **Merged into another branch** (a chain whose middle merged first), or **closed unmerged:**
  `duty_integrate` refuses and tells the session to `duty_stack` again (another pull request, or 0).
- **No answer from `gh`:** nothing changes.

## Not covered

- A duty that is already done, whose pull request merges into a stacked branch that later merges.
  GitHub retargets the pull request to the base when the stacked branch is deleted. After a merge
  commit or a rebase merge it is clean. After a squash merge it shows the earlier duty's commits again
  until someone rebases it. Reopening the duty does that: its next `duty_integrate` settles the stack.
- Stacking needs GitHub's CLI signed in on the machine. Without it, `duty_stack` says so.
