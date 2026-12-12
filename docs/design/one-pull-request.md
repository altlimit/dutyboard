# One pull request for a recurring duty's runs

**Status: built.** Change this file in the same commit when what is built differs.

## The problem

Each run of a recurring duty is a duty of its own, with a branch of its own. On a board that delivers
by pull request, a triage that runs nightly opens a pull request a night. `duty_stack`
([stacked-prs.md](stacked-prs.md)) lets a run build on an earlier one, but still opens another.

A finished duty that a person sent back had a related fault: its local branch was gone, so it started
from the base, and its push replaced what its open pull request held.

## The setting

`one_pr` on a schedule (off by default; console, API, MCP, chat proposals). A duty it files carries
`pr_branch: "duty/<schedule id>"`, set when it is filed: changing the schedule changes later runs, and
an old run sent back still knows where it belongs. The console offers it only when `git.mode` is `pr`,
and the daemon ignores it on any other board, so unmerged work is never pushed to the base.

Only the branch on the **remote** is shared. Each duty's worktree stays on its own local branch,
`duty/<duty id>`, so two runs on one machine never fight over a checkout.

## Where a worktree starts

`carryOn` in `cli/internal/worktree/pr.go`, for every duty on a pull-request board that lands its own
work (never a delivery child):

| The branch on the remote | A new worktree starts from |
| --- | --- |
| absent | the base |
| its pull request is open, or it never had one | the branch, with the base merged in |
| its pull request was merged or closed | the base |
| GitHub's CLI cannot say | the branch, unless the base already has all of its work |

If the base does not merge cleanly, the merge is abandoned and the session is told to resolve it.
`work.md` tells the session which commit its own work starts after. Handoffs count changes from there.

## Landing

Refs in the clone, `refs/dutyboard/pr/<duty>/{start,seen,pushed}`, record where the duty's commits
begin, the remote branch as the duty last took or pushed it, and what it last pushed. They go with the
worktree. `duty_integrate` (`settlePR`) reads the remote branch and its pull requests first:

- **Merged or closed since:** the duty's own commits move onto the base, for a new pull request. What
  was closed with the old one does not come back.
- **Somebody else pushed** (a person, or another run): the duty's commits go after theirs. Conflicts
  are left for the session, and nothing is pushed until they are resolved.
- **Nothing new:** a no-op. The pull request stays as it is.
- **The pull request as a whole now changes nothing:** it is closed, as before.

The push names the exact commit it replaces (`--force-with-lease=<ref>:<commit>`), so a push that
lands in between is refused, never overwritten. The first time a run adds to a shared pull request it
comments with its commits' subjects.

A delivery parent's combined tree is merged with the other side instead of moved, since a rebase can
drop its children's resolutions.

## Not covered

- Without GitHub's CLI a closed pull request looks like an open one.
- A duty that rewrote commits it had already pushed, whose pull request was then merged, brings the
  rewritten ones along in its next pull request.
- A run that shares a pull request cannot `duty_stack`. Another duty can build on the shared one.
