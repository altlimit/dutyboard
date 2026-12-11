package daemon

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/altlimit/dutyboard/cli/internal/board"
	"github.com/altlimit/dutyboard/cli/internal/deploy"
	"github.com/altlimit/dutyboard/cli/internal/state"
)

// The whole of a held duty's life: held under a name the machine chose, followed by its worker,
// woken by a report the board can be asked about, held anew for a fix, and finished by its session.
func TestCompleteIsHeldForItsDeploy(t *testing.T) {
	f := newWaitFixture(t)
	text, isError := f.complete("Shipped it with " + runTestSecret)
	if isError || text != heldText {
		t.Fatalf("held duty_complete answered %q (error %t); want %q", text, isError, heldText)
	}
	seen := f.board.seen()
	if len(seen.completes) != 0 || len(seen.holds) != 1 || seen.status != "blocked" {
		t.Fatalf("the board saw %d completes and %d holds, and the duty is %s; want the complete held", len(seen.completes), len(seen.holds), seen.status)
	}
	want := map[string]any{"duty_id": f.run.DutyID, "agent_id": f.run.Agent, "wait_id": f.firstWait(),
		"outcome_summary": "Shipped it with [secret:SMOKE_TOKEN]", "waiting_for": "deploy-site.yml for 0123456789ab"}
	for key, value := range want {
		if seen.holds[0][key] != value {
			t.Errorf("/duty/deploy-wait %s = %q; want %q", key, seen.holds[0][key], value)
		}
	}
	rec, _ := f.record()
	wantLanding := state.DeployLanding{Clone: f.run.Spec.Repo, Commit: landedSHA, Method: "ci", Workflows: []string{"deploy-site.yml"}}
	if rec.Deploy == nil || !rec.Deploy.Held || rec.Deploy.ID != f.firstWait() || rec.Followed[""] != landedSHA ||
		time.Since(time.UnixMilli(rec.Deploy.Since)) > time.Minute || len(rec.Deploy.Landings) != 1 ||
		fmt.Sprint(rec.Deploy.Landings[0]) != fmt.Sprint(wantLanding) {
		t.Fatalf("the hold is not on record as held: %+v, followed %v", rec.Deploy, rec.Followed)
	}

	// The session's own record, read before the hold, is saved when it ends: the wait survives it.
	stale := state.RunRecord{Board: f.run.Board, Agent: f.run.Agent, Session: "conversation"}
	if err := state.SaveRunRecord(f.run.DutyID, &stale); err != nil {
		t.Fatal(err)
	}
	f.follow()
	seen = f.board.seen()
	if len(seen.reports) != 1 || seen.reports[0]["report"] != sitePassed || seen.reports[0]["complete"] != false ||
		seen.reports[0]["agent_id"] != f.run.Agent || seen.reports[0]["wait_id"] != f.firstWait() ||
		seen.reports[0]["report_id"] != reportID(sitePassed, false) ||
		!slices.Equal(seen.notes, []string{sitePassed}) || len(seen.fixes) != 0 || seen.status != "queued" {
		t.Fatalf("reports = %v, notes = %q, fixes = %v; want the duty woken once with %q, naming its wait", seen.reports, seen.notes, seen.fixes, sitePassed)
	}
	rec, kept := f.record()
	if !kept || rec.Deploy != nil || rec.Followed[""] != landedSHA || rec.Session != "conversation" {
		t.Fatalf("after the wake the record is %+v (kept %t); want its conversation kept and no wait", rec, kept)
	}

	// Woken, the session lands a fix: held, and followed, again, as another wait.
	f.session()
	f.land(nextSHA)
	if text, _ := f.complete("Fixed the deploy"); !strings.Contains(text, "deploy-site.yml for fedcba987654") {
		t.Fatalf("a second landing was not held: %q", text)
	}
	f.follow()
	seen = f.board.seen()
	if len(seen.holds) != 2 || len(seen.reports) != 2 || seen.reports[1]["wait_id"] == f.firstWait() || len(seen.notes) != 2 || seen.finishes != 0 {
		t.Fatalf("holds = %d, reports = %v, notes = %q; want the second landing held and reported as its own wait", len(seen.holds), seen.reports, seen.notes)
	}

	// Woken again with nothing new landed: the complete goes to the board, and finishes the duty.
	f.session()
	if text, _ := f.complete("Checked the deployed site"); text != "completed by the board" {
		t.Fatalf("a complete with nothing new landed answered %q", text)
	}
	// And the finished duty's landings are not followed a second time.
	f.d.watchDeploy(f.ctx, f.run, f.d.view(f.run.Board), fastFollow)
	f.settle()
	seen = f.board.seen()
	if !slices.Equal(seen.completes, []string{"Checked the deployed site"}) || seen.finishes != 1 || seen.status != "done" || len(seen.notes) != 2 {
		t.Fatalf("completes = %q, finishes = %d, notes = %q; want one complete passed on after two held landings", seen.completes, seen.finishes, seen.notes)
	}
}

// A session that calls duty_complete again while its duty waits — in turn, at once, or after the
// owner unticked the box — is told the same, from the record, and the board is not asked to finish.
func TestRepeatedCompleteStaysHeld(t *testing.T) {
	f := newWaitFixture(t)
	var wg sync.WaitGroup
	answers := make([]string, 8)
	for i := range answers {
		wg.Add(1)
		go func() {
			defer wg.Done()
			answers[i], _ = f.complete("Shipped it")
		}()
	}
	wg.Wait()
	seen := f.board.seen()
	if seen.status != "blocked" || seen.finishes != 0 || len(seen.holds) != 1 || seen.holdAsks != 1 || slices.ContainsFunc(answers, func(a string) bool { return a != heldText }) {
		t.Fatalf("the duty is %s after %d finishes and %d holds of %d asked, answered %q; want one hold and the same answer to all", seen.status, seen.finishes, len(seen.holds), seen.holdAsks, answers)
	}
	profile := f.d.views[f.run.Board].Profile
	for _, change := range []func(){
		func() { profile.Deploy.CheckAfter = false },
		func() { profile.Deploy.Workflows = []string{"replacement.yml"} },
		func() { profile.Deploy.Method = "command" },
		func() { f.d.views[f.run.Board] = board.BoardView{ProjectID: f.run.Board} },
	} {
		change()
		if text, isError := f.complete("Shipped it"); isError || text != heldText {
			t.Fatalf("after the board's settings changed, the repeated duty_complete answered %q (error %t)", text, isError)
		}
	}
	if seen := f.board.seen(); seen.status != "blocked" || seen.finishes != 0 || len(seen.completes)+seen.refused != 0 || seen.holdAsks != 1 {
		t.Fatalf("the duty is %s after %d finishes; the board was asked to hold %d times and to complete %d", seen.status, seen.finishes, seen.holdAsks, len(seen.completes)+seen.refused)
	}
	// Its deploy is followed to the end as it was held, and the duty woken.
	f.follow()
	if seen := f.board.seen(); reportOf(seen) != sitePassed || seen.status != "queued" {
		t.Fatalf("reports = %v, the duty is %s; want the held duty woken with the workflow it was held for", seen.reports, seen.status)
	}
	// The next landing, with the box unticked, completes at once.
	f.d.views[f.run.Board] = board.BoardView{ProjectID: f.run.Board, Profile: profile}
	profile.Deploy.Method, profile.Deploy.CheckAfter = "ci", false
	f.session()
	f.land(nextSHA)
	if text, _ := f.complete("Fixed it"); text != "completed by the board" {
		t.Fatalf("with the box unticked, a new landing's duty_complete answered %q", text)
	}
	if seen := f.board.seen(); seen.finishes != 1 || len(seen.holds) != 1 {
		t.Fatalf("finishes = %d, holds = %d; want the new landing completed, not held", seen.finishes, len(seen.holds))
	}
}

func TestCompleteIsNotHeld(t *testing.T) {
	for _, tc := range []struct {
		name   string
		change func(f *waitFixture, profile *board.Profile)
	}{
		{"the box is not ticked", func(_ *waitFixture, p *board.Profile) { p.Deploy.CheckAfter = false }},
		{"nothing landed, as on a pull-request board", func(f *waitFixture, _ *board.Profile) { f.run.landed = nil }},
		{"the landing was already followed", func(f *waitFixture, _ *board.Profile) { f.run.followed = map[string]string{"": landedSHA} }},
		{"it deploys by none", func(_ *waitFixture, p *board.Profile) { p.Deploy.Method = "none" }},
		{"it deploys by a command", func(_ *waitFixture, p *board.Profile) { p.Deploy.Method = "command" }},
		{"it deploys to altengine", func(_ *waitFixture, p *board.Profile) { p.Deploy.Method = "altengine" }},
		{"the profile names no workflow", func(_ *waitFixture, p *board.Profile) { p.Deploy.Workflows = nil }},
		{"the repository has no clone here", func(f *waitFixture, _ *board.Profile) { f.run.Spec.Repo = "" }},
		{"this machine has no GitHub CLI", func(f *waitFixture, _ *board.Profile) {
			f.t.Setenv("PATH", f.t.TempDir())
			f.d.github = nil
		}},
		{"the duty is not work", func(f *waitFixture, _ *board.Profile) { f.run.Kind = "setup" }},
		{"the duty is delivered through its parent", func(f *waitFixture, _ *board.Profile) { f.run.Child = true }},
		{"the duty has no repository", func(f *waitFixture, _ *board.Profile) { f.run.Files = true }},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newWaitFixture(t)
			tc.change(f, f.d.views[f.run.Board].Profile)
			if f.run.Files {
				if _, held := f.d.holdForDeploy(f.ctx, &session{board: f.run.Board, agent: f.run.Agent, run: f.run}, nil, map[string]any{"outcome_summary": "Made the file"}); held {
					t.Fatal("a duty with no repository was held for a deploy")
				}
			} else if text, isError := f.complete("Shipped it"); isError || text != "completed by the board" {
				t.Fatalf("duty_complete answered %q (error %t); want it passed to the board", text, isError)
			}
			seen := f.board.seen()
			rec, _ := f.record()
			if seen.holdAsks != 0 || rec.Deploy != nil || len(rec.Followed) != 0 {
				t.Fatalf("the board was asked to hold %d times, record %+v; want nothing asked or recorded", seen.holdAsks, rec.Deploy)
			}
		})
	}
}

