package worktree

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// A delivery parent's combined work holds a child's merge resolution. Landing it after the base
// moved keeps that resolution (a rebase would replay the children's commits and stop on their
// conflict again), records the exact commit before pushing it, and a retry that finds it already on
// the remote pushes nothing more.
func TestGroupedIntegrationMergesTheBaseAndPushesOnce(t *testing.T) {
	for _, mode := range []Mode{ModePush, ModeSquash} {
		t.Run(string(mode), func(t *testing.T) {
			ctx := context.Background()
			linked, remote := repoWithRemote(t)
			m := &Manager{Root: t.TempDir()}
			s := Spec{Repo: linked, Board: "web", DutyID: "duty_ROOT"}
			path, _, err := m.Ensure(ctx, s)
			if err != nil {
				t.Fatal(err)
			}
			base := must(t, ctx, path, "rev-parse", "HEAD")
			// Two children changed the same line; the second resolved the conflict by hand.
			must(t, ctx, path, "checkout", "--quiet", "-b", "child-a", base)
			commitIn(t, path, "app.txt", "one\ntwo-A\nthree\n", "child A")
			must(t, ctx, path, "checkout", "--quiet", "-b", "child-b", base)
			commitIn(t, path, "app.txt", "one\ntwo-B\nthree\n", "child B")
			must(t, ctx, path, "checkout", "--quiet", s.Branch())
			must(t, ctx, path, "merge", "--quiet", "--no-edit", "child-a")
			if _, err := git(ctx, path, "merge", "--no-edit", "child-b"); err == nil {
				t.Fatal("the children were expected to conflict")
			}
			write(t, filepath.Join(path, "app.txt"), "one\ntwo-AB\nthree\n")
			must(t, ctx, path, "add", "app.txt")
			must(t, ctx, path, "commit", "--quiet", "--no-edit")
			// The base moves before the parent lands.
			other := filepath.Join(t.TempDir(), "other")
			must(t, ctx, filepath.Dir(other), "clone", "--quiet", remote, other)
			commitIn(t, other, "c.txt", "c", "their work")
			must(t, ctx, other, "push", "--quiet", "origin", "HEAD:main")

			var intents []string
			grouped := &Grouped{Intent: func(commit string) error {
				if got := must(t, ctx, linked, "ls-remote", remote, "refs/heads/main"); strings.HasPrefix(got, commit) {
					t.Errorf("the intent for %s was recorded after it was pushed", commit)
				}
				intents = append(intents, commit)
				return nil
			}}
			res, err := m.Integrate(ctx, s, &Lock{}, IntegrateOptions{Mode: mode, TestCommand: "grep -q two-AB app.txt && test -f c.txt", Grouped: grouped})
			if err != nil || !res.OK || res.NoOp || len(intents) != 1 || intents[0] != res.Commit {
				t.Fatalf("grouped integration = %+v, %v, intents %v; want one landing recorded before its push", res, err, intents)
			}
			check := filepath.Join(t.TempDir(), "check")
			must(t, ctx, filepath.Dir(check), "clone", "--quiet", remote, check)
			if got := read(t, filepath.Join(check, "app.txt")); got != "one\ntwo-AB\nthree\n" || must(t, ctx, check, "rev-parse", "HEAD") != res.Commit {
				t.Fatalf("main has app.txt %q at %s; want the child's resolution at %s", got, must(t, ctx, check, "rev-parse", "HEAD"), res.Commit)
			}
			if _, err := os.Stat(filepath.Join(check, "c.txt")); err != nil {
				t.Fatal("the base's own change was lost")
			}

			// The reply was lost: the retry knows the commit it meant to push, and pushes nothing.
			intents = nil
			again, err := m.Integrate(ctx, s, &Lock{}, IntegrateOptions{Mode: mode, Grouped: &Grouped{Pushed: res.Commit, Intent: grouped.Intent}})
			if err != nil || !again.OK || again.NoOp || again.Commit != res.Commit || len(intents) != 0 {
				t.Fatalf("retry = %+v, %v, intents %v; want the earlier push as the result and nothing pushed", again, err, intents)
			}
		})
	}
}

// The combined tests run on a parent's pull request and kept branch too, before either is offered.
func TestGroupedIntegrationTestsEveryMode(t *testing.T) {
	ctx := context.Background()
	for _, mode := range []Mode{ModePR, ModeBranch} {
		t.Run(string(mode), func(t *testing.T) {
			linked, _ := repoWithRemote(t)
			if mode == ModeBranch {
				must(t, ctx, linked, "remote", "remove", "origin")
			}
			t.Setenv("PATH", "/usr/bin:/bin") // no gh: the branch is pushed without a pull request
			m := &Manager{Root: t.TempDir()}
			s := Spec{Repo: linked, Board: "web", DutyID: "duty_ROOT", Base: "main"}
			path, _, err := m.Ensure(ctx, s)
			if err != nil {
				t.Fatal(err)
			}
			commitIn(t, path, "a.txt", "a", "combined")
			o := IntegrateOptions{Mode: mode, TestCommand: "test -f never.txt"}
			if res, err := m.Integrate(ctx, s, &Lock{}, o); err != nil || !res.OK {
				t.Fatalf("an ordinary %s result = %+v, %v; want it offered untested, as before", mode, res, err)
			}
			o.Grouped = &Grouped{}
			if res, err := m.Integrate(ctx, s, &Lock{}, o); err != nil || res.OK || res.TestOutput == "" && !strings.Contains(res.Message, "combined work") {
				t.Fatalf("a grouped %s result = %+v, %v; want the failing combined tests to stop it", mode, res, err)
			}
		})
	}
}
