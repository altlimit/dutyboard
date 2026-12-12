// Package worktree gives every duty its own git worktree, on its own branch, in a folder named
// after the duty — and never touches the folder the project was linked from, which stays the
// person's to work in.
//
//	<root>/<board>/<duty-id>/         the duty's checkout, on duty/<duty-id>
//	<root>/<board>/<duty-id>@<repo>/  its checkout of the board's other repository <repo>
//	<root>/<board>/.cache[@<repo>]/   expensive ignored folders, handed duty to duty
//	<root>/<board>/.meta/<duty>[@<repo>]   what was prepared, so prep runs only when needed
//
// The daemon's root is <projects root>/_worktrees, beside the boards' clones and outside its own home:
// a session works in its worktree, and nothing there leads it to the daemon's state. Worktrees an older
// dutyboard made in that home move out with MoveEarlier. A duty whose worktrees were made under a root
// the machine has since moved keeps them where they are until it ends (Manager.Recorded).
//
// A duty keeps its folder until it is finished. Parked for a decision, it waits with its edits and
// build output exactly as they were; answered, it resumes in the same place — which is also what
// lets `claude --resume` work, since Claude Code keeps conversations per folder.
package worktree

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"time"

	"github.com/altlimit/dutyboard/cli/internal/redact"
)

// Spec is everything about one duty's worktree that comes from its board.
type Spec struct {
	Repo   string // the linked folder: a git repository
	Board  string
	DutyID string
	// Name is which of the board's other repositories this is; "" for its main one. A board with one
	// repository never sets it, so its worktrees are where they always were.
	Name string
	// Base is the branch work starts from and integrates into; empty means the repository's default.
	Base string
	// Prep prepares a fresh checkout; PrepInputs are the files whose change means it must run again.
	Prep       string
	PrepInputs []string
	// Cache folders move from one finished duty's checkout to the next new one.
	Cache []string
	// Copy files come from CopyFrom — the board's local folder on this machine: what the project
	// needs that git does not carry, like an .env.
	Copy     []string
	CopyFrom string
	// PrepLater makes the worktree without running prep: for a session that only reads the duty and
	// passes it on. Prep runs when a session that builds takes the worktree, or before anything lands.
	PrepLater bool
	// ByPR is a duty whose work lands in a pull request: a worktree made while that is open starts from
	// its branch. PRBranch is that branch on the remote when it is not the duty's own: the runs of a
	// recurring duty that keeps one pull request share it (docs/design/one-pull-request.md).
	ByPR     bool
	PRBranch string
	// MaskOutput protects command diagnostics before their tails go to a session.
	MaskOutput func(string) string
}

// Branch is the duty's branch.
func (s Spec) Branch() string { return "duty/" + s.DutyID }

func (s Spec) maskOutput(text string) string {
	if s.MaskOutput == nil {
		return text
	}
	return s.MaskOutput(text)
}

// Manager owns the worktrees folder.
type Manager struct {
	Root string
	// Earlier is where worktrees were made before Root, if anywhere. One still there is worked where
	// it is until MoveEarlier moves it; nothing new is made there.
	Earlier string
	// Recorded answers where a duty's worktree of the board's main repository was made, as the daemon
	// recorded it, or "". A duty keeps its worktrees there — under the root it had then — until it ends,
	// wherever Root has been moved to since.
	Recorded func(board, duty string) string
	// Log receives the output of git and prep commands worth keeping.
	Log io.Writer
	// Environ is the whole environment the board's own commands (prep, the test command) run with:
	// what a session has, so a command finds what a session would. Nil is this process's own.
	Environ func() []string

	mu    sync.Mutex
	told  map[string]string        // what MoveEarlier last said of each worktree it could not move
	repos map[string]chan struct{} // one turn per linked folder at making worktrees (lockRepo)
}

func (m *Manager) environ() []string {
	if m.Environ == nil {
		return nil
	}
	return m.Environ()
}

