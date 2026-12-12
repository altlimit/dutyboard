package worktree

import (
	"context"
	"encoding/json"
	"path/filepath"
	"sort"
	"strings"
	"testing"
)

const shared = "duty/sch_01S"

type prFixture struct {
	t      *testing.T
	ctx    context.Context
	m      *Manager
	linked string
	remote string
	gh     string
}

func newPRFixture(t *testing.T) *prFixture {
	t.Helper()
	gh := fakeGH(t)
	linked, remote := repoWithRemote(t)
	return &prFixture{t: t, ctx: context.Background(), m: &Manager{Root: t.TempDir()}, linked: linked, remote: remote, gh: gh}
}

// run is a run of the recurring duty; the same id again is the duty sent back.
func (f *prFixture) run(id string) (Spec, string) {
	f.t.Helper()
	return f.start(Spec{Repo: f.linked, Board: "b", DutyID: id, ByPR: true, PRBranch: shared})
}

func (f *prFixture) start(s Spec) (Spec, string) {
	f.t.Helper()
	path, _, err := f.m.Ensure(f.ctx, s)
	if err != nil {
		f.t.Fatal(err)
	}
	return s, path
}

func (f *prFixture) integrate(s Spec) *Result {
	f.t.Helper()
	res, err := f.m.Integrate(f.ctx, s, &Lock{}, IntegrateOptions{Mode: ModePR, Title: "Triage", Body: "DutyBoard duty " + s.DutyID})
	if err != nil {
		f.t.Fatal(err)
	}
	return res
}

func (f *prFixture) lands(s Spec) *Result {
	f.t.Helper()
	res := f.integrate(s)
	if !res.OK || res.NoOp {
		f.t.Fatalf("it should have landed: %+v", res)
	}
	return res
}

func (f *prFixture) end(s Spec) {
	f.t.Helper()
	if err := f.m.Remove(f.ctx, s, false); err != nil {
		f.t.Fatal(err)
	}
}

// pr is what GitHub says of the branch's pull request from now on.
func (f *prFixture) pr(number int, branch, state string) {
	f.t.Helper()
	head, _ := git(f.ctx, f.remote, "rev-parse", "refs/heads/"+branch)
	b, _ := json.Marshal([]ghPR{{Number: number, HeadRefName: branch, BaseRefName: "main", HeadRefOid: head, State: state, URL: "https://github.com/o/r/pull/7"}})
	write(f.t, filepath.Join(f.gh, "list.json"), string(b))
}

// has checks which files the branch on the remote holds.
func (f *prFixture) has(branch string, files ...string) {
	f.t.Helper()
	got := strings.Fields(must(f.t, f.ctx, f.remote, "ls-tree", "--name-only", branch))
	want := append([]string{".gitignore", "app.txt"}, files...)
	sort.Strings(want)
	if strings.Join(got, " ") != strings.Join(want, " ") {
		f.t.Fatalf("%s holds %v, want %v", branch, got, want)
	}
}

// person is a commit pushed to a branch of the remote from somebody else's clone.
func (f *prFixture) person(branch, file string) {
	f.t.Helper()
	dir := filepath.Join(f.t.TempDir(), "c")
	must(f.t, f.ctx, f.linked, "clone", "--quiet", "--branch", branch, f.remote, dir)
	commitIn(f.t, dir, file, file+"\n", "a person's "+file)
	must(f.t, f.ctx, dir, "push", "--quiet", "origin", "HEAD:"+branch)
}

// squash merges the branch into main as GitHub's squash merge does.
func (f *prFixture) squash(branch string) {
	f.t.Helper()
	dir := filepath.Join(f.t.TempDir(), "c")
	must(f.t, f.ctx, f.linked, "clone", "--quiet", f.remote, dir)
	configure(f.t, f.ctx, dir)
	must(f.t, f.ctx, dir, "merge", "--squash", "origin/"+branch)
	must(f.t, f.ctx, dir, "commit", "--quiet", "-m", "squashed")
	must(f.t, f.ctx, dir, "push", "--quiet", "origin", "HEAD:main")
}

// firstRun is a run that opened the pull request with a.txt, and ended.
func (f *prFixture) firstRun() {
	f.t.Helper()
	s, path := f.run("duty_01A")
	commitIn(f.t, path, "a.txt", "a\n", "add a")
	if res := f.lands(s); res.Branch != shared {
		f.t.Fatalf("it should land on the shared branch: %+v", res)
	}
	f.end(s)
	f.pr(7, shared, "OPEN")
}

