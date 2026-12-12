package worktree

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"sort"
	"strings"
)

// A stacked duty builds on another duty's open pull request: its worktree starts from that pull
// request's branch, and its own pull request merges into it (docs/design/stacked-prs.md).

// PR is one pull request as GitHub's CLI answers it.
type PR struct {
	Number    int    `json:"number"`
	Title     string `json:"title"`
	Branch    string `json:"branch"`
	Base      string `json:"base"`
	Head      string `json:"head"`
	State     string `json:"state"` // OPEN, MERGED or CLOSED
	URL       string `json:"url"`
	UpdatedAt string `json:"updated_at,omitempty"`
	fork      bool
}

// ErrNoGH is a machine without GitHub's CLI, or one it cannot answer from.
var ErrNoGH = errors.New("stacking on a pull request needs GitHub's CLI (gh), signed in, on this machine")

const prFields = "number,title,headRefName,baseRefName,headRefOid,state,url,updatedAt,isCrossRepository"

type ghPR struct {
	Number      int    `json:"number"`
	Title       string `json:"title"`
	HeadRefName string `json:"headRefName"`
	BaseRefName string `json:"baseRefName"`
	HeadRefOid  string `json:"headRefOid"`
	State       string `json:"state"`
	URL         string `json:"url"`
	UpdatedAt   string `json:"updatedAt"`
	Cross       bool   `json:"isCrossRepository"`
}

func (g ghPR) pr() PR {
	return PR{Number: g.Number, Title: g.Title, Branch: g.HeadRefName, Base: g.BaseRefName, Head: g.HeadRefOid,
		State: g.State, URL: g.URL, UpdatedAt: g.UpdatedAt, fork: g.Cross}
}

func ghJSON(ctx context.Context, dir string, out any, args ...string) error {
	gh, err := exec.LookPath("gh")
	if err != nil {
		return ErrNoGH
	}
	cmd := exec.CommandContext(ctx, gh, args...)
	cmd.Dir = dir
	cmd.Env = append(os.Environ(), "GH_PROMPT_DISABLED=1")
	b, err := cmd.Output()
	if err == nil && out == nil {
		return nil
	}
	if err != nil {
		var exit *exec.ExitError
		if errors.As(err, &exit) && len(exit.Stderr) > 0 {
			return fmt.Errorf("gh: %s", tail(strings.TrimSpace(string(exit.Stderr)), 400))
		}
		return fmt.Errorf("gh: %w", err)
	}
	return json.Unmarshal(b, out)
}

// DutyPRs are the open pull requests of other duties in s's repository that s could build on, the most
// recently updated first.
func (m *Manager) DutyPRs(ctx context.Context, s Spec) ([]PR, error) {
	var all []ghPR
	if err := ghJSON(ctx, s.Repo, &all, "pr", "list", "--state", "open", "--limit", "100", "--json", prFields); err != nil {
		return nil, err
	}
	return dutyPRs(all, s.Branch()), nil
}

func dutyPRs(all []ghPR, own string) []PR {
	out := []PR{}
	for _, g := range all {
		p := g.pr()
		if p.Stackable(own) == "" {
			out = append(out, p)
		}
	}
	sort.SliceStable(out, func(i, j int) bool { return out[i].UpdatedAt > out[j].UpdatedAt })
	if len(out) > 20 {
		out = out[:20]
	}
	return out
}

// PullRequest is pull request number of s's repository, open or not.
func (m *Manager) PullRequest(ctx context.Context, s Spec, number int) (*PR, error) {
	var g ghPR
	if err := ghJSON(ctx, s.Repo, &g, "pr", "view", fmt.Sprint(number), "--json", prFields); err != nil {
		return nil, err
	}
	p := g.pr()
	return &p, nil
}

// Stackable says why a duty on branch own cannot build on p, or "" when it can.
func (p PR) Stackable(own string) string {
	switch {
	case p.State != "OPEN":
		return fmt.Sprintf("pull request #%d is %s, not open", p.Number, strings.ToLower(p.State))
	case p.fork:
		return fmt.Sprintf("pull request #%d comes from a fork", p.Number)
	case !strings.HasPrefix(p.Branch, "duty/duty_") && !strings.HasPrefix(p.Branch, "duty/sch_"):
		return fmt.Sprintf("pull request #%d is not a duty's (its branch is %s)", p.Number, p.Branch)
	case p.Branch == own:
		return fmt.Sprintf("pull request #%d is this duty's own", p.Number)
	case p.Base == own:
		return fmt.Sprintf("pull request #%d already builds on this duty", p.Number)
	case !objectID(p.Head):
		return fmt.Sprintf("GitHub did not say where pull request #%d's branch is", p.Number)
	}
	return ""
}

