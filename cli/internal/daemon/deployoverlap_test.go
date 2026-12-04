package daemon

import (
	"encoding/json"
	"maps"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/altlimit/dutyboard/cli/internal/board"
	"github.com/altlimit/dutyboard/cli/internal/deploy"
	"github.com/altlimit/dutyboard/cli/internal/state"
)

// integrate is the session calling duty_integrate over the bridge. It answers what the session reads.
func (f *waitFixture) integrate() (string, bool) {
	f.t.Helper()
	params, _ := json.Marshal(map[string]any{"name": "duty_integrate", "arguments": map[string]any{}})
	raw, _ := json.Marshal(map[string]any{"jsonrpc": "2.0", "id": 2, "method": "tools/call", "params": json.RawMessage(params)})
	reply, err := f.d.MCP(f.ctx, f.run.Token, "", raw)
	if err != nil {
		f.t.Fatal(err)
	}
	var out struct {
		Result struct {
			IsError bool `json:"isError"`
			Content []struct{ Text string }
		}
	}
	if err := json.Unmarshal(reply, &out); err != nil || len(out.Result.Content) == 0 {
		f.t.Fatalf("duty_integrate reply = %s (%v)", reply, err)
	}
	return out.Result.Content[0].Text, out.Result.IsError
}

const landsNoMoreText = "nothing was landed: this duty waits for its deploy"