// What a session's duty_complete is answered, and what is left on record, for each answer the board
// can give to the hold (the answer table of docs/design/post-deploy-wait.md).
func TestHoldAnswers(t *testing.T) {
	for _, tc := range []struct {
		name  string
		setup func(f *waitFixture)
		// What the first duty_complete is answered, and where that leaves things.
		want       string
		wantStatus string // the duty on the board
		wantRecord string // "held", "asked" or "none"
		followed   bool   // the landing counts as followed
		// What the same session's next duty_complete is answered, if it asks again.
		next string
	}{
		{name: "taken", want: heldText, wantStatus: "blocked", wantRecord: "held", followed: true, next: heldText},
		{name: "taken, and the answer lost", setup: func(f *waitFixture) { f.net.add("/duty/deploy-wait", fault{lose: true}) },
			want: "call duty_complete again", wantStatus: "blocked", wantRecord: "asked", next: heldText},
		{name: "never arrived", setup: func(f *waitFixture) { f.net.add("/duty/deploy-wait", fault{never: true}) },
			want: "call duty_complete again", wantStatus: "active", wantRecord: "asked", next: heldText},
		{name: "answered 429 on the way", setup: func(f *waitFixture) { f.net.add("/duty/deploy-wait", fault{status: 429}) },
			want: "call duty_complete again", wantStatus: "active", wantRecord: "asked", next: heldText},
		{name: "answered 503 on the way", setup: func(f *waitFixture) { f.net.add("/duty/deploy-wait", fault{status: 503}) },
			want: "call duty_complete again", wantStatus: "active", wantRecord: "asked", next: heldText},
		{name: "refused: a person's note is unread", setup: func(f *waitFixture) { f.net.add("/duty/deploy-wait", fault{status: 409}) },
			want: "the duty is not complete: answered 409 on the way", wantStatus: "active", wantRecord: "asked", next: heldText},
		{name: "refused: forbidden", setup: func(f *waitFixture) { f.net.add("/duty/deploy-wait", fault{status: 403}) },
			want: "the duty is not complete: answered 403 on the way", wantStatus: "active", wantRecord: "asked", next: heldText},
		{name: "refused: no summary", setup: func(f *waitFixture) { f.net.add("/duty/deploy-wait", fault{status: 400}) },
			want: "the duty is not complete: answered 400 on the way", wantStatus: "active", wantRecord: "asked", next: heldText},
		{name: "a board with no such route", setup: func(f *waitFixture) { f.board.old = true },
			want: "completed by the board", wantStatus: "done", wantRecord: "none", next: "the duty is done"},
		{name: "a board with no such route, and the duty cannot be read", setup: func(f *waitFixture) {
			f.board.old = true
			f.net.add("/duty/get", fault{status: 503})
		}, want: "call duty_complete again", wantStatus: "active", wantRecord: "asked", next: "completed by the board"},
		{name: "taken, the answer lost, and then the board lost the route", setup: func(f *waitFixture) {
			f.net.add("/duty/deploy-wait", fault{lose: true}, fault{status: 404})
		}, want: "call duty_complete again", wantStatus: "blocked", wantRecord: "asked", next: heldText},
		{name: "no such route, and the duty is another agent's", setup: func(f *waitFixture) {
			f.board.old, f.board.agent = true, "m/2"
		}, want: "the board has no way to hold this duty, and the duty is active", wantStatus: "active", wantRecord: "asked"},
		{name: "the duty is gone", setup: func(f *waitFixture) { f.board.gone = true },
			want: "the duty is not complete: duty not found", wantRecord: "asked"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newWaitFixture(t)
			if tc.setup != nil {
				tc.setup(f)
			}
			text, isError := f.complete("Shipped it")
			if !strings.Contains(text, tc.want) || isError == (tc.want == heldText || tc.want == "completed by the board") {
				t.Fatalf("duty_complete answered %q (error %t); want %q", text, isError, tc.want)
			}
			seen := f.board.seen()
			rec, _ := f.record()
			record := "none"
			if rec.Deploy != nil {
				record = map[bool]string{true: "held", false: "asked"}[rec.Deploy.Held]
			}
			if (tc.wantStatus != "" && seen.status != tc.wantStatus) || record != tc.wantRecord || (rec.Followed[""] == landedSHA) != tc.followed {
				t.Fatalf("the duty is %s, the record %s (%+v), followed %v; want %s, %s, followed: %t", seen.status, record, rec.Deploy, rec.Followed, tc.wantStatus, tc.wantRecord, tc.followed)
			}
			if rec.Deploy != nil && (rec.Deploy.ID != f.firstWait() || len(rec.Deploy.Landings) != 1) {
				t.Fatalf("what was asked is on record as %+v", rec.Deploy)
			}
			if tc.next == "" {
				return
			}
			if text, _ := f.complete("Shipped it"); !strings.Contains(text, tc.next) {
				t.Fatalf("the next duty_complete answered %q; want %q", text, tc.next)
			}
			seen = f.board.seen()
			rec, _ = f.record()
			if tc.next == heldText && (seen.status != "blocked" || len(seen.holds) != 1 || seen.finishes != 0 || rec.Deploy == nil || !rec.Deploy.Held || rec.Followed[""] != landedSHA) {
				t.Fatalf("after the next duty_complete the duty is %s with %d holds, record %+v; want it held once", seen.status, len(seen.holds), rec.Deploy)
			}
		})
	}
}

// The board's older function is said once per board, however many duties complete on it.
func TestAnOlderBoardIsSaidOnce(t *testing.T) {
	f := newWaitFixture(t)
	f.board.old = true
	f.complete("Shipped it")
	f.board.set(func(b *waitBoard) { b.status = "active" })
	f.complete("Shipped it")
	if said := strings.Count(f.log.String(), "its DutyBoard is too old to hold one"); said != 1 || f.board.seen().finishes != 2 {
		t.Fatalf("the log named the older board %d times over %d completes:\n%s", said, f.board.seen().finishes, f.log.String())
	}
}

// The board says this landing's wait was held and has ended: the landing is not waited for twice.
// That is the board's word, which a machine that lost its record relies on.
func TestAWaitThatEndedIsNotHeldAgain(t *testing.T) {
	woken := func(t *testing.T) *waitFixture {
		f := newWaitFixture(t)
		f.complete("Shipped it")
		f.follow()
		f.session()
		// This machine lost what it knew: the landing looks never followed.
		if err := state.SaveRunRecord(f.run.DutyID, nil); err != nil {
			t.Fatal(err)
		}
		rec := state.RunRecord{Board: f.run.Board, Agent: f.run.Agent, Landed: map[string]string{"": landedSHA}}
		if err := state.SaveRunRecord(f.run.DutyID, &rec); err != nil {
			t.Fatal(err)
		}
		f.run.loadRecord()
		return f
	}
	t.Run("the duty is this session's: its complete is passed on", func(t *testing.T) {
		f := woken(t)
		if text, isError := f.complete("Checked it"); isError || text != "completed by the board" {
			t.Fatalf("duty_complete answered %q (error %t)", text, isError)
		}
		rec, _ := f.record()
		if seen := f.board.seen(); seen.finishes != 1 || len(seen.holds) != 1 || rec.Deploy != nil || rec.Followed[""] != landedSHA {
			t.Fatalf("finishes = %d, holds = %d, record %+v, followed %v", seen.finishes, len(seen.holds), rec.Deploy, rec.Followed)
		}
	})
	t.Run("the duty is another agent's now: nothing is passed on", func(t *testing.T) {
		f := woken(t)
		f.board.set(func(b *waitBoard) { b.agent = "m/2" })
		if text, isError := f.complete("Checked it"); !isError || !strings.Contains(text, "this deploy wait has ended") || f.board.seen().finishes != 0 {
			t.Fatalf("duty_complete answered %q (error %t) after %d finishes", text, isError, f.board.seen().finishes)
		}
	})
	t.Run("the duty is not this session's any more: nothing is passed on", func(t *testing.T) {
		f := woken(t)
		f.board.move("needs_decision")
		text, isError := f.complete("Checked it")
		if !isError || !strings.Contains(text, "this deploy wait has ended") {
			t.Fatalf("duty_complete answered %q (error %t); want the board's words", text, isError)
		}
		if seen := f.board.seen(); seen.finishes != 0 || seen.status != "needs_decision" {
			t.Fatalf("the duty is %s after %d finishes", seen.status, seen.finishes)
		}
	})
}

// A hold was asked for and nothing is known of it; then more lands (here behind the bridge's back:
// duty_integrate itself lands nothing until the hold is answered). What became of the first hold is
// read before another is asked for under another name, and a hold the board took after all follows
// what landed since: the wait keeps the board's name and follows the later commit.
func TestLandingMoreAfterAHoldWasAsked(t *testing.T) {
	for _, tc := range []struct {
		name  string
		fault fault
		first bool // the wait held is the first hold's
	}{
		{"the first hold was taken", fault{lose: true}, true},
		{"the first hold never arrived", fault{never: true}, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newWaitFixture(t)
			f.net.add("/duty/deploy-wait", tc.fault)
			f.complete("Shipped it")
			f.land(nextSHA)
			// The duty cannot be read: nothing is decided.
			f.net.add("/duty/get", fault{status: 503})
			if text, isError := f.complete("Shipped more"); !isError || !strings.Contains(text, "call duty_complete again") {
				t.Fatalf("with the duty unreadable, duty_complete answered %q", text)
			}
			text, isError := f.complete("Shipped more")
			if isError || !strings.Contains(text, "deploy-site.yml for fedcba987654") {
				t.Fatalf("duty_complete answered %q (error %t); want it held for the later commit", text, isError)
			}
			rec, _ := f.record()
			if seen := f.board.seen(); len(seen.holds) != 1 || seen.status != "blocked" || rec.Deploy == nil || !rec.Deploy.Held || rec.Deploy.ID != seen.wait.ID ||
				(rec.Deploy.ID == f.firstWait()) != tc.first || len(rec.Deploy.Landings) != 1 || rec.Deploy.Landings[0].Commit != nextSHA || rec.Followed[""] != nextSHA {
				t.Fatalf("holds = %d, the duty is %s in %+v, record %+v; want one wait, the record's, following the later commit", len(seen.holds), seen.status, seen.wait, rec.Deploy)
			}
		})
	}
}

// The hold was asked for the main repository's landing and refused, or lost. Before the session
// completes again it lands in another repository. What was asked no longer covers what landed: the
// hold asked for now is for both, and the duty is not done while the second deploys.
func TestLandingInAnotherRepositoryAfterAHoldWasAsked(t *testing.T) {
	t.Setenv("PATH", t.TempDir())
	for _, tc := range []struct {
		name  string
		first fault
	}{
		{"the first hold was refused for its summary", fault{status: 400}},
		{"the first hold never arrived", fault{never: true}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newWaitFixture(t)
			f.net.add("/duty/deploy-wait", tc.first)
			if _, isError := f.complete("First landing"); !isError {
				t.Fatal("the fixture's first hold was taken")
			}
			tools := f.twoRepositories()
			f.d.github = shipGitHub{list: func(repo, _ string) ([]deploy.Run, error) {
				if repo == tools {
					return []deploy.Run{shipRun("tools.yml", 55, "completed", "success")}, nil
				}
				return nil, nil
			}}
			text, isError := f.complete("Both repositories landed")
			if isError || !strings.Contains(text, "deploy-site.yml for 0123456789ab; tools.yml for abcdef012345 in `tools`") {
				t.Fatalf("duty_complete answered %q (error %t); want both landings held", text, isError)
			}
			rec, _ := f.record()
			if len(rec.Deploy.Landings) != 2 || rec.Followed["tools"] != toolsSHA {
				t.Fatalf("the hold on record is %+v, followed %v", rec.Deploy, rec.Followed)
			}
			f.follow()
			seen := f.board.seen()
			if seen.status != "queued" || seen.finishes != 0 || seen.reports[0]["complete"] != false || !strings.Contains(reportOf(seen), "Deployed: tools.yml passed for abcdef012345 in `tools`") {
				t.Fatalf("the duty is %s after %d finishes, told %q; want it woken with the second repository's deploy", seen.status, seen.finishes, reportOf(seen))
			}
		})
	}
}

// The board took the hold and its answer was lost, so the worker is who confirms it. What that wait
// follows is followed from then on: when nothing deployed and the duty is finished, its landing is
// not watched a second time — whatever the profile says by then, nothing is noted twice or dispatched.
func TestALandingTheWorkerConfirmedIsNotWatchedAgain(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("the gh transport double is a POSIX shell script")
	}
	bin := t.TempDir()
	calls := filepath.Join(bin, "calls")
	if err := os.WriteFile(filepath.Join(bin, "gh"), []byte("#!/bin/sh\necho \"$*\" >> '"+calls+"'\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", bin+string(os.PathListSeparator)+os.Getenv("PATH"))
	for _, method := range []string{"ci", "ci-dispatch"} {
		f := newWaitFixture(t)
		f.github()
		f.net.add("/duty/deploy-wait", fault{lose: true})
		f.complete("Shipped it")
		f.d.views[f.run.Board].Profile.Deploy.Method = method
		f.follow()
		seen := f.board.seen()
		said, _ := os.ReadFile(calls)
		if seen.status != "done" || !slices.Equal(seen.notes, []string{nothingDeployed}) || strings.Contains(string(said), "workflow run") {
			t.Fatalf("with the profile now %s: the duty is %s, notes %q, gh was asked %q; want one note and nothing started", method, seen.status, seen.notes, said)
		}
	}
}