// Restacked is how moving a duty's worktree onto another base went.
type Restacked struct {
	Head      string   `json:"head"`
	Commits   int      `json:"commits"` // the duty's own commits that moved
	Conflicts []string `json:"conflicts,omitempty"`
	Message   string   `json:"message"`
}

// ReadyToRestack is "" when s's worktree can move to another base: it exists, is clean and is not in
// the middle of a rebase or merge. Otherwise it says what to do first.
func (m *Manager) ReadyToRestack(ctx context.Context, s Spec) string {
	if !m.Exists(s) {
		return ""
	}
	path := m.PathOf(s)
	if rebasing(ctx, path) || merging(ctx, path) {
		return "a rebase or merge is in progress in this worktree: finish it first"
	}
	if dirty, _ := git(ctx, path, "status", "--porcelain"); dirty != "" {
		return "this worktree has uncommitted changes: commit them (or discard them) first"
	}
	return ""
}

// Restack moves the duty's own commits — those after the point its branch left the nearest of from,
// the refs and commits it may have been built on — onto the remote's branch onto. A duty with no commits of its own just
// starts again from onto. A worktree that does not exist yet has nothing to move: it is made from its
// spec's base. On conflicts the rebase is left for the session to finish.
func (m *Manager) Restack(ctx context.Context, s Spec, onto string, from ...string) (*Restacked, error) {
	if !m.Exists(s) {
		return &Restacked{Message: "the worktree will start from " + onto}, nil
	}
	if why := m.ReadyToRestack(ctx, s); why != "" {
		return nil, errors.New(why)
	}
	path := m.PathOf(s)
	remote := Remote(ctx, s.Repo)
	if remote == "" {
		return nil, errors.New("this repository has no remote to build on")
	}
	ontoRef := "refs/remotes/" + remote + "/" + onto
	if _, err := git(ctx, path, "fetch", "--quiet", remote, "+refs/heads/"+onto+":"+ontoRef); err != nil {
		return nil, fmt.Errorf("fetching %s: %s", onto, s.maskOutput(err.Error()))
	}
	// The candidate the duty's branch left last: its own commits are the fewest from there.
	fork, n := "", -1
	for _, ref := range from {
		if ref == "" {
			continue
		}
		id, err := git(ctx, path, "merge-base", "HEAD", ref)
		if err != nil || id == "" {
			continue
		}
		count, ok := commitsSince(ctx, path, id)
		if !ok {
			continue
		}
		if n < 0 || count < n {
			fork, n = id, count
		}
	}
	if fork == "" {
		return nil, errors.New("could not tell where this duty's own commits start, so nothing was moved")
	}
	if n == 0 {
		if _, err := git(ctx, path, "reset", "--hard", "--quiet", ontoRef); err != nil {
			return nil, err
		}
		head, _ := commitID(ctx, path, "HEAD")
		return &Restacked{Head: head, Message: "the worktree now starts from " + onto}, nil
	}
	if _, err := git(ctx, path, "rebase", "--onto", ontoRef, fork); err != nil {
		if conflicts := unmerged(ctx, path); len(conflicts) > 0 {
			return &Restacked{Commits: n, Conflicts: conflicts,
				Message: fmt.Sprintf("moving this duty's %d commit(s) onto %s stopped on conflicts: resolve them, `git add` them, `git rebase --continue`", n, onto)}, nil
		}
		_, _ = git(ctx, path, "rebase", "--abort")
		return nil, fmt.Errorf("moving this duty's commits onto %s failed, and nothing was moved: %s", onto, s.maskOutput(err.Error()))
	}
	head, _ := commitID(ctx, path, "HEAD")
	return &Restacked{Head: head, Commits: n, Message: fmt.Sprintf("moved this duty's %d commit(s) onto %s", n, onto)}, nil
}

// commitsSince counts the commits HEAD has after commit.
func commitsSince(ctx context.Context, path, commit string) (int, bool) {
	out, err := git(ctx, path, "rev-list", "--count", commit+"..HEAD")
	if err != nil {
		return 0, false
	}
	var n int
	_, err = fmt.Sscan(out, &n)
	return n, err == nil
}

// AbortRebase gives up a rebase stopped in s's worktree, leaving it as it was before.
func (m *Manager) AbortRebase(ctx context.Context, s Spec) {
	if path := m.PathOf(s); rebasing(ctx, path) {
		_, _ = git(ctx, path, "rebase", "--abort")
	}
}
