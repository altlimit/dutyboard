package worktree

import (
	"bytes"
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"
)

// Worktrees an older dutyboard made in the daemon's home move to the root, once, with everything in
// them and git's own record of them; one a session is working in waits for the next call, and is worked
// where it is meanwhile.
func TestWorktreesMoveOutOfTheEarlierFolder(t *testing.T) {
	ctx := context.Background()
	linked, _ := repoWithRemote(t)
	other, _ := repoWithRemote(t)
	home := filepath.Join(t.TempDir(), "home", "worktrees")
	root := filepath.Join(t.TempDir(), "projects", "_worktrees")
	spec := func(duty string) Spec {
		return Spec{Repo: linked, Board: "game", DutyID: duty, Prep: "echo prepared >> .prep-count", PrepInputs: []string{"app.txt"}, Cache: []string{"node_modules"}}
	}
	cli := Spec{Repo: other, Board: "game", DutyID: "duty_A", Name: "cli"}

	// What an older dutyboard left: two duties' worktrees, one with a second repository's, uncommitted
	// and untracked work, a cache, and the folder of a duty on a board with no repository.
	older := &Manager{Root: home}
	a, _, err := older.Ensure(ctx, spec("duty_A"))
	if err != nil {
		t.Fatal(err)
	}
	commitIn(t, a, "app.txt", "one\ntwo\nthree\nfour\n", "work")
	write(t, filepath.Join(a, "half-done.txt"), "not committed\n")
	write(t, filepath.Join(a, "app.txt"), "one\ntwo\nthree\nfour\nfive\n")
	if _, _, err := older.Ensure(ctx, cli); err != nil {
		t.Fatal(err)
	}
	if _, _, err := older.Ensure(ctx, spec("duty_B")); err != nil {
		t.Fatal(err)
	}
	write(t, filepath.Join(home, "game", ".cache", "node_modules", "dep.js"), "cached\n")
	write(t, filepath.Join(home, "errands", "duty_F", "in", "scan.txt"), "a person's file\n")

	m := &Manager{Root: root, Earlier: home}
	if got := m.PathOf(spec("duty_A")); got != a {
		t.Fatalf("before it moves, the worktree is worked where it is, not at %s", got)
	}
	busy := map[string]bool{"duty_B": true}
	moved, left := m.MoveEarlier(ctx, func(duty string) bool { return busy[duty] })

	want := []Moved{{"errands", "duty_F"}, {"game", "duty_A"}, {"game", "duty_A@cli"}}
	if !slices.Equal(moved, want) || left != 1 {
		t.Fatalf("moved %v, left %d; want %v and the busy one left", moved, left, want)
	}
	a2 := filepath.Join(root, "game", "duty_A")
	if m.PathOf(spec("duty_A")) != a2 || m.PathOf(cli) != filepath.Join(root, "game", "duty_A@cli") || m.Path("errands", "duty_F") != filepath.Join(root, "errands", "duty_F") {
		t.Fatalf("moved worktrees are not found where they went: %s", m.PathOf(spec("duty_A")))
	}
	if _, err := os.Stat(a); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("the worktree is still in the daemon's home: %v", err)
	}
	if read(t, filepath.Join(a2, "half-done.txt")) != "not committed\n" || read(t, filepath.Join(a2, "app.txt")) != "one\ntwo\nthree\nfour\nfive\n" ||
		must(t, ctx, a2, "log", "-1", "--format=%s") != "work" || must(t, ctx, a2, "symbolic-ref", "--short", "HEAD") != "duty/duty_A" {
		t.Fatal("the worktree did not keep its work, its commits or its branch")
	}
	// git names them its own way — on Windows with forward slashes and long names — so as folders.
	if listed, want := worktreesOf(t, ctx, linked), []string{linked, a2, filepath.Join(home, "game", "duty_B")}; !sameFolders(listed, want) {
		t.Fatalf("git does not know where the worktree went: it lists %q, not %q", listed, want)
	}
	if read(t, filepath.Join(root, "errands", "duty_F", "in", "scan.txt")) != "a person's file\n" {
		t.Fatal("the folder of a duty with no repository lost its files")
	}
	if read(t, filepath.Join(root, "game", ".cache", "node_modules", "dep.js")) != "cached\n" {
		t.Fatal("the board's cache did not move with its worktrees")
	}
	if repo := m.RepoOfSpec(ctx, spec("duty_A")); !samePath(repo, linked) {
		t.Fatalf("the moved worktree belongs to %q", repo)
	}

	// The one left is worked where it is; nothing new is made in the daemon's home.
	if path, created, err := m.Ensure(ctx, spec("duty_B")); err != nil || created || path != filepath.Join(home, "game", "duty_B") {
		t.Fatalf("the worktree left behind is not worked where it is: %s, created %v, %v", path, created, err)
	}
	if path, created, err := m.Ensure(ctx, spec("duty_C")); err != nil || !created || path != filepath.Join(root, "game", "duty_C") {
		t.Fatalf("a new worktree is made at %s, created %v, %v", path, created, err)
	}

	// What was built in a moved worktree may name its old folder: it is prepared again, once.
	if _, created, err := m.Ensure(ctx, spec("duty_A")); err != nil || created {
		t.Fatalf("created %v, %v", created, err)
	}
	if n := strings.Count(read(t, filepath.Join(a2, ".prep-count")), "prepared"); n != 2 {
		t.Fatalf("prep ran %d times in the moved worktree, want once before and once after", n)
	}
	if _, _, err := m.Ensure(ctx, spec("duty_A")); err != nil {
		t.Fatal(err)
	}
	if n := strings.Count(read(t, filepath.Join(a2, ".prep-count")), "prepared"); n != 2 {
		t.Fatalf("prep ran again with nothing changed: %d", n)
	}

	// Once the session is done with it, the next call moves the last one, and the daemon's home has
	// no worktrees folder left.
	busy["duty_B"] = false
	if moved, left := m.MoveEarlier(ctx, func(duty string) bool { return busy[duty] }); !slices.Equal(moved, []Moved{{"game", "duty_B"}}) || left != 0 {
		t.Fatalf("second call moved %v, left %d", moved, left)
	}
	if _, err := os.Stat(home); !errors.Is(err, os.ErrNotExist) {
		entries, _ := os.ReadDir(filepath.Join(home, "game"))
		t.Fatalf("the earlier folder is still there: %v %v", err, entries)
	}
	if moved, left := m.MoveEarlier(ctx, func(string) bool { return false }); moved != nil || left != 0 {
		t.Fatalf("a call with nothing left moved %v, left %d", moved, left)
	}

	// A finished duty's worktree goes from where it went, branch and all.
	if err := m.Remove(ctx, spec("duty_A"), false); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(a2); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("the moved worktree was not removed")
	}
	if _, err := git(ctx, linked, "rev-parse", "--verify", "refs/heads/duty/duty_A"); err == nil {
		t.Fatal("the moved worktree's branch was not removed")
	}
}

