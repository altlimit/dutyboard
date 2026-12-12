package worktree

import (
	"context"
	"errors"
	"fmt"
	"os/exec"
	"sort"
	"strings"
)

// A duty that delivers by pull request starts from its pull request's branch while that is open, and
// adds to it: a duty sent back after it was done, and every run of a recurring duty that keeps one
// pull request (docs/design/one-pull-request.md). What each duty has taken and pushed is remembered as
// refs in its clone, because a push must never drop commits the duty has not seen:
//
//	refs/dutyboard/pr/<duty>/start   where its own commits begin, when it started from a pull request
//	refs/dutyboard/pr/<duty>/seen    the branch on the remote as this duty last took or pushed it
//	refs/dutyboard/pr/<duty>/pushed  what this duty last pushed, once it has

func (s Spec) prRef(kind string) string { return "refs/dutyboard/pr/" + s.DutyID + "/" + kind }

// prBranch is the branch on the remote the duty's pull request is of.
func (s Spec) prBranch() string {
	if s.PRBranch != "" {
		return s.PRBranch
	}
	return s.Branch()
}

// setRef points ref at commit, or removes it when commit is "".
func setRef(ctx context.Context, dir, ref, commit string) error {
	args := []string{"update-ref", ref, commit}
	if commit == "" {
		args = []string{"update-ref", "-d", ref}
	}
	_, err := git(ctx, dir, args...)
	return err
}

// refAt is the commit ref names, or "".
func refAt(ctx context.Context, dir, ref string) string {
	id, err := git(ctx, dir, "rev-parse", "--verify", "--quiet", ref+"^{commit}")
	if err != nil {
		return ""
	}
	return id
}

func isAncestor(ctx context.Context, dir, commit, of string) bool {
	_, err := git(ctx, dir, "merge-base", "--is-ancestor", commit, of)
	return err == nil
}

func sameTree(ctx context.Context, dir, a, b string) bool {
	x, err1 := git(ctx, dir, "rev-parse", a+"^{tree}")
	y, err2 := git(ctx, dir, "rev-parse", b+"^{tree}")
	return err1 == nil && err2 == nil && x == y
}

// remoteTip is the commit branch is at on the remote now, fetched, or "" when the remote has no such
// branch. A branch deleted there (GitHub can on a merge) leaves no tracking ref behind.
func remoteTip(ctx context.Context, dir, remote, branch string) (string, error) {
	out, err := git(ctx, dir, "ls-remote", "--heads", remote, "refs/heads/"+branch)
	if err != nil {
		return "", err
	}
	tracking := "refs/remotes/" + remote + "/" + branch
	if out == "" {
		if refAt(ctx, dir, tracking) != "" {
			return "", setRef(ctx, dir, tracking, "")
		}
		return "", nil
	}
	if _, err := git(ctx, dir, "fetch", "--quiet", "--no-tags", remote, "+refs/heads/"+branch+":"+tracking); err != nil {
		return "", err
	}
	return commitID(ctx, dir, tracking)
}

// branchPRs are the pull requests of the duty's branch on the remote, newest first, and whether GitHub
// said: without gh, or an answer from it, nothing is known of them.
func (m *Manager) branchPRs(ctx context.Context, s Spec) ([]PR, bool) {
	var all []ghPR
	if err := ghJSON(ctx, s.Repo, &all, "pr", "list", "--state", "all", "--head", s.prBranch(), "--limit", "20", "--json", prFields); err != nil {
		if !errors.Is(err, ErrNoGH) {
			m.logf("looking for the pull request of %s: %v", s.prBranch(), err)
		}
		return nil, false
	}
	prs := []PR{}
	for _, g := range all {
		if g.HeadRefName == s.prBranch() && !g.Cross {
			prs = append(prs, g.pr())
		}
	}
	sort.SliceStable(prs, func(i, j int) bool { return prs[i].Number > prs[j].Number })
	return prs, true
}

func openPROf(prs []PR) *PR {
	for i := range prs {
		if prs[i].State == "OPEN" {
			return &prs[i]
		}
	}
	return nil
}

