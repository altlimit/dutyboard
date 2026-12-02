package daemon

import (
	"bytes"
	"context"
	"errors"
	"io"
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"github.com/altlimit/dutyboard/cli/internal/board"
	"github.com/altlimit/dutyboard/cli/internal/state"
	"github.com/altlimit/dutyboard/cli/internal/tools"
	"github.com/altlimit/dutyboard/cli/internal/worktree"
)

// The worktrees an older dutyboard made in the daemon's home leave it when the daemon starts; one a
// session is working in stays until that session ends, and is moved then.
func TestWorktreesLeaveTheDaemonsHomeAsSessionsEnd(t *testing.T) {
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("no git")
	}
	t.Setenv("DUTYBOARD_HOME", t.TempDir())
	ctx := context.Background()
	repo := filepath.Join(t.TempDir(), "repo")
	if err := os.MkdirAll(repo, 0o755); err != nil {
		t.Fatal(err)
	}
	gitIn(t, repo, "init", "--quiet", "-b", "main")
	if err := os.WriteFile(filepath.Join(repo, "app.txt"), []byte("ok\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	gitIn(t, repo, "add", ".")
	gitIn(t, repo, "commit", "--quiet", "-m", "start")

	older := &worktree.Manager{Root: state.Path("worktrees")}
	for _, duty := range []string{"duty_idle", "duty_busy"} {
		if _, _, err := older.Ensure(ctx, worktree.Spec{Repo: repo, Board: "b", DutyID: duty}); err != nil {
			t.Fatal(err)
		}
	}
	var logs bytes.Buffer
	cfg := &state.Config{ProjectsRoot: filepath.Join(t.TempDir(), "projects")}
	d := &Daemon{
		opt:     Options{Config: cfg},
		wt:      &worktree.Manager{Root: WorktreesRoot(cfg), Earlier: state.Path("worktrees")},
		log:     log.New(&logs, "", 0),
		runs:    map[string]*Run{},
		tokens:  map[string]*Run{},
		moveDue: true,
	}
	busy := &Run{Board: "b", DutyID: "duty_busy", Token: "tok"}
	d.runs[busy.DutyID], d.tokens[busy.Token] = busy, busy

	at := func(duty string) string { return d.wt.Path("b", duty) }
	d.moveWorktrees(ctx)
	if at("duty_idle") != filepath.Join(cfg.ProjectsRoot, "_worktrees", "b", "duty_idle") || state.InHome(at("duty_idle")) {
		t.Fatalf("the worktree no session works in is still at %s", at("duty_idle"))
	}
	if !state.InHome(at("duty_busy")) {
		t.Fatalf("the worktree a session works in was moved from under it, to %s", at("duty_busy"))
	}
	if !strings.Contains(logs.String(), "1 worktree(s) wait in") {
		t.Errorf("what is left is not said: %q", logs.String())
	}

	// Not due again until a session ends, or an hour from now.
	delete(d.runs, busy.DutyID)
	d.moveWorktrees(ctx)
	if !state.InHome(at("duty_busy")) {
		t.Fatal("worktrees were moved again before anything asked for it")
	}

	d.runs[busy.DutyID] = busy
	d.endRun(busy)
	d.moveWorktrees(ctx)
	if state.InHome(at("duty_busy")) {
		t.Fatalf("the worktree is still in the daemon's home after its session ended: %s", at("duty_busy"))
	}
	if _, err := os.Stat(state.Path("worktrees")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("the daemon's home still has a worktrees folder: %v", err)
	}
}

// A board's own commands — prep, the test command, a schedule's check — are not told the daemon's home
// either: they run the project's scripts, which sessions wrote. They still find the registered tools.
func TestBoardCommandsAreNotToldTheDaemonsHome(t *testing.T) {
	if _, err := exec.LookPath("git"); err != nil || runtime.GOOS == "windows" {
		t.Skip("reads what a command was given with sh and git")
	}
	ctx := context.Background()
	// As a service runs the daemon: its home in its own environment, and on its PATH.
	home := filepath.Clean(t.TempDir())
	t.Setenv("DUTYBOARD_HOME", home)
	t.Setenv("PATH", filepath.Join(home, "bin")+string(os.PathListSeparator)+os.Getenv("PATH"))
	prev := tools.Dir()
	t.Cleanup(func() { tools.UseDir(prev) })
	cfg := &state.Config{ProjectsRoot: filepath.Join(t.TempDir(), "projects")}
	d, err := New(Options{Config: cfg, Out: io.Discard})
	if err != nil {
		t.Fatal(err)
	}
	tool := filepath.Join(t.TempDir(), "node", "bin")
	d.tools = &tools.Registry{Tools: []tools.Tool{{Name: "node", Path: tool}, {Name: "old", Path: filepath.Join(home, "tools", "old")}}}

	repo := filepath.Join(t.TempDir(), "repo")
	if err := os.MkdirAll(repo, 0o755); err != nil {
		t.Fatal(err)
	}
	gitIn(t, repo, "init", "--quiet", "-b", "main")
	if err := os.WriteFile(filepath.Join(repo, ".gitignore"), []byte(".*-env\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	gitIn(t, repo, "add", ".")
	gitIn(t, repo, "commit", "--quiet", "-m", "start")
	spec := worktree.Spec{Repo: repo, Board: "b", DutyID: "duty_P", Prep: "env > .prep-env"}
	path, _, err := d.wt.Ensure(ctx, spec)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := d.wt.Test(ctx, spec, "env > .test-env"); err != nil {
		t.Fatal(err)
	}
	// A schedule's check, run as the daemon runs one before it wakes an agent.
	stateDir := state.Path("checks", "b", "s")
	d.workspaces["b"] = path
	run := &Run{Board: "b", DutyID: "duty_C"}
	duty := &board.Duty{ID: "duty_C", ScheduleID: "s", Check: "env > .check-env; echo checked"}
	if d.check(ctx, ctx, run, board.BoardView{}, duty) {
		t.Fatal("the check was taken as having nothing to say")
	}

	for _, name := range []string{".prep-env", ".test-env", ".check-env"} {
		b, err := os.ReadFile(filepath.Join(path, name))
		if err != nil {
			t.Fatal(err)
		}
		foundTool := false
		for _, line := range strings.Split(string(b), "\n") {
			key, value, _ := strings.Cut(line, "=")
			if key == "DUTYBOARD_STATE_DIR" && value == stateDir {
				continue // a check's own state, kept by the daemon: by design
			}
			if key == "DUTYBOARD_HOME" || strings.Contains(value, home) {
				t.Errorf("%s: %s leads to the daemon's home", name, key)
			}
			foundTool = foundTool || (key == "PATH" && strings.Contains(value, tool))
		}
		if !foundTool {
			t.Errorf("%s: the registered tool is not on PATH", name)
		}
	}
}

// A duty under way when the machine's projects root moves keeps the worktree its run record names, on
// the clone it started from; a new duty goes to the new root.
func TestADutyUnderWayKeepsItsWorktreeWhenTheProjectsRootMoves(t *testing.T) {
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("no git")
	}
	ctx := context.Background()
	t.Setenv("DUTYBOARD_HOME", t.TempDir())
	prev := tools.Dir()
	t.Cleanup(func() { tools.UseDir(prev) })
	oldClone, newClone := filepath.Join(t.TempDir(), "old", "b", "repo"), filepath.Join(t.TempDir(), "new", "b", "repo")
	for _, dir := range []string{oldClone, newClone} {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatal(err)
		}
		gitIn(t, dir, "init", "--quiet", "-b", "main")
		gitIn(t, dir, "commit", "--quiet", "--allow-empty", "-m", "start")
	}
	before := &worktree.Manager{Root: filepath.Join(filepath.Dir(filepath.Dir(oldClone)), "_worktrees")}
	path, _, err := before.Ensure(ctx, worktree.Spec{Repo: oldClone, Board: "b", DutyID: "duty_R"})
	if err != nil {
		t.Fatal(err)
	}
	if err := state.SaveRunRecord("duty_R", &state.RunRecord{Board: "b", Session: "s1", Worktree: path}); err != nil {
		t.Fatal(err)
	}

	cfg := &state.Config{ProjectsRoot: filepath.Dir(filepath.Dir(newClone))}
	d, err := New(Options{Config: cfg, Out: io.Discard})
	if err != nil {
		t.Fatal(err)
	}
	d.workspaces["b"] = newClone
	spec := d.specFor(ctx, "b", "duty_R", board.BoardView{})
	if got, created, err := d.wt.Ensure(ctx, spec); err != nil || created || got != path || !sameFolder(spec.Repo, oldClone) {
		t.Fatalf("after the root moved the duty got %s on %s (created %v, %v), not %s on %s", got, spec.Repo, created, err, path, oldClone)
	}
	fresh := d.specFor(ctx, "b", "duty_S", board.BoardView{})
	if got, _, err := d.wt.Ensure(ctx, fresh); err != nil || got != filepath.Join(WorktreesRoot(cfg), "b", "duty_S") || fresh.Repo != newClone {
		t.Fatalf("a new duty got %s on %s: %v", got, fresh.Repo, err)
	}
}

// sameFolder is whether a and b are one folder however each is spelled: git answers a clone's path its
// own way, on a Windows runner long where the temp folder is C:\Users\RUNNER~1\….
func sameFolder(a, b string) bool {
	fa, errA := os.Stat(a)
	fb, errB := os.Stat(b)
	return errA == nil && errB == nil && os.SameFile(fa, fb)
}
