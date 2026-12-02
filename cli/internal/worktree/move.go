package worktree

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strings"
)

// worktreeName is the name of a folder Ensure makes, or the daemon makes for a duty of a board with no
// repository: the duty's id, and "@<repo>" for one of the board's other repositories.
var worktreeName = regexp.MustCompile(`^[A-Za-z0-9_-][A-Za-z0-9._-]*(@[A-Za-z0-9._-]+)?$`)

// Moved is a worktree MoveEarlier moved: its board, and its folder's name.
type Moved struct{ Board, Name string }

// Duty is the duty the moved worktree is of.
func (mv Moved) Duty() string {
	duty, _, _ := strings.Cut(mv.Name, "@")
	return duty
}

// MoveEarlier moves what is still under Earlier to its place under Root: a worktree with `git worktree
// move`, which keeps git's own record of where it is right; the folder of a duty on a board with no
// repository, and the caches handed between duties, as they are.
//
// It leaves where it is, for a later call, the worktree of a duty busy says a session is working, and
// one any process on this machine is working in, as far as it can tell: what a session holds is not
// moved from under it. So is anything that will not move — a worktree with submodules, which git
// refuses to move; a folder Windows holds open; a name already taken under Root — which is logged. A
// folder the moves empty is removed, Earlier included, so a call with nothing left to move costs one
// look. It answers what it moved, and how many worktrees it left.
//
// It is safe to call again at any time: what moved is no longer under Earlier, and Path and PathOf
// find what is left where it is meanwhile.
func (m *Manager) MoveEarlier(ctx context.Context, busy func(duty string) bool) (moved []Moved, left int) {
	if m.Earlier == "" {
		return nil, 0
	}
	boards, err := os.ReadDir(m.Earlier)
	if err != nil {
		return nil, 0 // nothing was ever made there, or nothing is left
	}
	working := workingDirs()
	for _, b := range boards {
		if !b.IsDir() || !safeID.MatchString(b.Name()) {
			continue
		}
		bm, bl := m.moveBoard(ctx, b.Name(), busy, working)
		moved, left = append(moved, bm...), left+bl
	}
	_ = os.Remove(m.Earlier) // only once it is empty
	return moved, left
}

// moveBoard moves one board's worktrees and caches from Earlier to Root.
func (m *Manager) moveBoard(ctx context.Context, board string, busy func(string) bool, working []string) (moved []Moved, left int) {
	from := filepath.Join(m.Earlier, board)
	entries, err := os.ReadDir(from)
	if err != nil {
		return nil, 0
	}
	for _, e := range entries {
		name := e.Name()
		mv := Moved{Board: board, Name: name}
		switch {
		case !e.IsDir() || name == ".meta":
		case strings.HasPrefix(name, ".cache"):
			m.moveCache(board, name)
		case !worktreeName.MatchString(name):
		case busy(mv.Duty()) || inUseBy(working, filepath.Join(from, name)):
			left++
		default:
			if err := m.moveOne(ctx, board, name); err != nil {
				m.logf("moving the worktree %s out of the daemon's home: %v — it is worked where it is until it can move", filepath.Join(from, name), err)
				left++
				continue
			}
			moved = append(moved, mv)
		}
	}
	m.removeStaleMeta(board)
	// Only once they are empty: what was prepared in what is still here stays with it.
	_ = os.Remove(filepath.Join(from, ".meta"))
	_ = os.Remove(from)
	return moved, left
}

// removeStaleMeta removes what Earlier records as prepared in worktrees that are no longer there.
func (m *Manager) removeStaleMeta(board string) {
	dir := filepath.Join(m.Earlier, board, ".meta")
	entries, err := os.ReadDir(dir)
	if err != nil {
		return
	}
	for _, e := range entries {
		name, ok := strings.CutSuffix(e.Name(), ".json")
		if !ok || !worktreeName.MatchString(name) {
			continue
		}
		if _, err := os.Lstat(filepath.Join(m.Earlier, board, name)); errors.Is(err, os.ErrNotExist) {
			_ = os.Remove(filepath.Join(dir, e.Name()))
		}
	}
}

// moveOne moves one worktree, or one folder of a board with no repository, from Earlier to Root.
func (m *Manager) moveOne(ctx context.Context, board, name string) error {
	from, to := filepath.Join(m.Earlier, board, name), filepath.Join(m.Root, board, name)
	if _, err := os.Lstat(to); err == nil {
		return fmt.Errorf("%s is already there", to)
	}
	if err := os.MkdirAll(filepath.Dir(to), 0o755); err != nil {
		return err
	}
	if _, err := os.Lstat(filepath.Join(from, ".git")); errors.Is(err, os.ErrNotExist) {
		// A duty's folder on a board with no repository: nothing but the folder knows where it is.
		return os.Rename(from, to)
	}
	// From the clone, not from inside the worktree: Windows does not move the folder a process is in.
	common, err := git(ctx, from, "rev-parse", "--path-format=absolute", "--git-common-dir")
	if err != nil {
		return err
	}
	if _, err := git(ctx, filepath.Dir(common), "worktree", "move", from, to); err != nil {
		return err
	}
	return nil
}

// moveCache moves a board's cache from Earlier to Root, unless Root has one already: that one came
// from a duty that finished since, and the one under Earlier, which nothing takes again, is removed.
func (m *Manager) moveCache(board, name string) {
	from, to := filepath.Join(m.Earlier, board, name), filepath.Join(m.Root, board, name)
	if _, err := os.Lstat(to); err == nil {
		if err := os.RemoveAll(from); err != nil {
			m.logf("removing %s, which %s replaced: %v", from, to, err)
		}
		return
	}
	if err := os.MkdirAll(filepath.Dir(to), 0o755); err != nil {
		m.logf("moving %s: %v", from, err)
		return
	}
	if err := os.Rename(from, to); err != nil {
		m.logf("moving %s: %v", from, err)
	}
}

// inUseBy reports whether one of the folders processes are working in is dir or inside it.
func inUseBy(working []string, dir string) bool {
	if resolved, err := filepath.EvalSymlinks(dir); err == nil {
		dir = resolved
	}
	for _, w := range working {
		if w == dir || strings.HasPrefix(w, dir+string(filepath.Separator)) {
			return true
		}
	}
	return false
}