// carryOn answers the tip of the duty's branch on the remote ("" when it has none) and whether a new
// worktree starts there: its pull request is open, or it never had one. A merged or closed pull
// request is over, and the next worktree starts from the base. With no word from GitHub, the branch is
// carried on unless the base already has all of it: work nobody may have merged is never dropped.
func (m *Manager) carryOn(ctx context.Context, s Spec, remote, baseRef string) (tip string, carry bool, err error) {
	tip, err = remoteTip(ctx, s.Repo, remote, s.prBranch())
	if err != nil || tip == "" {
		return "", false, err
	}
	prs, known := m.branchPRs(ctx, s)
	if known {
		return tip, len(prs) == 0 || openPROf(prs) != nil, nil
	}
	return tip, !holds(ctx, s.Repo, baseRef, tip), nil
}

// beginPR records where a new worktree stands against the duty's pull request, and brings one that
// carries on up to date with the base. A base that conflicts is left for the session (Carried).
func (m *Manager) beginPR(ctx context.Context, s Spec, path, baseRef, tip string, carry, restored bool) error {
	seen := tip
	if seen == "" {
		// A commit the branch is not at: if it appears there later, somebody else pushed it.
		seen = refAt(ctx, path, baseRef)
	}
	if err := setRef(ctx, path, s.prRef("seen"), seen); err != nil {
		return err
	}
	if !carry {
		return nil
	}
	// A snapshot's edits are against the commit it was taken on, which a merge would move.
	if !restored && !isAncestor(ctx, path, baseRef, "HEAD") {
		if _, err := git(ctx, path, "merge", "--no-edit", "--no-verify", "-m", "Merge "+baseRef+" into "+s.prBranch(), baseRef); err != nil {
			m.logf("%s does not merge cleanly into %s: %v", baseRef, s.prBranch(), err)
			_, _ = git(ctx, path, "merge", "--abort")
		}
	}
	return setRef(ctx, path, s.prRef("start"), refAt(ctx, path, "HEAD"))
}

// startOf is where the duty's own commits begin when its worktree started from an open pull request,
// or "" when it did not (or its branch has since moved off that point).
func (s Spec) startOf(ctx context.Context, path string) string {
	start := refAt(ctx, path, s.prRef("start"))
	if start == "" || !isAncestor(ctx, path, start, "HEAD") {
		return ""
	}
	return start
}

// Carried is a worktree that started from an open pull request.
type Carried struct {
	Start     string // its own commits are the ones after this
	Base      string // the base as the worktree names it, e.g. origin/main
	Conflicts bool   // the base does not merge cleanly into it
}

// Carried answers the pull request s's worktree carries on, or nil when it started from its base.
func (m *Manager) Carried(ctx context.Context, s Spec) *Carried {
	remote := Remote(ctx, s.Repo)
	if remote == "" || !s.ByPR || !m.Exists(s) {
		return nil
	}
	path := m.PathOf(s)
	start := s.startOf(ctx, path)
	if start == "" {
		return nil
	}
	base := baseRef(ctx, s, remote)
	_, err := git(ctx, path, "merge-tree", "--write-tree", base, "HEAD")
	var exit *exec.ExitError
	return &Carried{Start: start, Base: strings.TrimPrefix(base, "refs/remotes/"), Conflicts: errors.As(err, &exit) && exit.ExitCode() == 1}
}

// prPush is what is known of a duty's pull request when its work is about to go there.
type prPush struct {
	tip   string // the branch on the remote now, which the push replaces; "" for none
	open  *PR
	first bool // this duty has pushed nothing there yet
}

