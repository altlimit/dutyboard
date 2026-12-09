package worktree

import (
	"context"
	"path/filepath"
	"strings"
	"testing"
)

// stackFixture is a linked folder with a duty (A) whose work is pushed on its own branch, as an open
// pull request would leave it, and a second duty (B) on the same board.
func stackFixture(t *testing.T) (ctx context.Context, m *Manager, a, b Spec, remote, aHead string) {
	t.Helper()
	ctx = context.Background()
	linked, remote := repoWithRemote(t)
	m = &Manager{Root: t.TempDir()}
	a = Spec{Repo: linked, Board: "b", DutyID: "duty_01A"}
	b = Spec{Repo: linked, Board: "b", DutyID: "duty_01B"}
	pathA, _, err := m.Ensure(ctx, a)
	if err != nil {
		t.Fatal(err)
	}
	commitIn(t, pathA, "first.txt", "the first fix\n", "first fix")
	must(t, ctx, pathA, "push", "--quiet", "origin", a.Branch())
	return ctx, m, a, b, remote, must(t, ctx, pathA, "rev-parse", "HEAD")
}


func TestRestackStartsAFreshDutyFromTheOtherPullRequest(t *testing.T) {
	ctx, m, _, b, _, aHead := stackFixture(t)
	path, _, err := m.Ensure(ctx, b)
	if err != nil {
		t.Fatal(err)
	}
	res, err := m.Restack(ctx, b, "duty/duty_01A", "refs/remotes/origin/main")
	if err != nil {
		t.Fatal(err)
	}
	if res.Commits != 0 || res.Head != aHead || must(t, ctx, path, "rev-parse", "HEAD") != aHead || !exists(filepath.Join(path, "first.txt")) {
		t.Fatalf("a duty with nothing of its own should start from the other branch: %+v", res)
	}
}

func TestRestackMovesOwnCommitsOnAndOffTheOtherPullRequest(t *testing.T) {
	ctx, m, _, b, _, aHead := stackFixture(t)
	path, _, err := m.Ensure(ctx, b)
	if err != nil {
		t.Fatal(err)
	}
	commitIn(t, path, "second.txt", "the second fix\n", "second fix")
	res, err := m.Restack(ctx, b, "duty/duty_01A", "refs/remotes/origin/main")
	if err != nil {
		t.Fatal(err)
	}
	if res.Commits != 1 || must(t, ctx, path, "rev-parse", "HEAD^") != aHead || !exists(filepath.Join(path, "first.txt")) || !exists(filepath.Join(path, "second.txt")) {
		t.Fatalf("its own commit should sit on the other branch: %+v", res)
	}
	// Asked again (a retry after a lost answer): the nearest base is the stack, and nothing changes.
	again, err := m.Restack(ctx, b, "duty/duty_01A", "refs/remotes/origin/main", "refs/remotes/origin/duty/duty_01A")
	if err != nil || again.Commits != 1 || again.Head != res.Head {
		t.Fatalf("a repeated move should change nothing: %+v %v", again, err)
	}
	// And back: only its own commit goes onto main, not the other duty's.
	back := b
	back.Base = "main"
	res, err = m.Restack(ctx, back, "main", "refs/remotes/origin/main", "refs/remotes/origin/duty/duty_01A", aHead)
	if err != nil {
		t.Fatal(err)
	}
	if res.Commits != 1 || exists(filepath.Join(path, "first.txt")) || !exists(filepath.Join(path, "second.txt")) ||
		must(t, ctx, path, "rev-parse", "HEAD^") != must(t, ctx, path, "rev-parse", "refs/remotes/origin/main") {
		t.Fatalf("moving back should carry only this duty's commit onto main: %+v", res)
	}
}

func TestRestackAfterASquashMergeCarriesOnlyItsOwnWork(t *testing.T) {
	ctx, m, a, b, remote, aHead := stackFixture(t)
	path, _, err := m.Ensure(ctx, b)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := m.Restack(ctx, b, a.Branch(), "refs/remotes/origin/main"); err != nil {
		t.Fatal(err)
	}
	commitIn(t, path, "second.txt", "the second fix\n", "second fix")
	// Someone squash-merges A on GitHub and deletes its branch.
	other := filepath.Join(t.TempDir(), "merger")
	must(t, ctx, filepath.Dir(other), "clone", "--quiet", remote, other)
	configure(t, ctx, other)
	must(t, ctx, other, "merge", "--squash", "--quiet", "origin/"+a.Branch())
	must(t, ctx, other, "commit", "--quiet", "-m", "First fix (#1)")
	must(t, ctx, other, "push", "--quiet", "origin", "HEAD:main", ":"+a.Branch())
	squash := must(t, ctx, other, "rev-parse", "HEAD")

	back := b
	back.Base = "main"
	res, err := m.Restack(ctx, back, "main", "refs/remotes/origin/main", "refs/remotes/origin/"+a.Branch(), aHead)
	if err != nil {
		t.Fatal(err)
	}
	if res.Commits != 1 || len(res.Conflicts) != 0 || must(t, ctx, path, "rev-parse", "HEAD^") != squash ||
		read(t, filepath.Join(path, "first.txt")) != "the first fix\n" || !exists(filepath.Join(path, "second.txt")) {
		t.Fatalf("after a squash merge only this duty's commit should go onto main: %+v", res)
	}
}

