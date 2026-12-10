package worktree

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

// fakeGH puts a gh on PATH that answers `pr list` from dir/list.json, records every call in
// dir/calls, and succeeds at everything else.
func fakeGH(t *testing.T, open ...ghPR) string {
	t.Helper()
	if runtime.GOOS == "windows" {
		t.Skip("the fake gh is a shell script")
	}
	dir := t.TempDir()
	if open == nil {
		open = []ghPR{}
	}
	b, _ := json.Marshal(open)
	write(t, filepath.Join(dir, "list.json"), string(b))
	write(t, filepath.Join(dir, "gh"), "#!/bin/sh\n"+
		"echo \"$*\" >> \""+dir+"/calls\"\n"+
		"if [ \"$1 $2\" = \"pr list\" ]; then cat \""+dir+"/list.json\"; fi\n"+
		"exit 0\n")
	if err := os.Chmod(filepath.Join(dir, "gh"), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", dir+string(os.PathListSeparator)+os.Getenv("PATH"))
	return dir
}

func ghCalls(dir string) string {
	b, _ := os.ReadFile(filepath.Join(dir, "calls"))
	return string(b)
}

// revertedDuty is a duty whose two commits cancel out: a change and its revert.
func revertedDuty(t *testing.T) (context.Context, *Manager, Spec, string, string) {
	t.Helper()
	ctx := context.Background()
	linked, remote := repoWithRemote(t)
	m := &Manager{Root: t.TempDir()}
	s := Spec{Repo: linked, Board: "b", DutyID: "duty_01R"}
	path, _, err := m.Ensure(ctx, s)
	if err != nil {
		t.Fatal(err)
	}
	commitIn(t, path, "app.txt", "changed\n", "a fix")
	must(t, ctx, path, "revert", "--no-edit", "HEAD")
	return ctx, m, s, path, remote
}

func TestCommitsThatCancelOutIntegrateAsNothing(t *testing.T) {
	for _, mode := range []Mode{ModePR, ModePush, ModeSquash} {
		t.Run(string(mode), func(t *testing.T) {
			gh := fakeGH(t)
			ctx, m, s, _, remote := revertedDuty(t)
			mainBefore := must(t, ctx, remote, "rev-parse", "main")
			res, err := m.Integrate(ctx, s, &Lock{}, IntegrateOptions{Mode: mode})
			if err != nil || !res.OK || !res.NoOp || !strings.Contains(res.Message, "cancel out") || res.ClosedPR != "" {
				t.Fatalf("commits that cancel out should be nothing to integrate: %+v %v", res, err)
			}
			if got := must(t, ctx, remote, "rev-parse", "main"); got != mainBefore {
				t.Fatal("nothing should have been pushed to main")
			}
			if _, err := git(ctx, remote, "rev-parse", "--verify", "--quiet", "refs/heads/"+s.Branch()); err == nil {
				t.Fatal("the duty's branch should not have been pushed")
			}
			if calls := ghCalls(gh); strings.Contains(calls, "pr create") || strings.Contains(calls, "pr close") {
				t.Fatalf("no pull request should be opened or closed: %s", calls)
			}
		})
	}
}

func TestCommitsThatCancelOutStayOnABranchWithNoRemoteAsNothing(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	must(t, ctx, dir, "init", "--quiet", "-b", "main")
	commitIn(t, dir, "app.txt", "one\n", "start")
	m := &Manager{Root: t.TempDir()}
	s := Spec{Repo: dir, Board: "b", DutyID: "duty_01L"}
	path, _, err := m.Ensure(ctx, s)
	if err != nil {
		t.Fatal(err)
	}
	commitIn(t, path, "app.txt", "two\n", "a fix")
	must(t, ctx, path, "revert", "--no-edit", "HEAD")
	if res, err := m.Integrate(ctx, s, &Lock{}, IntegrateOptions{Mode: ModeBranch}); err != nil || !res.NoOp {
		t.Fatalf("a kept branch whose commits cancel out should be nothing to integrate: %+v %v", res, err)
	}
}

func TestNothingToIntegrateClosesTheDutysEarlierPullRequest(t *testing.T) {
	ctx := context.Background()
	open := ghPR{Number: 12, HeadRefName: "duty/duty_01R", BaseRefName: "main", State: "OPEN", URL: "https://github.com/o/r/pull/12"}
	gh := fakeGH(t, open)
	_, m, s, _, _ := revertedDuty(t)
	res, err := m.Integrate(ctx, s, &Lock{}, IntegrateOptions{Mode: ModePR})
	if err != nil || !res.NoOp || res.ClosedPR != open.URL || !strings.Contains(res.Message, "closed its earlier pull request") {
		t.Fatalf("the duty's own open pull request should be closed: %+v %v", res, err)
	}
	calls := ghCalls(gh)
	if !strings.Contains(calls, "pr list --state open --head duty/duty_01R") || !strings.Contains(calls, "pr close 12 --comment") {
		t.Fatalf("gh should be asked for the branch's pull request and close it: %s", calls)
	}

	// A board that pushes has no pull request to close.
	gh = fakeGH(t, open)
	if res, err := m.Integrate(ctx, s, &Lock{}, IntegrateOptions{Mode: ModePush}); err != nil || !res.NoOp || res.ClosedPR != "" || ghCalls(gh) != "" {
		t.Fatalf("pushing boards should not touch pull requests: %+v %v %s", res, err, ghCalls(gh))
	}
}

func TestNothingToIntegrateLeavesOtherPullRequestsOpen(t *testing.T) {
	ctx := context.Background()
	// gh answering with someone else's branch (or a fork's of the same name) is never closed.
	gh := fakeGH(t,
		ghPR{Number: 3, HeadRefName: "feature/x", State: "OPEN", URL: "https://github.com/o/r/pull/3"},
		ghPR{Number: 4, HeadRefName: "duty/duty_01R", State: "OPEN", Cross: true, URL: "https://github.com/o/r/pull/4"})
	_, m, s, _, _ := revertedDuty(t)
	res, err := m.Integrate(ctx, s, &Lock{}, IntegrateOptions{Mode: ModePR})
	if err != nil || !res.NoOp || res.ClosedPR != "" || strings.Contains(ghCalls(gh), "pr close") {
		t.Fatalf("only the duty's own pull request may be closed: %+v %v %s", res, err, ghCalls(gh))
	}
}

func TestAChangeAfterARevertStillIntegrates(t *testing.T) {
	fakeGH(t)
	ctx, m, s, path, remote := revertedDuty(t)
	commitIn(t, path, "app.txt", "the real fix\n", "the real fix")
	res, err := m.Integrate(ctx, s, &Lock{}, IntegrateOptions{Mode: ModePush})
	if err != nil || !res.OK || res.NoOp {
		t.Fatalf("a real change should land: %+v %v", res, err)
	}
	if got := must(t, ctx, remote, "show", "main:app.txt"); got != "the real fix" {
		t.Fatalf("main should have the fix: %q", got)
	}
}