var safeID = regexp.MustCompile(`^[A-Za-z0-9._-]+$`)

// Path is where a duty's worktree of the board's main repository lives.
func (m *Manager) Path(board, duty string) string { return m.place(board, duty) }

// PathOf is where a spec's worktree lives: beside the main one, suffixed with the repository's name.
func (m *Manager) PathOf(s Spec) string { return m.place(s.Board, s.DutyID+suffix(s)) }

// place is where a board's worktree called name is: beside the duty's recorded worktree, under Root,
// or under Earlier while it is still there and nothing of that name is under Root — whichever has it
// first. One that is nowhere yet goes under Root.
func (m *Manager) place(board, name string) string {
	if at := m.recordedDir(board, name); at != "" {
		if p := filepath.Join(at, name); exists(p) {
			return p
		}
	}
	p := filepath.Join(m.Root, board, name)
	if m.Earlier == "" || exists(p) {
		return p
	}
	if earlier := filepath.Join(m.Earlier, board, name); exists(earlier) {
		return earlier
	}
	return p
}

// recordedDir is the folder the duty of the worktree called name had its worktrees made in, as the
// daemon recorded it; "" when it recorded none.
func (m *Manager) recordedDir(board, name string) string {
	if m.Recorded == nil {
		return ""
	}
	duty, _, _ := strings.Cut(name, "@")
	at := m.Recorded(board, duty)
	if !filepath.IsAbs(at) {
		return ""
	}
	return filepath.Dir(at)
}

func exists(p string) bool {
	_, err := os.Lstat(p)
	return err == nil
}

// BoardDirs are the folders a board's worktrees are in: under Root, and under Earlier, which may still
// hold some.
func (m *Manager) BoardDirs(board string) []string {
	dirs := []string{filepath.Join(m.Root, board)}
	if m.Earlier != "" {
		dirs = append(dirs, filepath.Join(m.Earlier, board))
	}
	return dirs
}

func suffix(s Spec) string {
	if s.Name == "" {
		return ""
	}
	return "@" + s.Name
}

func (m *Manager) cacheDir(s Spec) string { return filepath.Join(m.Root, s.Board, ".cache"+suffix(s)) }

// metaPath is beside the worktree, wherever that is: a worktree moved has no record of what was
// prepared, and is prepared again, since what was built in it may name the folder it was built in.
func (m *Manager) metaPath(s Spec) string {
	return filepath.Join(filepath.Dir(m.PathOf(s)), ".meta", s.DutyID+suffix(s)+".json")
}

type meta struct {
	PrepHash string `json:"prep_hash"`
}

func (m *Manager) logf(format string, a ...any) {
	if m.Log != nil {
		fmt.Fprintf(m.Log, format+"\n", a...)
	}
}

// Remote is the repository's first remote ("origin" when there is one), or "" for a repository
// that has none — whose work then stays on its duty branch for a person to merge.
func Remote(ctx context.Context, repo string) string {
	out, err := git(ctx, repo, "remote")
	if err != nil {
		return ""
	}
	return preferredRemote(out)
}

func preferredRemote(out string) string {
	names := strings.Fields(out)
	if len(names) == 0 {
		return ""
	}
	for _, n := range names {
		if n == "origin" {
			return n
		}
	}
	return names[0]
}

// DefaultBranch is the branch work integrates into when the profile does not say: the remote's
// HEAD, else the linked folder's current branch.
func DefaultBranch(ctx context.Context, repo, remote string) string {
	if remote != "" {
		if out, err := git(ctx, repo, "symbolic-ref", "--short", "refs/remotes/"+remote+"/HEAD"); err == nil {
			return strings.TrimPrefix(out, remote+"/")
		}
	}
	if out, err := git(ctx, repo, "symbolic-ref", "--short", "HEAD"); err == nil {
		return out
	}
	return "main"
}

