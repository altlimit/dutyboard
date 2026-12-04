package daemon

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/altlimit/dutyboard/cli/internal/board"
	"github.com/altlimit/dutyboard/cli/internal/deploy"
	"github.com/altlimit/dutyboard/cli/internal/worktree"
)

// watchDeploy starts no watcher for a delivery child, by its own check: the follow it would start is
// counted here before followDeploy's own refusal could hide it.
func TestWatchDeployStartsNoWatcherForAChild(t *testing.T) {
	var started atomic.Int32
	old := followLanding
	followLanding = func(d *Daemon, ctx context.Context, run *Run, l landing, opts deploy.Options, watch *landingWatch) {
		started.Add(1)
		old(d, ctx, run, l, opts, watch)
	}
	t.Cleanup(func() { followLanding = old })

	for _, child := range []bool{false, true} {
		started.Store(0)
		f := newWaitFixture(t)
		var lists atomic.Int32
		f.d.github = countingGitHub(&lists)
		if child {
			f.board.set(func(b *waitBoard) { b.extra = childFields() })
			f.run.Child, f.run.Parent = true, testRoot
		}
		before := f.board.seen()
		f.d.watchDeploy(f.ctx, f.run, f.d.view(f.run.Board), fastFollow)
		f.settle()
		seen := f.board.seen()
		switch {
		case !child && started.Load() != 1:
			t.Fatalf("watchDeploy started %d watchers for an ordinary landing; want 1, or this test proves nothing", started.Load())
		case child && (started.Load() != 0 || lists.Load() != 0 || len(seen.notes) != len(before.notes) || seen.asked != before.asked):
			t.Fatalf("for a delivery child watchDeploy started %d watchers, listed runs %d times, noted %q, reported %d; want none",
				started.Load(), lists.Load(), seen.notes, seen.asked-before.asked)
		}
	}
}

// dispatchHeld starts no workflow for a delivery child, by its own check, even with a held wait on
// its record and a board that says the duty waits in it.
func TestDispatchHeldStartsNothingForAChild(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("the gh double is a POSIX shell script")
	}
	for _, child := range []bool{false, true} {
		f := newWaitFixture(t)
		dir := t.TempDir()
		calls := filepath.Join(dir, "calls")
		if err := os.WriteFile(filepath.Join(dir, "gh"), []byte("#!/bin/sh\necho \"$*\" >> '"+calls+"'\n"), 0o700); err != nil {
			t.Fatal(err)
		}
		t.Setenv("PATH", dir+string(os.PathListSeparator)+os.Getenv("PATH"))
		profile := f.d.views[f.run.Board].Profile
		profile.Deploy.Method, profile.Deploy.Workflows, profile.DefaultBranch = "ci-dispatch", []string{"one.yml"}, "main"
		if text, _ := f.complete("Shipped it"); !strings.HasPrefix(text, "Not done yet") {
			t.Fatalf("the setup's complete was not held: %q", text)
		}
		if child {
			f.board.set(func(b *waitBoard) { b.extra = childFields() })
			f.run.Child, f.run.Parent = true, testRoot
		}
		rec, _ := f.record()
		landings := landingsOf(f.run.Board, f.run.DutyID, rec.Deploy)
		wait := newDeployWait(rec.Deploy.ID, time.Now(), landings, f.run.mask)
		var unseen []string
		follow, still := f.d.dispatchHeld(f.ctx, f.run, landings[0], &landingWatch{wait: wait, worker: &waitWorker{cancel: func() {}}}, func(m string) { unseen = append(unseen, m) })
		said, _ := os.ReadFile(calls)
		started := slices.DeleteFunc(strings.Split(string(said), "\n"), func(l string) bool { return !strings.HasPrefix(l, "workflow run ") })
		rec, _ = f.record()
		switch {
		case !child && (len(started) != 1 || !still):
			t.Fatalf("an ordinary held landing started %v (still %t); want one.yml started, or this test proves nothing", started, still)
		case child && (len(started) != 0 || still || len(follow) != 0 || len(unseen) != 0 || rec.Deploy.RunDispatched("", "one.yml")):
			t.Fatalf("for a delivery child dispatchHeld started %v, follows %v (still %t), said %q, recorded a dispatch %t; want nothing",
				started, follow, still, unseen, rec.Deploy.RunDispatched("", "one.yml"))
		}
	}
}