// What is asked to be held and what had landed when it was asked are one reading. A commit that
// lands in another repository while the hold is being prepared — here, while the GitHub CLI is asked
// whether it is signed in — is not in the hold, and must not be on record as seen by it: the next
// complete asks for a hold of both, instead of asking again for the first alone and leaving the
// second landing's deploy unchecked.
func TestALandingDuringAHoldIsNotTakenAsSeen(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("the gh transport double is a POSIX shell script")
	}
	f := newWaitFixture(t)
	tools := f.twoRepositories()
	f.run.repoMu.Lock()
	delete(f.run.landed, "tools") // opened, and nothing landed in it yet
	f.run.repoMu.Unlock()
	dir := t.TempDir()
	entered, release := filepath.Join(dir, "entered"), filepath.Join(dir, "release")
	script := "#!/bin/sh\n: > '" + entered + "'\nwhile [ ! -e '" + release + "' ]; do sleep 0.01; done\n"
	if err := os.WriteFile(filepath.Join(dir, "gh"), []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", dir+string(os.PathListSeparator)+os.Getenv("PATH"))
	f.d.github = nil // the real GitHub CLI is asked, which is the stand-in above
	f.net.add("/duty/deploy-wait", fault{status: 400})
	refused := make(chan bool, 1)
	go func() {
		_, isError := f.complete("Landed the first")
		refused <- isError
	}()
	f.until("the hold to ask whether gh is signed in", func() bool { _, err := os.Stat(entered); return err == nil })
	f.run.repoMu.Lock()
	f.run.landed["tools"] = toolsSHA
	f.run.repoMu.Unlock()
	if err := state.SaveRunLanding(f.run.DutyID, "tools", toolsSHA); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(release, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	if !<-refused {
		t.Fatal("the fixture's first hold was not refused")
	}
	if rec, _ := f.record(); rec.Deploy == nil || len(rec.Deploy.Landings) != 1 || !maps.Equal(rec.Deploy.Seen, map[string]string{"": landedSHA}) {
		t.Fatalf("the first hold is on record as %+v; want the main landing, and only it seen", rec.Deploy)
	}
	f.d.github = shipGitHub{list: func(repo, _ string) ([]deploy.Run, error) {
		if repo == tools {
			return []deploy.Run{shipRun("tools.yml", 55, "completed", "success")}, nil
		}
		return nil, nil
	}}
	text, isError := f.complete("Landed both")
	rec, _ := f.record()
	if isError || !strings.Contains(text, "tools.yml") || rec.Deploy == nil || !rec.Deploy.Held || len(rec.Deploy.Landings) != 2 {
		t.Fatalf("the second complete answered %q with %+v on record; want both landings held", text, rec.Deploy)
	}
	f.follow()
	seen := f.board.seen()
	if seen.status != "queued" || seen.finishes != 0 || !strings.Contains(reportOf(seen), "tools.yml passed") {
		t.Fatalf("the duty is %s after %d finishes, told %q; want it woken with the tools deploy", seen.status, seen.finishes, reportOf(seen))
	}
}

// Integrating and asking for a hold are one at a time, and nothing is landed while the duty is held:
// a landing is either in the hold or after the board's answer to it, never beside it.
func TestIntegratingAndHolding(t *testing.T) {
	t.Run("an integrate waits for the hold in flight, and lands nothing once it is held", func(t *testing.T) {
		f := newWaitFixture(t)
		gate, arrived := make(chan struct{}), make(chan struct{}, 1)
		f.net.add("/duty/deploy-wait", fault{gate: gate, arrived: arrived})
		held := make(chan string, 1)
		go func() {
			text, _ := f.complete("Shipped it")
			held <- text
		}()
		<-arrived
		type answer struct {
			text    string
			isError bool
		}
		integrated := make(chan answer, 1)
		go func() {
			text, isError := f.integrate()
			integrated <- answer{text, isError}
		}()
		select {
		case got := <-integrated:
			t.Fatalf("duty_integrate answered %q while the hold was being asked for", got.text)
		case <-time.After(150 * time.Millisecond):
		}
		close(gate)
		if text := <-held; text != heldText {
			t.Fatalf("the complete answered %q", text)
		}
		if got := <-integrated; !got.isError || !strings.HasPrefix(got.text, landsNoMoreText) || !strings.Contains(got.text, "deploy-site.yml for 0123456789ab") || !strings.HasSuffix(got.text, "Stop now.") {
			t.Fatalf("duty_integrate on a held duty answered %q (error %t)", got.text, got.isError)
		}
	})

	t.Run("a hold whose answer was lost, and the board took: nothing lands, and the hold is confirmed", func(t *testing.T) {
		f := newWaitFixture(t)
		f.net.add("/duty/deploy-wait", fault{lose: true})
		if text, isError := f.complete("Shipped it"); !isError || !strings.Contains(text, "call duty_complete again") {
			t.Fatalf("the fixture's hold answered %q", text)
		}
		text, isError := f.integrate()
		rec, _ := f.record()
		if !isError || !strings.HasPrefix(text, landsNoMoreText) || rec.Deploy == nil || !rec.Deploy.Held || rec.Followed[""] != landedSHA {
			t.Fatalf("duty_integrate answered %q with %+v on record; want it refused and the hold confirmed", text, rec.Deploy)
		}
	})

	t.Run("on a board from before fences, the hold is asked again; when that answer is lost too, nothing lands", func(t *testing.T) {
		f := newWaitFixture(t)
		f.board.noFence = true
		f.net.add("/duty/deploy-wait", fault{lose: true}, fault{status: 503})
		f.complete("Shipped it")
		if text, isError := f.integrate(); !isError || !strings.Contains(text, "call duty_integrate again") {
			t.Fatalf("duty_integrate answered %q with the hold's answer unknown", text)
		}
	})

	t.Run("a hold the board refused keeps nothing from landing", func(t *testing.T) {
		f := newWaitFixture(t)
		f.net.add("/duty/deploy-wait", fault{status: 400})
		if text, isError := f.complete("Shipped it"); !isError || !strings.Contains(text, "did not take this duty") {
			t.Fatalf("the fixture's hold answered %q", text)
		}
		// The fixture's worktree is no repository: integrating fails there, which is past the question.
		if text, _ := f.integrate(); strings.Contains(text, "nothing was landed: this") {
			t.Fatalf("duty_integrate was kept from a duty the board does not hold: %q", text)
		}
	})

	t.Run("a duty with no hold asked integrates as ever", func(t *testing.T) {
		f := newWaitFixture(t)
		if text, _ := f.integrate(); strings.Contains(text, "nothing was landed: this") || f.board.seen().gets != 0 {
			t.Fatalf("duty_integrate answered %q after %d reads of the duty", text, f.board.seen().gets)
		}
	})
}

// A worker a session displaced acts on a read of the duty from before the session: the answer was on
// its way when the session took the duty, forgot what was only asked, and had the same landing held
// again — under the same name. Whatever the old read says, the displaced worker ends nothing: the
// wait on record is the session's, and its own worker follows it to its report.
func TestAStaleReadEndsNothingOfALaterHold(t *testing.T) {
	for _, tc := range []struct {
		name string
		read func(release, arrived chan struct{}) fault
	}{
		// The read was taken while the duty was active, with nothing held: the worker would close.
		{"it says the duty does not wait", func(release, arrived chan struct{}) fault { return fault{after: release, arrived: arrived} }},
		// Something in front of the board answers that there is no such duty: the worker would clear.
		{"it says the duty is gone", func(release, arrived chan struct{}) fault {
			return fault{status: 404, gate: release, arrived: arrived}
		}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newWaitFixture(t)
			f.net.add("/duty/deploy-wait", fault{never: true})
			f.complete("Shipped it") // asked; the board never heard
			release, arrived := make(chan struct{}), make(chan struct{}, 1)
			f.net.add("/duty/get", tc.read(release, arrived))
			old := &waitWorker{cancel: func() {}}
			f.d.mu.Lock()
			f.d.waits = map[string]*waitWorker{f.run.DutyID: old}
			f.d.mu.Unlock()
			ended := make(chan struct{})
			go func() {
				defer close(ended)
				// Its context is not ended: the answer arrived before the session's cancel was seen.
				f.d.driveWait(f.ctx, f.ctx, f.run.DutyID, old)
			}()
			<-arrived
			f.session()
			if text, _ := f.complete("Shipped it, again"); text != heldText {
				t.Fatalf("the session's hold answered %q", text)
			}
			close(release)
			<-ended
			rec, _ := f.record()
			if rec.Deploy == nil || !rec.Deploy.Held || rec.Deploy.ID != f.firstWait() {
				t.Fatalf("a displaced worker ended the session's wait: the record has %+v", rec.Deploy)
			}
			f.follow()
			if seen := f.board.seen(); seen.status != "queued" || len(seen.reports) != 1 || reportOf(seen) != sitePassed {
				t.Fatalf("the duty is %s after %d reports; want the session's wait followed and reported", seen.status, len(seen.reports))
			}
		})
	}
}

