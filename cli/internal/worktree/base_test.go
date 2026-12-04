package worktree

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"
)

// moveRemoteMain lands a commit on the remote's main from a clone of its own, as someone working
// elsewhere would, and answers that commit. The linked folder has not fetched it.
func moveRemoteMain(t *testing.T, remote, file string) string {
	t.Helper()
	ctx := context.Background()
	other := filepath.Join(t.TempDir(), "elsewhere")
	must(t, ctx, filepath.Dir(other), "clone", "--quiet", remote, other)
	commitIn(t, other, file, "landed elsewhere\n", "land "+file)
	must(t, ctx, other, "push", "--quiet", "origin", "HEAD:main")
	return must(t, ctx, other, "rev-parse", "HEAD")
}

// quickRetries makes failed fetches try again without the real pause.
func quickRetries(t *testing.T) {
	t.Helper()
	delay := fetchRetryDelay
	fetchRetryDelay = time.Millisecond
	t.Cleanup(func() { fetchRetryDelay = delay })
}

// logOnce is a Manager log that runs act the first time a line containing trigger is written.
type logOnce struct {
	mu      sync.Mutex
	lines   strings.Builder
	trigger string
	act     func()
	done    bool
}

func (l *logOnce) Write(p []byte) (int, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.lines.Write(p)
	if !l.done && l.act != nil && strings.Contains(string(p), l.trigger) {
		l.done = true
		l.act()
	}
	return len(p), nil
}

func (l *logOnce) String() string {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.lines.String()
}

func TestEnsureStartsFromTheFreshRemoteBaseAndLeavesTheLinkedBranch(t *testing.T) {
	ctx := context.Background()
	linked, remote := repoWithRemote(t)
	stale := must(t, ctx, linked, "rev-parse", "main")
	landed := moveRemoteMain(t, remote, "landed.txt")

	m := &Manager{Root: t.TempDir()}
	path, created, err := m.Ensure(ctx, Spec{Repo: linked, Board: "web", DutyID: "duty_F", Base: "main"})
	if err != nil || !created {
		t.Fatalf("created=%v err=%v", created, err)
	}
	if head := must(t, ctx, path, "rev-parse", "HEAD"); head != landed {
		t.Fatalf("the worktree starts at %s, want the remote's latest %s", head, landed)
	}
	// The linked folder is the person's: its own main stays where they left it.
	if got := must(t, ctx, linked, "rev-parse", "main"); got != stale {
		t.Fatalf("the linked folder's main moved from %s to %s", stale, got)
	}
	if status := must(t, ctx, linked, "status", "--porcelain"); status != "" {
		t.Fatalf("the linked folder was changed:\n%s", status)
	}
}

func TestEnsureRefusesAStaleBaseWhenTheRemoteCannotBeFetched(t *testing.T) {
	ctx := context.Background()
	quickRetries(t)
	linked, remote := repoWithRemote(t)
	moveRemoteMain(t, remote, "landed.txt")
	gone := filepath.Join(t.TempDir(), "gone.git")
	must(t, ctx, linked, "remote", "set-url", "origin", gone)

	log := &logOnce{}
	m := &Manager{Root: t.TempDir(), Log: log}
	s := Spec{Repo: linked, Board: "web", DutyID: "duty_X", Base: "main",
		MaskOutput: func(text string) string { return strings.ReplaceAll(text, gone, "[masked]") }}
	_, created, err := m.Ensure(ctx, s)
	if err == nil || created {
		t.Fatalf("a worktree was made from what was fetched last: created=%v err=%v", created, err)
	}
	if !strings.Contains(err.Error(), "could not fetch") || !strings.Contains(err.Error(), "after 3 attempts") {
		t.Fatalf("the error does not say the fetch failed: %v", err)
	}
	if strings.Contains(err.Error(), gone) || !strings.Contains(err.Error(), "[masked]") {
		t.Fatalf("the error was not masked: %v", err)
	}
	if got := strings.Count(log.String(), "trying again"); got != 2 {
		t.Fatalf("want two retries logged before giving up, got %d:\n%s", got, log.String())
	}
	if m.Exists(s) {
		t.Fatal("a worktree exists after the fetch failed")
	}
	if _, err := git(ctx, linked, "rev-parse", "--verify", "--quiet", "refs/heads/"+s.Branch()); err == nil {
		t.Fatal("the duty branch was made after the fetch failed")
	}

	// Once the remote answers again, the same duty starts from its latest base.
	must(t, ctx, linked, "remote", "set-url", "origin", remote)
	path, created, err := m.Ensure(ctx, s)
	if err != nil || !created {
		t.Fatalf("created=%v err=%v", created, err)
	}
	if head, want := must(t, ctx, path, "rev-parse", "HEAD"), must(t, ctx, remote, "rev-parse", "main"); head != want {
		t.Fatalf("the worktree starts at %s, want %s", head, want)
	}
}

