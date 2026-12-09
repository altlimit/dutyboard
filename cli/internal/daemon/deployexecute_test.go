package daemon

import (
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/altlimit/dutyboard/cli/internal/board"
	"github.com/altlimit/dutyboard/cli/internal/deploy"
	"github.com/altlimit/dutyboard/cli/internal/runner"
	"github.com/altlimit/dutyboard/cli/internal/state"
	"github.com/altlimit/dutyboard/cli/internal/worktree"
)

// executeFixture runs the daemon's own execute for the fixture's duty, in a real worktree, with a
// process standing in for Claude Code: it says when a session has started, and ends when told.
type executeFixture struct {
	*waitFixture
	dir  string
	done chan struct{}
}

func newExecuteFixture(t *testing.T) *executeFixture {
	t.Helper()
	if runtime.GOOS == "windows" {
		t.Skip("the agent's stand-in is a POSIX shell script")
	}
	f := newWaitFixture(t)
	dir := t.TempDir()
	script := `#!/bin/sh
if [ "$1" = auth ]; then echo '{"loggedIn":true}'; exit 0; fi
: > "` + dir + `/started"
while [ ! -e "` + dir + `/end" ]; do sleep 0.02; done
rm -f "` + dir + `/started" "` + dir + `/end"
`
	agent := filepath.Join(dir, "claude")
	if err := os.WriteFile(agent, []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("DUTYBOARD_CLAUDE", agent)
	t.Setenv("ANTHROPIC_API_KEY", "")
	t.Setenv("CLAUDE_CODE_OAUTH_TOKEN", "")
	runner.ForgetChecks()
	t.Cleanup(runner.ForgetChecks)

	root := t.TempDir()
	bare, clone := filepath.Join(root, "remote.git"), filepath.Join(root, "clone")
	gitIn(t, root, "init", "--bare", "--initial-branch=main", bare)
	gitIn(t, root, "clone", bare, clone)
	gitIn(t, clone, "commit", "--allow-empty", "-m", "initial")
	gitIn(t, clone, "push", "origin", "main")
	f.d.workspaces[f.run.Board] = clone
	f.d.views[f.run.Board].Profile.DefaultBranch = "main"
	return &executeFixture{waitFixture: f, dir: dir}
}

// claimed is the duty as a claim hands it over now.
func (f *executeFixture) claimed() *board.Duty {
	return &board.Duty{ID: f.run.DutyID, Title: "Ship the change", Kind: "work", Brief: "Do it.", Status: "active", DeployWait: f.board.seen().wait}
}

// execute starts the daemon's execute for the duty as a claim does — the claimed duty as the board
// has it now — followed by what launch does when it returns, and waits for its session to start.
func (f *executeFixture) execute() {
	f.t.Helper()
	f.done = make(chan struct{})
	duty := f.claimed()
	go func() {
		defer close(f.done)
		f.d.execute(f.ctx, f.ctx, f.run, duty, true)
		f.sessionEnds()
	}()
	deadline := time.Now().Add(30 * time.Second)
	for {
		if _, err := os.Stat(filepath.Join(f.dir, "started")); err == nil {
			return
		}
		select {
		case <-f.done:
			f.t.Fatalf("execute returned before its session started:\n%s", f.log.String())
		default:
		}
		if time.Now().After(deadline) {
			f.t.Fatalf("no session started:\n%s", f.log.String())
		}
		time.Sleep(5 * time.Millisecond)
	}
}

// end ends the session, and waits for execute and whatever it left following a deploy.
func (f *executeFixture) end() {
	f.t.Helper()
	if err := os.WriteFile(filepath.Join(f.dir, "end"), nil, 0o600); err != nil {
		f.t.Fatal(err)
	}
	select {
	case <-f.done:
	case <-time.After(40 * time.Second):
		f.t.Fatalf("execute did not return after its session ended:\n%s", f.log.String())
	}
	f.settle()
}

// The whole path a held completion takes through the daemon: the session's duty_complete is held,
// the session ends, execute reads the duty and returns, the worker follows its deploy, and the board
// is told — also when the session never learned it was held, and the board could not be read when
// it ended.
func TestExecuteLeavesAHeldCompletionToItsWorker(t *testing.T) {
	for _, tc := range []struct {
		name  string
		setup func(f *executeFixture)
		want  string // what the session's duty_complete is answered
		atEnd func(f *executeFixture)
	}{
		{name: "held", want: heldText},
		{name: "held, and the duty cannot be read when the session ends", want: heldText,
			atEnd: func(f *executeFixture) { f.net.add("/duty/get", fault{status: 502}) }},
		{name: "held by the board with its answer lost, and the session stops",
			setup: func(f *executeFixture) { f.net.add("/duty/deploy-wait", fault{lose: true}) }, want: "call duty_complete again"},
		{name: "held by the board with its answer lost, and the duty cannot be read when the session ends or after",
			setup: func(f *executeFixture) { f.net.add("/duty/deploy-wait", fault{lose: true}) }, want: "call duty_complete again",
			atEnd: func(f *executeFixture) {
				f.net.add("/duty/get", fault{status: 502}, fault{never: true}, fault{status: 503})
			}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newExecuteFixture(t)
			if tc.setup != nil {
				tc.setup(f)
			}
			f.execute()
			if text, _ := f.complete("Shipped it"); !strings.Contains(text, tc.want) {
				t.Fatalf("duty_complete answered %q; want %q", text, tc.want)
			}
			if tc.atEnd != nil {
				tc.atEnd(f)
			}
			f.end()
			seen := f.board.seen()
			rec, kept := f.record()
			if reportOf(seen) != sitePassed || len(seen.reports) != 1 || seen.status != "queued" || seen.finishes != 0 {
				t.Fatalf("reports = %v, the duty is %s; want it woken with its deploy's outcome\n%s", seen.reports, seen.status, f.log.String())
			}
			if !kept || rec.Deploy != nil || rec.Followed[""] != landedSHA || rec.Session == "" {
				t.Fatalf("record %+v (kept %t); want the conversation kept for the wake and no wait left", rec, kept)
			}
		})
	}
}