func TestRunsKeepOnePullRequest(t *testing.T) {
	f := newPRFixture(t)
	f.firstRun()
	if calls := ghCalls(f.gh); !strings.Contains(calls, "pr create --base main --head "+shared) || strings.Contains(calls, "pr comment") {
		t.Fatalf("the first run opens it: %s", calls)
	}
	f.person("main", "m.txt") // the base moves on while it waits

	s, path := f.run("duty_01B")
	if !exists(filepath.Join(path, "a.txt")) || !exists(filepath.Join(path, "m.txt")) {
		t.Fatal("the next run starts from the pull request, with the base as it is now")
	}
	c := f.m.Carried(f.ctx, s)
	if c == nil || c.Conflicts || c.Base != "origin/main" {
		t.Fatalf("it should say it carries on: %+v", c)
	}
	h, err := f.m.Handing(f.ctx, s)
	if err != nil || !h.Unchanged || len(h.Changed) != 0 {
		t.Fatalf("what the pull request held is not this run's change: %+v %v", h, err)
	}
	commitIn(t, path, "b.txt", "b\n", "add b for @someone")
	if h, _ = f.m.Handing(f.ctx, s); h.Unchanged || strings.Join(h.Changed, " ") != "b.txt" {
		t.Fatalf("only its own file is its change: %+v", h)
	}
	before := strings.Count(ghCalls(f.gh), "pr create")
	if res := f.lands(s); res.PR != "https://github.com/o/r/pull/7" {
		t.Fatalf("it should update the open pull request: %+v", res)
	}
	f.has(shared, "a.txt", "b.txt", "m.txt")
	calls := ghCalls(f.gh)
	if strings.Count(calls, "pr create") != before {
		t.Fatalf("no second pull request: %s", calls)
	}
	if !strings.Contains(calls, "pr comment 7") || !strings.Contains(calls, "- add b for @​someone") || strings.Contains(calls, "- add a") {
		t.Fatalf("the pull request should say what this run added, and only that: %s", calls)
	}
	// A fix after review: the same run again says nothing more.
	commitIn(t, path, "b.txt", "better\n", "fix b")
	f.lands(s)
	if n := strings.Count(ghCalls(f.gh), "pr comment"); n != 1 {
		t.Fatalf("one comment a run, got %d", n)
	}
	f.end(s)
	if refs := must(t, f.ctx, f.linked, "for-each-ref", "refs/dutyboard/pr"); refs != "" {
		t.Fatalf("an ended duty leaves nothing recorded: %s", refs)
	}
}

func TestARunWithNothingNewLeavesThePullRequest(t *testing.T) {
	f := newPRFixture(t)
	f.firstRun()
	f.person("main", "m.txt")
	was := must(t, f.ctx, f.remote, "rev-parse", shared)
	s, _ := f.run("duty_01B")
	res := f.integrate(s)
	if !res.OK || !res.NoOp || res.PR == "" || res.ClosedPR != "" {
		t.Fatalf("nothing new, and the pull request stays: %+v", res)
	}
	if must(t, f.ctx, f.remote, "rev-parse", shared) != was || strings.Contains(ghCalls(f.gh), "pr close") {
		t.Fatal("the pull request was touched")
	}
}

func TestARunThatUndoesThePullRequestClosesIt(t *testing.T) {
	f := newPRFixture(t)
	f.firstRun()
	s, path := f.run("duty_01B")
	must(t, f.ctx, path, "rm", "--quiet", "a.txt")
	must(t, f.ctx, path, "commit", "--quiet", "-m", "not needed after all")
	if res := f.integrate(s); !res.NoOp || res.ClosedPR == "" {
		t.Fatalf("a pull request left with no change is closed: %+v", res)
	}
}

func TestTheNextRunStartsOverOnceThePullRequestIsOver(t *testing.T) {
	for _, tc := range []struct {
		state   string
		deleted bool
	}{{"MERGED", false}, {"MERGED", true}, {"CLOSED", false}} {
		f := newPRFixture(t)
		f.firstRun()
		want := []string{"b.txt"}
		if tc.state == "MERGED" {
			f.squash(shared)
			want = []string{"a.txt", "b.txt"}
		}
		f.pr(7, shared, tc.state)
		if tc.deleted {
			must(t, f.ctx, f.remote, "branch", "-D", shared)
		}
		s, path := f.run("duty_01B")
		if exists(filepath.Join(path, "a.txt")) != (tc.state == "MERGED") || f.m.Carried(f.ctx, s) != nil {
			t.Fatalf("%+v: it should start from the base", tc)
		}
		commitIn(t, path, "b.txt", "b\n", "add b")
		f.lands(s)
		f.has(shared, want...)
		if n := must(t, f.ctx, f.remote, "rev-list", "--count", "main.."+shared); n != "1" {
			t.Fatalf("%+v: the new pull request should hold one commit, has %s", tc, n)
		}
		if n := strings.Count(ghCalls(f.gh), "pr create"); n != 2 {
			t.Fatalf("%+v: a pull request of its own, got %d created", tc, n)
		}
	}
}