// A worktree that will not move — git refuses a locked one, as it does one with submodules — is
// logged, left, and worked where it is.
func TestAWorktreeThatWillNotMoveIsWorkedWhereItIs(t *testing.T) {
	ctx := context.Background()
	linked, _ := repoWithRemote(t)
	home := filepath.Join(t.TempDir(), "worktrees")
	older := &Manager{Root: home}
	path, _, err := older.Ensure(ctx, Spec{Repo: linked, Board: "game", DutyID: "duty_L"})
	if err != nil {
		t.Fatal(err)
	}
	must(t, ctx, linked, "worktree", "lock", path)

	var log bytes.Buffer
	m := &Manager{Root: filepath.Join(t.TempDir(), "_worktrees"), Earlier: home, Log: &log}
	for range 2 {
		if moved, waiting := m.MoveEarlier(ctx, func(string) bool { return false }); len(moved) != 0 || waiting != 0 {
			t.Fatalf("moved %v, %d waiting", moved, waiting)
		}
	}
	if n := strings.Count(log.String(), "could not move "+path); n != 1 {
		t.Fatalf("said %d times that it would not move: %q", n, log.String())
	}
	if got := m.PathOf(Spec{Board: "game", DutyID: "duty_L"}); got != path {
		t.Fatalf("the worktree that would not move is looked for at %s", got)
	}

	must(t, ctx, linked, "worktree", "unlock", path)
	if moved, waiting := m.MoveEarlier(ctx, func(string) bool { return false }); len(moved) != 1 || waiting != 0 {
		t.Fatalf("once it can, it moves: moved %v, %d waiting", moved, waiting)
	}
}