// A duty is worked again while this machine still follows a deploy for it: the board's clock woke
// it. Starting the session ends that wait, by what the claimed duty says became of it: a failure the
// wait had gathered and nobody was told of is filed, and its watch reports nothing more.
func TestExecuteEndsAnEarlierWaitWhenTheDutyIsWorkedAgain(t *testing.T) {
	f := newExecuteFixture(t)
	// The failing run's log is asked of a GitHub CLI that knows nothing, never of GitHub.
	bin := t.TempDir()
	if err := os.WriteFile(filepath.Join(bin, "gh"), []byte("#!/bin/sh\nexit 1\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", bin+string(os.PathListSeparator)+os.Getenv("PATH"))
	follow := deploy.Options{Poll: 3 * time.Millisecond, Grace: 30 * time.Millisecond, Late: 20 * time.Second, Within: 30 * time.Second}
	f.d.follow = &follow
	f.github(shipRun("deploy-site.yml", 43, "completed", "failure"))
	gate := make(chan struct{})
	f.net.add("/duty/deploy-report", fault{gate: gate, arrived: make(chan struct{}, 1), never: true})
	if text, _ := f.complete("Shipped it"); text != heldText {
		t.Fatalf("duty_complete answered %q; want it held", text)
	}
	f.sessionEnds()
	f.until("the failure's note", func() bool { return len(f.board.seen().notes) == 1 })
	// The board's clock wakes the duty, and this machine claims it again.
	f.board.clock()
	f.board.set(func(b *waitBoard) { b.status = "active" })
	f.d.mu.Lock()
	f.d.runs[f.run.DutyID], f.d.tokens[f.run.Token] = f.run, f.run
	f.d.mu.Unlock()
	f.execute()
	rec, _ := f.record()
	f.d.mu.Lock()
	workers := len(f.d.waits)
	f.d.mu.Unlock()
	if seen := f.board.seen(); rec.Deploy != nil || workers != 0 || !slices.Equal(fixRefs(seen), []string{"deploy-failed:43"}) {
		t.Fatalf("with a session on the duty the record is %+v, %d workers run, fixes %v; want the wait ended and its failure filed", rec.Deploy, workers, fixRefs(f.board.seen()))
	}
	close(gate)
	f.board.move("needs_decision") // the session parks its duty
	f.end()
	if seen := f.board.seen(); seen.asked != 0 || seen.finishes != 0 || seen.status != "needs_decision" || len(seen.fixes) != 1 {
		t.Fatalf("the earlier wait reported %d times, the duty is %s after %d finishes, fixes %v\n%s", seen.asked, seen.status, seen.finishes, fixRefs(seen), f.log.String())
	}
	if _, kept := f.record(); !kept || !f.d.wt.Exists(f.run.Spec) {
		t.Fatalf("the parked duty's work was removed: record kept %t", kept)
	}
}

// The session's duty stays active when it ends — its hold was refused — so execute starts another
// session under the same run. What was asked is forgotten first, and the next session's complete is
// asked for afresh, under the same name.
func TestExecuteAsksAgainInItsNextSession(t *testing.T) {
	f := newExecuteFixture(t)
	t.Setenv("DUTYBOARD_RETRY_SECONDS", "0")
	f.net.add("/duty/deploy-wait", fault{status: 409})
	f.execute()
	if text, isError := f.complete("Shipped it"); !isError || !strings.Contains(text, "the duty is not complete") {
		t.Fatalf("duty_complete answered %q", text)
	}
	if rec, _ := f.record(); rec.Deploy == nil || rec.Deploy.Held {
		t.Fatalf("what was asked is not on record: %+v", rec.Deploy)
	}
	if err := os.WriteFile(filepath.Join(f.dir, "end"), nil, 0o600); err != nil {
		t.Fatal(err)
	}
	// The first session has ended, and the second has started.
	f.until("the first session to end", func() bool { _, err := os.Stat(filepath.Join(f.dir, "end")); return os.IsNotExist(err) })
	f.until("the next session", func() bool { _, err := os.Stat(filepath.Join(f.dir, "started")); return err == nil })
	if rec, _ := f.record(); rec.Deploy != nil {
		t.Fatalf("the refused hold is still on record when the next session starts: %+v", rec.Deploy)
	}
	if text, _ := f.complete("Shipped it"); text != heldText {
		t.Fatalf("the next session's duty_complete answered %q; want it held", text)
	}
	f.end()
	if seen := f.board.seen(); len(seen.holds) != 1 || reportOf(seen) != sitePassed || seen.status != "queued" {
		t.Fatalf("holds = %d, reports = %v, the duty is %s", len(seen.holds), seen.reports, seen.status)
	}
}

// When a session has ended and the board has the duty waiting here in a wait this machine has no
// record of, the duty is woken at once to be looked at, not left for the board's clock.
func TestExecuteWakesAWaitNobodyFollows(t *testing.T) {
	for _, asked := range []bool{false, true} {
		t.Run(map[bool]string{false: "no wait on record", true: "another wait on record"}[asked], func(t *testing.T) {
			f := newExecuteFixture(t)
			f.execute()
			if asked {
				f.net.add("/duty/deploy-wait", fault{never: true})
				f.complete("Shipped it")
			}
			wakesUnknown(t, f)
		})
	}
}

func wakesUnknown(t *testing.T, f *executeFixture) {
	unknown := strings.Repeat("7", 32)
	f.board.set(func(b *waitBoard) {
		b.status, b.wait = "blocked", &board.DeployWait{ID: unknown, MachineID: waitMachine}
	})
	f.end()
	seen := f.board.seen()
	if seen.status != "queued" || len(seen.reports) != 1 || seen.reports[0]["wait_id"] != unknown || seen.reports[0]["complete"] != false ||
		!strings.Contains(reportOf(seen), "does not know which workflows") || !strings.Contains(reportOf(seen), "gh run list --commit "+landedSHA) {
		t.Fatalf("the duty is %s, reports %v; want it woken to look for itself", seen.status, seen.reports)
	}
	if rec, _ := f.record(); rec.Deploy != nil {
		t.Fatalf("a wait is still on record: %+v", rec.Deploy)
	}
}

// A duty its session parked, with no deploy wait anywhere: nothing is asked of the board about one.
func TestExecuteLeavesAParkedDutyWithNoWaitAlone(t *testing.T) {
	f := newExecuteFixture(t)
	f.execute()
	f.board.move("needs_decision")
	f.end()
	if seen := f.board.seen(); seen.asked != 0 || seen.holdAsks != 0 || seen.status != "needs_decision" {
		t.Fatalf("the board was asked %d times to hold and %d times to take a report for a duty that is %s", seen.holdAsks, seen.asked, seen.status)
	}
}

// A duty claimed with its landing fence raised by an earlier run (a restart, another session): launch
// takes the fence from the claim, so the new run's first complete — held, or passed on — carries it
// and is not refused as sent before its machine landed more.
func TestLaunchTakesTheLandingFenceFromTheClaim(t *testing.T) {
	for _, passed := range []bool{false, true} {
		t.Run(map[bool]string{false: "held", true: "passed on"}[passed], func(t *testing.T) {
			f := newExecuteFixture(t)
			f.board.set(func(b *waitBoard) { b.fence = 3 })
			// A fresh claim here: no session of this duty ran on this machine, so nothing is due to be
			// fenced before it lands, and nothing raises the fence for the run to learn it from.
			rec, _ := f.record()
			rec.Session = ""
			if err := state.SaveRunRecord(f.run.DutyID, &rec); err != nil {
				t.Fatal(err)
			}
			duty := &board.Duty{ID: f.run.DutyID, Title: "Ship the change", Kind: "work", Brief: "Do it.", Status: "active", LandingFence: 3}
			f.d.launch(f.ctx, f.run.Board, f.run.Agent, duty, false)
			f.until("the session to start", func() bool { _, err := os.Stat(filepath.Join(f.dir, "started")); return err == nil })
			f.d.mu.Lock()
			f.run = f.d.runs[duty.ID]
			f.d.mu.Unlock()
			// The session lands its work: what duty_integrate records (the fixture's folder is no
			// repository to land from).
			f.run.setIntegrated(&worktree.Result{OK: true, Commit: landedSHA})
			f.land(landedSHA)
			if passed {
				// What landed was followed already: the complete has nothing to hold.
				f.run.repoMu.Lock()
				f.run.followed = map[string]string{"": landedSHA}
				f.run.repoMu.Unlock()
			}
			want := heldText
			if passed {
				want = "completed by the board"
			}
			if text, _ := f.tryComplete("Shipped it"); text != want {
				t.Fatalf("the new run's first duty_complete answered %q; want %q", text, want)
			}
			seen := f.board.seen()
			if seen.refused != 0 || seen.fence != 3 {
				t.Fatalf("%d completes refused, the fence is %d", seen.refused, seen.fence)
			}
			if !passed && (len(seen.holds) != 1 || seen.holds[0]["landing_fence"] != float64(3)) {
				t.Fatalf("holds = %v; want one, carrying the claimed fence", seen.holds)
			}
			if err := os.WriteFile(filepath.Join(f.dir, "end"), nil, 0o600); err != nil {
				t.Fatal(err)
			}
			f.settle()
		})
	}
}

// When a stored Claude session id has no conversation on disk (for example after an earlier
// invocation failed before Claude started), execute immediately starts a fresh conversation instead
// of retrying --resume with the missing id until attempts are exhausted.
func TestExecuteStartsFreshConversationWhenResumeTargetMissing(t *testing.T) {
	f := newExecuteFixture(t)
	missingID := "980c98c4-47ab-4e91-a5a6-1c5d97a38ec3"
	spec := f.d.specFor(f.ctx, f.run.Board, f.run.DutyID, f.d.view(f.run.Board))
	wtPath, _, err := f.d.wt.Ensure(f.ctx, spec)
	if err != nil {
		t.Fatal(err)
	}
	rec := state.RunRecord{
		Board:          f.run.Board,
		Agent:          f.run.Agent,
		Worktree:       wtPath,
		Session:        missingID,
		ExecutionAgent: "claude-code",
	}
	if err := state.SaveRunRecord(f.run.DutyID, &rec); err != nil {
		t.Fatal(err)
	}

	callsFile := filepath.Join(f.dir, "calls.log")
	script := `#!/bin/sh
if [ "$1" = auth ]; then echo '{"loggedIn":true}'; exit 0; fi
mode=""
sid=""
while [ $# -gt 0 ]; do
  case "$1" in
    --resume) mode="resume"; sid="$2"; shift 2 ;;
    --session-id) mode="new"; sid="$2"; shift 2 ;;
    *) shift ;;
  esac
done
printf '%s %s\n' "$mode" "$sid" >> "` + callsFile + `"
if [ "$mode" = "resume" ] && [ "$sid" = "` + missingID + `" ]; then
  printf '{"type":"result","subtype":"error_during_execution","is_error":true,"session_id":"%s","errors":["No conversation found with session ID: %s"],"startup_failure_reason":"resume_target_not_found"}\n' "$sid" "$sid"
  printf 'No conversation found with session ID: %s\n' "$sid" >&2
  exit 1
fi
: > "` + f.dir + `/started"
while [ ! -e "` + f.dir + `/end" ]; do sleep 0.02; done
rm -f "` + f.dir + `/started" "` + f.dir + `/end"
`
	agent := filepath.Join(f.dir, "claude")
	if err := os.WriteFile(agent, []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}
	f.execute()
	f.board.move("done")
	f.end()

	b, err := os.ReadFile(callsFile)
	if err != nil {
		t.Fatal(err)
	}
	lines := strings.Split(strings.TrimSpace(string(b)), "\n")
	if len(lines) != 2 {
		t.Fatalf("calls = %q; want 2 (failed resume then fresh session)", lines)
	}
	if lines[0] != "resume "+missingID {
		t.Fatalf("first call = %q; want resume %s", lines[0], missingID)
	}
	if !strings.HasPrefix(lines[1], "new ") || lines[1] == "new "+missingID {
		t.Fatalf("second call = %q; want new <fresh-uuid>", lines[1])
	}
	if strings.Contains(f.log.String(), "attempt 1 of") {
		t.Fatalf("recovering from a missing resume target must not burn an attempt:\n%s", f.log.String())
	}
}
