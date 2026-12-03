package worktree

import (
	"context"
	"errors"
	"fmt"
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

func TestIntegrationRefusesSecretsInCommitIdentity(t *testing.T) {
	for _, test := range []struct {
		name string
		key  string
		line int
	}{
		{"author", "GIT_AUTHOR_NAME", 3},
		{"committer", "GIT_COMMITTER_NAME", 4},
	} {
		t.Run(test.name, func(t *testing.T) {
			ctx, m, spec, path, remote, mask := secretRepo(t)
			base := must(t, ctx, remote, "rev-parse", "main")
			write(t, filepath.Join(path, "report.txt"), "ordinary report contents")
			must(t, ctx, path, "add", "report.txt")
			if _, err := gitEnv(ctx, path, []string{test.key + "=" + gitTestSecret}, "commit", "--quiet", "-m", "Publish the report"); err != nil {
				t.Fatal("could not create the identity fixture")
			}
			head := must(t, ctx, path, "rev-parse", "HEAD")
			_, err := m.Integrate(ctx, spec, &Lock{}, IntegrateOptions{
				Mode: ModePush, CheckedHead: head, Mask: func() *redact.Masker { return mask },
			})
			requireGitHit(t, err, head, "(commit header)", test.line)
			if got := must(t, ctx, remote, "rev-parse", "main"); got != base {
				t.Fatal("remote main changed despite the refusal")
			}
		})
	}
}

func TestProjectDiagnosticsMaskBeforeShortening(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("the fixture uses POSIX project commands")
	}
	ctx, m, spec, path, _, mask := secretRepo(t)
	spec.MaskOutput = mask.String
	const fragment = 12
	const marker = "[secret:API_KEY]"
	command := func(limit int) string {
		return fmt.Sprintf("printf '%%s' '%s%s'; exit 1", gitTestSecret, strings.Repeat("x", limit-fragment))
	}
	checkTail := func(t *testing.T, output string) {
		t.Helper()
		if strings.Contains(output, gitTestSecret[len(gitTestSecret)-fragment:]) ||
			!strings.HasPrefix(output, "…"+marker[len(marker)-fragment:]) {
			t.Fatal("the command's output was shortened before masking")
		}
	}
	t.Run("prep", func(t *testing.T) {
		prep := spec
		prep.Prep = command(2000)
		_, _, err := m.Ensure(ctx, prep)
		var failure *PrepError
		if !errors.As(err, &failure) {
			t.Fatal("expected the prep command to fail")
		}
		checkTail(t, failure.Output)
		if strings.Contains(failure.Command, gitTestSecret) {
			t.Fatal("the diagnostic exposed the command's value")
		}
	})
	t.Run("handoff test command", func(t *testing.T) {
		out, err := m.Test(ctx, spec, command(4000))
		if err == nil {
			t.Fatal("expected the test command to fail")
		}
		checkTail(t, out)
	})
	t.Run("integration test command", func(t *testing.T) {
		commitIn(t, path, "report.txt", "ordinary report contents", "Publish a report")
		res, err := m.Integrate(ctx, spec, &Lock{}, IntegrateOptions{
			Mode: ModePush, TestCommand: command(4000),
		})
		if err != nil || res == nil || res.OK {
			t.Fatalf("expected a test failure, got %+v, %v", res, err)
		}
		checkTail(t, res.TestOutput)
	})
	t.Run("git status", func(t *testing.T) {
		for _, index := range "1234567" {
			write(t, filepath.Join(path, fmt.Sprintf("%c-%s", index, strings.Repeat("x", 210))), "untracked")
		}
		write(t, filepath.Join(path, gitTestSecret+".txt"), "untracked")
		res, err := m.Integrate(ctx, spec, &Lock{}, IntegrateOptions{Mode: ModePush})
		if err != nil || res == nil || res.OK || !strings.Contains(res.Message, marker+".txt") ||
			strings.Contains(res.Message, gitTestSecret) {
			t.Fatal("the dirty worktree diagnostic did not mask the filename")
		}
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