// A worktree a process is working in — a shell left open there, or a session of a daemon that died
// without stopping it — is not moved from under it.
func TestAWorktreeAProcessWorksInIsNotMovedFromUnderIt(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("only Linux says which folder a process works in without another program")
	}
	ctx := context.Background()
	linked, _ := repoWithRemote(t)
	home := filepath.Join(t.TempDir(), "worktrees")
	older := &Manager{Root: home}
	path, _, err := older.Ensure(ctx, Spec{Repo: linked, Board: "game", DutyID: "duty_U"})
	if err != nil {
		t.Fatal(err)
	}
	sleeper := exec.Command("sleep", "60")
	sleeper.Dir = path
	if err := sleeper.Start(); err != nil {
		t.Fatal(err)
	}
	defer sleeper.Process.Kill()

	m := &Manager{Root: filepath.Join(t.TempDir(), "_worktrees"), Earlier: home}
	if moved, left := m.MoveEarlier(ctx, func(string) bool { return false }); len(moved) != 0 || left != 1 {
		t.Fatalf("a worktree a process works in moved: %v, left %d", moved, left)
	}
	if _, err := os.Stat(filepath.Join(path, ".git")); err != nil {
		t.Fatalf("the worktree in use is not where it was: %v", err)
	}

	_ = sleeper.Process.Kill()
	_ = sleeper.Wait()
	if moved, left := m.MoveEarlier(ctx, func(string) bool { return false }); len(moved) != 1 || left != 0 {
		t.Fatalf("once nothing works in it, it moves: %v, left %d", moved, left)
	}
}

// A machine whose projects root moves keeps each duty under way in the worktrees it was made in, where
// its record says, with its commits and uncommitted work, and removes them from there when it ends.
// Only new duties go under the new root.
func TestADutyKeepsItsWorktreesWhenTheRootMoves(t *testing.T) {
	ctx := context.Background()
	linked, _ := repoWithRemote(t)
	other, _ := repoWithRemote(t)
	oldRoot, newRoot := filepath.Join(t.TempDir(), "old", "_worktrees"), filepath.Join(t.TempDir(), "new", "_worktrees")
	main, cli := Spec{Repo: linked, Board: "game", DutyID: "duty_K"}, Spec{Repo: other, Board: "game", DutyID: "duty_K", Name: "cli"}

	before := &Manager{Root: oldRoot}
	path, _, err := before.Ensure(ctx, main)
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err := before.Ensure(ctx, cli); err != nil {
		t.Fatal(err)
	}
	commitIn(t, path, "app.txt", "one\ntwo\nthree\nfour\n", "the builder's commit")
	write(t, filepath.Join(path, "half-done.txt"), "not committed\n")

	recorded := map[string]string{"duty_K": path}
	m := &Manager{Root: newRoot, Recorded: func(board, duty string) string {
		if board != "game" {
			return ""
		}
		return recorded[duty]
	}}
	if got, created, err := m.Ensure(ctx, main); err != nil || created || got != path {
		t.Fatalf("after the root moved, the duty got %s (created %v, %v), not its worktree at %s", got, created, err, path)
	}
	if got := m.PathOf(cli); got != filepath.Join(oldRoot, "game", "duty_K@cli") {
		t.Fatalf("its other repository's worktree is looked for at %s", got)
	}
	if !samePath(m.RepoOf(ctx, "game", "duty_K"), linked) || read(t, filepath.Join(path, "half-done.txt")) != "not committed\n" ||
		must(t, ctx, path, "log", "-1", "--format=%s") != "the builder's commit" {
		t.Fatal("the duty's worktree lost its clone, its commit or its uncommitted work")
	}
	if got, created, err := m.Ensure(ctx, Spec{Repo: linked, Board: "game", DutyID: "duty_N"}); err != nil || !created || got != filepath.Join(newRoot, "game", "duty_N") {
		t.Fatalf("a new duty went to %s, created %v, %v", got, created, err)
	}

	for _, s := range []Spec{main, cli} {
		if err := m.Remove(ctx, s, false); err != nil {
			t.Fatal(err)
		}
	}
	for _, p := range []string{path, filepath.Join(oldRoot, "game", "duty_K@cli")} {
		if _, err := os.Stat(p); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("%s was not removed when its duty ended: %v", p, err)
		}
	}
	if _, err := git(ctx, linked, "rev-parse", "--verify", "refs/heads/duty/duty_K"); err == nil {
		t.Fatal("the ended duty's branch is still there")
	}
	// A record naming a folder that is gone, or no folder, finds nothing there.
	recorded["duty_K"] = path
	if got := m.PathOf(main); got != filepath.Join(newRoot, "game", "duty_K") {
		t.Fatalf("a recorded worktree that is gone is looked for at %s", got)
	}
}

