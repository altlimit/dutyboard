package daemon

import (
	"bytes"
	"context"
	"errors"
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/altlimit/dutyboard/cli/internal/state"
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
	if !strings.Contains(logs.String(), "1 worktree(s) are still in") {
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