func TestThePullRequestEndsWhileARunWorks(t *testing.T) {
	for _, tc := range []struct {
		state string
		want  []string
	}{{"MERGED", []string{"a.txt", "b.txt"}}, {"CLOSED", []string{"b.txt"}}} {
		f := newPRFixture(t)
		f.firstRun()
		s, path := f.run("duty_01B")
		commitIn(t, path, "b.txt", "b\n", "add b")
		if tc.state == "MERGED" {
			f.squash(shared)
		}
		f.pr(7, shared, tc.state)
		if tc.state == "MERGED" {
			must(t, f.ctx, f.remote, "branch", "-D", shared)
		}
		f.lands(s)
		f.has(shared, tc.want...)
		if n := must(t, f.ctx, f.remote, "rev-list", "--count", "main.."+shared); n != "1" {
			t.Fatalf("%s: only its own commit goes in the new pull request, has %s", tc.state, n)
		}
	}
}

func TestCommitsAPersonPushedAreKept(t *testing.T) {
	f := newPRFixture(t)
	f.firstRun()
	s, path := f.run("duty_01B")
	commitIn(t, path, "b.txt", "b\n", "add b")
	f.person(shared, "p.txt")
	f.lands(s)
	f.has(shared, "a.txt", "b.txt", "p.txt")
	f.person(shared, "q.txt") // and again, after this run pushed
	commitIn(t, path, "c.txt", "c\n", "add c")
	f.lands(s)
	f.has(shared, "a.txt", "b.txt", "c.txt", "p.txt", "q.txt")

	// What cannot be put together is the session's to resolve, and nothing is pushed until it has.
	commitIn(t, path, "x.txt", "ours\n", "ours")
	f.person(shared, "x.txt")
	if res := f.integrate(s); res.OK || len(res.Conflicts) != 1 {
		t.Fatalf("a conflict should stop it: %+v", res)
	}
	write(t, filepath.Join(path, "x.txt"), "both\n")
	must(t, f.ctx, path, "add", "x.txt")
	must(t, f.ctx, path, "-c", "core.editor=true", "rebase", "--continue")
	f.lands(s)
	f.has(shared, "a.txt", "b.txt", "c.txt", "p.txt", "q.txt", "x.txt")
}

// Two runs at once (an older one was sent back) start from the base and land one after the other.
func TestOverlappingRunsKeepEachOthersWork(t *testing.T) {
	f := newPRFixture(t)
	a, pathA := f.run("duty_01A")
	b, pathB := f.run("duty_01B")
	commitIn(t, pathA, "a.txt", "a\n", "add a")
	commitIn(t, pathB, "b.txt", "b\n", "add b")
	f.lands(a)
	f.pr(7, shared, "OPEN")
	f.lands(b)
	f.has(shared, "a.txt", "b.txt")
	// The session may rewrite what it pushed itself.
	must(t, f.ctx, pathB, "commit", "--quiet", "--amend", "-m", "add b, reworded")
	f.lands(b)
	f.has(shared, "a.txt", "b.txt")
}

func TestABaseThatConflictsIsLeftForTheSession(t *testing.T) {
	f := newPRFixture(t)
	s, path := f.run("duty_01A")
	commitIn(t, path, "x.txt", "ours\n", "ours")
	f.lands(s)
	f.end(s)
	f.pr(7, shared, "OPEN")
	f.person("main", "x.txt")
	s, path = f.run("duty_01B")
	if c := f.m.Carried(f.ctx, s); c == nil || !c.Conflicts {
		t.Fatalf("it should say the base conflicts: %+v", c)
	}
	if merging(f.ctx, path) || must(t, f.ctx, path, "status", "--porcelain") != "" {
		t.Fatal("the worktree should be clean")
	}
}

// A finished duty sent back used to start from the base, and its push dropped what its open pull
// request held.
func TestADutySentBackKeepsItsPullRequest(t *testing.T) {
	f := newPRFixture(t)
	s := Spec{Repo: f.linked, Board: "b", DutyID: "duty_01A", ByPR: true}
	s, path := f.start(s)
	commitIn(t, path, "a.txt", "a\n", "add a")
	f.lands(s)
	f.end(s)
	f.pr(7, s.Branch(), "OPEN")

	s, path = f.start(s)
	if !exists(filepath.Join(path, "a.txt")) {
		t.Fatal("it should start from its open pull request")
	}
	commitIn(t, path, "b.txt", "b\n", "add b")
	if res := f.lands(s); res.PR == "" {
		t.Fatalf("it should update its pull request: %+v", res)
	}
	f.has(s.Branch(), "a.txt", "b.txt")
	if strings.Contains(ghCalls(f.gh), "pr comment") {
		t.Fatal("a pull request of its own needs no comment")
	}
}

// Without GitHub's CLI, only whether the base has the branch's work can be told.
func TestWithoutGitHubTheBranchIsCarriedOnUntilTheBaseHasIt(t *testing.T) {
	f := newPRFixture(t)
	f.firstRun()
	write(t, filepath.Join(f.gh, "list.json"), "not json")
	s, path := f.run("duty_01B")
	if !exists(filepath.Join(path, "a.txt")) || f.m.Carried(f.ctx, s) == nil {
		t.Fatal("work that may not be merged is carried on")
	}
	f.end(s)
	f.squash(shared)
	s, _ = f.run("duty_01C")
	if f.m.Carried(f.ctx, s) != nil {
		t.Fatal("the base has it all: start over")
	}
}