// When the root is on another disk nothing can be renamed into it: each worktree is worked where it is
// until its duty ends, said so once — not again after every session — and the earlier caches, which
// nothing takes from there any more, are removed.
func TestAcrossDisksWorktreesStayAndAreSaidToOnce(t *testing.T) {
	was := sameDisk
	sameDisk = func(string, string) bool { return false }
	t.Cleanup(func() { sameDisk = was })
	ctx := context.Background()
	linked, _ := repoWithRemote(t)
	home := filepath.Join(t.TempDir(), "worktrees")
	older := &Manager{Root: home}
	path, _, err := older.Ensure(ctx, Spec{Repo: linked, Board: "game", DutyID: "duty_X"})
	if err != nil {
		t.Fatal(err)
	}
	write(t, filepath.Join(home, "game", ".cache", "node_modules", "dep.js"), "cached\n")

	var log bytes.Buffer
	m := &Manager{Root: filepath.Join(t.TempDir(), "_worktrees"), Earlier: home, Log: &log}
	for range 3 {
		if moved, waiting := m.MoveEarlier(ctx, func(string) bool { return false }); len(moved) != 0 || waiting != 0 {
			t.Fatalf("moved %v, %d waiting, across disks", moved, waiting)
		}
	}
	if n := strings.Count(log.String(), path); n != 1 || !strings.Contains(log.String(), "stays where it is until its duty ends") {
		t.Fatalf("said %d times: %q", n, log.String())
	}
	if m.PathOf(Spec{Board: "game", DutyID: "duty_X"}) != path || !exists(filepath.Join(path, ".git")) {
		t.Fatal("the worktree is not worked where it is")
	}
	if exists(filepath.Join(home, "game", ".cache")) {
		t.Fatal("the cache nothing takes again is still in the daemon's home")
	}
}

// worktreesOf is the folders git lists as repo's worktrees, the repository's own first.
func worktreesOf(t *testing.T, ctx context.Context, repo string) []string {
	t.Helper()
	var dirs []string
	for _, line := range strings.Split(must(t, ctx, repo, "worktree", "list", "--porcelain"), "\n") {
		if dir, ok := strings.CutPrefix(line, "worktree "); ok {
			dirs = append(dirs, dir)
		}
	}
	return dirs
}

// sameFolders is whether got and want name the same folders, in any order and however each is
// spelled. A folder that no longer exists is the same as none.
func sameFolders(got, want []string) bool {
	if len(got) != len(want) {
		return false
	}
	for _, w := range want {
		if !slices.ContainsFunc(got, func(g string) bool { return samePath(g, w) }) {
			return false
		}
	}
	return true
}
