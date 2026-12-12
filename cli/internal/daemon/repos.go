package daemon

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"

	"github.com/altlimit/dutyboard/cli/internal/board"
	"github.com/altlimit/dutyboard/cli/internal/deploy"
	"github.com/altlimit/dutyboard/cli/internal/prompt"
	"github.com/altlimit/dutyboard/cli/internal/state"
	"github.com/altlimit/dutyboard/cli/internal/worktree"
)

// A board can have repositories besides its main one. A duty always has a worktree of the main
// repository — where its session runs — and opens a worktree of any other one it needs, beside it,
// on the same duty branch: when a person or an agent asks (duty_repo_open), or all of them for a
// setup duty. Integrating lands every opened repository in the board's order.

func boardRepos(v board.BoardView) []board.Repo {
	if v.Profile == nil {
		return nil
	}
	return v.Profile.Repos
}

func findRepo(v board.BoardView, name string) (board.Repo, bool) {
	for _, r := range boardRepos(v) {
		if r.Name == name {
			return r, true
		}
	}
	return board.Repo{}, false
}

// repoSpec is a duty's worktree of one of the board's other repositories.
func (d *Daemon) repoSpec(ctx context.Context, boardID, duty string, r board.Repo) worktree.Spec {
	s := worktree.Spec{Board: boardID, DutyID: duty, Name: r.Name, CopyFrom: filepath.Join(d.localDir(boardID), r.Name)}
	if repo := d.wt.RepoOfSpec(ctx, s); repo != "" {
		s.Repo = repo // a duty already under way stays on the clone it started in
	} else {
		s.Repo = d.folder(workspaceKey(boardID, r.Name))
	}
	s.Base = r.DefaultBranch
	s.Prep, s.PrepInputs, s.Cache, s.Copy = r.Worktree.Prep, r.Worktree.PrepInputs, r.Worktree.Cache, r.Worktree.Copy
	return s
}

func (r *Run) openRepos() []string {
	r.mu.Lock()
	defer r.mu.Unlock()
	return append([]string(nil), r.opened...)
}

func (r *Run) isOpen(name string) bool {
	for _, n := range r.openRepos() {
		if n == name {
			return true
		}
	}
	return false
}

func (r *Run) markOpen(name string) {
	r.mu.Lock()
	defer r.mu.Unlock()
	for _, n := range r.opened {
		if n == name {
			return
		}
	}
	r.opened = append(r.opened, name)
}

// openRepo makes the duty's worktree of one of the board's other repositories, if it has none, and
// remembers it for the duty, so a resumed session has it again. A failed prep leaves the worktree
// usable and says what failed.
func (d *Daemon) openRepo(ctx context.Context, run *Run, v board.BoardView, name string) (path, prepFailed string, err error) {
	run.repoMu.Lock()
	defer run.repoMu.Unlock()
	r, ok := findRepo(v, name)
	if !ok {
		names := []string{}
		for _, x := range boardRepos(v) {
			names = append(names, x.Name)
		}
		return "", "", fmt.Errorf("this board has no repository named %q (it has: %v)", name, names)
	}
	spec := d.repoSpec(ctx, run.Board, run.DutyID, r)
	spec.MaskOutput = run.mask
	if spec.Repo == "" {
		return "", "", fmt.Errorf("repository %q is not cloned on this machine yet", name)
	}
	if run.Child {
		path, err = d.openChild(ctx, run, v, name)
	} else {
		path, _, err = d.wt.Ensure(ctx, landsIn(ctx, v, spec, run.Spec.PRBranch))
	}
	var prepErr *worktree.PrepError
	switch {
	case errors.As(err, &prepErr) && path != "":
		prepFailed = fmt.Sprintf("Command: %s\nError: %v\nOutput (tail):\n%s", prepErr.Command, prepErr.Err, prepErr.Output)
	case err != nil:
		return "", "", err
	}
	run.markOpen(name)
	records, _ := state.RunRecords()
	if rec, ok := records[run.DutyID]; ok {
		rec.Repos = run.openRepos()
		_ = state.SaveRunRecord(run.DutyID, &rec)
	}
	return path, prepFailed, nil
}