// A worker a session displaced must not put back what the session ended: paused between its read of
// the duty and taking the wait up, it finds the duty's worker is another, or none, and does nothing.
func TestADisplacedWorkerRestoresNothing(t *testing.T) {
	f := newWaitFixture(t)
	f.net.add("/duty/deploy-wait", fault{lose: true})
	f.complete("Shipped it") // asked, taken by the board, not confirmed here
	rec, _ := f.record()
	asked := *rec.Deploy
	wait := newDeployWait(asked.ID, time.Now(), landingsOf(f.run.Board, f.run.DutyID, &asked), f.run.mask)
	old := &waitWorker{cancel: func() {}}
	f.d.waits = map[string]*waitWorker{f.run.DutyID: old}
	// The worker has read the duty waiting here. Before it takes the wait up, the board's clock
	// wakes the duty and a session claims it.
	f.board.clock()
	f.session()
	if rec, _ := f.record(); rec.Deploy != nil {
		t.Fatalf("the fixture's session left the wait on record: %+v", rec.Deploy)
	}
	if taken, _ := f.d.takeUp(f.run.DutyID, old, &asked, wait, false); taken || old.wait != nil {
		t.Fatal("a displaced worker took the wait up")
	}
	rec, _ = f.record()
	if rec.Deploy != nil || len(rec.Followed) != 0 {
		t.Fatalf("a displaced worker put the wait back: %+v, followed %v", rec.Deploy, rec.Followed)
	}
	// So the session's own complete is asked of the board, not answered from a wait that is over.
	if text, _ := f.complete("Checked it"); text == heldText {
		t.Fatal("the session of a woken duty was told its duty still waits")
	}
	// The session asks for the same wait again, and nothing is known of the answer. The displaced
	// worker, which once read the duty waiting, must not confirm what the session only asked.
	f.board.set(func(b *waitBoard) { b.status, b.wait = "active", nil })
	f.net.add("/duty/deploy-wait", fault{never: true})
	f.run.followed = nil
	if err := state.SaveRunRecord(f.run.DutyID, nil); err != nil {
		t.Fatal(err)
	}
	fresh := state.RunRecord{Board: f.run.Board, Agent: f.run.Agent, Landed: map[string]string{"": landedSHA}}
	if err := state.SaveRunRecord(f.run.DutyID, &fresh); err != nil {
		t.Fatal(err)
	}
	if text, isError := f.complete("Shipped it"); !isError || !strings.Contains(text, "call duty_complete again") {
		t.Fatalf("the fixture's second hold answered %q", text)
	}
	f.d.mu.Lock()
	delete(f.d.waits, f.run.DutyID)
	f.d.mu.Unlock()
	if taken, _ := f.d.takeUp(f.run.DutyID, old, &asked, wait, false); taken {
		t.Fatal("a displaced worker confirmed what a later session asked")
	}
	if rec, _ := f.record(); rec.Deploy == nil || rec.Deploy.Held || len(rec.Followed) != 0 {
		t.Fatalf("what the session asked is on record as %+v, followed %v; want it asked, not held", rec.Deploy, rec.Followed)
	}
	// And a worker that is not the duty's follows and reports nothing, whatever the board says.
	f.board.set(func(b *waitBoard) {
		b.status, b.wait = "blocked", &board.DeployWait{ID: asked.ID, MachineID: waitMachine}
	})
	f.d.github = shipGitHub{list: func(string, string) ([]deploy.Run, error) {
		t.Error("a displaced worker followed the deploy")
		return nil, nil
	}}
	f.d.driveWait(f.ctx, f.ctx, f.run.DutyID, old)
	f.settle()
	if seen := f.board.seen(); seen.asked != 0 {
		t.Fatalf("a displaced worker reported %d times", seen.asked)
	}
	if _, err := state.ForgetRunDeploy(f.run.DutyID, asked.ID); err != nil {
		t.Fatal(err)
	}
	// Nor does a worker still registered take up a wait the record no longer names.
	f.d.waits = map[string]*waitWorker{f.run.DutyID: old}
	if taken, _ := f.d.takeUp(f.run.DutyID, old, &asked, wait, false); taken {
		t.Fatal("a worker took up a wait that is not on record")
	}
	if rec, _ := f.record(); rec.Deploy != nil && rec.Deploy.ID == asked.ID && rec.Deploy.Held && rec.Followed[""] == "" {
		t.Fatalf("a wait not on record was confirmed: %+v", rec.Deploy)
	}
}

// A wait nobody follows is woken until the board answers, with the same report each time, and no
// longer once a session has the duty.
func TestAWaitNobodyFollowsIsWokenUntilTheBoardAnswers(t *testing.T) {
	unfollowed := func(t *testing.T) (*waitFixture, *board.Duty) {
		f := newWaitFixture(t)
		f.complete("Shipped it")
		duty, err := f.d.api.Get(f.ctx, f.run.Board, f.run.DutyID)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := state.EndRunDeploy(f.run.DutyID, duty.DeployWait.ID); err != nil {
			t.Fatal(err)
		}
		return f, duty
	}
	t.Run("the board cannot be reached at first", func(t *testing.T) {
		f, duty := unfollowed(t)
		f.net.add("/duty/deploy-report", fault{status: 503}, fault{never: true}, fault{lose: true})
		f.d.wakeIfUnknown(f.ctx, f.run, duty)
		f.d.wakeIfUnknown(f.ctx, f.run, duty) // seen again while it is being woken: one waking
		f.settle()
		seen := f.board.seen()
		if seen.status != "queued" || len(seen.reports) != 1 || seen.asked != 2 || seen.reports[0]["complete"] != false || !strings.Contains(reportOf(seen), "does not know which workflows") {
			t.Fatalf("the duty is %s after %d reports applied of %d; want it woken once the board answered", seen.status, len(seen.reports), seen.asked)
		}
	})
	// The board's last word on the wait ends the waking: it is not this machine's to report, or the
	// duty is gone — a 404 that a read of the duty confirms.
	for _, tc := range []struct {
		name string
		make func(f *waitFixture)
	}{
		{"the board refuses", func(f *waitFixture) { f.net.add("/duty/deploy-report", fault{status: 403}) }},
		{"the duty is gone", func(f *waitFixture) { f.board.set(func(b *waitBoard) { b.gone = true }) }},
		{"the board says it is another wait's", func(f *waitFixture) { f.board.set(func(b *waitBoard) { b.wait.ID = "another" }) }},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f, duty := unfollowed(t)
			tc.make(f)
			f.d.wakeIfUnknown(f.ctx, f.run, duty)
			f.settle()
			seen := f.board.seen()
			if len(seen.reports) != 0 || seen.status != "blocked" || seen.asked > 1 || f.net.left("/duty/deploy-report") != 0 {
				t.Fatalf("a refused waking was sent again, or taken: %d reports applied of %d, the duty is %s", len(seen.reports), seen.asked, seen.status)
			}
		})
	}
	// What is not the board's word on this wait is asked again, as a followed wait's report is: a 409
	// that names no other wait, and a 404 from a board that lost the route while the duty is there.
	for _, status := range []int{409, 404} {
		t.Run(fmt.Sprintf("a %d that says nothing of the wait", status), func(t *testing.T) {
			f, duty := unfollowed(t)
			f.net.add("/duty/deploy-report", fault{status: status})
			f.d.wakeIfUnknown(f.ctx, f.run, duty)
			f.settle()
			if seen := f.board.seen(); seen.status != "queued" || len(seen.reports) != 1 || !strings.Contains(reportOf(seen), "does not know which workflows") {
				t.Fatalf("the duty is %s after %d reports; want it woken once the board took the report", seen.status, len(seen.reports))
			}
		})
	}
	t.Run("a session takes the duty meanwhile", func(t *testing.T) {
		f, duty := unfollowed(t)
		t.Setenv("DUTYBOARD_RETRY_SECONDS", "30")
		f.net.add("/duty/deploy-report", fault{status: 503})
		f.d.wakeIfUnknown(f.ctx, f.run, duty)
		f.until("the first try", func() bool { return f.net.left("/duty/deploy-report") == 0 })
		f.board.clock()
		start := time.Now()
		f.session()
		f.settle()
		if took := time.Since(start); took > 5*time.Second || f.board.seen().asked != 0 {
			t.Fatalf("after %s, %d reports reached the board; want the waking stopped by the session", took, f.board.seen().asked)
		}
	})
	t.Run("there is a wait on record, or the duty does not wait", func(t *testing.T) {
		f := newWaitFixture(t)
		f.complete("Shipped it")
		duty, _ := f.d.api.Get(f.ctx, f.run.Board, f.run.DutyID)
		f.d.wakeIfUnknown(f.ctx, f.run, duty)
		f.d.wakeIfUnknown(f.ctx, f.run, &board.Duty{Status: "needs_decision"})
		f.settle()
		if seen := f.board.seen(); seen.asked != 0 {
			t.Fatalf("%d reports were sent for a wait that has its record", seen.asked)
		}
	})
}

// The summary a session completes with is the board's to judge, as for any completion: all of a
// summary the board takes is kept, and one it refuses is refused, not shortened to fit.
func TestTheHeldSummaryIsKeptWhole(t *testing.T) {
	marker := "[secret:SMOKE_TOKEN]"
	for _, tc := range []struct {
		name    string
		summary string
		sent    string
		held    bool
	}{
		{"4,000 characters", strings.Repeat("a", 3988) + " the ending.", "", true},
		{"4,000 characters of more than one byte each", strings.Repeat("é", 3999) + "!", "", true},
		{"4,000 characters once its secret is masked", runTestSecret + strings.Repeat("b", 4000-len(marker)), marker + strings.Repeat("b", 4000-len(marker)), true},
		{"4,001 characters", strings.Repeat("a", 4001), "", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newWaitFixture(t)
			text, isError := f.complete(tc.summary)
			seen := f.board.seen()
			if !tc.held {
				if !isError || !strings.Contains(text, "at most 4000 characters") || seen.status != "active" || seen.finishes != 0 {
					t.Fatalf("answered %q (error %t), the duty is %s; want the board's refusal, and nothing held or finished", text, isError, seen.status)
				}
				return
			}
			want := tc.sent
			if want == "" {
				want = tc.summary
			}
			if text != heldText || len(seen.holds) != 1 || seen.holds[0]["outcome_summary"] != want {
				t.Fatalf("answered %q; the board was not given all %d bytes of the summary", text, len(want))
			}
		})
	}
}

func TestDeployOutcomesWakeOrCompleteTheHeldDuty(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("the gh transport double is a POSIX shell script")
	}
	failedLog := strings.Repeat("deploy\tBuild\tok\n", 20) + "deploy\tUpload\tError: bucket refused the upload é"
	site := func(status, conclusion string) deploy.Run { return shipRun("deploy-site.yml", 43, status, conclusion) }
	stillRunning := "deploy-site.yml was still in_progress for 0123456789ab after 1 second; the runner stopped following it — https://github.com/owner/repo/actions/runs/43"
	for _, tc := range []struct {
		name         string
		runs         []deploy.Run
		err          error
		wantComplete bool
		wantReport   string
		wantNotes    []string
	}{
		{name: "no workflow started", wantComplete: true, wantReport: nothingDeployed, wantNotes: []string{nothingDeployed}},
		{name: "superseded", runs: []deploy.Run{site("completed", "skipped")},
			wantReport: "Not deployed: deploy-site.yml was skipped for 0123456789ab. https://github.com/owner/repo/actions/runs/43",
			wantNotes:  []string{"Not deployed: deploy-site.yml was skipped for 0123456789ab. https://github.com/owner/repo/actions/runs/43"}},
		{name: "failed", runs: []deploy.Run{site("completed", "failure")},
			wantReport: siteFailed + " Failing steps (tail):\n```\n" + failedLog + " [secret:SMOKE_TOKEN]\n```",
			wantNotes:  []string{siteFailed}},
		{name: "still running when its time is up", runs: []deploy.Run{site("in_progress", "")},
			wantReport: stillRunning + " Look at it yourself: `gh run view https://github.com/owner/repo/actions/runs/43`.",
			wantNotes:  []string{stillRunning}},
		{name: "GitHub cannot be asked", err: errors.New("no GitHub remote"),
			wantReport: "Did not see deploy-site.yml finish for 0123456789ab: no GitHub remote Look at it yourself: `gh run list --commit " + landedSHA + "`.",
			wantNotes:  []string{"Did not see deploy-site.yml finish for 0123456789ab: no GitHub remote"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newWaitFixture(t)
			// FailedLog reads the failing steps through the GitHub CLI: a transport double, never GitHub.
			bin := t.TempDir()
			script := "#!/bin/sh\n[ \"$*\" = 'run view 43 --log-failed' ] || exit 1\nprintf '%s' '" + failedLog + " " + runTestSecret + "'\n"
			if err := os.WriteFile(filepath.Join(bin, "gh"), []byte(script), 0o700); err != nil {
				t.Fatal(err)
			}
			t.Setenv("PATH", bin+string(os.PathListSeparator)+os.Getenv("PATH"))
			f.d.github = shipGitHub{list: func(string, string) ([]deploy.Run, error) { return tc.runs, tc.err }}
			if text, _ := f.complete("Shipped it"); text != heldText {
				t.Fatalf("duty_complete answered %q; want it held", text)
			}
			f.follow()
			seen := f.board.seen()
			if len(seen.reports) != 1 || seen.reports[0]["report"] != tc.wantReport || seen.reports[0]["complete"] != tc.wantComplete {
				t.Fatalf("reports = %v; want one, complete %t, saying %q", seen.reports, tc.wantComplete, tc.wantReport)
			}
			if !slices.Equal(seen.notes, tc.wantNotes) || len(seen.fixes) != 0 {
				t.Fatalf("notes = %q, fixes = %v; want %q and no fix duty for a duty woken with the failure", seen.notes, seen.fixes, tc.wantNotes)
			}
			if rec, kept := f.record(); !kept || rec.Deploy != nil || f.d.sweepDue != tc.wantComplete {
				t.Fatalf("record %+v, kept %t, sweep asked for: %t; want no wait, and the work of a finished duty left to the sweep", rec.Deploy, kept, f.d.sweepDue)
			}
		})
	}
}