// closeWait by a worker is the worker's only while it is the duty's worker.
func TestCloseWaitByADisplacedWorker(t *testing.T) {
	held := func(t *testing.T) (*waitFixture, *waitWorker, *deployWait, *int) {
		f := newWaitFixture(t)
		f.complete("Shipped it")
		w := &waitWorker{cancel: func() {}}
		f.d.waits = map[string]*waitWorker{f.run.DutyID: w}
		wait := newDeployWait(f.firstWait(), time.Now(), make([]landing, 1), f.run.mask)
		return f, w, wait, new(int)
	}
	clock := func(id string) *board.DeployWait { return &board.DeployWait{ID: id, By: "clock", Status: "queued"} }

	t.Run("displaced before: nothing is filed, closed or cleared", func(t *testing.T) {
		f, w, wait, filed := held(t)
		(&landingWatch{wait: wait}).add(deploy.Failed, reportLine{head: "failed"}, 43, func() { *filed++ })
		w.displaced = true
		f.d.closeWait(f.ctx, f.run, wait.id, w, wait, clock(wait.id))
		if rec, _ := f.record(); *filed != 0 || wait.closed() || rec.Deploy == nil {
			t.Fatalf("a displaced worker filed %d, closed the wait: %t, and left the record %+v", *filed, wait.closed(), rec.Deploy)
		}
	})

	t.Run("displaced while it files: the record, held again by then, is left", func(t *testing.T) {
		f, w, wait, filed := held(t)
		(&landingWatch{wait: wait}).add(deploy.Failed, reportLine{head: "failed"}, 43, func() {
			*filed++
			// A session takes the duty, and has the same landing held again.
			f.d.mu.Lock()
			w.displaced = true
			f.d.mu.Unlock()
			again := state.DeployWait{ID: wait.id, Since: time.Now().UnixMilli(), Landings: []state.DeployLanding{{Commit: landedSHA}}}
			if err := state.AskRunDeploy(f.run.DutyID, again); err != nil {
				t.Error(err)
			}
			if confirmed, err := state.ConfirmAskedRunDeploy(f.run.DutyID, wait.id); err != nil || !confirmed {
				t.Error(confirmed, err)
			}
		})
		f.d.closeWait(f.ctx, f.run, wait.id, w, wait, clock(wait.id))
		if rec, _ := f.record(); *filed != 1 || rec.Deploy == nil || !rec.Deploy.Held {
			t.Fatalf("filed %d; a worker displaced meanwhile left the record %+v", *filed, rec.Deploy)
		}
	})

	// Its worker has ended by itself — it saw the wait closed — and that is not being displaced.
	t.Run("not displaced, its worker ended: closed as ever", func(t *testing.T) {
		f, w, wait, filed := held(t)
		delete(f.d.waits, f.run.DutyID)
		(&landingWatch{wait: wait}).add(deploy.Failed, reportLine{head: "failed"}, 43, func() { *filed++ })
		f.d.closeWait(f.ctx, f.run, wait.id, w, wait, clock(wait.id))
		if rec, _ := f.record(); *filed != 1 || !wait.closed() || rec.Deploy != nil {
			t.Fatalf("filed %d, closed: %t, record %+v", *filed, wait.closed(), rec.Deploy)
		}
	})
}