// repoPlaceholders makes the folders every other repository's worktree will be in, so a session can
// be told it may work there before any is opened — an agent's allowed folders are fixed when it
// starts. Answers them in the board's order.
func (d *Daemon) repoPlaceholders(ctx context.Context, run *Run, v board.BoardView) []string {
	var dirs []string
	for _, r := range boardRepos(v) {
		dir := d.wt.PathOf(d.repoSpec(ctx, run.Board, run.DutyID, r))
		if err := os.MkdirAll(dir, 0o755); err == nil {
			dirs = append(dirs, dir)
		}
	}
	return dirs
}

// promptRepos describes the board's other repositories to a session.
func (d *Daemon) promptRepos(ctx context.Context, run *Run, v board.BoardView) []prompt.Repo {
	var out []prompt.Repo
	for _, r := range boardRepos(v) {
		spec := d.repoSpec(ctx, run.Board, run.DutyID, r)
		repo := prompt.Repo{
			Name: r.Name, URL: r.RepoURL, Path: d.wt.PathOf(spec),
			Open: run.isOpen(r.Name), TestCommand: r.TestCommand, Deploy: r.Deploy,
		}
		if run.Kind == "setup" && repo.Open {
			repo.Detected = deploy.Detect(repo.Path, deployBase(ctx, spec)).Describe()
		}
		out = append(out, repo)
	}
	return out
}

// repoWritable are the other repositories' git folders, which a sandboxed agent must be able to write
// to commit in their worktrees.
func (d *Daemon) repoWritable(v board.BoardView) []string {
	var out []string
	for _, r := range boardRepos(v) {
		if dir := d.folder(workspaceKey(v.ProjectID, r.Name)); dir != "" {
			out = append(out, filepath.Join(dir, ".git"))
		}
	}
	return out
}

// removeRepos removes the duty's worktrees of the board's other repositories, and the folders left
// for ones it never opened.
func (d *Daemon) removeRepos(ctx context.Context, run *Run, v board.BoardView, keepBranch bool) {
	for _, r := range boardRepos(v) {
		spec := d.repoSpec(ctx, run.Board, run.DutyID, r)
		if run.isOpen(r.Name) || d.wt.Exists(spec) {
			_ = d.wt.Remove(ctx, spec, keepBranch)
		}
		_ = os.Remove(d.wt.PathOf(spec)) // an unopened placeholder, empty
	}
}

// snapshotRepos snapshots the duty's opened repositories, as the main one is when it parks.
func (d *Daemon) snapshotRepos(ctx context.Context, run *Run, v board.BoardView) {
	for _, name := range run.openRepos() {
		if r, ok := findRepo(v, name); ok {
			spec := d.repoSpec(ctx, run.Board, run.DutyID, r)
			if d.wt.Exists(spec) {
				d.snapshotRepo(ctx, run, spec)
			}
		}
	}
}

func (d *Daemon) snapshotRepo(ctx context.Context, run *Run, spec worktree.Spec) {
	if err := d.wt.Snapshot(ctx, spec, run.masker()); err != nil {
		d.log.Printf("snapshotting %s (%s) for another machine: %v", run.DutyID, spec.Name, err)
		var hit *worktree.SecretInCommit
		if errors.As(err, &hit) {
			name := spec.Name
			if name == "" {
				name = "main repository"
			}
			msg := run.mask(fmt.Sprintf("Skipped the snapshot for %s. %s. Remove the secret before sharing this worktree with another machine.", name, hit))
			if err := d.api.Checkpoint(ctx, run.Board, run.DutyID, run.Agent, "note", clip(msg, 3900), "", false); err != nil {
				d.log.Printf("noting the skipped snapshot of %s: %v", run.DutyID, err)
			}
		}
	}
}

// RepoResult is one repository's integration, in duty_integrate's answer for a board with several.
type RepoResult struct {
	Repo string `json:"repo"`
	*worktree.Result
}