// settlePR brings the worktree into step with the duty's pull request before it lands there. Merged or
// closed since the duty started from it, or last pushed to it: the duty's own later commits move onto
// the base, for a pull request of their own. Commits somebody else pushed: the duty's go after them. A
// result is what stops it landing, or that it has nothing new.
func (m *Manager) settlePR(ctx context.Context, s Spec, path, remote, base string, o IntegrateOptions) (*prPush, *Result, error) {
	tip, err := remoteTip(ctx, path, remote, s.prBranch())
	if err != nil {
		return nil, nil, err
	}
	prs, known := m.branchPRs(ctx, s)
	p := &prPush{tip: tip, open: openPROf(prs), first: refAt(ctx, path, s.prRef("pushed")) == ""}
	over := known && len(prs) > 0 && p.open == nil
	target := remote + "/" + base
	start, seen := s.startOf(ctx, path), refAt(ctx, path, s.prRef("seen"))

	switch {
	case over && seen != "" && isAncestor(ctx, path, seen, "HEAD") && !isAncestor(ctx, path, seen, target):
		var from []string
		if last := prs[0]; last.State == "MERGED" && last.Base == base {
			from = []string{start, seen, last.Head}
		} else if last.State == "CLOSED" && start != "" {
			from = []string{start} // what was turned down with it does not come back
		}
		if from == nil {
			break
		}
		if res, err := m.moveOnto(ctx, s, path, base, target, o, from); res != nil || err != nil {
			return nil, res, err
		}
		if o.Grouped == nil {
			if tip == "" {
				tip = refAt(ctx, path, target)
			}
			if err := errors.Join(setRef(ctx, path, s.prRef("seen"), tip), setRef(ctx, path, s.prRef("start"), "")); err != nil {
				return nil, nil, err
			}
		}
	// A duty from before this was recorded knows nothing of the branch, which is its alone.
	case !over && tip != "" && tip != seen && (seen != "" || s.PRBranch != "") && !isAncestor(ctx, path, tip, "HEAD"):
		from := []string{start, seen, "refs/remotes/" + target}
		if res, err := m.moveOnto(ctx, s, path, s.prBranch(), remote+"/"+s.prBranch(), o, from); res != nil || err != nil {
			return nil, res, err
		}
		if err := setRef(ctx, path, s.prRef("seen"), tip); err != nil {
			return nil, nil, err
		}
		if o.Grouped == nil && (start != "" || s.PRBranch != "") {
			if err := setRef(ctx, path, s.prRef("start"), tip); err != nil {
				return nil, nil, err
			}
		}
	}

	if start = s.startOf(ctx, path); o.Grouped == nil && start != "" && p.first && sameTree(ctx, path, start, "HEAD") {
		res := &Result{OK: true, Mode: ModePR, NoOp: true, Message: "nothing new to integrate: the branch " + s.prBranch() + " stays as it is"}
		if p.open != nil {
			res.PR, res.Message = p.open.URL, "nothing new to integrate: pull request "+p.open.URL+" stays as it is"
		}
		return p, res, nil
	}
	return p, nil, nil
}

// moveOnto puts the duty's own commits after the remote's branch onto. A delivery parent's combined
// tree is merged instead: a rebase can drop its children's resolutions.
func (m *Manager) moveOnto(ctx context.Context, s Spec, path, onto, ontoRef string, o IntegrateOptions, from []string) (*Result, error) {
	if o.Grouped != nil {
		if _, err := git(ctx, path, "merge", "--no-edit", "-m", "Merge "+ontoRef+" into the combined delivery", ontoRef); err != nil {
			if conflicts := unmerged(ctx, path); len(conflicts) > 0 {
				return &Result{Mode: ModePR, Conflicts: conflicts,
					Message: fmt.Sprintf("merging %s into the combined work stopped on conflicts: resolve them, `git add` them, `git commit --no-edit`, then integrate again", ontoRef)}, nil
			}
			return nil, err
		}
		return nil, nil
	}
	moved, err := m.Restack(ctx, s, onto, from...)
	if err != nil {
		return nil, err
	}
	if len(moved.Conflicts) > 0 {
		return &Result{Mode: ModePR, Conflicts: moved.Conflicts, Message: moved.Message + ", then integrate again"}, nil
	}
	return nil, nil
}

// commentRun says on a pull request several duties share what this one added to it.
func (m *Manager) commentRun(ctx context.Context, s Spec, path string, pr *PR, from, head string) {
	if from == "" {
		return
	}
	out, err := git(ctx, path, "log", "--first-parent", "--no-merges", "--max-count=20", "--format=%s", from+".."+head)
	if err != nil || out == "" {
		return
	}
	var b strings.Builder
	fmt.Fprintf(&b, "DutyBoard duty %s added:\n", s.DutyID)
	for _, subject := range strings.Split(s.maskOutput(out), "\n") {
		// A subject that names somebody must not notify them.
		fmt.Fprintf(&b, "\n- %s", strings.ReplaceAll(subject, "@", "@​"))
	}
	if err := ghJSON(ctx, s.Repo, nil, "pr", "comment", fmt.Sprint(pr.Number), "--body", b.String()); err != nil {
		m.logf("saying on pull request #%d what %s added: %v", pr.Number, s.DutyID, err)
	}
}