// A run that shows up after the duty was completed for nothing deploying is reported as any landing's
// late run is: a note, and a duty to fix it when it failed.
func TestLateRunAfterNothingDeployed(t *testing.T) {
	t.Setenv("PATH", t.TempDir()) // FailedLog must never query real runs for the fixture ID.
	for _, tc := range []struct {
		conclusion string
		wantNote   string
		wantFix    bool
	}{
		{"success", sitePassed, false},
		{"failure", strings.TrimSuffix(siteFailed, ".") + ". Filed duty_fix_1 to fix it.", true},
	} {
		t.Run(tc.conclusion, func(t *testing.T) {
			f := newWaitFixture(t)
			f.d.github = shipGitHub{list: func(string, string) ([]deploy.Run, error) {
				// Until the duty has been finished for nothing deploying, and this machine knows.
				f.d.mu.Lock()
				finished := f.d.sweepDue
				f.d.mu.Unlock()
				if !finished {
					return nil, nil
				}
				return []deploy.Run{shipRun("deploy-site.yml", 43, "completed", tc.conclusion)}, nil
			}}
			f.complete("Shipped it")
			f.follow()
			seen := f.board.seen()
			if len(seen.reports) != 1 || seen.reports[0]["complete"] != true || seen.finishes != 1 || !slices.Equal(seen.notes, []string{nothingDeployed, tc.wantNote}) || (len(seen.fixes) == 1) != tc.wantFix {
				t.Fatalf("reports = %v, notes = %q, fixes = %v; want the duty completed once, then %q", seen.reports, seen.notes, seen.fixes, tc.wantNote)
			}
		})
	}
}

func TestHeldDutyIsReportedOnceEveryRepositoryHasSettled(t *testing.T) {
	t.Setenv("PATH", t.TempDir())
	const toolsPassed = "Deployed: tools.yml passed for abcdef012345 in `tools` — https://github.com/owner/repo/actions/runs/55"
	const toolsNothing = "Nothing to deploy for abcdef012345 in `tools`: tools.yml did not start for this commit."
	for _, tc := range []struct {
		name         string
		tools        []deploy.Run // once the main repository's outcome is on the duty
		wantComplete bool
		wantReport   string // in the order of the repositories, whichever settled first
	}{
		{"one deployed after the other said nothing would", []deploy.Run{shipRun("tools.yml", 55, "completed", "success")}, false, nothingDeployed + "\n" + toolsPassed},
		{"nothing deployed anywhere", nil, true, nothingDeployed + "\n" + toolsNothing},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newWaitFixture(t)
			tools := f.twoRepositories()
			f.d.github = shipGitHub{list: func(repo, _ string) ([]deploy.Run, error) {
				if repo != tools {
					return nil, nil
				}
				// The tools repository is still deploying while the main one settles.
				seen := f.board.seen()
				if len(seen.notes) == 0 && tc.tools != nil {
					return []deploy.Run{shipRun("tools.yml", 55, "in_progress", "")}, nil
				}
				if tc.tools != nil && len(seen.notes) == 1 && seen.asked != 0 {
					t.Errorf("the duty was reported before every repository had settled: %v", seen.reports)
				}
				return tc.tools, nil
			}}
			if text, _ := f.complete("Changed both"); !strings.Contains(text, "deploy-site.yml for 0123456789ab; tools.yml for abcdef012345 in `tools`") {
				t.Fatalf("held duty_complete answered %q", text)
			}
			f.follow()
			seen := f.board.seen()
			if len(seen.reports) != 1 || seen.reports[0]["complete"] != tc.wantComplete || seen.reports[0]["report"] != tc.wantReport {
				t.Fatalf("reports = %v; want one, complete %t:\n%s", seen.reports, tc.wantComplete, tc.wantReport)
			}
		})
	}
}

// One repository's watch returns as soon as it has settled — its one workflow finished — while the
// other's run is still going: nothing is reported until that one has settled too.
func TestALandingThatSettlesAndReturnsCountsOnce(t *testing.T) {
	t.Setenv("PATH", t.TempDir())
	f := newWaitFixture(t)
	tools := f.twoRepositories()
	finish := make(chan struct{})
	f.d.github = shipGitHub{list: func(repo, _ string) ([]deploy.Run, error) {
		if repo != tools {
			return []deploy.Run{shipRun("deploy-site.yml", 43, "completed", "success")}, nil
		}
		if isClosed(finish) {
			return []deploy.Run{shipRun("tools.yml", 55, "completed", "success")}, nil
		}
		return []deploy.Run{shipRun("tools.yml", 55, "in_progress", "")}, nil
	}}
	f.complete("Changed both")
	f.sessionEnds()
	f.until("the main repository's outcome", func() bool { return len(f.board.seen().notes) > 0 })
	time.Sleep(2 * fastFollow.Grace) // the main repository's watch has returned by now
	if seen := f.board.seen(); !slices.Equal(seen.notes, []string{sitePassed}) || seen.asked != 0 {
		t.Fatalf("notes = %q, reports asked = %d; want the main repository settled and nothing reported while tools deploys", seen.notes, seen.asked)
	}
	close(finish)
	f.settle()
	if seen := f.board.seen(); len(seen.reports) != 1 || seen.reports[0]["complete"] != false || !strings.Contains(reportOf(seen), "tools.yml passed") {
		t.Fatalf("reports = %v; want one, once tools had deployed", seen.reports)
	}
}

// The main repository said nothing would deploy. Then a run of it is seen, late — going, or already
// finished with its jobs slow to read — while the tools repository has not answered yet. When tools
// says nothing deploys there either, the duty is not done: a deploy is known, and is waited for.
func TestALateRunSeenBeforeTheWaitEndsIsWaitedFor(t *testing.T) {
	t.Setenv("PATH", t.TempDir())
	for _, tc := range []struct {
		name       string
		late       deploy.Run
		finishes   bool
		wantReport string
	}{
		{"going, and then it finishes", shipRun("deploy-site.yml", 43, "in_progress", ""), true, sitePassed},
		{"going still when its time is up", shipRun("deploy-site.yml", 43, "in_progress", ""), false, "deploy-site.yml was still in_progress for 0123456789ab after 1 second"},
		{"finished already, its jobs slow to read", shipRun("deploy-site.yml", 43, "completed", "success"), true, sitePassed},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newWaitFixture(t)
			follow := deploy.Options{Poll: 3 * time.Millisecond, Grace: 30 * time.Millisecond, Late: 300 * time.Millisecond, Within: 500 * time.Millisecond}
			f.d.follow = &follow
			tools := f.twoRepositories()
			toolsAnswers, release := make(chan struct{}), make(chan struct{})
			var shown atomic.Bool
			f.d.github = pausedJobs{
				list: func(repo, _ string) ([]deploy.Run, error) {
					if repo == tools {
						<-toolsAnswers // its first listing is slow: the daemon knows of main's late run by then
						return nil, nil
					}
					// Not before main's watch has settled with nothing deploying: the run is a late one.
					if settled, _ := f.settledAt(0); !settled && !shown.Load() {
						return nil, nil
					}
					shown.Store(true)
					if tc.finishes && tc.late.Status != "completed" && isClosed(release) {
						return []deploy.Run{shipRun("deploy-site.yml", 43, "completed", "success")}, nil
					}
					return []deploy.Run{tc.late}, nil
				},
				jobs: func() { <-release },
			}
			f.complete("Changed both")
			f.sessionEnds()
			// The watch has told the wait of the late run — listing it is not yet that — before tools
			// answers: what follows is about a run the daemon knows of.
			f.until("the daemon to know of main's late run", func() bool {
				settled, followed := f.settledAt(0)
				return shown.Load() && followed && !settled
			})
			close(toolsAnswers)
			// Tools says none, and settles, while the late run is known and not yet told.
			f.until("tools to say nothing deploys", func() bool { return len(f.board.seen().notes) == 2 })
			f.until("tools to settle", func() bool { settled, _ := f.settledAt(1); return settled })
			time.Sleep(60 * time.Millisecond)
			if seen := f.board.seen(); seen.asked != 0 {
				t.Fatalf("with a run known and not yet reported, %d reports were sent: %v", seen.asked, seen.reports)
			}
			close(release)
			f.settle()
			seen := f.board.seen()
			if len(seen.reports) != 1 || seen.reports[0]["complete"] != false || seen.finishes != 0 || seen.status != "queued" ||
				!strings.Contains(reportOf(seen), tc.wantReport) || !strings.Contains(reportOf(seen), "Nothing to deploy for abcdef012345 in `tools`") || len(seen.fixes) != 0 {
				t.Fatalf("reports = %v, the duty is %s after %d finishes; want it woken with the late run's outcome, never completed as if nothing deployed", seen.reports, seen.status, seen.finishes)
			}
		})
	}
}

// The board is told how a wait went until it has answered, and what its answer says became of the
// wait decides what this machine does: nothing is inferred from an answer that did not come.
func TestReportAnswers(t *testing.T) {
	t.Setenv("PATH", t.TempDir())
	failed := shipRun("deploy-site.yml", 43, "completed", "failure")
	for _, tc := range []struct {
		name      string
		runs      []deploy.Run
		faults    []fault
		wantAsked int    // reports that reached the board
		wantBy    string // how the board says the wait ended
		wantFixes int
	}{
		{name: "taken", runs: []deploy.Run{failed}, wantAsked: 1, wantBy: "report"},
		{name: "429 on the way, then taken", runs: []deploy.Run{failed}, faults: []fault{{status: 429}}, wantAsked: 1, wantBy: "report"},
		{name: "408, 425 and 503 on the way, then taken", runs: []deploy.Run{failed}, faults: []fault{{status: 408}, {status: 425}, {status: 503}}, wantAsked: 1, wantBy: "report"},
		{name: "404 on the way with the duty there, then taken", runs: []deploy.Run{failed}, faults: []fault{{status: 404}}, wantAsked: 1, wantBy: "report"},
		{name: "never arrived five times, then taken", runs: []deploy.Run{failed}, faults: []fault{{never: true}, {never: true}, {never: true}, {never: true}, {never: true}}, wantAsked: 1, wantBy: "report"},
		{name: "taken, its answer lost: asked again, the board says so", runs: []deploy.Run{failed}, faults: []fault{{lose: true}}, wantAsked: 2, wantBy: "report"},
		{name: "given up on, and it arrives late", runs: []deploy.Run{failed}, faults: []fault{{late: 40 * time.Millisecond}}, wantAsked: 2, wantBy: "report"},
		{name: "nothing deployed, taken with its answer lost", faults: []fault{{lose: true}}, wantAsked: 2, wantBy: "report"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newWaitFixture(t)
			f.github(tc.runs...)
			f.net.add("/duty/deploy-report", tc.faults...)
			f.complete("Shipped it")
			f.follow()
			seen := f.board.seen()
			rec, kept := f.record()
			if len(seen.reports) != 1 || seen.asked != tc.wantAsked || seen.wait.By != tc.wantBy || len(seen.fixes) != tc.wantFixes || !kept || rec.Deploy != nil {
				t.Fatalf("%d reports applied of %d that arrived, the wait ended by %q, fixes %v, record %+v; want one applied of %d, by %q, %d fixes, no wait on record",
					len(seen.reports), seen.asked, seen.wait.By, fixRefs(seen), rec.Deploy, tc.wantAsked, tc.wantBy, tc.wantFixes)
			}
			if tc.runs == nil && (seen.status != "done" || seen.finishes != 1 || !f.d.sweepDue) {
				t.Fatalf("the duty is %s after %d finishes, sweep asked for: %t; want it finished once and its work left to the sweep", seen.status, seen.finishes, f.d.sweepDue)
			}
			if tc.runs != nil && (seen.status != "queued" || !strings.Contains(reportOf(seen), siteFailed)) {
				t.Fatalf("the duty is %s, told %q; want it woken with the failure", seen.status, reportOf(seen))
			}
		})
	}
}

// While the board cannot be told, this machine goes on answering for the deploy: a run that fails
// meanwhile is in the report the board finally takes, not a duty filed beside one that still waits.
func TestALateFailureWhileTheBoardCannotBeTold(t *testing.T) {
	t.Setenv("PATH", t.TempDir())
	f := newWaitFixture(t)
	follow := deploy.Options{Poll: 3 * time.Millisecond, Grace: 30 * time.Millisecond, Late: 20 * time.Second, Within: 30 * time.Second}
	f.d.follow = &follow
	gate := make(chan struct{})
	arrived := make(chan struct{}, 1)
	f.net.add("/duty/deploy-report", fault{status: 503}, fault{status: 429}, fault{gate: gate, arrived: arrived, status: 503})
	f.d.github = shipGitHub{list: func(string, string) ([]deploy.Run, error) {
		if !isClosed(gate) && len(arrived) == 0 {
			return nil, nil
		}
		return []deploy.Run{shipRun("deploy-site.yml", 43, "completed", "failure")}, nil
	}}
	f.complete("Shipped it")
	f.sessionEnds()
	// Two reports refused on the way; the third is on its way when the late run fails.
	f.until("the late failure's note", func() bool { return len(f.board.seen().notes) == 2 })
	rec, _ := f.record()
	if seen := f.board.seen(); seen.status != "blocked" || len(seen.fixes) != 0 || rec.Deploy == nil || !slices.Equal(seen.notes, []string{nothingDeployed, siteFailed}) {
		t.Fatalf("the duty is %s, fixes %v, notes %q, record %+v; want the failure kept for the duty that still waits", seen.status, fixRefs(seen), seen.notes, rec.Deploy)
	}
	close(gate)
	f.settle()
	seen := f.board.seen()
	if len(seen.reports) != 1 || seen.reports[0]["complete"] != false || !strings.Contains(reportOf(seen), siteFailed) || seen.finishes != 0 || len(seen.fixes) != 0 {
		t.Fatalf("reports = %v, fixes = %v after %d finishes; want the duty woken with the failure, never finished, nothing filed apart", seen.reports, fixRefs(seen), seen.finishes)
	}
	if rec, _ := f.record(); rec.Deploy != nil || len(seen.reports) != 1 {
		t.Fatalf("the wait was kept after its report was taken: %+v", rec.Deploy)
	}
}

