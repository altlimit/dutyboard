package worktree

import (
	"context"
	"errors"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/altlimit/dutyboard/cli/internal/redact"
)

const gitTestSecret = "test-value-never-push-1234"

func secretRepo(t *testing.T) (context.Context, *Manager, Spec, string, string, *redact.Masker) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	t.Cleanup(cancel)
	linked, remote := repoWithRemote(t)
	m := &Manager{Root: t.TempDir()}
	spec := Spec{Repo: linked, Board: "board", DutyID: "duty_secret"}
	path, _, err := m.Ensure(ctx, spec)
	if err != nil {
		t.Fatal(err)
	}
	mask := redact.New([]redact.Entry{{Label: "API_KEY", Value: gitTestSecret}})
	return ctx, m, spec, path, remote, mask
}

func requireGitHit(t *testing.T, err error, commit, path string, line int) {
	t.Helper()
	var hit *SecretInCommit
	if !errors.As(err, &hit) || hit.Path != path || hit.Commit != commit || hit.Line != line || hit.Label != "API_KEY" || strings.Contains(err.Error(), gitTestSecret) {
		t.Fatalf("wanted secret location in %q (line %d) at %s, got %v", path, line, commit, err)
	}
}

func TestCheckSecretsIncludesRemovedBinaryAndLongLines(t *testing.T) {
	ctx, m, spec, path, remote, mask := secretRepo(t)
	commitIn(t, path, "a file with spaces.bin", "\x00intro\n"+strings.Repeat("x", (32<<10)-12)+gitTestSecret, "introduce")
	commit := must(t, ctx, path, "rev-parse", "HEAD")
	commitIn(t, path, "a file with spaces.bin", "clean now", "remove")
	must(t, ctx, path, "commit", "--quiet", "--allow-empty", "-m", "an empty commit")
	_, err := m.CheckSecrets(ctx, spec, mask)
	requireGitHit(t, err, commit, "a file with spaces.bin", 2)

	if got := must(t, ctx, remote, "rev-list", "--count", "main"); got != "1" {
		t.Fatalf("preflight changed remote main, count %s", got)
	}
}

func TestCheckSecretsIncludesCommitMessageAndMasksPath(t *testing.T) {
	t.Run("message", func(t *testing.T) {
		ctx, m, spec, path, _, mask := secretRepo(t)
		must(t, ctx, path, "commit", "--quiet", "--allow-empty", "-m", "normal title", "-m", gitTestSecret)
		_, err := m.CheckSecrets(ctx, spec, mask)
		requireGitHit(t, err, must(t, ctx, path, "rev-parse", "HEAD"), "(commit message)", 3)
	})
	t.Run("name", func(t *testing.T) {
		ctx, m, spec, path, _, mask := secretRepo(t)
		commitIn(t, path, gitTestSecret+".txt", "clean bytes", "add a file")
		_, err := m.CheckSecrets(ctx, spec, mask)
		requireGitHit(t, err, must(t, ctx, path, "rev-parse", "HEAD"), "[secret:API_KEY].txt", 1)
	})
}

func TestIntegrationRechecksTheActualCommitAfterTests(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("the fixture uses a POSIX test command")
	}
	ctx, m, spec, path, remote, mask := secretRepo(t)
	commitIn(t, path, "working.txt", "clean bytes", "add a file")
	head, err := m.CheckSecrets(ctx, spec, mask)
	if err != nil {
		t.Fatal(err)
	}
	base := must(t, ctx, remote, "rev-parse", "main")
	_, err = m.Integrate(ctx, spec, &Lock{}, IntegrateOptions{
		Mode: ModePush, CheckedHead: head, Mask: func() *redact.Masker { return mask },
		TestCommand: "git commit --quiet --allow-empty -m " + gitTestSecret,
	})
	requireGitHit(t, err, must(t, ctx, path, "rev-parse", "HEAD"), "(commit message)", 1)
	if got := must(t, ctx, remote, "rev-parse", "main"); got != base {
		t.Fatal("the remote changed after refusing the test command's commit")
	}
	must(t, ctx, path, "reset", "--hard", head)
	res, err := m.Integrate(ctx, spec, &Lock{}, IntegrateOptions{
		Mode: ModePush, CheckedHead: head, Mask: func() *redact.Masker { return mask },
	})
	if err != nil || !res.OK || must(t, ctx, remote, "rev-parse", "main") != head {
		t.Fatalf("retry did not push the clean commit: %+v, %v", res, err)
	}
}

func TestIntegrationRefusesHeadChangedAfterPreflight(t *testing.T) {
	ctx, m, spec, path, remote, mask := secretRepo(t)
	commitIn(t, path, "initial.txt", "clean", "initial")
	head, err := m.CheckSecrets(ctx, spec, mask)
	if err != nil {
		t.Fatal(err)
	}
	commitIn(t, path, "competing.txt", "also clean", "elsewhere")
	_, err = m.Integrate(ctx, spec, &Lock{}, IntegrateOptions{
		Mode: ModePush, CheckedHead: head, Mask: func() *redact.Masker { return mask },
	})
	if err == nil || !strings.Contains(err.Error(), "HEAD changed") || must(t, ctx, remote, "rev-list", "--count", "main") != "1" {
		t.Fatalf("a clean but different HEAD must make the duty retry preflight: %v", err)
	}
}

func TestSnapshotRefusesASecretInUntrackedBytesAndKeepsTheLastGoodSnapshot(t *testing.T) {
	ctx, m, spec, path, remote, mask := secretRepo(t)
	ref := "refs/dutyboard/wip/" + spec.DutyID
	write(t, filepath.Join(path, "draft.txt"), "clean")
	if err := m.Snapshot(ctx, spec, mask); err != nil {
		t.Fatal(err)
	}
	safe := must(t, ctx, remote, "rev-parse", ref)
	write(t, filepath.Join(path, "untracked.txt"), "line 1\n"+gitTestSecret)
	err := m.Snapshot(ctx, spec, mask)
	var hit *SecretInCommit
	if !errors.As(err, &hit) {
		t.Fatalf("snapshot should refuse untracked content: %v", err)
	}
	requireGitHit(t, err, hit.Commit, "untracked.txt", 2)
	if must(t, ctx, remote, "rev-parse", ref) != safe || read(t, filepath.Join(path, "untracked.txt")) != "line 1\n"+gitTestSecret {
		t.Fatal("a refusal changed the previous snapshot or the local work")
	}
}
