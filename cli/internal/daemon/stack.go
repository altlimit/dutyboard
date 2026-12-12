package daemon

import (
	"context"
	"fmt"
	"math"

	"github.com/altlimit/dutyboard/cli/internal/board"
	"github.com/altlimit/dutyboard/cli/internal/worktree"
)

// A duty on a board that delivers by pull request may build on another duty's open pull request, when
// its work needs that work before anyone has merged it: its worktree starts from that pull request's
// branch, and its own pull request merges into it. Once that one merges, the duty moves back onto the
// board's base (docs/design/stacked-prs.md).

var stackToolDef = map[string]any{
	"name":  "duty_stack",
	"title": "Build on another duty's open pull request",
	"description": "When this duty needs another duty's work that is still in an open pull request, build on it: commit (or have nothing uncommitted) first. " +
		"With no pr, lists the open duty pull requests. With pr, moves this duty's branch onto that pull request's branch; its pull request then merges into that branch, and once that one merges it moves back onto the board's base by itself. pr 0 moves it back now.",
	"inputSchema": map[string]any{
		"type":       "object",
		"properties": map[string]any{"pr": map[string]any{"type": "integer", "minimum": 0, "description": "The pull request number to build on; 0 for the board's base."}},
	},
}

// offersStack is a session that may build on another pull request: one that builds a work duty with a
// repository, on a board that delivers by pull request, outside any delivery group. A run that adds to
// its schedule's one pull request has that to build on already.
func (d *Daemon) offersStack(ctx context.Context, run *Run) bool {
	if run == nil || run.Files || run.Spec.PRBranch != "" || run.Child || run.grouped.Load() || (run.Kind != "" && run.Kind != "work") {
		return false
	}
	return modeFor(ctx, d.view(run.Board), run.Spec) == worktree.ModePR
}

// stacked is s built on the open pull request the duty's work builds on, if it does. Only the board's
// main repository is stacked.
func stacked(s worktree.Spec, duty *board.Duty) worktree.Spec {
	if duty != nil && duty.Stack != nil && duty.Stack.Branch != "" && s.Name == "" {
		s.Base = duty.Stack.Branch
	}
	return s
}

// profileBase is the base a spec of the board's main repository has when it builds on nothing.
func profileBase(v board.BoardView) string {
	if v.Profile != nil {
		return v.Profile.DefaultBranch
	}
	return ""
}

// boardBase is the branch the board's work lands on, by name.
func boardBase(ctx context.Context, v board.BoardView, s worktree.Spec) string {
	if b := profileBase(v); b != "" {
		return b
	}
	return worktree.DefaultBranch(ctx, s.Repo, worktree.Remote(ctx, s.Repo))
}

// stackFrom is everything the duty's branch may have left: the board's base, and the pull request it
// builds on, by branch and by commit. Restack moves the commits after the nearest.
func stackFrom(ctx context.Context, s worktree.Spec, base string, st *board.Stack, more ...string) []string {
	remote := worktree.Remote(ctx, s.Repo)
	from := []string{"refs/remotes/" + remote + "/" + base}
	if st != nil {
		from = append(from, "refs/remotes/"+remote+"/"+st.Branch, st.Head)
	}
	return append(from, more...)
}

// stackTool is duty_stack: it answers what to tell the session, and whether that is a refusal.
func (d *Daemon) stackTool(ctx context.Context, run *Run, agent string, args map[string]any) (any, bool) {
	if !d.offersStack(ctx, run) {
		return "this duty cannot build on another pull request: only a work duty with a repository, outside a delivery group, on a board that delivers by pull request can", true
	}
	v := d.view(run.Board)
	// One at a time with duty_integrate and duty_complete, which read the base this changes.
	run.holdMu.Lock()
	defer run.holdMu.Unlock()
	run.repoMu.Lock()
	defer run.repoMu.Unlock()
	base := boardBase(ctx, v, run.Spec)
	raw, asked := args["pr"]
	if !asked || raw == nil {
		prs, err := d.wt.DutyPRs(ctx, run.Spec)
		if err != nil {
			return err.Error(), true
		}
		return map[string]any{"base": base, "builds_on": run.stack, "pull_requests": prs}, false
	}
	n, ok := raw.(float64)
	if !ok || n < 0 || n != math.Trunc(n) || n > math.MaxInt32 {
		return "pr must be a pull request number, or 0 for the board's base", true
	}
	if why := d.wt.ReadyToRestack(ctx, run.Spec); why != "" {
		return why + ", then call duty_stack again", true
	}
	from := stackFrom(ctx, run.Spec, base, run.stack)
	if n == 0 {
		if run.stack == nil {
			return map[string]any{"base": base, "builds_on": nil, "message": "this duty already builds on " + base}, false
		}
		old := run.stack
		if err := d.api.SetStack(ctx, run.Board, run.DutyID, agent, nil); err != nil {
			return "the board did not record it, so nothing moved: " + run.mask(err.Error()), true
		}
		run.stack, run.Spec.Base = nil, profileBase(v)
		res, err := d.wt.Restack(ctx, run.Spec, base, from...)
		d.noteStack(ctx, run, fmt.Sprintf("No longer builds on pull request #%d (%s): its work now starts from %s.", old.PR, old.Branch, base))
		return stackAnswer(res, err, base, nil)
	}
	pr, err := d.wt.PullRequest(ctx, run.Spec, int(n))
	if err != nil {
		return run.mask(err.Error()), true
	}
	if why := pr.Stackable(run.Spec.Branch()); why != "" {
		return why + ": nothing moved", true
	}
	st := &board.Stack{PR: pr.Number, Branch: pr.Branch, Base: pr.Base, Head: pr.Head}
	if err := d.api.SetStack(ctx, run.Board, run.DutyID, agent, st); err != nil {
		return "the board did not record it, so nothing moved: " + run.mask(err.Error()), true
	}
	run.stack, run.Spec.Base = st, pr.Branch
	res, err := d.wt.Restack(ctx, run.Spec, pr.Branch, from...)
	d.noteStack(ctx, run, fmt.Sprintf("Builds on pull request #%d (%s, %s), which is not merged yet: its own pull request merges into that branch until it is.", pr.Number, pr.Branch, pr.URL))
	return stackAnswer(res, err, pr.Branch, st)
}