// RepoOf is the repository a duty's existing worktree belongs to, or "" when it has none. A board
// whose repository changed keeps its duties in progress on the clone they started in.
func (m *Manager) RepoOf(ctx context.Context, board, duty string) string {
	path := m.Path(board, duty)
	if _, err := os.Stat(filepath.Join(path, ".git")); err != nil {
		return ""
	}
	common, err := git(ctx, path, "rev-parse", "--path-format=absolute", "--git-common-dir")
	if err != nil {
		return ""
	}
	return filepath.Dir(common)
}

// RepoOfSpec is the repository a spec's existing worktree belongs to, or "" when it has none.
func (m *Manager) RepoOfSpec(ctx context.Context, s Spec) string {
	path := m.PathOf(s)
	if _, err := os.Stat(filepath.Join(path, ".git")); err != nil {
		return ""
	}
	common, err := git(ctx, path, "rev-parse", "--path-format=absolute", "--git-common-dir")
	if err != nil {
		return ""
	}
	return filepath.Dir(common)
}

// Exists reports whether the duty already has a worktree.
func (m *Manager) Exists(s Spec) bool {
	_, err := os.Stat(filepath.Join(m.PathOf(s), ".git"))
	return err == nil
}

// Ensure answers the duty's worktree, creating it when it does not exist yet: from the duty's branch
// if there is one (a snapshot left by another machine is restored on top), else a new branch from
// its open pull request (ByPR), else from the latest base. A new worktree takes the board's caches, gets the linked folder's untracked files
// the profile names, and runs prep when its inputs differ from what the caches were built from.
//
// The base is the remote's, as just fetched — never the linked folder's own branch, which is the
// person's and may be far behind; Ensure leaves it where it is. A remote that cannot be fetched is an
// error, not a reason to start the duty from whatever was fetched last.
func (m *Manager) Ensure(ctx context.Context, s Spec) (path string, created bool, err error) {
	if !safeID.MatchString(s.Board) || !safeID.MatchString(s.DutyID) || (s.Name != "" && !safeID.MatchString(s.Name)) {
		return "", false, fmt.Errorf("refusing a worktree for board %q duty %q", s.Board, s.DutyID)
	}
	if m.Exists(s) {
		path = m.PathOf(s)
		return path, false, m.prepIfNeeded(ctx, s, path, false)
	}
	// Under Root, whatever Earlier holds by that name: nothing new is made there.
	path = filepath.Join(m.Root, s.Board, s.DutyID+suffix(s))
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return "", false, err
	}
	if err := m.addWorktree(ctx, s, path); err != nil {
		return "", false, err
	}
	return path, true, m.prepareNew(ctx, s, path)
}

// addWorktree makes the duty's worktree at path from the freshly fetched base, one duty at a time
// per linked folder: duties starting together would otherwise fetch into the same refs at once, and
// each `worktree add -b` writes its branch's upstream to the one .git/config — either collision fails
// a start. Prep, which can take minutes, runs after, outside the lock.
func (m *Manager) addWorktree(ctx context.Context, s Spec, path string) error {
	unlock, err := m.lockRepo(ctx, s.Repo)
	if err != nil {
		return err
	}
	defer unlock()

	remote := Remote(ctx, s.Repo)
	if remote != "" {
		if err := m.fetch(ctx, s, remote); err != nil {
			return err
		}
		if s.Base == "" {
			m.learnRemoteHead(ctx, s.Repo, remote)
		}
	}
	base := s.Base
	if base == "" {
		base = DefaultBranch(ctx, s.Repo, remote)
	}
	baseRef := base
	if remote != "" {
		baseRef = remote + "/" + base
	}

	if _, err := git(ctx, s.Repo, "rev-parse", "--verify", "--quiet", "refs/heads/"+s.Branch()); err == nil {
		if _, err := git(ctx, s.Repo, "worktree", "add", path, s.Branch()); err != nil {
			return err
		}
		// A snapshot is the branch's head plus edits made on it: moving the branch under one would
		// turn everything the base changed since into edits that undo it.
		if remote != "" && !m.restoreSnapshot(ctx, s, path, remote) {
			m.catchUp(ctx, s, path, baseRef)
		}
		return nil
	}
	// The folder may be left from a worktree git no longer knows about; clear it so add can work.
	_, _ = git(ctx, s.Repo, "worktree", "prune")
	from, tip, carry := baseRef, "", false
	if s.ByPR && remote != "" {
		if tip, carry, err = m.carryOn(ctx, s, remote, baseRef); err != nil {
			return fmt.Errorf("could not read the branch of this duty's pull request: %s", s.maskOutput(err.Error()))
		}
		if carry {
			from = tip
		}
	}
	if _, err := git(ctx, s.Repo, "worktree", "add", "-b", s.Branch(), path, from); err != nil {
		return err
	}
	restored := remote != "" && m.restoreSnapshot(ctx, s, path, remote)
	if s.ByPR && remote != "" {
		return m.beginPR(ctx, s, path, baseRef, tip, carry, restored)
	}
	return nil
}