// guard refuses a delivery child's altengine_deploy_* call itself, before the call reaches
// altengineDeploy: nothing is read or uploaded.
func TestGuardRefusesAChildsAltengineDeploy(t *testing.T) {
	d, run, _, uploads, keys := deployFixture(t, childFields())
	args := map[string]any{"instance": "site", "path": "."}
	s := &session{board: run.Board, agent: run.Agent, run: run}
	for _, name := range []string{"altengine_deploy_static", "altengine_deploy_function"} {
		if got := guard(s, name, args); got != "" {
			t.Fatalf("guard refused %s for an ordinary run: %q; want it passed, or this test proves nothing", name, got)
		}
	}
	run.Child, run.Parent = true, testRoot
	for _, name := range []string{"altengine_deploy_static", "altengine_deploy_function"} {
		if got := guard(s, name, args); got != childNoDeploy {
			t.Fatalf("guard answered %q to a child's %s; want %q", got, name, childNoDeploy)
		}
	}
	_ = d
	if uploads.Load() != 0 || keys.Load() != 0 {
		t.Fatalf("uploads %d, key reads %d; want none", uploads.Load(), keys.Load())
	}
}

// importBoard answers what a resumed delivery parent reads: its duty, with the announced heads only
// on /duty/get, and its children.
type importBoard struct {
	duty     map[string]any
	children []map[string]any
	gets     atomic.Int32
}

func (b *importBoard) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	_, _ = io.Copy(io.Discard, r.Body)
	switch r.URL.Path {
	case "/duty/get":
		b.gets.Add(1)
		_ = json.NewEncoder(w).Encode(map[string]any{"duty": b.duty})
	case "/duty/children":
		_ = json.NewEncoder(w).Encode(map[string]any{"children": b.children})
	default:
		_, _ = io.WriteString(w, "{}")
	}
}