func TestEnsureRetriesAFetchThatFailsOnce(t *testing.T) {
	ctx := context.Background()
	quickRetries(t)
	linked, remote := repoWithRemote(t)
	landed := moveRemoteMain(t, remote, "landed.txt")
	must(t, ctx, linked, "remote", "set-url", "origin", filepath.Join(t.TempDir(), "gone.git"))
	// The remote comes back while the first failure is being reported.
	log := &logOnce{trigger: "attempt 1 of 3", act: func() {
		if _, err := git(ctx, linked, "remote", "set-url", "origin", remote); err != nil {
			t.Error(err)
		}
	}}

	m := &Manager{Root: t.TempDir(), Log: log}
	path, created, err := m.Ensure(ctx, Spec{Repo: linked, Board: "web", DutyID: "duty_R", Base: "main"})
	if err != nil || !created {
		t.Fatalf("created=%v err=%v\n%s", created, err, log.String())
	}
	if head := must(t, ctx, path, "rev-parse", "HEAD"); head != landed {
		t.Fatalf("the worktree starts at %s, want %s", head, landed)
	}
}

func TestEnsureStopsRetryingWhenCancelled(t *testing.T) {
	linked, _ := repoWithRemote(t)
	must(t, context.Background(), linked, "remote", "set-url", "origin", filepath.Join(t.TempDir(), "gone.git"))
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	// The daemon is stopping while the first failure is reported: no pause, no second attempt.
	log := &logOnce{trigger: "attempt 1 of 3", act: cancel}
	m := &Manager{Root: t.TempDir(), Log: log}

	start := time.Now()
	_, created, err := m.Ensure(ctx, Spec{Repo: linked, Board: "web", DutyID: "duty_C", Base: "main"})
	if err == nil || created || ctx.Err() == nil {
		t.Fatalf("created=%v err=%v", created, err)
	}
	if strings.Contains(log.String(), "attempt 2 of 3") || time.Since(start) >= fetchRetryDelay {
		t.Fatalf("it kept trying after it was cancelled:\n%s", log.String())
	}
}

