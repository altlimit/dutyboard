package worktree

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"time"

	"github.com/altlimit/dutyboard/cli/internal/redact"
)

// Mode is how finished work reaches the project.
type Mode string

const (
	// ModePush rebases onto the base branch, tests, and pushes to it.
	ModePush Mode = "push"
	// ModeSquash is ModePush with the duty's commits made into one, named for the duty, first.
	ModeSquash Mode = "squash"
	// ModePR pushes the duty branch and opens a pull request.
	ModePR Mode = "pr"
	// ModeBranch leaves the work on its duty branch — a repository with no remote to push to.
	ModeBranch Mode = "branch"
)

// Result is what an integration did, or why it could not.
type Result struct {
	OK      bool   `json:"ok"`
	Mode    Mode   `json:"mode"`
	Commit  string `json:"commit,omitempty"`
	Branch  string `json:"branch,omitempty"`
	PR      string `json:"pr,omitempty"`
	NoOp    bool   `json:"no_op,omitempty"`
	Message string `json:"message"`
	// Conflicts are files a rebase could not merge; resolve them, `git add`, `git rebase --continue`,
	// and integrate again.
	Conflicts []string `json:"conflicts,omitempty"`
	// TestOutput is the tail of a failing test run.
	TestOutput string `json:"test_output,omitempty"`
	// ClosedPR is the pull request of the duty's branch an integration with nothing to land closed.
	ClosedPR string `json:"closed_pr,omitempty"`
}

// Lock serialises integration on one board: two duties rebasing and pushing to the same branch at
// once is how one of them pushes a merge nobody tested.
//
// It is held across calls by the duty whose rebase stopped on conflicts, so nobody else moves the
// base branch while that duty is resolving them — for at most `hold`, so a session that dies
// mid-rebase does not stop the board.
type Lock struct {
	mu     sync.Mutex
	holder string
	until  time.Time
}

const hold = 20 * time.Minute

// Acquire waits until duty may integrate, or ctx ends.
func (l *Lock) Acquire(ctx context.Context, duty string) error {
	for {
		l.mu.Lock()
		if l.holder == "" || l.holder == duty || time.Now().After(l.until) {
			l.holder, l.until = duty, time.Now().Add(hold)
			l.mu.Unlock()
			return nil
		}
		l.mu.Unlock()
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(2 * time.Second):
		}
	}
}

// Release lets the next duty integrate.
func (l *Lock) Release(duty string) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.holder == duty {
		l.holder = ""
	}
}

// IntegrateOptions are the board's settings for one integration.
type IntegrateOptions struct {
	Mode        Mode
	TestCommand string
	Title       string // a pull request's title, or a squashed commit's subject
	Body        string // a pull request's body, or a line at the end of a squashed commit's message
	CheckedHead string
	Mask        func() *redact.Masker
	// Grouped is set for a delivery parent's combined work, and nil for every other integration.
	Grouped *Grouped
}

// Grouped changes integration for a delivery parent's sealed combined work. The reviewed tree holds
// its children's merge resolutions, which a rebase can drop, so the live base is merged into it
// instead; the combined tests run in every mode, a pull request or a kept branch too; and the exact
// commit is recorded before it is pushed, so a lost reply is settled from the remote, not repeated.
type Grouped struct {
	// Intent records the commit about to be pushed to the base, before it is pushed.
	Intent func(commit string) error
	// Pushed is the commit an earlier attempt recorded an intent for. When the remote base already
	// has it, that push landed, and it is the result.
	Pushed string
}

// merging is a worktree stopped in the middle of a merge.
func merging(ctx context.Context, path string) bool {
	_, err := git(ctx, path, "rev-parse", "-q", "--verify", "MERGE_HEAD")
	return err == nil
}

// groupedTest runs the combined tests on what is about to be delivered.
func (m *Manager) groupedTest(ctx context.Context, s Spec, path string, mode Mode, o IntegrateOptions) *Result {
	if o.Grouped == nil || o.TestCommand == "" {
		return nil
	}
	if out, err := Shell(ctx, path, o.TestCommand, m.environ()); err != nil {
		return &Result{Mode: mode, TestOutput: tail(s.maskOutput(out), 4000),
			Message: fmt.Sprintf("the test command (%s) failed on the combined work: fix it, commit, and integrate again", o.TestCommand)}
	}
	return nil
}