// integrateAll lands the main repository, then each opened one in the board's order, stopping at the
// first that does not land. Repositories already landed come back as nothing to integrate, so calling
// it again after fixing one carries on where it stopped. Answers the main repository's result and
// every repository's. publish is set for a delivery parent's sealed combined work: only the sealed
// repositories are integrated, merged rather than rebased, each once, with its outcome recorded.
func (d *Daemon) integrateAll(ctx context.Context, run *Run, v board.BoardView, publish *groupPublish) (*worktree.Result, []RepoResult, error) {
	run.repoMu.Lock()
	defer run.repoMu.Unlock()
	opts := worktree.IntegrateOptions{Mode: modeFor(ctx, v, run.Spec), Title: run.mask(run.Title), Body: "DutyBoard duty " + run.DutyID, Mask: run.masker}
	if v.Profile != nil {
		opts.TestCommand = v.Profile.TestCommand
	}
	type integration struct {
		spec worktree.Spec
		opts worktree.IntegrateOptions
	}
	mainOpts := opts
	if run.stack != nil {
		// Only the main repository builds on another pull request (stacked).
		mainOpts.Body += fmt.Sprintf("\n\nBuilds on #%d, which merges first.", run.stack.PR)
	}
	repos := []integration{{spec: run.Spec, opts: mainOpts}}
	if publish != nil {
		if _, sealed := publish.sealedHead(""); !sealed {
			repos = nil
		}
	}
	for _, r := range boardRepos(v) {
		if _, sealed := publish.sealedHeadOf(r.Name); !run.isOpen(r.Name) || publish != nil && !sealed {
			continue
		}
		spec := d.repoSpec(ctx, run.Board, run.DutyID, r)
		o := opts
		spec.MaskOutput = run.mask
		spec = landsIn(ctx, v, spec, run.Spec.PRBranch)
		o.Mode, o.TestCommand = modeFor(ctx, v, spec), r.TestCommand
		repos = append(repos, integration{spec: spec, opts: o})
	}
	for i := range repos {
		repo := &repos[i]
		if publish != nil {
			repo.opts.Grouped = publish.options(run.DutyID, repo.spec.Name)
		}
		head, err := d.wt.CheckSecrets(ctx, repo.spec, run.masker())
		if err != nil {
			return nil, nil, repoError(repo.spec, err)
		}
		repo.opts.CheckedHead = head
	}
	var main *worktree.Result
	var results []RepoResult
	for _, repo := range repos {
		var res *worktree.Result
		var err error
		if o, done := publish.doneOf(repo.spec.Name); done {
			// Settled by an earlier attempt: delivered once, never again.
			res = &worktree.Result{OK: true, Mode: worktree.Mode(o.Mode), Commit: o.Head, NoOp: o.Mode == "no_changes", Message: "already delivered"}
		} else {
			res, err = d.wt.Integrate(ctx, repo.spec, d.lock(workspaceKey(run.Board, repo.spec.Name)), repo.opts)
			if err != nil {
				return main, results, repoError(repo.spec, err)
			}
			if publish != nil && res.OK {
				if err := publish.settle(run.DutyID, repo.spec.Name, res); err != nil {
					return main, results, repoError(repo.spec, fmt.Errorf("recording its delivery: %w", err))
				}
			}
		}
		if main == nil {
			main = res
		}
		results = append(results, RepoResult{Repo: repo.spec.Name, Result: res})
		if res.OK && !res.NoOp && (res.Mode == worktree.ModePush || res.Mode == worktree.ModeSquash) {
			if run.landed == nil {
				run.landed = map[string]string{}
			}
			run.landed[repo.spec.Name] = res.Commit
			if err := state.SaveRunLanding(run.DutyID, repo.spec.Name, res.Commit); err != nil {
				d.log.Printf("recording the landing of %s: %v", run.DutyID, repoError(repo.spec, err))
			}
		}
		if !res.OK {
			return main, results, nil
		}
	}
	return main, results, nil
}

func repoError(spec worktree.Spec, err error) error {
	if spec.Name == "" {
		return err
	}
	return fmt.Errorf("repository %q: %w", spec.Name, err)
}
