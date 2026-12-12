package daemon

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"

	"github.com/altlimit/dutyboard/cli/internal/board"
	"github.com/altlimit/dutyboard/cli/internal/worktree"
)

// stackBoard is a board that records what the machine says of a duty's stack, and its notes.
type stackBoard struct {
	mu     sync.Mutex
	stacks []json.RawMessage
	notes  []string
}

func (b *stackBoard) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	body, _ := io.ReadAll(r.Body)
	var msg map[string]json.RawMessage
	_ = json.Unmarshal(body, &msg)
	b.mu.Lock()
	defer b.mu.Unlock()
	switch r.URL.Path {
	case "/duty/stack":
		b.stacks = append(b.stacks, msg["stack"])
	case "/duty/checkpoint":
		var text string
		_ = json.Unmarshal(msg["message"], &text)
		b.notes = append(b.notes, text)
	}
	_, _ = io.WriteString(w, `{"ok":true}`)
}

func (b *stackBoard) said() ([]string, []string) {
	b.mu.Lock()
	defer b.mu.Unlock()
	out := make([]string, len(b.stacks))
	for i, s := range b.stacks {
		out[i] = string(s)
	}
	return out, append([]string(nil), b.notes...)
}

// fakeGH puts a gh on PATH that answers `pr list` and `pr view N` from files in dir, and fails
// everything else.
func fakeGH(t *testing.T) string {
	t.Helper()
	if runtime.GOOS == "windows" {
		t.Skip("the fake gh is a shell script")
	}
	dir := t.TempDir()
	script := "#!/bin/sh\n" +
		"d=" + dir + "\n" +
		"if [ \"$1 $2\" = \"pr list\" ]; then cat \"$d/list.json\"; exit 0; fi\n" +
		"if [ \"$1 $2\" = \"pr view\" ] && [ -f \"$d/pr-$3.json\" ]; then cat \"$d/pr-$3.json\"; exit 0; fi\n" +
		"echo 'no such pull request' >&2; exit 1\n"
	writeFile(t, filepath.Join(dir, "gh"), []byte(script))
	if err := os.Chmod(filepath.Join(dir, "gh"), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", dir+string(os.PathListSeparator)+os.Getenv("PATH"))
	return dir
}

func ghSays(t *testing.T, dir, name string, v any) {
	t.Helper()
	b, _ := json.Marshal(v)
	writeFile(t, filepath.Join(dir, name), b)
}

func ghPR(n int, branch, base, head, state string) map[string]any {
	return map[string]any{"number": n, "title": "Fix " + branch, "headRefName": branch, "baseRefName": base, "headRefOid": head,
		"state": state, "url": fmt.Sprintf("https://github.com/o/r/pull/%d", n), "updatedAt": "2026-12-01T00:00:00Z", "isCrossRepository": false}
}

// stackFixture is a session's run on a pull-request board, with another duty's branch pushed as its
// open pull request #7.
func stackFixture(t *testing.T) (d *Daemon, run *Run, b *stackBoard, gh, remote, clone, aHead string) {
	t.Helper()
	// Moving a stack rebases, which commits. The daemon refuses a machine with no commit author, so
	// this test machine has one, whatever the CI runner's git is configured with.
	for _, kv := range [][2]string{{"GIT_AUTHOR_NAME", "t"}, {"GIT_AUTHOR_EMAIL", "t@example.com"}, {"GIT_COMMITTER_NAME", "t"}, {"GIT_COMMITTER_EMAIL", "t@example.com"}} {
		t.Setenv(kv[0], kv[1])
	}
	gh = fakeGH(t)
	b = &stackBoard{}
	srv := httptest.NewServer(b)
	t.Cleanup(srv.Close)
	d, run = redactionDaemon(t, srv.URL, io.Discard)
	profile := &board.Profile{RepoURL: "https://example.test/r.git", DefaultBranch: "main"}
	profile.Git.Mode = "pr"
	d.views[run.Board] = board.BoardView{ProjectID: run.Board, Profile: profile}

	dir := t.TempDir()
	remote, clone = filepath.Join(dir, "remote.git"), filepath.Join(dir, "clone")
	guardGit(t, dir, "init", "--bare", "-b", "main", remote)
	guardGit(t, dir, "clone", remote, clone)
	commitGuardFile(t, clone, "initial.txt", "initial")
	guardGit(t, clone, "push", "origin", "main")
	other := filepath.Join(dir, "other")
	guardGit(t, dir, "clone", remote, other)
	guardGit(t, other, "checkout", "-b", "duty/duty_0A")
	commitGuardFile(t, other, "first.txt", "the first fix")
	guardGit(t, other, "push", "origin", "duty/duty_0A")
	aHead = guardGit(t, other, "rev-parse", "HEAD")

	run.Spec = worktree.Spec{Board: run.Board, DutyID: run.DutyID, Repo: clone, Base: "main"}
	if _, _, err := d.wt.Ensure(context.Background(), run.Spec); err != nil {
		t.Fatal(err)
	}
	ghSays(t, gh, "list.json", []any{ghPR(7, "duty/duty_0A", "main", aHead, "OPEN"), ghPR(9, "feature/x", "main", aHead, "OPEN")})
	ghSays(t, gh, "pr-7.json", ghPR(7, "duty/duty_0A", "main", aHead, "OPEN"))
	ghSays(t, gh, "pr-8.json", ghPR(8, "duty/duty_0C", "main", aHead, "CLOSED"))
	return d, run, b, gh, remote, clone, aHead
}

func stackCall(t *testing.T, d *Daemon, run *Run, args map[string]any) (string, bool) {
	t.Helper()
	reply, err := redactionCall(d, run, "duty_stack", args)
	if err != nil {
		t.Fatal(err)
	}
	var out struct {
		Result struct {
			IsError bool `json:"isError"`
			Content []struct {
				Text string `json:"text"`
			} `json:"content"`
		} `json:"result"`
	}
	if err := json.Unmarshal(reply, &out); err != nil || len(out.Result.Content) == 0 {
		t.Fatalf("reply %s: %v", reply, err)
	}
	return out.Result.Content[0].Text, out.Result.IsError
}

func TestOnlyAPullRequestBoardStartsFromAPullRequest(t *testing.T) {
	d, run, _, _, _, _, _ := stackFixture(t)
	ctx := context.Background()
	v := d.views[run.Board]
	if s := landsIn(ctx, v, run.Spec, "duty/sch_01S"); !s.ByPR || s.PRBranch != "duty/sch_01S" {
		t.Fatalf("a recurring duty's run should land on the shared branch: %+v", s)
	}
	for _, branch := range []string{"", "main", "duty/sch_01S/../main", "--force"} {
		if s := landsIn(ctx, v, run.Spec, branch); !s.ByPR || s.PRBranch != "" {
			t.Fatalf("%q is no shared branch: %+v", branch, s)
		}
	}
	v.Profile.Git.Mode = "push"
	if s := landsIn(ctx, v, run.Spec, "duty/sch_01S"); s.ByPR || s.PRBranch != "" {
		t.Fatalf("a board that pushes must never start from unmerged work: %+v", s)
	}
}

func TestStackIsOfferedOnlyWhereADutyCouldBuildOnAPullRequest(t *testing.T) {
	d, run, _, _, _, _, _ := stackFixture(t)
	ctx := context.Background()
	if !d.offersStack(ctx, run) {
		t.Fatal("a work duty on a pull-request board should be offered duty_stack")
	}
	child := &Run{Board: run.Board, DutyID: run.DutyID, Kind: "work", Spec: run.Spec, Child: true}
	review := &Run{Board: run.Board, DutyID: run.DutyID, Kind: "note_review", Spec: run.Spec}
	oneSpec := run.Spec
	oneSpec.PRBranch = "duty/sch_01S"
	onePR := &Run{Board: run.Board, DutyID: run.DutyID, Kind: "work", Spec: oneSpec}
	for name, r := range map[string]*Run{"child": child, "note review": review, "run that keeps one pull request": onePR} {
		if d.offersStack(ctx, r) {
			t.Fatalf("a %s should not be offered duty_stack", name)
		}
	}
	d.views[run.Board].Profile.Git.Mode = "push"
	if d.offersStack(ctx, run) {
		t.Fatal("a board that pushes to its base has no pull request to build on")
	}
}

func TestStackListsMovesAndRecords(t *testing.T) {
	d, run, b, _, _, _, aHead := stackFixture(t)
	listed, isErr := stackCall(t, d, run, map[string]any{})
	if isErr || !strings.Contains(listed, `"number":7`) || strings.Contains(listed, `"number":9`) {
		t.Fatalf("only duty pull requests should be listed: %s", listed)
	}

	words, isErr := stackCall(t, d, run, map[string]any{"pr": 8})
	stacks, _ := b.said()
	if !isErr || !strings.Contains(words, "closed") || len(stacks) != 0 {
		t.Fatalf("a closed pull request should be refused before the board is asked: %s %v", words, stacks)
	}

	words, isErr = stackCall(t, d, run, map[string]any{"pr": 7})
	stacks, notes := b.said()
	if isErr || len(stacks) != 1 || !strings.Contains(stacks[0], `"branch":"duty/duty_0A"`) || !strings.Contains(stacks[0], aHead) {
		t.Fatalf("the board should record the stack: %s %v", words, stacks)
	}
	if run.Spec.Base != "duty/duty_0A" || run.stack == nil || run.stack.PR != 7 || len(notes) != 1 || !strings.Contains(notes[0], "#7") {
		t.Fatalf("the run should build on #7 now: %+v %+v %v", run.Spec, run.stack, notes)
	}
	path := d.wt.PathOf(run.Spec)
	if got := guardGit(t, path, "rev-parse", "HEAD"); got != aHead {
		t.Fatalf("the worktree should start from #7's branch: %s", got)
	}

	words, isErr = stackCall(t, d, run, map[string]any{"pr": 0})
	stacks, _ = b.said()
	if isErr || len(stacks) != 2 || stacks[1] != "null" || run.Spec.Base != "main" || run.stack != nil {
		t.Fatalf("pr 0 should move it back onto main: %s %v %+v", words, stacks, run.Spec)
	}
	if _, err := os.Stat(filepath.Join(path, "first.txt")); err == nil {
		t.Fatal("back on main, the other duty's work should be gone from this worktree")
	}
}

func TestStackRefusesUncommittedWorkWithoutAskingTheBoard(t *testing.T) {
	d, run, b, _, _, _, _ := stackFixture(t)
	writeFile(t, filepath.Join(d.wt.PathOf(run.Spec), "draft.txt"), []byte("draft"))
	words, isErr := stackCall(t, d, run, map[string]any{"pr": 7})
	if stacks, _ := b.said(); !isErr || !strings.Contains(words, "uncommitted") || len(stacks) != 0 {
		t.Fatalf("uncommitted work should be refused first: %s %v", words, stacks)
	}
}

func TestSettleMovesAMergedStackBackOntoTheBase(t *testing.T) {
	d, run, b, gh, remote, _, aHead := stackFixture(t)
	if _, isErr := stackCall(t, d, run, map[string]any{"pr": 7}); isErr {
		t.Fatal("stacking should work")
	}
	path := d.wt.PathOf(run.Spec)
	commitGuardFile(t, path, "second.txt", "the second fix")
	ctx := context.Background()
	v := d.view(run.Board)

	run.repoMu.Lock()
	open := d.settleStack(ctx, run, v, false)
	run.repoMu.Unlock()
	if open != "" || run.stack == nil {
		t.Fatalf("an open pull request leaves the duty where it is: %q", open)
	}

	// #7 is squash-merged on GitHub and its branch deleted.
	merger := filepath.Join(t.TempDir(), "merger")
	guardGit(t, filepath.Dir(merger), "clone", remote, merger)
	guardGit(t, merger, "merge", "--squash", "origin/duty/duty_0A")
	commitGuardFile(t, merger, "first.txt", "the first fix")
	guardGit(t, merger, "push", "origin", "HEAD:main", ":duty/duty_0A")
	squash := guardGit(t, merger, "rev-parse", "HEAD")
	ghSays(t, gh, "pr-7.json", ghPR(7, "duty/duty_0A", "main", aHead, "MERGED"))

	run.repoMu.Lock()
	stuck := d.settleStack(ctx, run, v, false)
	run.repoMu.Unlock()
	stacks, notes := b.said()
	if stuck != "" || run.stack != nil || run.Spec.Base != "main" || stacks[len(stacks)-1] != "null" || !strings.Contains(notes[len(notes)-1], "merged") {
		t.Fatalf("a merged stack should be dropped: %q %+v %v %v", stuck, run.Spec, stacks, notes)
	}
	if got := guardGit(t, path, "rev-parse", "HEAD^"); got != squash {
		t.Fatalf("only this duty's own commit should sit on main: parent %s, want %s", got, squash)
	}

	// Closed unmerged instead: the session is told, and nothing moves.
	run.stack = &board.Stack{PR: 8, Branch: "duty/duty_0C", Base: "main", Head: aHead}
	run.repoMu.Lock()
	words := d.settleStack(ctx, run, v, false)
	run.repoMu.Unlock()
	if !strings.Contains(words, "closed without merging") || run.stack == nil {
		t.Fatalf("a closed pull request should be reported: %q", words)
	}
}