// Integrate lands a duty's committed work: on the base branch (push), in a pull request (pr), or on
// its own branch when there is nowhere to push (branch). The worktree must be clean — uncommitted
// work is refused, not swept in, because what lands should be exactly what the session meant to
// commit.
func (m *Manager) Integrate(ctx context.Context, s Spec, lock *Lock, o IntegrateOptions) (*Result, error) {
	path := m.PathOf(s)
	if !m.Exists(s) {
		return nil, fmt.Errorf("duty %s has no worktree", s.DutyID)
	}
	if rebasing(ctx, path) {
		conflicts := unmerged(ctx, path)
		if len(conflicts) > 0 {
			return &Result{Mode: o.Mode, Conflicts: conflicts, Message: "a rebase is still stopped on conflicts: resolve them, `git add` them, `git rebase --continue`, then integrate again"}, nil
		}
		return &Result{Mode: o.Mode, Message: "a rebase is in progress with nothing left to resolve: run `git rebase --continue`, then integrate again"}, nil
	}
	if o.Grouped != nil && merging(ctx, path) {
		if conflicts := unmerged(ctx, path); len(conflicts) > 0 {
			return &Result{Mode: o.Mode, Conflicts: conflicts, Message: "a merge is still stopped on conflicts: resolve them, `git add` them, `git commit --no-edit`, then integrate again"}, nil
		}
		return &Result{Mode: o.Mode, Message: "a merge is in progress with nothing left to resolve: run `git commit --no-edit`, then integrate again"}, nil
	}
	if dirty, _ := git(ctx, path, "status", "--porcelain"); dirty != "" {
		return &Result{Mode: o.Mode, Message: "the worktree has uncommitted changes — commit what belongs to this duty (and discard what does not), then integrate again:\n" + tail(s.maskOutput(dirty), 1500)}, nil
	}

	remote := Remote(ctx, s.Repo)
	mode := o.Mode
	if mode == "" {
		mode = ModePush
	}
	if remote == "" {
		mode = ModeBranch
	}
	base := s.Base
	if base == "" {
		base = DefaultBranch(ctx, s.Repo, remote)
	}
	head, err := commitID(ctx, path, "HEAD")
	if err != nil {
		return nil, err
	}
	if o.CheckedHead != "" && o.CheckedHead != head {
		return nil, errors.New("HEAD changed after the secret check; run integration again")
	}
	// Those probes answer "" once ctx has ended, which reads as a clean worktree with no remote — and
	// would report a cancelled integration as work kept on its branch, done.
	if err := ctx.Err(); err != nil {
		return nil, err
	}

	if mode == ModeBranch {
		if o.Mask != nil {
			if err := scanSecrets(ctx, path, "refs/heads/"+base, head, o.Mask()); err != nil {
				return nil, err
			}
		}
		baseHead, _ := git(ctx, path, "rev-parse", base)
		ahead, _ := git(ctx, path, "rev-list", "--count", base+"..HEAD")
		if ahead == "0" || head == baseHead {
			return &Result{OK: true, Mode: mode, NoOp: true, Message: "nothing to integrate: no commits on this duty"}, nil
		}
		if o.Grouped == nil && changesNothing(ctx, path, base) {
			return &Result{OK: true, Mode: mode, NoOp: true, Message: "nothing to integrate: " + cancelOut}, nil
		}
		if failed := m.groupedTest(ctx, s, path, mode, o); failed != nil {
			return failed, nil
		}
		return &Result{OK: true, Mode: mode, Branch: s.Branch(), Commit: head,
			Message: fmt.Sprintf("this repository has no remote, so the work stays on branch %s (at %.12s) for a person to merge into %s", s.Branch(), head, base)}, nil
	}

	if _, err := git(ctx, path, "fetch", "--quiet", remote); err != nil {
		return nil, err
	}
	target := remote + "/" + base
	if g := o.Grouped; g != nil && g.Pushed != "" && (mode == ModePush || mode == ModeSquash) {
		// Pushed before, and the target has it, with everything the worktree now holds: that push was
		// this delivery's, and nothing more is pushed.
		if _, err := git(ctx, path, "merge-base", "--is-ancestor", g.Pushed, target); err == nil && holdsWork(ctx, path, g.Pushed) {
			return &Result{OK: true, Mode: mode, Commit: g.Pushed, Message: fmt.Sprintf("pushed %.12s to %s", g.Pushed, base)}, nil
		}
	}
	var pr *prPush
	if mode == ModePR {
		var res *Result
		if pr, res, err = m.settlePR(ctx, s, path, remote, base, o); err != nil || res != nil {
			return res, err
		}
		if head, err = commitID(ctx, path, "HEAD"); err != nil { // it may have moved the duty's commits
			return nil, err
		}
	}
	if ahead, _ := git(ctx, path, "rev-list", "--count", target+"..HEAD"); ahead == "0" {
		return m.nothingToIntegrate(ctx, s, mode, o, "nothing to integrate: no commits on this duty that "+target+" does not already have"), nil
	}
	// Commits that cancel out — a fix and its revert, a probe taken out again — change nothing either.
	if o.Grouped == nil && changesNothing(ctx, path, target) {
		return m.nothingToIntegrate(ctx, s, mode, o, "nothing to integrate: "+cancelOut), nil
	}

	if mode == ModePR {
		if o.Mask != nil {
			if err := scanSecrets(ctx, path, target, head, o.Mask()); err != nil {
				return nil, err
			}
		}
		if failed := m.groupedTest(ctx, s, path, mode, o); failed != nil {
			return failed, nil
		}
		return m.openPR(ctx, s, path, remote, base, head, o, pr)
	}

	if err := lock.Acquire(ctx, s.DutyID); err != nil {
		return nil, err
	}
	release := true
	defer func() {
		if release {
			lock.Release(s.DutyID)
		}
	}()

	for attempt := 1; ; attempt++ {
		if o.Grouped != nil {
			// Merge, never rebase: the combined tree is what was reviewed, child resolutions and all.
			if _, err := git(ctx, path, "merge-base", "--is-ancestor", target, "HEAD"); err != nil {
				if _, err := git(ctx, path, "merge", "--no-edit", "-m", "Merge "+target+" into the combined delivery", target); err != nil {
					if conflicts := unmerged(ctx, path); len(conflicts) > 0 {
						release = false
						return &Result{Mode: mode, Conflicts: conflicts,
							Message: fmt.Sprintf("merging %s into the combined work stopped on conflicts: resolve them, `git add` them, `git commit --no-edit`, then integrate again", target)}, nil
					}
					return nil, err
				}
			}
		} else if _, err := git(ctx, path, "rebase", target); err != nil {
			if conflicts := unmerged(ctx, path); len(conflicts) > 0 {
				release = false // keep the base still while this duty resolves
				return &Result{Mode: mode, Conflicts: conflicts,
					Message: fmt.Sprintf("rebasing onto %s stopped on conflicts: resolve them, `git add` them, `git rebase --continue`, then integrate again", target)}, nil
			}
			return nil, err
		}
		if o.TestCommand != "" {
			out, err := Shell(ctx, path, o.TestCommand, m.environ())
			if err != nil {
				return &Result{Mode: mode, TestOutput: tail(s.maskOutput(out), 4000),
					Message: fmt.Sprintf("the test command (%s) failed after %s %s: fix it, commit, and integrate again", o.TestCommand, map[bool]string{true: "merging", false: "rebasing onto"}[o.Grouped != nil], target)}, nil
			}
		}
		if mode == ModeSquash {
			// After the tests, so a failure leaves the session's own commits to fix on top of.
			squashed, err := squash(ctx, path, target, o)
			if err != nil {
				return nil, err
			}
			if !squashed {
				return &Result{OK: true, Mode: mode, NoOp: true, Message: "nothing to integrate: " + target + " already has everything this duty changed"}, nil
			}
		}
		head, err = commitID(ctx, path, "HEAD")
		if err != nil {
			return nil, err
		}
		if o.Mask != nil {
			if err := scanSecrets(ctx, path, target, head, o.Mask()); err != nil {
				return nil, err
			}
		}
		if o.Grouped != nil && o.Grouped.Intent != nil {
			if err := o.Grouped.Intent(head); err != nil {
				return nil, fmt.Errorf("recording what is about to be pushed: %w", err)
			}
		}
		// Push exactly the object checked above even if HEAD moves while Git is pushing.
		_, err = git(ctx, path, "--no-replace-objects", "push", "--quiet", "--no-follow-tags", remote, head+":refs/heads/"+base)
		if err == nil {
			break
		}
		// Someone pushed between our fetch and our push. Take their work and go round again — a few
		// times, not forever.
		if attempt >= 3 || !strings.Contains(err.Error(), "rejected") && !strings.Contains(err.Error(), "fetch first") {
			return nil, err
		}
		if _, err := git(ctx, path, "fetch", "--quiet", remote); err != nil {
			return nil, err
		}
	}
	return &Result{OK: true, Mode: mode, Commit: head, Message: fmt.Sprintf("pushed %.12s to %s", head, base)}, nil
}