// lockRepo waits for the linked folder repo to be free of other duties' worktree making, or for ctx
// to end, and answers how to free it again.
func (m *Manager) lockRepo(ctx context.Context, repo string) (unlock func(), err error) {
	m.mu.Lock()
	if m.repos == nil {
		m.repos = make(map[string]chan struct{})
	}
	key := filepath.Clean(repo)
	turn, ok := m.repos[key]
	if !ok {
		turn = make(chan struct{}, 1)
		m.repos[key] = turn
	}
	m.mu.Unlock()
	select {
	case turn <- struct{}{}:
		return func() { <-turn }, nil
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}

// fetchAttempts and fetchRetryDelay bound how long a new worktree waits for its remote: a moment's
// network trouble is tried again, a remote that stays unreachable is reported.
var (
	fetchAttempts   = 3
	fetchRetryDelay = 2 * time.Second
)

// fetch brings the linked folder's view of the remote up to date before a worktree is made from it.
// Starting from what was fetched last would build the duty on code the remote may have moved past,
// and nobody would know; so when every attempt fails, the error says so and no worktree is made.
func (m *Manager) fetch(ctx context.Context, s Spec, remote string) error {
	var err error
	for attempt := 1; ; attempt++ {
		if _, err = git(ctx, s.Repo, "fetch", "--quiet", remote); err == nil {
			return nil
		}
		if attempt == fetchAttempts {
			break
		}
		m.logf("fetching %s failed (attempt %d of %d), trying again: %v", remote, attempt, fetchAttempts, err)
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(fetchRetryDelay * time.Duration(attempt)):
		}
	}
	// The remote's URL can carry a token, and git's message names the URL.
	return fmt.Errorf("could not fetch from remote %q after %d attempts, so no worktree was made from a base that may be out of date: %s",
		remote, fetchAttempts, s.maskOutput(err.Error()))
}

// learnRemoteHead records which branch is the remote's default when the clone has no record of it —
// a clone made with `git init` and `remote add`, or one whose record was deleted. Without it,
// DefaultBranch falls back to the linked folder's current branch, which may be a person's feature
// branch. Best-effort: a remote that will not say leaves that fallback in place.
func (m *Manager) learnRemoteHead(ctx context.Context, repo, remote string) {
	if _, err := git(ctx, repo, "symbolic-ref", "--quiet", "refs/remotes/"+remote+"/HEAD"); err == nil {
		return
	}
	if _, err := git(ctx, repo, "remote", "set-head", remote, "--auto"); err != nil {
		m.logf("could not learn the default branch of %s: %v", remote, err)
	}
}

// catchUp fast-forwards a duty branch a worktree was just made from to the fresh base, so a branch
// with no commits of its own starts from the latest code: nothing on it can be lost. A branch with
// commits the base lacks cannot fast-forward, and keeps them as they are — integration rebases them
// onto the base when they land.
func (m *Manager) catchUp(ctx context.Context, s Spec, path, baseRef string) {
	if _, err := git(ctx, path, "merge", "--ff-only", "--quiet", baseRef); err != nil {
		m.logf("%s stays where it is, with commits %s does not have: %v", s.Branch(), baseRef, err)
	}
}