// A parent resumed by a claim, whose brief carries only the group's summary, reads its duty for the
// announced heads and merges both children's work into its worktree before its session starts.
func TestAResumedParentReadsTheHeadsBeforeImporting(t *testing.T) {
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("no git")
	}
	ctx := context.Background()
	root := t.TempDir()
	remote, clone := filepath.Join(root, "remote.git"), filepath.Join(root, "clone")
	gitIn(t, root, "init", "--quiet", "--bare", "-b", "main", remote)
	gitIn(t, root, "clone", "--quiet", remote, clone)
	gitIn(t, clone, "checkout", "--quiet", "-b", "main")
	if err := os.WriteFile(filepath.Join(clone, "README.md"), []byte("base\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	gitIn(t, clone, "add", "-A")
	gitIn(t, clone, "commit", "--quiet", "-m", "base")
	gitIn(t, clone, "push", "--quiet", "origin", "main")

	fake := &importBoard{}
	srv := httptest.NewServer(fake)
	t.Cleanup(srv.Close)
	t.Setenv("DUTYBOARD_BRIDGE", "")
	t.Setenv("DUTYBOARD_RUN_TOKEN", "")
	d, run := redactionDaemon(t, srv.URL, io.Discard)
	d.opt.Config.MachineID = waitMachine
	d.workspaces[run.Board] = clone
	d.views[run.Board] = board.BoardView{ProjectID: run.Board, Profile: &board.Profile{RepoURL: "https://example.test/r.git", DefaultBranch: "main"}}
	run.DutyID = testRoot
	v := d.view(run.Board)

	group, err := d.deliveryGroup(ctx, run, run.Board, testRoot, v)
	if err != nil {
		t.Fatal(err)
	}
	parentPath, _, err := d.wt.Ensure(ctx, group.Repos[0])
	if err != nil {
		t.Fatal(err)
	}
	if _, err := d.wt.PrepareDelivery(ctx, group); err != nil {
		t.Fatal(err)
	}
	// Two children, each worked from the accumulator and contributed under an acknowledged reservation.
	var kids []map[string]any
	for i, child := range []string{"duty_01M8Y4GKVAWJF5T2WYRQF279HA", "duty_01M8Y4GKVAWJF5T2WYRQF279HB"} {
		path, err := d.wt.EnsureDeliveryChild(ctx, group, child, mainRepoKey)
		if err != nil {
			t.Fatal(err)
		}
		file := "piece-" + string(rune('a'+i)) + ".txt"
		if err := os.WriteFile(filepath.Join(path, file), []byte(file+"\n"), 0o644); err != nil {
			t.Fatal(err)
		}
		gitIn(t, path, "add", "-A")
		gitIn(t, path, "commit", "--quiet", "-m", file)
		a := worktree.DeliveryAttempt{Child: child, OperationID: "c-" + child[len(child)-2:], Generation: int64(i)}
		if _, err := d.wt.Contribute(ctx, group, a, map[string]worktree.ContributionCheck{mainRepoKey: {}}); err != nil {
			t.Fatal(err)
		}
		if err := d.wt.AcknowledgeDelivery(ctx, group, a, a.Generation+1, false); err != nil {
			t.Fatal(err)
		}
		kids = append(kids, map[string]any{"id": child, "title": "Piece", "status": "done", "delivery_contribution": map[string]any{"state": "integrated"}})
	}
	heads, err := d.wt.DeliveryHeads(ctx, group)
	if err != nil || len(heads) != 1 || heads[0].Head == nil {
		t.Fatalf("accumulator heads %+v, %v", heads, err)
	}
	summary := map[string]any{"protocol": 1, "phase": "open", "machine_id": waitMachine, "generation": 2,
		"counts": map[string]any{"total": 2, "terminal": 2, "integrated": 2}}
	fake.duty = map[string]any{"duty_id": testRoot, "status": "active", "kind": "work", "delivery_group": summary,
		"delivery_heads": []any{map[string]any{"name": mainRepoKey, "head": *heads[0].Head}}}
	fake.children = kids

	// What a claim gives: the group's summary, no heads.
	var brief board.Duty
	raw, _ := json.Marshal(map[string]any{"duty_id": testRoot, "status": "active", "kind": "work", "delivery_group": summary})
	if err := json.Unmarshal(raw, &brief); err != nil || brief.DeliveryGroup == nil || brief.DeliveryHeads != nil {
		t.Fatalf("brief %+v, %v", brief, err)
	}
	got := d.importChildren(ctx, run, &brief)
	if got == nil || got.Problem != "" || !slices.Equal(got.Imported, []string{"main"}) || len(got.Children) != 2 || fake.gets.Load() == 0 {
		t.Fatalf("imported %+v after %d reads of the duty; want both children's work merged in, without a problem", got, fake.gets.Load())
	}
	for _, file := range []string{"piece-a.txt", "piece-b.txt"} {
		if _, err := os.Stat(filepath.Join(parentPath, file)); err != nil {
			t.Fatalf("the parent's worktree lacks %s after the import: %v", file, err)
		}
	}
	if !run.grouped.Load() {
		t.Fatal("the resumed parent's run does not know it is grouped")
	}
}

// A claimed duty the board says is a delivery child is launched as one: on a machine its group is
// not bound to, it is parked, and no session starts on a fresh worktree of the base.
func TestLaunchKnowsAClaimedDeliveryChild(t *testing.T) {
	f := newExecuteFixture(t)
	duty := &board.Duty{ID: f.run.DutyID, Title: "Piece", Kind: "work", Brief: "Do it.", Status: "active",
		DeliveryParentID: testRoot, DeliveryProtocol: 1, DeliveryMachineID: "machine_elsewhere"}
	f.d.launch(f.ctx, f.run.Board, f.run.Agent, duty, false)
	f.until("the child parked or its session started", func() bool {
		_, err := os.Stat(filepath.Join(f.dir, "started"))
		return err == nil || slices.Contains(f.board.seen().log, "/duty/checkpoint")
	})
	_, startErr := os.Stat(filepath.Join(f.dir, "started"))
	if startErr == nil {
		_ = os.WriteFile(filepath.Join(f.dir, "end"), nil, 0o600)
	}
	f.settle()
	if startErr == nil || !slices.Contains(f.board.seen().log, "/duty/checkpoint") {
		t.Fatalf("a delivery child bound elsewhere started a session (%t), requests %v; want it parked unstarted", startErr == nil, f.board.seen().log)
	}
}