// holdsWork reports whether commit has everything HEAD holds.
func holdsWork(ctx context.Context, path, commit string) bool {
	return holds(ctx, path, commit, "HEAD")
}

// holds reports whether commit has everything work holds: work is in its history, or (a squash
// carries the work without the history) merging work into it changes nothing.
func holds(ctx context.Context, dir, commit, work string) bool {
	if isAncestor(ctx, dir, work, commit) {
		return true
	}
	merged, err := git(ctx, dir, "merge-tree", "--write-tree", commit, work)
	if err != nil {
		return false
	}
	tree, err := git(ctx, dir, "rev-parse", commit+"^{tree}")
	return err == nil && strings.SplitN(merged, "\n", 2)[0] == tree
}

const cancelOut = "this duty's commits cancel out, so it changes nothing"

// changesNothing is a branch whose commits, together, leave the tree where it was when it left base:
// what a pull request of it would show is empty.
func changesNothing(ctx context.Context, path, base string) bool {
	fork, err := git(ctx, path, "merge-base", base, "HEAD")
	if err != nil || fork == "" {
		return false
	}
	was, err1 := git(ctx, path, "rev-parse", fork+"^{tree}")
	is, err2 := git(ctx, path, "rev-parse", "HEAD^{tree}")
	return err1 == nil && err2 == nil && was == is
}

