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
	if list := must(t, ctx, linked, "worktree", "list", "--porcelain"); !strings.Contains(list, "worktree "+a2+"\n") || strings.Contains(list, a) {
		t.Fatalf("git does not know where the worktree went:\n%s", list)
	}
	if read(t, filepath.Join(root, "errands", "duty_F", "in", "scan.txt")) != "a person's file\n" {
		t.Fatal("the folder of a duty with no repository lost its files")
	}
	if read(t, filepath.Join(root, "game", ".cache", "node_modules", "dep.js")) != "cached\n" {
		t.Fatal("the board's cache did not move with its worktrees")
	}
	if repo := m.RepoOfSpec(ctx, spec("duty_A")); repo != linked {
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
	moved, left := m.MoveEarlier(ctx, func(string) bool { return false })
	if len(moved) != 0 || left != 1 || !strings.Contains(log.String(), path) {
		t.Fatalf("moved %v, left %d, logged %q", moved, left, log.String())
	}
	if got := m.PathOf(Spec{Board: "game", DutyID: "duty_L"}); got != path {
		t.Fatalf("the worktree that would not move is looked for at %s", got)
	}

	must(t, ctx, linked, "worktree", "unlock", path)
	if moved, left := m.MoveEarlier(ctx, func(string) bool { return false }); len(moved) != 1 || left != 0 {
		t.Fatalf("once it can, it moves: moved %v, left %d", moved, left)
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