func (m *Manager) prepareNew(ctx context.Context, s Spec, path string) error {
	m.takeCaches(s, path)
	if err := m.copyFiles(s, path); err != nil {
		return err
	}
	return m.prepIfNeeded(ctx, s, path, true)
}

func (m *Manager) prepHash(s Spec, path string) string {
	h := sha256.New()
	fmt.Fprintln(h, s.Prep)
	for _, in := range s.PrepInputs {
		b, _ := os.ReadFile(filepath.Join(path, filepath.FromSlash(in)))
		fmt.Fprintf(h, "%s\x00%x\n", in, sha256.Sum256(b))
	}
	return hex.EncodeToString(h.Sum(nil))
}

func (m *Manager) prepIfNeeded(ctx context.Context, s Spec, path string, fresh bool) error {
	if s.Prep == "" {
		return nil
	}
	want := m.prepHash(s, path)
	var have meta
	if b, err := os.ReadFile(m.metaPath(s)); err == nil {
		_ = json.Unmarshal(b, &have)
	}
	if have.PrepHash == "" && fresh {
		// A fresh worktree inherits whatever the caches were last prepared for.
		if b, err := os.ReadFile(filepath.Join(m.cacheDir(s), "meta.json")); err == nil {
			_ = json.Unmarshal(b, &have)
		}
	}
	if have.PrepHash == want || s.PrepLater {
		return nil
	}
	m.logf("prep: %s", s.Prep)
	out, err := Shell(ctx, path, s.Prep, m.environ())
	m.logf("%s", out)
	if err != nil {
		return &PrepError{Command: s.maskOutput(s.Prep), Output: tail(s.maskOutput(out), 2000), Err: err}
	}
	return m.writeMeta(s, meta{PrepHash: want})
}

// PrepError is a worktree that was made but whose prep command failed. The worktree is usable; what
// prep should have done is not there yet, and prep runs again next time.
type PrepError struct {
	Command, Output string
	Err             error
}

func (e *PrepError) Error() string {
	return fmt.Sprintf("preparing the worktree (%s) failed: %v\n%s", e.Command, e.Err, e.Output)
}

func (e *PrepError) Unwrap() error { return e.Err }

func (m *Manager) writeMeta(s Spec, v meta) error {
	p := m.metaPath(s)
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		return err
	}
	b, _ := json.Marshal(v)
	return os.WriteFile(p, b, 0o644)
}

// cacheName flattens a project path into one folder name under .cache.
func cacheName(p string) string { return strings.ReplaceAll(p, "/", "__") }

func (m *Manager) takeCaches(s Spec, path string) {
	for _, c := range s.Cache {
		from := filepath.Join(m.cacheDir(s), cacheName(c))
		if _, err := os.Stat(from); err != nil {
			continue
		}
		to := filepath.Join(path, filepath.FromSlash(c))
		if _, err := os.Stat(to); err == nil {
			continue // the checkout already has one (it is tracked, or a snapshot brought it)
		}
		if err := os.MkdirAll(filepath.Dir(to), 0o755); err == nil {
			if err := os.Rename(from, to); err == nil {
				m.logf("cache: took %s", c)
			}
		}
	}
}

// returnCaches moves a finished duty's caches back for the next one. A cache already waiting there
// came from a duty that finished more recently, and is kept.
func (m *Manager) returnCaches(s Spec, path string) {
	moved := false
	for _, c := range s.Cache {
		from := filepath.Join(path, filepath.FromSlash(c))
		if _, err := os.Stat(from); err != nil {
			continue
		}
		to := filepath.Join(m.cacheDir(s), cacheName(c))
		if _, err := os.Stat(to); err == nil {
			continue
		}
		if err := os.MkdirAll(filepath.Dir(to), 0o755); err == nil && os.Rename(from, to) == nil {
			moved = true
		}
	}
	if moved {
		if b, err := os.ReadFile(m.metaPath(s)); err == nil {
			_ = os.WriteFile(filepath.Join(m.cacheDir(s), "meta.json"), b, 0o644)
		}
	}
}