func TestEnsureBringsAnExistingBranchUpOnlyWhenNothingOnItCanBeLost(t *testing.T) {
	ctx := context.Background()
	linked, remote := repoWithRemote(t)
	stale := must(t, ctx, linked, "rev-parse", "main")
	// Two duty branches left without worktrees: one with nothing of its own, one with a commit.
	must(t, ctx, linked, "branch", "duty/duty_E", stale)
	must(t, ctx, linked, "checkout", "--quiet", "-b", "duty/duty_W")
	commitIn(t, linked, "work.txt", "mine\n", "work in progress")
	work := must(t, ctx, linked, "rev-parse", "HEAD")
	must(t, ctx, linked, "checkout", "--quiet", "main")
	landed := moveRemoteMain(t, remote, "landed.txt")

	m := &Manager{Root: t.TempDir()}
	empty, created, err := m.Ensure(ctx, Spec{Repo: linked, Board: "web", DutyID: "duty_E", Base: "main"})
	if err != nil || !created {
		t.Fatalf("created=%v err=%v", created, err)
	}
	if head := must(t, ctx, empty, "rev-parse", "HEAD"); head != landed {
		t.Fatalf("a branch with nothing of its own starts at %s, want the latest base %s", head, landed)
	}

	busy, _, err := m.Ensure(ctx, Spec{Repo: linked, Board: "web", DutyID: "duty_W", Base: "main"})
	if err != nil {
		t.Fatal(err)
	}
	if head := must(t, ctx, busy, "rev-parse", "HEAD"); head != work {
		t.Fatalf("a branch with its own commit moved to %s, want it kept at %s", head, work)
	}
	if read(t, filepath.Join(busy, "work.txt")) != "mine\n" || must(t, ctx, busy, "status", "--porcelain") != "" {
		t.Fatal("the branch's own work was not kept as it was")
	}
}

func TestEnsureKeepsAResumedBranchUnderItsSnapshot(t *testing.T) {
	ctx := context.Background()
	linked, remote := repoWithRemote(t)
	here := &Manager{Root: t.TempDir()}
	s := Spec{Repo: linked, Board: "web", DutyID: "duty_S", Base: "main"}
	path, _, err := here.Ensure(ctx, s)
	if err != nil {
		t.Fatal(err)
	}
	start := must(t, ctx, path, "rev-parse", "HEAD")
	must(t, ctx, path, "push", "--quiet", "origin", "duty/duty_S")
	write(t, filepath.Join(path, "app.txt"), "edited\n")
	if err := here.Snapshot(ctx, s, nil); err != nil {
		t.Fatal(err)
	}
	moveRemoteMain(t, remote, "landed.txt")

	// Another machine resumes it: the branch has nothing of its own, but the snapshot is made on it.
	other := filepath.Join(t.TempDir(), "clone")
	must(t, ctx, filepath.Dir(other), "clone", "--quiet", remote, other)
	must(t, ctx, other, "branch", "duty/duty_S", "origin/duty/duty_S")
	there := &Manager{Root: t.TempDir()}
	path2, _, err := there.Ensure(ctx, Spec{Repo: other, Board: "web", DutyID: "duty_S", Base: "main"})
	if err != nil {
		t.Fatal(err)
	}
	if head := must(t, ctx, path2, "rev-parse", "HEAD"); head != start {
		t.Fatalf("the branch moved from %s to %s under its snapshot", start, head)
	}
	if status := must(t, ctx, path2, "status", "--porcelain"); status != "M app.txt" {
		t.Fatalf("the resumed worktree should hold just the snapshot's edit, got:\n%s", status)
	}
}

func TestEnsureStartsDutiesTogetherOnOneLinkedFolder(t *testing.T) {
	ctx := context.Background()
	const rounds, together = 15, 4
	for round := range rounds {
		linked, remote := repoWithRemote(t)
		landed := moveRemoteMain(t, remote, "landed.txt")
		log := &logOnce{}
		m := &Manager{Root: t.TempDir(), Log: log}

		var wg sync.WaitGroup
		paths, errs := make([]string, together), make([]error, together)
		for i := range together {
			wg.Add(1)
			go func() {
				defer wg.Done()
				paths[i], _, errs[i] = m.Ensure(ctx, Spec{Repo: linked, Board: "web", DutyID: fmt.Sprintf("duty_T%d", i), Base: "main"})
			}()
		}
		wg.Wait()
		for i := range together {
			if errs[i] != nil {
				t.Fatalf("round %d: duty %d did not start: %v", round, i, errs[i])
			}
			if head := must(t, ctx, paths[i], "rev-parse", "HEAD"); head != landed {
				t.Fatalf("round %d: duty %d starts at %s, want the remote's latest %s", round, i, head, landed)
			}
		}
		// Duties starting together wait their turn, not a pause meant for network trouble.
		if strings.Contains(log.String(), "trying again") {
			t.Fatalf("round %d: starting together made fetches fail:\n%s", round, log.String())
		}
	}
}