// A watch that goes to dispatch for a displaced worker's wait, and learns the wait is over, leaves
// the ending to the session that has the duty: whatever is on record under the wait's name is its.
func TestADispatchForADisplacedWorkerEndsNothing(t *testing.T) {
	for _, tc := range []struct {
		name string
		move func(b *waitBoard)
	}{
		{"the duty no longer waits", func(b *waitBoard) { b.status = "queued" }},
		{"the duty is gone", func(b *waitBoard) { b.gone = true }},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newWaitFixture(t)
			profile := f.d.views[f.run.Board].Profile
			profile.Deploy.Method, profile.Deploy.Workflows = "ci-dispatch", []string{"one.yml"}
			f.complete("Shipped it")
			f.board.set(tc.move)
			rec, _ := f.record()
			landings := landingsOf(f.run.Board, f.run.DutyID, rec.Deploy)
			wait := newDeployWait(rec.Deploy.ID, time.Now(), landings, f.run.mask)
			displaced := &waitWorker{cancel: func() {}, displaced: true}
			follow, still := f.d.dispatchHeld(f.ctx, f.run, landings[0], &landingWatch{wait: wait, worker: displaced}, func(string) {})
			if rec, _ := f.record(); still || len(follow) != 0 || rec.Deploy == nil || wait.closed() {
				t.Fatalf("follow %v, still %t; a displaced worker's watch left the record %+v and closed the wait: %t", follow, still, rec.Deploy, wait.closed())
			}
		})
	}
}

// A wait the board holds is followed whatever the state file does when the worker starts: a record
// confirmed already is not written again, and one that is yet to be confirmed is tried until it is.
func TestTheStateFileRefusesAWriteWhenAWaitIsTakenUp(t *testing.T) {
	if runtime.GOOS == "windows" || os.Geteuid() == 0 {
		t.Skip("a folder is made unwritable by its mode")
	}
	unwritable := func(t *testing.T) (writable func()) {
		dir := filepath.Dir(state.Path("state.json"))
		if !strings.HasPrefix(dir, os.Getenv("DUTYBOARD_HOME")) || os.Getenv("DUTYBOARD_HOME") == "" {
			t.Fatalf("the state folder %s is not the test's", dir)
		}
		writable = func() {
			if err := os.Chmod(dir, 0o700); err != nil {
				t.Error(err)
			}
		}
		if err := os.Chmod(dir, 0o500); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(writable)
		return writable
	}

	t.Run("confirmed: followed and reported with no write", func(t *testing.T) {
		f := newWaitFixture(t)
		if text, _ := f.complete("Shipped it"); text != heldText {
			t.Fatal(text)
		}
		writable := unwritable(t)
		f.sessionEnds()
		f.until("the report, with the state file unwritable", func() bool { return len(f.board.seen().reports) == 1 })
		writable()
		f.settle()
		if seen := f.board.seen(); seen.status != "queued" || reportOf(seen) != sitePassed {
			t.Fatalf("the duty is %s, told %q", seen.status, reportOf(seen))
		}
	})

	t.Run("asked: confirmed once the file takes the write, and followed then", func(t *testing.T) {
		f := newWaitFixture(t)
		f.net.add("/duty/deploy-wait", fault{lose: true})
		f.complete("Shipped it") // the board holds the duty; here it is only asked
		writable := unwritable(t)
		f.sessionEnds()
		f.until("the worker to fail to confirm it", func() bool {
			return strings.Contains(f.log.String(), "recording that the board holds")
		})
		if seen := f.board.seen(); seen.asked != 0 {
			t.Fatalf("%d reports were sent of a wait not taken up", seen.asked)
		}
		writable()
		f.settle()
		rec, _ := f.record()
		if seen := f.board.seen(); seen.status != "queued" || len(seen.reports) != 1 || reportOf(seen) != sitePassed || rec.Deploy != nil || rec.Followed[""] != landedSHA {
			t.Fatalf("the duty is %s after %d reports, record %+v; want the wait taken up, followed and reported", seen.status, len(seen.reports), rec)
		}
	})
}