func TestRestackConflictsAreLeftOrAbandoned(t *testing.T) {
	ctx, m, a, b, remote, _ := stackFixture(t)
	path, _, err := m.Ensure(ctx, b)
	if err != nil {
		t.Fatal(err)
	}
	commitIn(t, path, "app.txt", "mine\n", "change app")
	other := filepath.Join(t.TempDir(), "other")
	must(t, ctx, filepath.Dir(other), "clone", "--quiet", remote, other)
	must(t, ctx, other, "checkout", "--quiet", a.Branch())
	commitIn(t, other, "app.txt", "theirs\n", "change app too")
	must(t, ctx, other, "push", "--quiet", "origin", a.Branch())
	before := must(t, ctx, path, "rev-parse", "HEAD")

	res, err := m.Restack(ctx, b, a.Branch(), "refs/remotes/origin/main")
	if err != nil {
		t.Fatal(err)
	}
	if len(res.Conflicts) != 1 || res.Conflicts[0] != "app.txt" || !strings.Contains(res.Message, "git rebase --continue") {
		t.Fatalf("conflicts should be named for the session to resolve: %+v", res)
	}
	if why := m.ReadyToRestack(ctx, b); why == "" {
		t.Fatal("a worktree mid-rebase is not ready to move again")
	}
	m.AbortRebase(ctx, b)
	if got := must(t, ctx, path, "rev-parse", "HEAD"); got != before {
		t.Fatalf("abandoning the move should leave the duty where it was: %s, want %s", got, before)
	}
}

func TestRestackRefusesUncommittedWork(t *testing.T) {
	ctx, m, a, b, _, _ := stackFixture(t)
	path, _, err := m.Ensure(ctx, b)
	if err != nil {
		t.Fatal(err)
	}
	write(t, filepath.Join(path, "draft.txt"), "not committed\n")
	if _, err := m.Restack(ctx, b, a.Branch(), "refs/remotes/origin/main"); err == nil || !strings.Contains(err.Error(), "uncommitted") {
		t.Fatalf("uncommitted work should be refused: %v", err)
	}
}

func TestStackedSpecMakesItsWorktreeAndPullRequestOnTheOtherBranch(t *testing.T) {
	ctx, m, a, b, remote, aHead := stackFixture(t)
	b.Base = a.Branch()
	// A worktree made fresh for a stacked duty — another machine, or a handoff — starts from its stack.
	path, _, err := m.Ensure(ctx, b)
	if err != nil {
		t.Fatal(err)
	}
	if must(t, ctx, path, "rev-parse", "HEAD") != aHead {
		t.Fatal("a stacked duty's new worktree should start from the branch it builds on")
	}
	if res, err := m.Integrate(ctx, b, &Lock{}, IntegrateOptions{Mode: ModePR}); err != nil || !res.NoOp {
		t.Fatalf("with nothing beyond the other branch there is nothing to integrate: %+v %v", res, err)
	}
	commitIn(t, path, "second.txt", "the second fix\n", "second fix")
	res, err := m.Integrate(ctx, b, &Lock{}, IntegrateOptions{Mode: ModePR})
	if err != nil || !res.OK || res.Branch != b.Branch() {
		t.Fatalf("integrating should push the duty's branch: %+v %v", res, err)
	}
	if res.PR == "" && !strings.Contains(res.Message, "into "+a.Branch()) {
		t.Fatalf("the pull request should merge into the branch it builds on: %+v", res)
	}
	if got := must(t, ctx, remote, "rev-parse", b.Branch()+"^"); got != aHead {
		t.Fatalf("the pushed branch should sit on the other duty's: %s", got)
	}
}

func TestDutyPRsListsOnlyOpenPullRequestsOfOtherDuties(t *testing.T) {
	head := strings.Repeat("a", 40)
	all := []ghPR{
		{Number: 1, HeadRefName: "duty/duty_01A", BaseRefName: "main", HeadRefOid: head, State: "OPEN", UpdatedAt: "2026-12-01T00:00:00Z"},
		{Number: 2, HeadRefName: "duty/duty_01C", BaseRefName: "duty/duty_01A", HeadRefOid: head, State: "OPEN", UpdatedAt: "2026-12-03T00:00:00Z"},
		{Number: 3, HeadRefName: "duty/duty_01B", BaseRefName: "main", HeadRefOid: head, State: "OPEN"},
		{Number: 4, HeadRefName: "feature/x", BaseRefName: "main", HeadRefOid: head, State: "OPEN"},
		{Number: 5, HeadRefName: "duty/duty_01D", BaseRefName: "main", HeadRefOid: head, State: "OPEN", Cross: true},
		{Number: 6, HeadRefName: "duty/duty_01E", BaseRefName: "duty/duty_01B", HeadRefOid: head, State: "OPEN"},
		{Number: 7, HeadRefName: "duty/duty_01F", BaseRefName: "main", HeadRefOid: head, State: "MERGED"},
	}
	got := dutyPRs(all, "duty/duty_01B")
	if len(got) != 2 || got[0].Number != 2 || got[1].Number != 1 {
		t.Fatalf("want #2 then #1, got %+v", got)
	}
	for _, p := range []PR{all[2].pr(), all[3].pr(), all[4].pr(), all[5].pr(), all[6].pr()} {
		if p.Stackable("duty/duty_01B") == "" {
			t.Fatalf("#%d should not be stackable", p.Number)
		}
	}
}
