package daemon

import (
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/altlimit/dutyboard/cli/internal/board"
	"github.com/altlimit/dutyboard/cli/internal/deploy"
	"github.com/altlimit/dutyboard/cli/internal/state"
)

// The boundary between landing code and ending the duty (QA's seventh return). Two rules close it:
//
//   - a hold whose answer was lost is resolved — asked again under its name until an answer says
//     what the board did — before anything more lands, and a hold the board takes is confirmed only
//     once it names every landing this machine knows of;
//   - a complete passed on to the board and a duty_integrate are one at a time, and a landing is
//     decided by what the board answered the complete: done, or not known, lands nothing.

const integrateHeldText = "nothing was landed: this duty waits for its deploy"

// lateHoldFixture is a duty that has landed in its main repository, on a board that has a second one,
// "tools", whose deploy passes; the main repository's deploy never starts. Nothing is landed in tools
// yet.
func lateHoldFixture(t *testing.T) *waitFixture {
	f := newWaitFixture(t)
	tools := f.twoRepositories()
	f.run.repoMu.Lock()
	delete(f.run.landed, "tools")
	f.run.repoMu.Unlock()
	rec, _ := f.record()
	delete(rec.Landed, "tools")
	if err := state.SaveRunRecord(f.run.DutyID, nil); err != nil {
		t.Fatal(err)
	}
	if err := state.SaveRunRecord(f.run.DutyID, &rec); err != nil {
		t.Fatal(err)
	}
	f.d.github = shipGitHub{list: func(repo, _ string) ([]deploy.Run, error) {
		if repo == tools {
			return []deploy.Run{shipRun("tools.yml", 55, "completed", "success")}, nil
		}
		return nil, nil
	}}
	return f
}

// landTools is the tools repository landing, as duty_integrate records it once it has gone ahead.
func (f *waitFixture) landTools() {
	f.t.Helper()
	f.run.repoMu.Lock()
	f.run.landed["tools"] = toolsSHA
	f.run.repoMu.Unlock()
	if err := state.SaveRunLanding(f.run.DutyID, "tools", toolsSHA); err != nil {
		f.t.Fatal(err)
	}
}

// Finding 1, on a board from before fences: the hold's answer is lost and its request reaches the
// board later. A read of the duty can come before that request does, so it is not what lets a landing
// go ahead: the hold is asked again, and nothing lands until an answer says what the board did.
func TestALateHoldIsResolvedBeforeAnythingLandsWithNoFence(t *testing.T) {
	t.Run("asked again and taken: nothing lands, and the wait is followed as it was asked", func(t *testing.T) {
		f := lateHoldFixture(t)
		f.board.noFence = true // a function from before fences: what was done then
		f.net.add("/duty/deploy-wait", fault{late: 300 * time.Millisecond})
		if text, isError := f.complete("Landed main"); !isError || !strings.Contains(text, "call duty_complete again") {
			t.Fatalf("the late hold answered %q", text)
		}
		// The board has not heard of the hold yet: a read would say the duty is active.
		if seen := f.board.seen(); seen.status != "active" {
			t.Fatalf("the board has the duty %s before the late hold arrived", seen.status)
		}
		text, isError := f.integrate()
		if !isError || !strings.HasPrefix(text, integrateHeldText) || strings.Contains(text, "tools") {
			t.Fatalf("duty_integrate answered %q (error %t); want nothing landed, the duty held for main alone", text, isError)
		}
		f.until("the late hold to arrive", func() bool { return f.board.seen().holdAsks == 2 })
		rec, _ := f.record()
		if seen := f.board.seen(); len(seen.holds) != 1 || seen.status != "blocked" || rec.Deploy == nil || !rec.Deploy.Held || rec.Deploy.ID != f.firstWait() {
			t.Fatalf("holds = %d, the duty is %s, record %+v; want the first hold, taken once and confirmed", len(seen.holds), seen.status, rec.Deploy)
		}
		f.follow()
		// Nothing deployed of what landed, and tools never landed: done, as the first summary said.
		if seen := f.board.seen(); seen.status != "done" || seen.finishes != 1 {
			t.Fatalf("the duty is %s after %d finishes", seen.status, seen.finishes)
		}
	})

	t.Run("asked again and still not known: nothing lands until it is", func(t *testing.T) {
		f := lateHoldFixture(t)
		f.board.noFence = true // a function from before fences: what was done then
		f.net.add("/duty/deploy-wait", fault{late: 300 * time.Millisecond}, fault{status: 503})
		f.complete("Landed main")
		if text, isError := f.integrate(); !isError || !strings.Contains(text, "call duty_integrate again") {
			t.Fatalf("duty_integrate answered %q (error %t) with the hold still unknown", text, isError)
		}
		f.until("the late hold to arrive", func() bool { return f.board.seen().status == "blocked" })
		// Asked a third time: the board says it holds the duty.
		if text, isError := f.integrate(); !isError || !strings.HasPrefix(text, integrateHeldText) {
			t.Fatalf("duty_integrate answered %q (error %t) once the board held the duty", text, isError)
		}
		if rec, _ := f.record(); rec.Deploy == nil || !rec.Deploy.Held || len(rec.Deploy.Landings) != 1 {
			t.Fatalf("the record is %+v; want the first hold confirmed", rec.Deploy)
		}
	})

	t.Run("asked again and refused: the landing goes ahead", func(t *testing.T) {
		f := lateHoldFixture(t)
		f.board.noFence = true // a function from before fences: what was done then
		f.net.add("/duty/deploy-wait", fault{never: true}, fault{status: 400})
		f.complete("Landed main")
		// The fixture's worktree is no repository: integrating fails there, which is past the question.
		if text, _ := f.integrate(); strings.Contains(text, "nothing was landed: this") {
			t.Fatalf("duty_integrate was kept from a duty the board refused to hold: %q", text)
		}
		if left := f.net.left("/duty/deploy-wait"); left != 0 || f.run.holdUnsure {
			t.Fatalf("%d tries of the hold were not made; unsure %t", left, f.run.holdUnsure)
		}
	})
}