func (m *Manager) copyFiles(s Spec, path string) error {
	if s.CopyFrom == "" {
		return nil
	}
	for _, c := range s.Copy {
		from := filepath.Join(s.CopyFrom, filepath.FromSlash(c))
		info, err := os.Stat(from)
		if err != nil {
			m.logf("copy: %s is not in %s, skipped", c, s.CopyFrom)
			continue
		}
		to := filepath.Join(path, filepath.FromSlash(c))
		if info.IsDir() {
			if err := os.CopyFS(to, os.DirFS(from)); err != nil && !errors.Is(err, os.ErrExist) {
				return fmt.Errorf("copying %s: %w", c, err)
			}
			continue
		}
		b, err := os.ReadFile(from)
		if err != nil {
			return err
		}
		if err := os.MkdirAll(filepath.Dir(to), 0o755); err != nil {
			return err
		}
		if err := os.WriteFile(to, b, info.Mode().Perm()); err != nil {
			return err
		}
	}
	return nil
}

// Remove deletes a finished duty's worktree and branch, after handing its caches back. keepBranch
// leaves the branch — for a repository with no remote, where that branch is the work.
func (m *Manager) Remove(ctx context.Context, s Spec, keepBranch bool) error {
	path, meta := m.PathOf(s), m.metaPath(s) // the meta's place follows the worktree's, which goes now
	if m.Exists(s) {
		m.returnCaches(s, path)
		if _, err := git(ctx, s.Repo, "worktree", "remove", "--force", path); err != nil {
			m.logf("worktree remove: %v", err)
			_ = os.RemoveAll(path)
			_, _ = git(ctx, s.Repo, "worktree", "prune")
		}
	}
	if !keepBranch {
		_, _ = git(ctx, s.Repo, "branch", "-D", s.Branch())
		if remote := Remote(ctx, s.Repo); remote != "" {
			// The snapshot ref, if one was ever pushed. Best-effort: a remote that refuses leaves a
			// ref nothing reads again.
			_, _ = git(ctx, s.Repo, "push", "--quiet", remote, ":refs/dutyboard/wip/"+s.DutyID)
		}
	}
	for _, kind := range []string{"start", "seen", "pushed"} {
		_ = setRef(ctx, s.Repo, s.prRef(kind), "")
	}
	_ = os.Remove(meta)
	return nil
}

// Snapshot pushes the worktree's whole state — committed, staged, modified and untracked, minus what
// .gitignore excludes — to refs/dutyboard/wip/<duty> on the remote, without moving the branch. It is
// how another machine resumes a parked duty whose folder is on this one.
func (m *Manager) Snapshot(ctx context.Context, s Spec, mask *redact.Masker) error {
	path := m.PathOf(s)
	remote := Remote(ctx, s.Repo)
	if remote == "" {
		return nil
	}
	head, err := commitID(ctx, path, "HEAD")
	if err != nil {
		return err
	}
	index, err := os.CreateTemp("", "dutyboard-index-*")
	if err != nil {
		return err
	}
	index.Close()
	defer os.Remove(index.Name())
	env := []string{"GIT_INDEX_FILE=" + index.Name()}
	if _, err := gitEnv(ctx, path, env, "read-tree", head); err != nil {
		return err
	}
	if _, err := gitEnv(ctx, path, env, "add", "-A"); err != nil {
		return err
	}
	tree, err := gitEnv(ctx, path, env, "write-tree")
	if err != nil {
		return err
	}
	commit, err := gitEnv(ctx, path, []string{
		"GIT_AUTHOR_NAME=dutyboard", "GIT_AUTHOR_EMAIL=dutyboard@localhost",
		"GIT_COMMITTER_NAME=dutyboard", "GIT_COMMITTER_EMAIL=dutyboard@localhost",
	}, "commit-tree", tree, "-p", head, "-m", "wip: "+s.DutyID)
	if err != nil {
		return err
	}
	if err := scanSecrets(ctx, path, baseRef(ctx, s, remote), commit, mask); err != nil {
		return fmt.Errorf("checking the snapshot: %w", err)
	}
	_, err = git(ctx, path, "--no-replace-objects", "push", "--quiet", "--no-follow-tags", "--force", remote, commit+":refs/dutyboard/wip/"+s.DutyID)
	return err
}