// What the board says ended a wait decides what becomes of a failure this machine gathered: told by
// the report that ended it, nothing more is filed; ended some other way, it is filed as any failed
// deploy is; not known, nothing is filed beside whoever has the duty now.
func TestHowAWaitEndedDecidesWhatIsFiled(t *testing.T) {
	t.Setenv("PATH", t.TempDir())
	failed := shipRun("deploy-site.yml", 43, "completed", "failure")
	// Each case starts with the failure gathered and a report of it on its way to the board.
	for _, tc := range []struct {
		name       string
		first      fault                // what happens to the first report
		meanwhile  func(f *waitFixture) // what happens before this machine learns more
		wantFixes  []string
		wantStatus string
	}{
		{name: "the report woke the duty, and a session reclaimed it before the answer arrived",
			first: fault{}, meanwhile: func(f *waitFixture) { f.session() }, wantStatus: "active"},
		{name: "the report never arrived, and the board's clock woke the duty",
			first: fault{never: true}, meanwhile: func(f *waitFixture) { f.board.clock(); f.session() },
			wantFixes: []string{"deploy-failed:43"}, wantStatus: "active"},
		{name: "the report never arrived, and a person moved the duty",
			first: fault{never: true}, meanwhile: func(f *waitFixture) { f.board.move("needs_decision") },
			wantFixes: []string{"deploy-failed:43"}, wantStatus: "needs_decision"},
		{name: "the report never arrived, and the duty was held anew by a wait this machine does not know",
			first: fault{never: true}, meanwhile: func(f *waitFixture) {
				f.board.set(func(b *waitBoard) {
					b.wait = &board.DeployWait{ID: strings.Repeat("9", 32), MachineID: "machine_other"}
				})
			}, wantStatus: "blocked"},
		{name: "the report never arrived, and the duty is gone",
			first: fault{never: true}, meanwhile: func(f *waitFixture) { f.board.set(func(b *waitBoard) { b.gone = true }) }, wantStatus: "blocked"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newWaitFixture(t)
			f.github(failed)
			gate, arrived, after := make(chan struct{}), make(chan struct{}, 1), make(chan struct{})
			first := tc.first
			first.arrived = arrived
			if first.never {
				first.gate = gate
			} else {
				first.after = after
			}
			f.net.add("/duty/deploy-report", first)
			f.complete("Shipped it")
			f.sessionEnds()
			<-arrived
			done := make(chan struct{})
			go func() {
				defer close(done)
				tc.meanwhile(f)
			}()
			if tc.first.never {
				<-done
			} else {
				// The session's start waits for the worker, which waits for its answer.
				time.Sleep(30 * time.Millisecond)
			}
			close(gate)
			close(after)
			<-done
			f.settle()
			seen := f.board.seen()
			rec, _ := f.record()
			if !slices.Equal(fixRefs(seen), tc.wantFixes) && !(len(tc.wantFixes) == 0 && len(seen.fixes) == 0) {
				t.Fatalf("fix duties filed: %v; want %v\n%s", fixRefs(seen), tc.wantFixes, f.log.String())
			}
			if seen.status != tc.wantStatus || rec.Deploy != nil || seen.finishes != 0 {
				t.Fatalf("the duty is %s after %d finishes, record %+v; want %s and no wait on record", seen.status, seen.finishes, rec.Deploy, tc.wantStatus)
			}
		})
	}
}

// Two reports that differ: the first, refused on the way, said nothing deployed; the second, with the
// failure seen since, is taken and its answer lost. Asked again, the board names the second report,
// which this machine knows told the failure: no fix duty is filed for a failure the duty was told of.
func TestTheBoardSaysWhichReportEndedTheWait(t *testing.T) {
	t.Setenv("PATH", t.TempDir())
	f := newWaitFixture(t)
	follow := deploy.Options{Poll: 3 * time.Millisecond, Grace: 30 * time.Millisecond, Late: 5 * time.Second, Within: 10 * time.Second}
	f.d.follow = &follow
	gate, arrived := make(chan struct{}), make(chan struct{}, 1)
	f.net.add("/duty/deploy-report", fault{status: 503, gate: gate, arrived: arrived}, fault{lose: true})
	f.d.github = shipGitHub{list: func(string, string) ([]deploy.Run, error) {
		if len(arrived) == 0 && !isClosed(gate) {
			return nil, nil
		}
		return []deploy.Run{shipRun("deploy-site.yml", 43, "completed", "failure")}, nil
	}}
	f.complete("Shipped it")
	f.sessionEnds()
	f.until("the failure's note", func() bool { return len(f.board.seen().notes) == 2 })
	close(gate)
	f.settle()
	seen := f.board.seen()
	rec, _ := f.record()
	if len(seen.reports) != 1 || seen.asked != 2 || !strings.Contains(reportOf(seen), siteFailed) || seen.reports[0]["complete"] != false || len(seen.fixes) != 0 || rec.Deploy != nil {
		t.Fatalf("%d reports applied of %d, told %q, fixes %v, record %+v; want the second report applied once and nothing filed apart", len(seen.reports), seen.asked, reportOf(seen), fixRefs(seen), rec.Deploy)
	}
	if seen.wait.ReportID == reportID(nothingDeployed, true) {
		t.Fatal("the board took the report that said nothing deployed")
	}
}

// A report the board refuses for what it says is replaced, once, by one that only says where to
// look; refused again, the wait ends here and the board's clock wakes the duty.
func TestAReportTheBoardRefuses(t *testing.T) {
	for _, tc := range []struct {
		name       string
		faults     []fault
		wantStatus string
	}{
		{"once", []fault{{status: 400}}, "queued"},
		{"twice", []fault{{status: 413}, {status: 400}}, "blocked"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newWaitFixture(t)
			f.net.add("/duty/deploy-report", tc.faults...)
			f.complete("Shipped it")
			f.follow()
			seen := f.board.seen()
			rec, _ := f.record()
			if seen.status != tc.wantStatus || rec.Deploy != nil || f.net.left("/duty/deploy-report") != 0 {
				t.Fatalf("the duty is %s, record %+v", seen.status, rec.Deploy)
			}
			want := "The runner followed the deploy of 0123456789ab and could not report how it went. Look at it yourself: `gh run list --commit " + landedSHA + "`."
			if tc.wantStatus == "queued" && (reportOf(seen) != want || seen.reports[0]["complete"] != false) {
				t.Fatalf("the duty was woken with %q; want %q", reportOf(seen), want)
			}
		})
	}
}

// A landing in a repository CI deploys, which this machine cannot follow, is left out of the wait.
// When the duty is finished for nothing deploying, it is still said that this one was not watched —
// also when the answer that the duty finished was lost, and only the next one said so.
func TestUnfollowableLandingIsNotedWhenNothingDeployed(t *testing.T) {
	for _, lost := range []bool{false, true} {
		f := newWaitFixture(t)
		f.github()
		f.d.views[f.run.Board].Profile.Repos = []board.Repo{{Name: "tools", Deploy: board.Deploy{Method: "ci"}}}
		f.d.workspaces[workspaceKey(f.run.Board, "tools")] = t.TempDir()
		f.run.landed["tools"] = toolsSHA
		if err := state.SaveRunLanding(f.run.DutyID, "tools", toolsSHA); err != nil {
			t.Fatal(err)
		}
		if lost {
			f.net.add("/duty/deploy-report", fault{lose: true})
		}
		if text, _ := f.complete("Landed in both"); text != heldText {
			t.Fatalf("duty_complete answered %q; want it held for the main repository alone", text)
		}
		f.follow()
		seen := f.board.seen()
		want := []string{
			"CI deploys abcdef012345 in `tools`, but the board's profile names no workflow, so the runner did not watch it.",
			nothingDeployed,
		}
		slices.Sort(seen.notes)
		if len(seen.reports) != 1 || seen.reports[0]["complete"] != true || !slices.Equal(seen.notes, want) || !f.d.sweepDue {
			t.Fatalf("answer lost: %t: reports = %v, notes = %q; want the duty finished and both landings accounted for, once: %q", lost, seen.reports, seen.notes, want)
		}
	}
}

// A deploy with nothing to it completes the duty with no session. The machine then removes the
// duty's worktree and record as it does for any duty that finished with no session here: in the
// sweep, which never removes what a session is using.
func TestNothingDeployedRemovesTheFinishedDutysWork(t *testing.T) {
	f := newWaitFixture(t)
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()
	root := t.TempDir()
	bare, clone := filepath.Join(root, "remote.git"), filepath.Join(root, "clone")
	gitIn(t, root, "init", "--bare", "--initial-branch=main", bare)
	gitIn(t, root, "clone", bare, clone)
	gitIn(t, clone, "commit", "--allow-empty", "-m", "initial")
	gitIn(t, clone, "push", "origin", "main")
	f.d.workspaces[f.run.Board] = clone
	f.d.views[f.run.Board].Profile.DefaultBranch = "main"
	f.run.Spec = f.d.specFor(ctx, f.run.Board, f.run.DutyID, f.d.view(f.run.Board))
	path, _, err := f.d.wt.Ensure(ctx, f.run.Spec)
	if err != nil {
		t.Fatal(err)
	}
	f.github()
	f.complete("Shipped it")
	f.follow()
	if !f.d.sweepDue || f.board.seen().status != "done" {
		t.Fatal("the finished duty's work was not left for the sweep")
	}
	f.d.sweepFinished(ctx)
	if _, kept := f.record(); kept || f.d.wt.Exists(f.run.Spec) {
		t.Fatalf("a duty completed for nothing deploying kept its record (%t) or its worktree %s", kept, path)
	}
}