func stackAnswer(res *worktree.Restacked, err error, base string, st *board.Stack) (any, bool) {
	answer := map[string]any{"base": base, "builds_on": st}
	if err != nil {
		answer["message"] = "recorded, but the worktree did not move: " + err.Error() + ". Fix that, then call duty_stack again with the same pr."
		return answer, true
	}
	answer["message"], answer["head"] = res.Message, res.Head
	if len(res.Conflicts) > 0 {
		answer["conflicts"] = res.Conflicts
		answer["message"] = res.Message + ", then carry on: the duty already builds on " + base
	}
	return answer, false
}

func (d *Daemon) noteStack(ctx context.Context, run *Run, msg string) {
	if err := d.api.Checkpoint(ctx, run.Board, run.DutyID, run.Agent, "note", run.mask(msg), "", false); err != nil {
		d.log.Printf("%s: recording that %s %s: %v", run.Board, run.DutyID, msg, err)
	}
}

// settleStack follows the pull request a stacked duty builds on. Once it merged into the board's base,
// the duty's own commits move onto that base and the stack is dropped. It answers what stops the duty
// landing, for the session, or "": the pull request was closed unmerged, or merged into another
// duty's branch, or moving the commits stopped on conflicts. With no answer from GitHub nothing
// changes. abort gives up a move that conflicts and leaves the duty where it was. The caller holds
// repoMu.
func (d *Daemon) settleStack(ctx context.Context, run *Run, v board.BoardView, abort bool) string {
	st := run.stack
	if st == nil || !d.offersStack(ctx, run) {
		return ""
	}
	pr, err := d.wt.PullRequest(ctx, run.Spec, st.PR)
	if err != nil {
		d.log.Printf("%s: reading pull request #%d, which %s builds on: %v", run.Board, st.PR, run.DutyID, err)
		return ""
	}
	base := boardBase(ctx, v, run.Spec)
	switch {
	case pr.State == "OPEN":
		return ""
	case pr.State == "CLOSED":
		return fmt.Sprintf("pull request #%d, which this duty builds on, was closed without merging: call duty_stack with pr 0 to build on %s instead (its work then leaves this duty's pull request), or with another open pull request", st.PR, base)
	case pr.Base != base:
		return fmt.Sprintf("pull request #%d, which this duty builds on, merged into %s, not %s: call duty_stack with the pull request to build on now, or pr 0", st.PR, pr.Base, base)
	}
	spec := run.Spec
	spec.Base = profileBase(v)
	res, err := d.wt.Restack(ctx, spec, base, stackFrom(ctx, run.Spec, base, st, pr.Head)...)
	if err != nil {
		return fmt.Sprintf("pull request #%d, which this duty builds on, merged; moving this duty's commits onto %s failed: %s", st.PR, base, run.mask(err.Error()))
	}
	if len(res.Conflicts) > 0 {
		if abort {
			d.wt.AbortRebase(ctx, spec)
			return "conflicts"
		}
		return fmt.Sprintf("pull request #%d, which this duty builds on, merged; %s, then call duty_integrate again", st.PR, res.Message)
	}
	if err := d.api.SetStack(ctx, run.Board, run.DutyID, run.Agent, nil); err != nil {
		return fmt.Sprintf("pull request #%d, which this duty builds on, merged and this duty's commits are on %s now, but the board did not record it: call duty_integrate again", st.PR, base)
	}
	run.stack, run.Spec.Base = nil, spec.Base
	d.noteStack(ctx, run, fmt.Sprintf("Pull request #%d, which this duty built on, merged: its work now builds on %s.", st.PR, base))
	return ""
}

// settleStackAtStart settles the stack before a session's worktree is made or reused, and answers the
// spec to make it from. A move that would conflict is left for duty_integrate, in front of a session.
func (d *Daemon) settleStackAtStart(ctx context.Context, run *Run, v board.BoardView, spec worktree.Spec) worktree.Spec {
	run.repoMu.Lock()
	defer run.repoMu.Unlock()
	if words := d.settleStack(ctx, run, v, true); words != "" {
		d.log.Printf("%s: %s still builds on pull request #%d: %s", run.Board, run.DutyID, run.stack.PR, words)
	}
	spec.Base = run.Spec.Base
	return spec
}