func TestEnsureKeepsTheBranchWhenItsSnapshotCannotBeRestored(t *testing.T) {
	if runtime.GOOS == "windows" || os.Geteuid() == 0 {
		t.Skip("needs a folder its owner cannot write to")
	}
	ctx := context.Background()
	linked, remote := repoWithRemote(t)
	commitIn(t, linked, "sub/notes.txt", "first\n", "add notes")
	must(t, ctx, linked, "push", "--quiet", "origin", "HEAD:main")
	here := &Manager{Root: t.TempDir()}
	s := Spec{Repo: linked, Board: "web", DutyID: "duty_H", Base: "main"}
	path, _, err := here.Ensure(ctx, s)
	if err != nil {
		t.Fatal(err)
	}
	start := must(t, ctx, path, "rev-parse", "HEAD")
	must(t, ctx, path, "push", "--quiet", "origin", "duty/duty_H")
	write(t, filepath.Join(path, "sub", "notes.txt"), "edited\n")
	if err := here.Snapshot(ctx, s, nil); err != nil {
		t.Fatal(err)
	}
	moveRemoteMain(t, remote, "landed.txt")

	// On the other machine the snapshot fetches, but its edit cannot be written: the new worktree's
	// sub folder is made read-only as it is checked out. The base's own change, at the top, could be.
	other := filepath.Join(t.TempDir(), "clone")
	must(t, ctx, filepath.Dir(other), "clone", "--quiet", remote, other)
	must(t, ctx, other, "branch", "duty/duty_H", "origin/duty/duty_H")
	write(t, filepath.Join(other, ".git", "hooks", "post-checkout"), "#!/bin/sh\n[ -d sub ] && chmod 0555 sub\nexit 0\n")
	if err := os.Chmod(filepath.Join(other, ".git", "hooks", "post-checkout"), 0o755); err != nil {
		t.Fatal(err)
	}
	log := &logOnce{}
	there := &Manager{Root: t.TempDir(), Log: log}
	path2, _, err := there.Ensure(ctx, Spec{Repo: other, Board: "web", DutyID: "duty_H", Base: "main"})
	t.Cleanup(func() { _ = os.Chmod(filepath.Join(path2, "sub"), 0o755) })
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(log.String(), "restoring the snapshot of duty_H failed") {
		t.Fatalf("the snapshot was meant to fail to restore:\n%s", log.String())
	}
	if head := must(t, ctx, path2, "rev-parse", "HEAD"); head != start {
		t.Fatalf("the branch moved from %s to %s under a half-restored snapshot", start, head)
	}
}

func TestEnsureLearnsTheRemoteDefaultBranchItHasNoRecordOf(t *testing.T) {
	ctx := context.Background()
	linked, remote := repoWithRemote(t)
	// The person is on a feature branch, and the clone has no record of the remote's default.
	must(t, ctx, linked, "checkout", "--quiet", "-b", "feature")
	commitIn(t, linked, "feature.txt", "feature\n", "feature work")
	must(t, ctx, linked, "push", "--quiet", "origin", "feature")
	must(t, ctx, linked, "remote", "set-head", "origin", "--delete")
	landed := moveRemoteMain(t, remote, "landed.txt")

	m := &Manager{Root: t.TempDir()}
	path, _, err := m.Ensure(ctx, Spec{Repo: linked, Board: "web", DutyID: "duty_D"})
	if err != nil {
		t.Fatal(err)
	}
	if head := must(t, ctx, path, "rev-parse", "HEAD"); head != landed {
		t.Fatalf("the worktree starts at %s, want the remote default branch's %s", head, landed)
	}
	if got := DefaultBranch(ctx, linked, "origin"); got != "main" {
		t.Fatalf("DefaultBranch = %q after Ensure, want main", got)
	}
}