// A dispatch cannot be taken back. Each one of a held duty is sent only after a read of the duty that
// shows it still waiting here in this wait, and is on record before it is sent, so none is sent twice.
func TestDispatchesOfAHeldDuty(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("the gh transport double is a POSIX shell script")
	}
	dispatching := func(t *testing.T, script string) (*waitFixture, string) {
		f := newWaitFixture(t)
		dir := t.TempDir()
		calls := filepath.Join(dir, "calls")
		if script == "" {
			script = "#!/bin/sh\necho \"$*\" >> '" + calls + "'\n"
		}
		if err := os.WriteFile(filepath.Join(dir, "gh"), []byte(strings.ReplaceAll(script, "DIR", dir)), 0o700); err != nil {
			t.Fatal(err)
		}
		t.Setenv("PATH", dir+string(os.PathListSeparator)+os.Getenv("PATH"))
		profile := f.d.views[f.run.Board].Profile
		profile.Deploy.Method, profile.Deploy.Workflows = "ci-dispatch", []string{"one.yml", "two.yml"}
		one, two := shipRun("one.yml", 41, "completed", "success"), shipRun("two.yml", 42, "completed", "success")
		one.Event, two.Event = "workflow_dispatch", "workflow_dispatch"
		f.github(one, two)
		return f, calls
	}
	sent := func(calls string) []string {
		said, _ := os.ReadFile(calls)
		var out []string
		for _, line := range strings.Split(string(said), "\n") {
			if strings.HasPrefix(line, "workflow run ") {
				out = append(out, strings.Fields(line)[2])
			}
		}
		return out
	}

	t.Run("each is read for, recorded and sent once", func(t *testing.T) {
		f, calls := dispatching(t, "")
		f.complete("Shipped it")
		f.follow()
		seen := f.board.seen()
		if !slices.Equal(sent(calls), []string{"one.yml", "two.yml"}) || seen.status != "queued" || !strings.Contains(reportOf(seen), "Deployed: two.yml passed") {
			t.Fatalf("dispatched %v, the duty is %s, told %q", sent(calls), seen.status, reportOf(seen))
		}
		// The worker's own read, then one before each dispatch.
		if reads := strings.Count(strings.Join(seen.log, "\n"), "/duty/get"); reads != 3 {
			t.Fatalf("the duty was read %d times; want once by the worker and once before each of two dispatches:\n%s", reads, strings.Join(seen.log, "\n"))
		}
	})

	t.Run("the duty is moved between two dispatches", func(t *testing.T) {
		f, calls := dispatching(t, "#!/bin/sh\necho \"$*\" >> 'DIR/calls'\nif [ \"$3\" = one.yml ]; then : > 'DIR/entered'; while [ ! -e 'DIR/continue' ]; do sleep 0.01; done; fi\n")
		dir := filepath.Dir(calls)
		f.complete("Shipped it")
		f.sessionEnds()
		f.until("the first dispatch", func() bool { _, err := os.Stat(filepath.Join(dir, "entered")); return err == nil })
		f.board.move("needs_decision")
		if err := os.WriteFile(filepath.Join(dir, "continue"), nil, 0o600); err != nil {
			t.Fatal(err)
		}
		f.settle()
		rec, _ := f.record()
		if got := sent(calls); !slices.Equal(got, []string{"one.yml"}) || rec.Deploy != nil || f.board.seen().asked != 0 {
			t.Fatalf("dispatched %v with the duty moved before the second, record %+v, %d reports", got, rec.Deploy, f.board.seen().asked)
		}
	})

	t.Run("a session takes the duty between two dispatches", func(t *testing.T) {
		f, calls := dispatching(t, "#!/bin/sh\necho \"$*\" >> 'DIR/calls'\nif [ \"$3\" = one.yml ]; then : > 'DIR/entered'; while [ ! -e 'DIR/continue' ]; do sleep 0.01; done; fi\n")
		dir := filepath.Dir(calls)
		f.complete("Shipped it")
		f.sessionEnds()
		f.until("the first dispatch", func() bool { _, err := os.Stat(filepath.Join(dir, "entered")); return err == nil })
		f.board.clock()
		f.session() // its record names no wait any more
		if err := os.WriteFile(filepath.Join(dir, "continue"), nil, 0o600); err != nil {
			t.Fatal(err)
		}
		f.settle()
		if got := sent(calls); !slices.Equal(got, []string{"one.yml"}) || f.board.seen().asked != 0 {
			t.Fatalf("dispatched %v with a session on the duty before the second", got)
		}
	})

	t.Run("the wait leaves the record between the read and the dispatch", func(t *testing.T) {
		f, calls := dispatching(t, "")
		gate, arrived := make(chan struct{}), make(chan struct{}, 1)
		f.complete("Shipped it")
		// The worker's own read, then the read before the first dispatch, held on its way back.
		f.net.add("/duty/get", fault{}, fault{after: gate, arrived: arrived})
		f.sessionEnds()
		<-arrived
		if ended, err := state.EndRunDeploy(f.run.DutyID, f.firstWait()); err != nil || !ended {
			t.Fatal(ended, err)
		}
		close(gate)
		f.settle()
		if got := sent(calls); len(got) != 0 {
			t.Fatalf("dispatched %v for a wait that was not on record when the dispatch was to be recorded", got)
		}
	})

	t.Run("the duty waits elsewhere when its session ends", func(t *testing.T) {
		f, calls := dispatching(t, "")
		f.complete("Shipped it")
		f.board.set(func(b *waitBoard) {
			b.wait = &board.DeployWait{ID: strings.Repeat("9", 32), MachineID: "machine_other"}
		})
		f.follow()
		rec, _ := f.record()
		if got := sent(calls); len(got) != 0 || rec.Deploy != nil || f.board.seen().asked != 0 {
			t.Fatalf("dispatched %v for a wait that is another machine's, record %+v", got, rec.Deploy)
		}
	})

	t.Run("the read before a dispatch fails, and is tried again", func(t *testing.T) {
		f, calls := dispatching(t, "")
		f.complete("Shipped it")
		f.net.add("/duty/get", fault{}, fault{status: 503}, fault{never: true})
		f.follow()
		if got := sent(calls); !slices.Equal(got, []string{"one.yml", "two.yml"}) || f.board.seen().status != "queued" {
			t.Fatalf("dispatched %v, the duty is %s", got, f.board.seen().status)
		}
	})

	t.Run("stopped between recording a dispatch and sending it: never sent, and said so", func(t *testing.T) {
		f, calls := dispatching(t, "")
		f.complete("Shipped it")
		// On record as begun, and the daemon stopped before the GitHub CLI was started.
		if begun, err := state.MarkRunDispatched(f.run.DutyID, f.firstWait(), "", "one.yml"); err != nil || !begun {
			t.Fatal(begun, err)
		}
		only := shipRun("two.yml", 42, "completed", "success")
		only.Event = "workflow_dispatch"
		f.github(only)
		f.restart()
		f.settle()
		seen := f.board.seen()
		if got := sent(calls); !slices.Equal(got, []string{"two.yml"}) || seen.status != "queued" ||
			!strings.Contains(reportOf(seen), "Did not see one.yml start for 0123456789ab after dispatching it.") || !strings.Contains(reportOf(seen), "Deployed: two.yml passed") {
			t.Fatalf("dispatched %v, the duty is %s, told %q; want one.yml never sent and reported missing", got, seen.status, reportOf(seen))
		}
	})

	t.Run("the wait's time runs out while the board is asked: nothing is started after it", func(t *testing.T) {
		f, calls := dispatching(t, "")
		f.d.follow.Within = 80 * time.Millisecond
		f.complete("Shipped it")
		gate, arrived := make(chan struct{}), make(chan struct{}, 1)
		// The worker's own read; then the read before the first dispatch fails once, and its retry's
		// answer is held past the wait's time.
		f.net.add("/duty/get", fault{}, fault{status: 503}, fault{after: gate, arrived: arrived})
		f.sessionEnds()
		<-arrived
		time.Sleep(120 * time.Millisecond)
		close(gate)
		f.settle()
		seen := f.board.seen()
		if got := sent(calls); len(got) != 0 || seen.status != "queued" || !strings.Contains(reportOf(seen), "Did not start one.yml, two.yml for 0123456789ab") {
			t.Fatalf("dispatched %v after the wait's time, the duty is %s, told %q", got, seen.status, reportOf(seen))
		}
	})

	t.Run("the board cannot be asked: the dispatch is given up when the wait's time is out, not later", func(t *testing.T) {
		for _, stuck := range []string{"every read fails, with long pauses between", "a read's answer never comes"} {
			f, calls := dispatching(t, "")
			t.Setenv("DUTYBOARD_RETRY_SECONDS", "30")
			f.d.follow.Within = 150 * time.Millisecond
			f.complete("Shipped it")
			gate := make(chan struct{})
			if stuck == "a read's answer never comes" {
				f.net.add("/duty/get", fault{}, fault{after: gate, arrived: make(chan struct{}, 1)})
			} else {
				f.net.add("/duty/get", fault{}, fault{status: 503})
			}
			start := time.Now()
			f.sessionEnds()
			f.until("the report", func() bool { return f.board.seen().status == "queued" })
			took := time.Since(start)
			close(gate)
			f.settle()
			if got := sent(calls); took > 5*time.Second || len(got) != 0 || !strings.Contains(reportOf(f.board.seen()), "Did not start one.yml, two.yml") {
				t.Fatalf("%s: after %s, dispatched %v, told %q", stuck, took, got, reportOf(f.board.seen()))
			}
		}
	})

	t.Run("a restart after one dispatch sends only the other", func(t *testing.T) {
		f, calls := dispatching(t, "#!/bin/sh\necho \"$*\" >> 'DIR/calls'\nif [ \"$3\" = two.yml ]; then : > 'DIR/entered'; while [ ! -e 'DIR/continue' ]; do sleep 0.01; done; fi\n")
		dir := filepath.Dir(calls)
		f.complete("Shipped it")
		f.sessionEnds()
		f.until("the second dispatch to begin", func() bool { _, err := os.Stat(filepath.Join(dir, "entered")); return err == nil })
		// The daemon stops with the second dispatch on record and on its way.
		if err := os.WriteFile(filepath.Join(dir, "continue"), nil, 0o600); err != nil {
			t.Fatal(err)
		}
		f.restart()
		f.settle()
		seen := f.board.seen()
		if got := sent(calls); !slices.Equal(got, []string{"one.yml", "two.yml"}) || seen.status != "queued" || !strings.Contains(reportOf(seen), "Deployed: one.yml passed") {
			t.Fatalf("dispatched %v across a restart, the duty is %s, told %q; want each once", got, seen.status, reportOf(seen))
		}
	})
}