// nothingToIntegrate is a duty that ends with no change. On a board that delivers by pull request, the
// pull request an earlier integration opened from its branch no longer says what the duty decided, so
// it is closed rather than left to be merged.
func (m *Manager) nothingToIntegrate(ctx context.Context, s Spec, mode Mode, o IntegrateOptions, message string) *Result {
	res := &Result{OK: true, Mode: mode, NoOp: true, Message: message}
	if mode != ModePR || o.Grouped != nil {
		return res
	}
	if url := m.closeOwnPR(ctx, s); url != "" {
		res.ClosedPR = url
		res.Message += "; closed its earlier pull request " + url + ", which no longer matched"
	}
	return res
}

// closeOwnPR closes the open pull request from the duty's own branch, if there is one, and answers its
// URL. Only a pull request whose branch is the duty's is ever closed; without gh, nothing is.
func (m *Manager) closeOwnPR(ctx context.Context, s Spec) string {
	prs, _ := m.branchPRs(ctx, s)
	pr := openPROf(prs)
	if pr == nil {
		return ""
	}
	if err := ghJSON(ctx, s.Repo, nil, "pr", "close", fmt.Sprint(pr.Number), "--comment",
		"DutyBoard duty "+s.DutyID+" finished with no changes, so this pull request no longer applies."); err != nil {
		m.logf("closing pull request #%d of %s: %v", pr.Number, s.prBranch(), err)
		return ""
	}
	return pr.URL
}

func (m *Manager) openPR(ctx context.Context, s Spec, path, remote, base, head string, o IntegrateOptions, pr *prPush) (*Result, error) {
	branch := s.prBranch()
	// Exactly what settlePR looked at is replaced: anything pushed there since is not.
	lease := "--force-with-lease=refs/heads/" + branch + ":" + pr.tip
	if _, err := git(ctx, path, "--no-replace-objects", "push", "--quiet", "--no-follow-tags", lease, remote, head+":refs/heads/"+branch); err != nil {
		if strings.Contains(err.Error(), "stale info") {
			return &Result{Mode: ModePR, Message: "somebody pushed to " + branch + " just now, so nothing was pushed: integrate again"}, nil
		}
		return nil, err
	}
	began := s.startOf(ctx, path)
	if began == "" {
		began = pr.tip
	}
	for _, kind := range []string{"seen", "pushed"} {
		if err := setRef(ctx, path, s.prRef(kind), head); err != nil {
			m.logf("recording what %s pushed: %v", s.DutyID, err)
		}
	}
	// An object ID as the push source cannot set an upstream on its own.
	if _, err := git(ctx, path, "branch", "--set-upstream-to="+remote+"/"+branch, s.Branch()); err != nil {
		m.logf("setting the upstream of %s: %v", s.Branch(), err)
	}
	res := &Result{OK: true, Mode: ModePR, Branch: branch, Commit: head}

	if pr.open != nil {
		// Integrating again after a fix pushes to the open pull request rather than opening a second one.
		res.PR, res.Message = pr.open.URL, "pull request updated: "+pr.open.URL
		if s.PRBranch != "" && pr.first {
			m.commentRun(ctx, s, path, pr.open, began, head)
		}
		return res, nil
	}
	if gh, err := exec.LookPath("gh"); err == nil {
		title := o.Title
		if title == "" {
			title = s.DutyID
		}
		if url := runGH(ctx, gh, path, "pr", "create", "--base", base, "--head", branch, "--title", title, "--body", o.Body); url != "" {
			res.PR, res.Message = url, "pull request: "+url
			return res, nil
		}
		m.logf("gh could not open the pull request for %s", branch)
	}
	res.Message = fmt.Sprintf("pushed branch %s; open a pull request into %s", branch, base)
	if url, _ := git(ctx, s.Repo, "remote", "get-url", remote); url != "" {
		if web := githubWeb(url); web != "" {
			res.PR = fmt.Sprintf("%s/compare/%s...%s?expand=1", web, base, branch)
			res.Message = "pushed; open the pull request at " + res.PR
		}
	}
	return res, nil
}