// Finding 1, past the first rule: a hold the board takes late — after a later try was refused, so a
// landing went ahead — names less than what landed. It is confirmed only made to follow everything
// landed, so its report cannot finish the duty with the later landing unchecked.
func TestALateHoldIsAdoptedWithWhatLandedSince(t *testing.T) {
	// On a board with fences the late hold is refused (TestALateHoldIsFencedOff); before them, or with
	// the fence raised after the hold took effect, it is adopted, made to follow what landed since.
	late := func(t *testing.T) *waitFixture {
		f := lateHoldFixture(t)
		f.board.noFence = true // a function from before fences: what was done then
		// The first hold reaches the board late; asked again, something in front of it refuses.
		f.net.add("/duty/deploy-wait", fault{late: 300 * time.Millisecond}, fault{status: 409})
		f.complete("Landed main")
		if text, _ := f.integrate(); strings.Contains(text, "nothing was landed: this") {
			t.Fatalf("duty_integrate answered %q after a refusal", text)
		}
		f.landTools()
		f.until("the late hold to arrive", func() bool { return f.board.seen().status == "blocked" })
		if seen := f.board.seen(); len(seen.holds) != 1 || seen.wait.ID != f.firstWait() {
			t.Fatalf("the board holds %+v; want the first hold, of main alone", seen.wait)
		}
		return f
	}
	check := func(t *testing.T, f *waitFixture) {
		t.Helper()
		f.settle()
		seen := f.board.seen()
		rec, _ := f.record()
		if seen.status != "queued" || seen.finishes != 0 || len(seen.reports) != 1 || seen.reports[0]["complete"] != false ||
			!strings.Contains(reportOf(seen), "Deployed: tools.yml passed for abcdef012345 in `tools`") || rec.Followed["tools"] != toolsSHA {
			t.Fatalf("the duty is %s after %d finishes, told %q, followed %v; want it woken with the tools deploy", seen.status, seen.finishes, reportOf(seen), rec.Followed)
		}
	}

	t.Run("the session completes again", func(t *testing.T) {
		f := late(t)
		text, isError := f.complete("Landed both")
		if isError || text != "Not done yet: this board checks each deploy before a duty is done. The runner is following deploy-site.yml for 0123456789ab; tools.yml for abcdef012345 in `tools` and will wake this conversation with its outcome. Stop now." {
			t.Fatalf("duty_complete answered %q (error %t); want the board's hold, following both", text, isError)
		}
		if rec, _ := f.record(); rec.Deploy == nil || !rec.Deploy.Held || rec.Deploy.ID != f.firstWait() || len(rec.Deploy.Landings) != 2 {
			t.Fatalf("the record is %+v; want the board's wait, held, with both landings", rec.Deploy)
		}
		f.sessionEnds()
		check(t, f)
	})

	t.Run("the session ends, and the worker takes the hold up", func(t *testing.T) {
		f := late(t)
		f.sessionEnds()
		check(t, f)
		if !strings.Contains(f.log.String(), "it follows what landed since too") {
			t.Fatalf("the worker did not say it widened the wait:\n%s", f.log.String())
		}
	})
}