// What a restarted daemon does with each wait on record: it asks the board, and follows what the
// record says was asked — the repositories, workflows and commits as they were, whatever the
// profile says by now.
func TestRestart(t *testing.T) {
	t.Setenv("PATH", t.TempDir())

	t.Run("held: followed again as it was held, whatever the profile says now", func(t *testing.T) {
		for _, change := range []func(p *board.Profile){
			func(p *board.Profile) { p.Deploy.Workflows = []string{"replacement.yml"} },
			func(p *board.Profile) { p.Deploy.Workflows = nil },
			func(p *board.Profile) { p.Deploy.Method = "command" },
			func(p *board.Profile) { p.Deploy.CheckAfter = false },
		} {
			f := newWaitFixture(t)
			finished := make(chan struct{})
			f.d.github = shipGitHub{list: func(_, commit string) ([]deploy.Run, error) {
				if commit != landedSHA {
					t.Errorf("followed %s; want the commit on record", commit)
				}
				if !isClosed(finished) {
					return []deploy.Run{shipRun("deploy-site.yml", 43, "in_progress", "")}, nil
				}
				return []deploy.Run{shipRun("deploy-site.yml", 43, "completed", "success")}, nil
			}}
			f.complete("Shipped it")
			f.sessionEnds()
			f.until("the run to be listed", func() bool { return f.board.seen().gets > 0 })
			change(f.d.views[f.run.Board].Profile)
			f.cancel()
			f.d.wg.Wait()
			close(finished) // the run finishes while the daemon is stopped
			f.restart()
			f.settle()
			if seen := f.board.seen(); reportOf(seen) != sitePassed || seen.reports[0]["complete"] != false || seen.finishes != 0 {
				t.Fatalf("reports = %v after %d finishes; want the duty woken with the original workflow's outcome", seen.reports, seen.finishes)
			}
		}
	})

	t.Run("held, past its time: what is left is one look", func(t *testing.T) {
		f := newWaitFixture(t)
		f.github(shipRun("deploy-site.yml", 43, "in_progress", ""))
		f.complete("Shipped it")
		rec, _ := f.record()
		old := *rec.Deploy
		old.Since = time.Now().Add(-2 * time.Hour).UnixMilli()
		if ok, err := state.EndRunDeploy(f.run.DutyID, old.ID); err != nil || !ok {
			t.Fatal(ok, err)
		}
		if _, err := state.ConfirmRunDeploy(f.run.DutyID, rec, old); err != nil {
			t.Fatal(err)
		}
		follow := deploy.Options{Poll: 3 * time.Millisecond, Grace: 30 * time.Millisecond, Late: 120 * time.Millisecond, Within: time.Hour}
		f.d.follow = &follow
		start := time.Now()
		f.restart()
		f.settle()
		if seen := f.board.seen(); !strings.Contains(reportOf(seen), "was still in_progress") || time.Since(start) > 20*time.Second {
			t.Fatalf("after %s the duty was told %q", time.Since(start), reportOf(seen))
		}
	})

	t.Run("asked, and the board took it: confirmed and followed", func(t *testing.T) {
		f := newWaitFixture(t)
		f.net.add("/duty/deploy-wait", fault{lose: true})
		f.complete("Shipped it")
		f.d.views[f.run.Board].Profile.Deploy.Workflows = []string{"replacement.yml"}
		f.restart()
		f.settle()
		rec, _ := f.record()
		if seen := f.board.seen(); reportOf(seen) != sitePassed || seen.status != "queued" || rec.Followed[""] != landedSHA {
			t.Fatalf("reports = %v, the duty is %s, followed %v; want the hold the board took followed as it was asked", seen.reports, seen.status, rec.Followed)
		}
	})

	t.Run("asked, and the request never arrived: forgotten, and the retry is held", func(t *testing.T) {
		f := newWaitFixture(t)
		f.net.add("/duty/deploy-wait", fault{never: true})
		f.complete("Shipped it")
		f.restart()
		f.settle()
		rec, _ := f.record()
		if rec.Deploy != nil || len(rec.Followed) != 0 || f.board.seen().asked != 0 {
			t.Fatalf("after the restart the record is %+v, followed %v; want nothing waiting and nothing followed", rec.Deploy, rec.Followed)
		}
		// The duty is still this machine's, active: its next session completes again.
		f.session()
		if text, _ := f.complete("Shipped it"); text != heldText {
			t.Fatalf("the retried duty_complete answered %q; want the landing held, not completed unchecked", text)
		}
		f.follow()
		f.session()
		f.complete("Checked it")
		if seen := f.board.seen(); seen.status != "done" || len(seen.reports) != 1 || seen.finishes != 1 {
			t.Fatalf("the duty is %s after %d reports and %d finishes; want it done only after its deploy was reported", seen.status, len(seen.reports), seen.finishes)
		}
	})

	t.Run("asked, the request never arrived, and it arrives after the record was forgotten", func(t *testing.T) {
		f := newWaitFixture(t)
		f.net.add("/duty/deploy-wait", fault{late: 80 * time.Millisecond})
		f.complete("Shipped it")
		f.restart() // reads the duty active, forgets what was asked
		f.settle()  // the late request has arrived by now: the board holds a wait nothing follows
		if seen := f.board.seen(); seen.status != "blocked" || seen.asked != 0 {
			t.Fatalf("the fixture: the duty is %s after %d reports", seen.status, seen.asked)
		}
		// The next read that shows it — here the next start's — wakes it to be looked at.
		rec := state.RunRecord{Board: f.run.Board, Agent: f.run.Agent, Landed: map[string]string{"": landedSHA}}
		if err := state.SaveRunRecord(f.run.DutyID, &rec); err != nil {
			t.Fatal(err)
		}
		duty, err := f.d.api.Get(f.ctx, f.run.Board, f.run.DutyID)
		if err != nil {
			t.Fatal(err)
		}
		f.d.wakeIfUnknown(f.ctx, f.run, duty)
		f.settle()
		seen := f.board.seen()
		if seen.status != "queued" || seen.reports[0]["complete"] != false || !strings.Contains(reportOf(seen), "does not know which workflows") || !strings.Contains(reportOf(seen), "gh run list --commit "+landedSHA) {
			t.Fatalf("the duty is %s, told %q; want it woken to look for itself", seen.status, reportOf(seen))
		}
	})

	t.Run("what the board says of the duty, read once", func(t *testing.T) {
		for _, tc := range []struct {
			name   string
			change func(b *waitBoard)
			woken  bool // as a wait nobody follows
		}{
			{"woken by the board's clock while the daemon was stopped", func(b *waitBoard) { b.status, b.wait.By, b.wait.Status = "queued", "clock", "queued" }, false},
			{"worked again", func(b *waitBoard) { b.status = "active" }, false},
			{"waiting on another machine", func(b *waitBoard) { b.wait.MachineID = "machine_other" }, false},
			{"waiting here in a wait this machine has no record of", func(b *waitBoard) { b.wait.ID = strings.Repeat("9", 32) }, true},
			{"deleted", func(b *waitBoard) { b.gone = true }, false},
		} {
			f := newWaitFixture(t)
			f.d.github = shipGitHub{list: func(string, string) ([]deploy.Run, error) {
				t.Errorf("%s: GitHub was asked about a wait that is over", tc.name)
				return nil, nil
			}}
			f.complete("Shipped it")
			f.board.set(tc.change)
			f.restart()
			f.settle()
			seen := f.board.seen()
			rec, kept := f.record()
			if seen.gets != 1 || !kept || rec.Deploy != nil || (seen.asked == 1) != tc.woken || len(seen.fixes) != 0 {
				t.Fatalf("%s: read %d times, record %+v (kept %t), %d reports; want one read and the wait ended", tc.name, seen.gets, rec.Deploy, kept, seen.asked)
			}
			if tc.woken && !strings.Contains(reportOf(seen), "does not know which workflows") {
				t.Fatalf("%s: the duty was told %q", tc.name, reportOf(seen))
			}
		}
	})

	t.Run("the board cannot be read: asked again until it answers", func(t *testing.T) {
		f := newWaitFixture(t)
		f.complete("Shipped it")
		f.net.add("/duty/get", fault{status: 502}, fault{never: true}, fault{status: 429})
		f.restart()
		f.settle()
		if seen := f.board.seen(); reportOf(seen) != sitePassed || seen.status != "queued" {
			t.Fatalf("reports = %v, the duty is %s; want the wait followed once the board answered", seen.reports, seen.status)
		}
	})

	t.Run("a record from before waits had names", func(t *testing.T) {
		f := newWaitFixture(t)
		rec := state.RunRecord{Board: f.run.Board, Agent: f.run.Agent}
		if _, err := state.ConfirmRunDeploy(f.run.DutyID, rec, state.DeployWait{Since: 1}); err != nil {
			t.Fatal(err)
		}
		f.restart()
		f.settle()
		if rec, _ := f.record(); rec.Deploy != nil || f.board.seen().gets != 0 {
			t.Fatalf("the nameless wait is still on record: %+v", rec.Deploy)
		}
	})
}

// The session ended before it learned whether the board held its duty, and the board cannot be read
// when it ends. The worker reads until the board answers, and follows what the board then says it holds.
func TestTheWorkerReadsUntilTheBoardAnswers(t *testing.T) {
	f := newWaitFixture(t)
	f.net.add("/duty/deploy-wait", fault{lose: true})
	f.net.add("/duty/get", fault{status: 503}, fault{never: true}, fault{status: 502})
	if text, isError := f.complete("Shipped it"); !isError || !strings.Contains(text, "call duty_complete again") {
		t.Fatalf("duty_complete answered %q", text)
	}
	f.follow()
	seen := f.board.seen()
	rec, _ := f.record()
	if reportOf(seen) != sitePassed || seen.status != "queued" || rec.Deploy != nil || rec.Followed[""] != landedSHA {
		t.Fatalf("reports = %v, the duty is %s, record %+v; want the hold the board took confirmed, followed and reported", seen.reports, seen.status, rec.Deploy)
	}
}

// One worker per duty, and none while a session of the duty runs: a session and a worker of one duty
// never run together.
func TestOneWorkerAndNoSessionBesideIt(t *testing.T) {
	f := newWaitFixture(t)
	release := make(chan struct{})
	listings := 0
	f.d.github = shipGitHub{list: func(string, string) ([]deploy.Run, error) {
		listings++
		<-release
		return []deploy.Run{shipRun("deploy-site.yml", 43, "completed", "success")}, nil
	}}
	f.complete("Shipped it")
	f.d.startWait(f.ctx, f.run.DutyID) // the session still runs
	if len(f.d.waits) != 0 {
		t.Fatal("a worker was started beside the duty's session")
	}
	f.sessionEnds()
	f.until("the worker's watch", func() bool {
		f.d.mu.Lock()
		defer f.d.mu.Unlock()
		return f.d.waits[f.run.DutyID] != nil && f.d.waits[f.run.DutyID].wait != nil
	})
	// With the worker following, another is asked for: there is one already.
	f.d.startWait(f.ctx, f.run.DutyID)
	f.d.startWaits(f.ctx)
	time.Sleep(50 * time.Millisecond)
	close(release)
	f.settle()
	if seen := f.board.seen(); listings != 1 || len(seen.reports) != 1 || seen.asked != 1 {
		t.Fatalf("%d listings and %d reports for one wait; want one worker's", listings, seen.asked)
	}
	// A session starting ends the worker before it touches the duty: nothing is reported after.
	f = newWaitFixture(t)
	hold := make(chan struct{})
	f.d.github = shipGitHub{list: func(string, string) ([]deploy.Run, error) {
		<-hold
		return nil, nil
	}}
	f.complete("Shipped it")
	f.sessionEnds()
	f.board.clock()
	f.session()
	close(hold)
	f.settle()
	rec, _ := f.record()
	if seen := f.board.seen(); seen.asked != 0 || seen.finishes != 0 || rec.Deploy != nil || len(f.d.waits) != 0 {
		t.Fatalf("with a session on the duty, %d reports were sent and the record is %+v", seen.asked, rec.Deploy)
	}
}

// A wait is reported only from one look that finds every landing settled, and says nothing deployed
// only when every landing said so and nothing said otherwise.
func TestSnapshot(t *testing.T) {
	two := []landing{{}, {}}
	for _, tc := range []struct {
		name     string
		kinds    [][]deploy.OutcomeKind // per landing
		complete bool
	}{
		{"both said nothing would deploy", [][]deploy.OutcomeKind{{deploy.None}, {deploy.None}}, true},
		{"one landing said nothing at all", [][]deploy.OutcomeKind{{deploy.None}, nil}, false},
		{"a late run was seen", [][]deploy.OutcomeKind{{deploy.None, deploy.Deployed}, {deploy.None}}, false},
		{"one could not be followed", [][]deploy.OutcomeKind{{deploy.None}, {deploy.Missing}}, false},
	} {
		wait := newDeployWait("w", time.Now(), two, strings.TrimSpace)
		for i, kinds := range tc.kinds {
			for _, kind := range kinds {
				(&landingWatch{wait: wait, index: i}).add(kind, reportLine{head: string(kind)}, 0, nil)
			}
			if _, settled := wait.snapshot(); settled {
				t.Fatalf("%s: a wait with a landing not settled was ready to report", tc.name)
			}
			(&landingWatch{wait: wait, index: i}).settle()
		}
		if snap, settled := wait.snapshot(); !settled || snap.complete != tc.complete {
			t.Errorf("%s: settled %t, nothing deployed %t; want %t", tc.name, settled, snap.complete, tc.complete)
		}
	}
	if snap, settled := newDeployWait("w", time.Now(), nil, strings.TrimSpace).snapshot(); !settled || snap.complete || snap.report == "" {
		t.Fatalf("a wait that saw nothing reports %q, complete %t; want it woken, never completed", snap.report, snap.complete)
	}

	// The same outcomes make the same report, in whatever order they came, and name the failed runs.
	texts := map[string]bool{}
	for _, order := range [][]int{{0, 1, 2}, {2, 1, 0}, {1, 2, 0}} {
		wait := newDeployWait("w", time.Now(), two, strings.TrimSpace)
		lines := []func(){
			func() {
				(&landingWatch{wait: wait, index: 1}).add(deploy.Failed, reportLine{head: "b failed", what: "b"}, 7, nil)
			},
			func() {
				(&landingWatch{wait: wait, index: 0}).add(deploy.Deployed, reportLine{head: "z passed", what: "z"}, 0, nil)
			},
			func() {
				(&landingWatch{wait: wait, index: 0}).add(deploy.Failed, reportLine{head: "a failed", what: "a"}, 5, nil)
			},
		}
		for _, i := range order {
			lines[i]()
		}
		(&landingWatch{wait: wait, index: 0}).settle()
		(&landingWatch{wait: wait, index: 1}).settle()
		snap, _ := wait.snapshot()
		texts[snap.report] = true
		if snap.report != "a failed\nz passed\nb failed" || !slices.Equal(snap.failed, []int64{5, 7}) {
			t.Fatalf("in order %v the report is %q, telling of %v", order, snap.report, snap.failed)
		}
	}

	// A run seen after its landing settled takes the settling back, while the wait is open; closed,
	// the wait takes nothing more, and answers its failed runs once.
	wait := newDeployWait("w", time.Now(), two, strings.TrimSpace)
	main, tools := &landingWatch{wait: wait, index: 0}, &landingWatch{wait: wait, index: 1}
	main.add(deploy.None, reportLine{head: "nothing"}, 0, nil)
	main.settle()
	main.settle()
	main.unsettle()
	tools.add(deploy.None, reportLine{head: "nothing"}, 0, nil)
	tools.settle()
	if _, settled := wait.snapshot(); settled {
		t.Fatal("the wait is ready to report while a run of the main repository is known and not told")
	}
	main.add(deploy.Failed, reportLine{head: "failed"}, 9, func() {})
	main.settle()
	if snap, settled := wait.snapshot(); !settled || snap.complete {
		t.Fatalf("settled %t, nothing deployed %t; want a wait that saw a run start to say so", settled, snap.complete)
	}
	failed, closed := wait.close()
	if !closed || len(failed) != 1 || failed[0].failed != 9 {
		t.Fatalf("closing answered %v, %t", failed, closed)
	}
	if again, closed := wait.close(); closed || again != nil || main.add(deploy.Deployed, reportLine{head: "late"}, 0, nil) {
		t.Fatal("a closed wait closed again, or took a line")
	}
	main.unsettle()
	if _, settled := wait.snapshot(); settled {
		t.Fatal("a closed wait is ready to report")
	}
}

// A session starting on the duty stops its worker at once, however long the worker would pause
// before it asks the board again.
func TestASessionDoesNotWaitForTheWorkersPause(t *testing.T) {
	f := newWaitFixture(t)
	t.Setenv("DUTYBOARD_RETRY_SECONDS", "30")
	f.net.add("/duty/deploy-report", fault{status: 503})
	f.complete("Shipped it")
	f.sessionEnds()
	f.until("the report's first try", func() bool { return f.net.left("/duty/deploy-report") == 0 })
	f.until("the worker's pause", func() bool { return strings.Contains(f.log.String(), "reporting the deploy of") })
	f.board.clock()
	start := time.Now()
	f.session()
	f.settle()
	if took := time.Since(start); took > 5*time.Second || f.board.seen().asked != 0 {
		t.Fatalf("the session and the daemon's rest took %s, with %d reports sent; want the worker stopped in its pause", took, f.board.seen().asked)
	}
}