func rebasing(ctx context.Context, path string) bool {
	for _, p := range []string{"rebase-merge", "rebase-apply"} {
		if dir, err := git(ctx, path, "rev-parse", "--git-path", p); err == nil {
			// Absolute where the git dir is elsewhere, as a worktree's is — and on Windows that is
			// C:/…, not /….
			if dir = filepath.FromSlash(dir); !filepath.IsAbs(dir) {
				dir = filepath.Join(path, dir)
			}
			if _, err := os.Stat(dir); err == nil {
				return true
			}
		}
	}
	return false
}

func unmerged(ctx context.Context, path string) []string {
	return unmergedEnv(ctx, path, nil)
}

func unmergedEnv(ctx context.Context, path string, env []string) []string {
	out, err := gitEnv(ctx, path, env, "diff", "--name-only", "--diff-filter=U")
	if err != nil || out == "" {
		return nil
	}
	return strings.Split(out, "\n")
}

var urlRe = regexp.MustCompile(`https://\S+`)

func lastURL(s string) string {
	all := urlRe.FindAllString(s, -1)
	if len(all) == 0 {
		return ""
	}
	return all[len(all)-1]
}

var ghRemote = regexp.MustCompile(`github\.com[:/]([^/]+)/(.+?)(\.git)?$`)

func githubWeb(remoteURL string) string {
	m := ghRemote.FindStringSubmatch(strings.TrimSpace(remoteURL))
	if m == nil {
		return ""
	}
	return "https://github.com/" + m[1] + "/" + m[2]
}

func runGH(ctx context.Context, gh, dir string, args ...string) string {
	cmd := exec.CommandContext(ctx, gh, args...)
	cmd.Dir = dir
	cmd.Env = append(os.Environ(), "GH_PROMPT_DISABLED=1")
	out, err := cmd.Output()
	if err != nil {
		return ""
	}
	return lastURL(string(out))
}

// ErrNotARepo is a linked folder that is not a git repository.
var ErrNotARepo = errors.New("not a git repository")

// Toplevel is the root of the repository dir is in.
func Toplevel(ctx context.Context, dir string) (string, error) {
	out, err := git(ctx, dir, "rev-parse", "--show-toplevel")
	if err != nil {
		return "", ErrNotARepo
	}
	return out, nil
}

// squash makes everything on the branch since target one commit: the duty's title as its subject,
// the commits it replaces listed under it, and the body's line last. Answers false when, rebased,
// the branch changes nothing target does not already have.
func squash(ctx context.Context, path, target string, o IntegrateOptions) (bool, error) {
	subjects, _ := git(ctx, path, "log", "--reverse", "--format=%s", target+"..HEAD")
	if _, err := git(ctx, path, "reset", "--soft", target); err != nil {
		return false, err
	}
	if _, err := git(ctx, path, "diff", "--cached", "--quiet"); err == nil {
		return false, nil
	}
	subject := strings.TrimSpace(o.Title)
	if subject == "" {
		subject = "Work from DutyBoard"
	}
	var msg strings.Builder
	msg.WriteString(subject + "\n")
	if lines := strings.Split(strings.TrimSpace(subjects), "\n"); len(lines) > 1 || (len(lines) == 1 && lines[0] != "" && lines[0] != subject) {
		msg.WriteString("\n")
		for _, l := range lines {
			if l = strings.TrimSpace(l); l != "" {
				msg.WriteString("- " + l + "\n")
			}
		}
	}
	if o.Body != "" {
		msg.WriteString("\n" + o.Body + "\n")
	}
	if _, err := gitEnv(ctx, path, nil, "commit", "--quiet", "--no-verify", "-m", msg.String()); err != nil {
		return false, err
	}
	return true, nil
}

// Head is the commit checked out in the worktree at path.
func Head(ctx context.Context, path string) (string, error) {
	return commitID(ctx, path, "HEAD")
}

// Contains reports whether the worktree at path has commit in its checked-out history.
func Contains(ctx context.Context, path, commit string) bool {
	_, err := git(ctx, path, "merge-base", "--is-ancestor", commit, "HEAD")
	return err == nil
}