// A dispatch is prepared and started within the wait's time, and what the duty is told says whether
// a workflow may have started.
func TestADispatchIsBoundByTheWaitsTime(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("the gh and git transport doubles are POSIX shell scripts")
	}
	git, err := exec.LookPath("git")
	if err != nil {
		t.Skip("no git")
	}
	dispatching := func(t *testing.T, gh, gitScript string) (*waitFixture, func() []string) {
		f := newWaitFixture(t)
		dir := t.TempDir()
		calls := filepath.Join(dir, "calls")
		for name, script := range map[string]string{"gh": gh, "git": gitScript} {
			if script == "" {
				continue
			}
			script = strings.NewReplacer("CALLS", calls, "GIT", git).Replace(script)
			if err := os.WriteFile(filepath.Join(dir, name), []byte(script), 0o700); err != nil {
				t.Fatal(err)
			}
		}
		t.Setenv("PATH", dir+string(os.PathListSeparator)+os.Getenv("PATH"))
		profile := f.d.views[f.run.Board].Profile
		profile.Deploy.Method, profile.Deploy.Workflows = "ci-dispatch", []string{"one.yml"}
		f.github()
		f.d.follow.Within = 250 * time.Millisecond
		return f, func() []string {
			said, _ := os.ReadFile(calls)
			return slices.DeleteFunc(strings.Split(string(said), "\n"), func(line string) bool { return !strings.HasPrefix(line, "workflow run ") })
		}
	}
	const recorded = "#!/bin/sh\necho \"$*\" >> 'CALLS'\n"

	// The board names no branch, and git is slow to say which is the clone's: longer than the wait has.
	t.Run("finding the branch outlasts it: the lookup is given up, and nothing is started", func(t *testing.T) {
		f, sent := dispatching(t, recorded, "#!/bin/sh\ncase \"$*\" in *symbolic-ref*) exec sleep 30 ;; esac\nexec 'GIT' \"$@\"\n")
		f.complete("Shipped it")
		began := time.Now()
		f.follow()
		seen := f.board.seen()
		if got := sent(); len(got) != 0 || time.Since(began) > 15*time.Second ||
			!strings.Contains(reportOf(seen), "Did not start one.yml for 0123456789ab: the time this deploy is waited for ran out before the runner could.") {
			t.Fatalf("after %s, dispatched %v and told %q; want nothing started once the wait's time ran out on the branch lookup", time.Since(began), got, reportOf(seen))
		}
	})

	t.Run("the start itself outlasts it: cut off, and said to be unknown", func(t *testing.T) {
		f, sent := dispatching(t, "#!/bin/sh\necho \"$*\" >> 'CALLS'\nif [ \"$1\" = workflow ]; then exec sleep 30; fi\n", "")
		f.complete("Shipped it")
		began := time.Now()
		f.follow()
		seen := f.board.seen()
		if got := sent(); len(got) != 1 || time.Since(began) > 15*time.Second ||
			!strings.Contains(reportOf(seen), "Starting one.yml for 0123456789ab was cut off when the time this deploy is waited for ran out: it may or may not have started.") {
			t.Fatalf("after %s, dispatched %v and told %q; want the start cut off at the wait's time and reported as unknown", time.Since(began), got, reportOf(seen))
		}
	})
}