// The same while the worker is still asking the board where the duty is.
func TestASessionStopsAWorkerThatIsStillReading(t *testing.T) {
	f := newWaitFixture(t)
	t.Setenv("DUTYBOARD_RETRY_SECONDS", "30")
	f.complete("Shipped it")
	f.net.add("/duty/get", fault{status: 503})
	f.sessionEnds()
	f.until("the worker's first read", func() bool { return strings.Contains(f.log.String(), "which waits for its deploy, try 1") })
	f.board.clock()
	start := time.Now()
	f.session()
	f.settle()
	f.d.mu.Lock()
	workers := len(f.d.waits)
	f.d.mu.Unlock()
	if took := time.Since(start); took > 5*time.Second || workers != 0 || f.board.seen().asked != 0 {
		t.Fatalf("after %s, %d workers run beside the session", took, workers)
	}
}

// What closing a wait does, by what the board says became of it (the table of closeWait): asked
// directly, with a failure gathered and a report of it on record.
func TestCloseWait(t *testing.T) {
	const told, untold = 43, 44
	for _, tc := range []struct {
		name      string
		how       func(id string) *board.DeployWait
		wantFiled []int64
		wantSweep bool
		wantKept  bool // the record's wait is left alone
	}{
		{name: "by the report that told of one failure", how: func(id string) *board.DeployWait {
			return &board.DeployWait{ID: id, By: "report", ReportID: "sent", Status: "queued"}
		}, wantFiled: []int64{untold}},
		{name: "by a report this machine has no record of", how: func(id string) *board.DeployWait {
			return &board.DeployWait{ID: id, By: "report", ReportID: "unknown", Status: "queued"}
		}},
		{name: "by the board's clock", how: func(id string) *board.DeployWait {
			return &board.DeployWait{ID: id, By: "clock", Status: "queued"}
		}, wantFiled: []int64{told, untold}},
		{name: "by a person, who finished it", how: func(id string) *board.DeployWait {
			return &board.DeployWait{ID: id, By: "moved", Status: "done"}
		}, wantFiled: []int64{told, untold}},
		{name: "by a report that finished the duty", how: func(id string) *board.DeployWait {
			return &board.DeployWait{ID: id, By: "report", ReportID: "sent", Status: "done"}
		}, wantFiled: []int64{untold}, wantSweep: true},
		{name: "not known", how: func(string) *board.DeployWait { return nil }},
		{name: "the board speaks of another wait", how: func(string) *board.DeployWait {
			return &board.DeployWait{ID: strings.Repeat("9", 32), By: "clock", Status: "queued"}
		}},
		{name: "the board says it still waits", how: func(id string) *board.DeployWait {
			return &board.DeployWait{ID: id, Waiting: true}
		}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newWaitFixture(t)
			f.complete("Shipped it")
			id := f.firstWait()
			if _, err := state.AddRunReport(f.run.DutyID, id, state.DeployReport{ID: "sent", Failed: []int64{told}}); err != nil {
				t.Fatal(err)
			}
			var filed []int64
			wait := newDeployWait(id, time.Now(), make([]landing, 1), f.run.mask)
			watch := &landingWatch{wait: wait}
			for _, run := range []int64{told, untold} {
				watch.add(deploy.Failed, reportLine{head: "failed"}, run, func() { filed = append(filed, run) })
			}
			f.d.closeWait(f.ctx, f.run, id, nil, wait, tc.how(id))
			rec, _ := f.record()
			if !slices.Equal(filed, tc.wantFiled) || f.d.sweepDue != tc.wantSweep || rec.Deploy != nil || !wait.closed() {
				t.Fatalf("filed %v, sweep asked for: %t, record %+v; want %v, %t and the wait ended", filed, f.d.sweepDue, rec.Deploy, tc.wantFiled, tc.wantSweep)
			}
			// Once per wait: closed again, nothing more is filed.
			f.d.closeWait(f.ctx, f.run, id, nil, wait, &board.DeployWait{ID: id, By: "clock", Status: "queued"})
			if !slices.Equal(filed, tc.wantFiled) {
				t.Fatalf("closing the wait again filed %v", filed)
			}
		})
	}

	// A wait that is not the record's is closed, and the record's left alone.
	f := newWaitFixture(t)
	f.complete("Shipped it")
	filed := 0
	stale := newDeployWait(strings.Repeat("8", 32), time.Now(), make([]landing, 1), f.run.mask)
	(&landingWatch{wait: stale}).add(deploy.Failed, reportLine{head: "failed"}, 43, func() { filed++ })
	f.d.closeWait(f.ctx, f.run, stale.id, nil, stale, &board.DeployWait{ID: stale.id, By: "clock", Status: "queued"})
	if rec, _ := f.record(); rec.Deploy == nil || rec.Deploy.ID != f.firstWait() || filed != 0 || !stale.closed() {
		t.Fatalf("closing an earlier wait left the record %+v and filed %d", rec.Deploy, filed)
	}
}

// faultCase is one way a step of the protocol can go wrong.
type faultCase struct {
	name string
	make func() fault
}

var faultCases = []faultCase{
	{"none", nil},
	{"answer lost", func() fault { return fault{lose: true} }},
	{"never arrived", func() fault { return fault{never: true} }},
	{"404", func() fault { return fault{status: 404} }},
	{"409", func() fault { return fault{status: 409} }},
	{"429", func() fault { return fault{status: 429} }},
	{"503", func() fault { return fault{status: 503} }},
	{"arrives late", func() fault { return fault{late: 25 * time.Millisecond} }},
}

// The whole protocol under faults: every way the hold, the reads and the report can go wrong, alone
// and in pairs, with and without a restart. Whatever happens, checked from the board and the state
// file and never from what the daemon answered:
//
//  1. the duty is done only once its deploy was reported to it, or by a complete passed on in one
//     of the allowed cases;
//  2. no failed run has two fix duties, and none that the applied report told of;
//  3. the board never has the duty waiting here with nothing following it;
//  4. each dispatched workflow was dispatched at most once;
//  5. the record has no wait once the board says the wait ended, and a commit is followed only if
//     its hold was taken.
func TestTheProtocolUnderFaults(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("the gh transport double is a POSIX shell script")
	}
	if testing.Short() {
		t.Skip("several hundred runs of the whole protocol")
	}
	bin := t.TempDir()
	calls := filepath.Join(bin, "calls")
	if err := os.WriteFile(filepath.Join(bin, "gh"), []byte("#!/bin/sh\necho \"$*\" >> '"+calls+"'\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", bin+string(os.PathListSeparator)+os.Getenv("PATH"))
	follow := deploy.Options{Poll: 2 * time.Millisecond, Grace: 12 * time.Millisecond, Late: 40 * time.Millisecond, Within: 200 * time.Millisecond}

	run := func(t *testing.T, hold, read, report faultCase, restart, dispatch bool, again ...faultCase) {
		f := newWaitFixture(t)
		f.d.follow = &follow
		_ = os.Remove(calls)
		failed := shipRun("deploy-site.yml", 43, "completed", "failure")
		if dispatch {
			f.d.views[f.run.Board].Profile.Deploy.Method = "ci-dispatch"
			failed.Event = "workflow_dispatch"
		}
		f.github(failed)
		for path, c := range map[string]faultCase{"/duty/deploy-wait": hold, "/duty/get": read, "/duty/deploy-report": report} {
			if c.make != nil {
				f.net.add(path, c.make())
			}
			// The same step going wrong a second time, another way.
			for _, second := range again {
				if c.make != nil && second.make != nil && path != "/duty/get" {
					f.net.add(path, second.make())
				}
			}
		}
		passedOn := false
		// A session that does as it is told: it asks again when told to, and stops when held.
		session := func() {
			for range 6 {
				text, isError := f.complete("Shipped it")
				if strings.Contains(text, "completed by the board") {
					passedOn = true
				}
				if !isError || !strings.Contains(text, "call duty_complete again") {
					return
				}
			}
		}
		// The run's sessions, as execute starts them: while the board has the duty active when one
		// ends, whatever wait was asked for is ended and another session started; otherwise execute
		// returns, and the wait on record gets its worker.
		for range 6 {
			session()
			seen := f.board.seen()
			if seen.status != "active" {
				break
			}
			f.d.endWait(f.ctx, f.run, seen.wait)
		}
		f.sessionEnds()
		if restart {
			time.Sleep(5 * time.Millisecond)
			f.restart()
		}
		// The daemon comes to rest; a duty still active is worked by its next session, as the daemon
		// would start one, until the duty has left this machine's hands.
		for range 6 {
			f.settle()
			if f.board.seen().status != "active" {
				break
			}
			f.session()
			session()
			f.sessionEnds()
		}
		f.settle()
		// A woken duty's session checks the deploy and completes.
		if f.board.seen().status == "queued" {
			f.session()
			session()
			f.sessionEnds()
			f.settle()
		}

		seen := f.board.seen()
		rec, _ := f.record()
		why := fmt.Sprintf("\nboard: %s wait %+v, %d reports applied of %d, %d holds, completes %q, fixes %v\nreport: %q\nrequests: %s\nrecord: %+v followed %v\n%s",
			seen.status, seen.wait, len(seen.reports), seen.asked, len(seen.holds), seen.completes, fixRefs(seen), reportOf(seen), strings.Join(seen.log, ", "), rec.Deploy, rec.Followed, f.log.String())
		held := len(seen.holds) > 0
		// 1.
		switch {
		case seen.status != "done":
			t.Fatalf("the duty was not finished: it is %s%s", seen.status, why)
		case held && (len(seen.reports) != 1 || !strings.Contains(reportOf(seen), siteFailed) || seen.finishes != 1):
			t.Fatalf("a held duty was finished without its deploy's report%s", why)
		case !held && hold.name != "404" && !slices.ContainsFunc(again, func(c faultCase) bool { return c.name == "404" && hold.make != nil }):
			t.Fatalf("the duty was finished without ever being held%s", why)
		case !held && !passedOn:
			t.Fatalf("the duty was finished by nothing this machine did%s", why)
		}
		// 2.
		if refs := fixRefs(seen); len(refs) != len(slices.Compact(slices.Clone(refs))) || (held && len(refs) != 0) {
			t.Fatalf("fix duties %v were filed for a failure the duty was woken with%s", refs, why)
		}
		// 3. and 5.
		if seen.wait != nil && seen.wait.Waiting {
			t.Fatalf("the duty still waits%s", why)
		}
		if rec.Deploy != nil {
			t.Fatalf("a wait is still on record%s", why)
		}
		if (rec.Followed[""] == landedSHA) != held {
			t.Fatalf("the landing is followed: %t, and its hold was taken: %t%s", rec.Followed[""] == landedSHA, held, why)
		}
		// 4.
		said, _ := os.ReadFile(calls)
		// A daemon stopped between putting a dispatch on record and sending it never sends it: with a
		// restart, none is allowed; without one, a held duty's workflow is dispatched exactly once.
		if n := strings.Count(string(said), "workflow run deploy-site.yml"); n > 1 || (dispatch && held && !restart && n != 1) || (!dispatch && n != 0) {
			t.Fatalf("the workflow was dispatched %d times%s", n, why)
		}
	}

	none := faultCases[0]
	for _, hold := range faultCases {
		for _, report := range faultCases {
			for _, restart := range []bool{false, true} {
				t.Run(fmt.Sprintf("hold %s, report %s, restart %t", hold.name, report.name, restart), func(t *testing.T) {
					run(t, hold, none, report, restart, false)
				})
			}
		}
	}
	for _, first := range faultCases[1:] {
		for _, second := range faultCases[1:] {
			for _, restart := range []bool{false, true} {
				t.Run(fmt.Sprintf("hold %s then %s, restart %t", first.name, second.name, restart), func(t *testing.T) {
					run(t, first, none, none, restart, false, second)
				})
				t.Run(fmt.Sprintf("report %s then %s, restart %t", first.name, second.name, restart), func(t *testing.T) {
					run(t, none, none, first, restart, false, second)
				})
			}
		}
	}
	for _, read := range faultCases[1:] {
		if read.name == "404" {
			continue // of a read, that is the board saying the duty is gone, not a fault
		}
		for _, other := range faultCases {
			for _, restart := range []bool{false, true} {
				t.Run(fmt.Sprintf("read %s, hold %s, restart %t", read.name, other.name, restart), func(t *testing.T) {
					run(t, other, read, none, restart, false)
				})
				t.Run(fmt.Sprintf("read %s, report %s, restart %t, dispatched", read.name, other.name, restart), func(t *testing.T) {
					run(t, none, read, other, restart, true)
				})
			}
		}
	}
}