// Finding 2: a complete passed on to the board — nothing to follow — and a landing from a second
// client of the same session. The landing waits for the board's answer, and then lands only if the
// complete did not finish the duty. The last three cases are on a board from before fences; with
// fences, see TestACompleteFromBeforeALandingIsFencedOff.
func TestALandingWaitsForACompletePassedOn(t *testing.T) {
	passing := func(t *testing.T) *waitFixture {
		f := lateHoldFixture(t)
		// What landed was followed already: a clean tree integrated again lands nothing new.
		f.run.followed = map[string]string{"": landedSHA}
		return f
	}
	type answer struct {
		text    string
		isError bool
	}

	t.Run("the complete finishes the duty: the landing waiting for it lands nothing", func(t *testing.T) {
		f := passing(t)
		gate, arrived := make(chan struct{}), make(chan struct{}, 1)
		f.net.add("/mcp", fault{gate: gate, arrived: arrived})
		completed := make(chan answer, 1)
		go func() {
			text, isError := f.tryComplete("Nothing new to land")
			completed <- answer{text, isError}
		}()
		<-arrived
		integrated := make(chan answer, 1)
		go func() {
			text, isError := f.integrate()
			integrated <- answer{text, isError}
		}()
		select {
		case got := <-integrated:
			t.Fatalf("duty_integrate answered %q while the complete was on its way", got.text)
		case <-time.After(150 * time.Millisecond):
		}
		close(gate)
		if got := <-completed; got.isError || got.text != "completed by the board" {
			t.Fatalf("the complete answered %q", got.text)
		}
		if got := <-integrated; !got.isError || !strings.HasPrefix(got.text, "nothing was landed: this duty is complete") {
			t.Fatalf("duty_integrate answered %q (error %t) after the duty was finished", got.text, got.isError)
		}
		if seen := f.board.seen(); seen.status != "done" || seen.holdAsks != 0 || seen.gets != 0 {
			t.Fatalf("the duty is %s, %d holds asked, %d reads", seen.status, seen.holdAsks, seen.gets)
		}
	})

	t.Run("the complete's answer is lost: nothing lands until a later complete is answered", func(t *testing.T) {
		f := passing(t)
		f.board.noFence = true // a function from before fences: what was done then
		f.net.add("/mcp", fault{lose: true})
		if _, isError := f.tryComplete("Nothing new to land"); !isError {
			t.Fatal("a complete whose answer was lost answered as taken")
		}
		if text, isError := f.integrate(); !isError || !strings.Contains(text, "could not learn whether the board took this duty's duty_complete") {
			t.Fatalf("duty_integrate answered %q (error %t)", text, isError)
		}
		// The board did finish it: the next complete is refused, and a read says it is done.
		if text, isError := f.tryComplete("Nothing new to land"); !isError || !strings.Contains(text, "already done") {
			t.Fatalf("the next complete answered %q (error %t)", text, isError)
		}
		if text, isError := f.integrate(); !isError || !strings.HasPrefix(text, "nothing was landed: this duty is complete") {
			t.Fatalf("duty_integrate answered %q (error %t) on a finished duty", text, isError)
		}
	})

	t.Run("the complete never arrived: the next is taken, and nothing lands after it", func(t *testing.T) {
		f := passing(t)
		f.board.noFence = true // a function from before fences: what was done then
		f.net.add("/mcp", fault{never: true})
		f.tryComplete("Nothing new to land")
		if text, isError := f.integrate(); !isError || !strings.Contains(text, "call duty_complete again") {
			t.Fatalf("duty_integrate answered %q (error %t)", text, isError)
		}
		if text, isError := f.tryComplete("Nothing new to land"); isError || text != "completed by the board" {
			t.Fatalf("the next complete answered %q", text)
		}
		if text, isError := f.integrate(); !isError || !strings.HasPrefix(text, "nothing was landed: this duty is complete") {
			t.Fatalf("duty_integrate answered %q (error %t) on a finished duty", text, isError)
		}
	})

	t.Run("a later complete is refused, and the duty is not done: the landing goes ahead", func(t *testing.T) {
		f := passing(t)
		f.board.noFence = true // a function from before fences: what was done then
		f.net.add("/mcp", fault{never: true})
		f.tryComplete("Nothing new to land")
		// Meanwhile the duty waits for a deploy, so the board refuses an agent's complete.
		f.board.set(func(b *waitBoard) {
			b.status, b.wait = "blocked", &board.DeployWait{ID: "0123456789abcdef0123456789abcdef", MachineID: "machine_other"}
		})
		if text, isError := f.tryComplete("Nothing new to land"); !isError || !strings.Contains(text, "waiting_for_deploy") {
			t.Fatalf("the next complete answered %q (error %t)", text, isError)
		}
		if f.run.finish != finishNone {
			t.Fatalf("a refused complete on a duty that is not done left the run %d", f.run.finish)
		}
		// The fixture's worktree is no repository: integrating fails there, which is past the question.
		if text, _ := f.integrate(); strings.Contains(text, "nothing was landed") {
			t.Fatalf("duty_integrate answered %q after the board refused the complete", text)
		}
	})
}

// tryComplete is complete, with no answer from the board read as the session reads it: an error.
func (f *waitFixture) tryComplete(summary string) (string, bool) {
	f.t.Helper()
	params, _ := json.Marshal(map[string]any{"name": "duty_complete", "arguments": map[string]any{"duty_id": f.run.DutyID, "outcome_summary": summary}})
	raw, _ := json.Marshal(map[string]any{"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": json.RawMessage(params)})
	reply, err := f.d.MCP(f.ctx, f.run.Token, "", raw)
	if err != nil {
		return err.Error(), true
	}
	var out struct {
		Result struct {
			IsError bool `json:"isError"`
			Content []struct{ Text string }
		}
	}
	if err := json.Unmarshal(reply, &out); err != nil || len(out.Result.Content) == 0 {
		f.t.Fatalf("duty_complete reply = %s (%v)", reply, err)
	}
	return out.Result.Content[0].Text, out.Result.IsError
}