// restoreSnapshot puts back the state another machine left the duty's worktree in, and answers
// whether there was a snapshot to restore.
func (m *Manager) restoreSnapshot(ctx context.Context, s Spec, path, remote string) bool {
	ref := "refs/dutyboard/wip/" + s.DutyID
	if _, err := git(ctx, path, "fetch", "--quiet", remote, "+"+ref+":"+ref); err != nil {
		return false // no snapshot: the common case
	}
	if _, err := git(ctx, path, "restore", "--source="+ref, "--worktree", "--", "."); err != nil {
		m.logf("restoring the snapshot of %s failed: %v", s.DutyID, err)
		return true // there is one, half restored: the branch must not move under it
	}
	m.logf("restored the snapshot another machine left for %s", s.DutyID)
	return true
}

func tail(s string, n int) string {
	if len(s) <= n {
		return s
	}
	return "…" + s[len(s)-n:]
}

// Handing is what a duty's worktree holds at the moment one role passes it to the next.
type Handing struct {
	Dirty     string   // `git status --porcelain`: what is not committed, "" when clean
	Commit    string   // HEAD
	Changed   []string // every file the duty has changed against where it started, committed or not
	Unchanged bool     // clean, with no commits ahead of the base branch
}

// Handing reads the state of a duty's worktree for a handoff.
func (m *Manager) Handing(ctx context.Context, s Spec) (Handing, error) {
	path := m.PathOf(s)
	if !m.Exists(s) {
		return Handing{}, fmt.Errorf("duty %s has no worktree", s.DutyID)
	}
	dirty, statusErr := git(ctx, path, "status", "--porcelain", "--untracked-files=normal")
	commit, _ := git(ctx, path, "rev-parse", "HEAD")
	h := Handing{Dirty: dirty, Commit: commit}
	remote := Remote(ctx, s.Repo)
	base := s.Base
	if base == "" {
		base = DefaultBranch(ctx, s.Repo, remote)
	}
	if remote != "" {
		base = remote + "/" + base
	}
	// Against the point the duty's branch left the base, so what others landed since is not counted; or
	// where it started in a pull request it carries on, so neither is what that already held.
	fork, err := s.startOf(ctx, path), error(nil)
	if fork == "" {
		fork, err = git(ctx, path, "merge-base", base, "HEAD")
	}
	if err == nil && fork != "" {
		h.Unchanged = statusErr == nil && h.Dirty == "" && h.Commit == fork
		if out, err := git(ctx, path, "diff", "--name-only", fork); err == nil && out != "" {
			h.Changed = strings.Split(out, "\n")
		}
	}
	for _, line := range strings.Split(h.Dirty, "\n") {
		// Untracked files are in the status and not in the diff.
		if strings.HasPrefix(line, "?? ") {
			h.Changed = append(h.Changed, strings.Trim(strings.TrimPrefix(line, "?? "), `"`))
		}
	}
	return h, ctx.Err()
}

// Test runs a project command in a duty's worktree with the environment the board's commands get,
// answering the tail of its output.
func (m *Manager) Test(ctx context.Context, s Spec, command string) (string, error) {
	return m.testAt(ctx, s, m.PathOf(s), command)
}

func (m *Manager) testAt(ctx context.Context, s Spec, path, command string) (string, error) {
	out, err := Shell(ctx, path, command, m.environ())
	return tail(s.maskOutput(out), 4000), err
}
