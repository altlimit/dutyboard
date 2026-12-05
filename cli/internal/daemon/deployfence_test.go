package daemon

import (
	"strings"
	"testing"
	"time"

	"github.com/altlimit/dutyboard/cli/internal/board"
)

// waitOther is a wait another machine asked for.
var waitOther = board.DeployWait{ID: "0123456789abcdef0123456789abcdef", MachineID: "machine_other"}

// The landing fence (docs/design/post-deploy-wait.md): a complete sent before the machine landed more
// can never finish or hold the duty, however late it reaches the board. Before anything lands after a
// complete was sent, the duty's fence is raised past it; the board refuses whatever comes in under a
// lower one.

const toolsHeldText = "Not done yet: this board checks each deploy before a duty is done. The runner is following tools.yml for abcdef012345 in `tools` and will wake this conversation with its outcome. Stop now."

const bothHeldText = "Not done yet: this board checks each deploy before a duty is done. The runner is following deploy-site.yml for 0123456789ab; tools.yml for abcdef012345 in `tools` and will wake this conversation with its outcome. Stop now."

// The residual risk the fence closes: a complete passed on reaches the board late, after a later
// complete was refused — so the landing went ahead — and would have finished the duty with the tools
// landing unchecked.
func TestACompleteFromBeforeALandingIsFencedOff(t *testing.T) {
	lateComplete := func(t *testing.T) *waitFixture {
		f := lateHoldFixture(t)
		// What landed in main was followed already: the complete is passed on, nothing to hold.
		f.run.followed = map[string]string{"": landedSHA}
		f.net.add("/mcp", fault{late: 300 * time.Millisecond})
		if _, isError := f.tryComplete("Nothing new to land"); !isError {
			t.Fatal("a complete whose answer was lost answered as taken")
		}
		// Asked again, the board refuses it: a person wrote a note meanwhile.
		f.board.set(func(b *waitBoard) { b.unread = true })
		if text, isError := f.tryComplete("Nothing new to land"); !isError || !strings.Contains(text, "a person wrote a note") {
			t.Fatalf("the second complete answered %q (error %t)", text, isError)
		}
		return f
	}
	check := func(t *testing.T, f *waitFixture) {
		t.Helper()
		f.until("the late complete to arrive", func() bool { return f.board.seen().refused == 1 })
		if seen := f.board.seen(); seen.status != "active" || seen.finishes != 0 || len(seen.completes) != 0 || seen.fence != 1 {
			t.Fatalf("the late complete left the duty %s after %d finishes (%v), fence %d; want it refused", seen.status, seen.finishes, seen.completes, seen.fence)
		}
		// The session completes again, under the fence: the board holds the duty for tools.
		if text, isError := f.complete("Landed tools"); isError || text != toolsHeldText {
			t.Fatalf("duty_complete answered %q (error %t); want the hold for tools", text, isError)
		}
		f.sessionEnds()
		f.settle()
		seen := f.board.seen()
		rec, _ := f.record()
		// Something deployed: the session is woken to check it, and the duty is not done by the report.
		if seen.status != "queued" || seen.finishes != 0 || len(seen.reports) != 1 || seen.reports[0]["complete"] != false ||
			!strings.Contains(reportOf(seen), "Deployed: tools.yml passed for abcdef012345 in `tools`") || rec.Followed["tools"] != toolsSHA {
			t.Fatalf("the duty is %s after %d finishes, told %q, followed %v; want it woken with the tools deploy", seen.status, seen.finishes, reportOf(seen), rec.Followed)
		}
	}

	t.Run("the fence is raised before the landing, and the late complete is refused", func(t *testing.T) {
		f := lateComplete(t)
		// The fixture's worktree is no repository: integrating fails there, which is past the question.
		if text, _ := f.integrate(); strings.Contains(text, "nothing was landed") {
			t.Fatalf("duty_integrate answered %q with the duty not done", text)
		}
		if seen := f.board.seen(); seen.fence != 1 || len(seen.fences) != 1 {
			t.Fatalf("the fence is %d after %v asked; want raised to 1 before anything landed", seen.fence, seen.fences)
		}
		f.landTools()
		check(t, f)
	})

	t.Run("the daemon restarts with the complete on its way: the new run raises the fence first", func(t *testing.T) {
		f := lateComplete(t)
		f.restart()
		f.session()
		f.run.followed = map[string]string{"": landedSHA}
		if text, _ := f.integrate(); strings.Contains(text, "nothing was landed") {
			t.Fatalf("duty_integrate answered %q with the duty not done", text)
		}
		if seen := f.board.seen(); seen.fence != 1 {
			t.Fatalf("the fence is %d after the restart; want it raised before anything landed", seen.fence)
		}
		f.landTools()
		check(t, f)
	})

	t.Run("a complete taken before the fence: the fence is refused, and nothing lands", func(t *testing.T) {
		f := lateHoldFixture(t)
		f.run.followed = map[string]string{"": landedSHA}
		f.net.add("/mcp", fault{lose: true})
		f.tryComplete("Nothing new to land")
		if text, isError := f.integrate(); !isError || text != finishedWords {
			t.Fatalf("duty_integrate answered %q (error %t) on a duty its complete finished", text, isError)
		}
		if seen := f.board.seen(); seen.status != "done" || seen.fence != 0 || seen.gets != 0 {
			t.Fatalf("the duty is %s, fence %d, %d reads", seen.status, seen.fence, seen.gets)
		}
	})
}

// Finding 1 on a board with fences: a hold that reaches the board after the landing it did not name is
// refused, so the duty is held only by a later complete that names everything landed.
func TestALateHoldIsFencedOff(t *testing.T) {
	f := lateHoldFixture(t)
	f.net.add("/duty/deploy-wait", fault{late: 300 * time.Millisecond})
	if text, isError := f.complete("Landed main"); !isError || !strings.Contains(text, "call duty_complete again") {
		t.Fatalf("the late hold answered %q", text)
	}
	if text, _ := f.integrate(); strings.Contains(text, "nothing was landed") {
		t.Fatalf("duty_integrate answered %q with the hold fenced off", text)
	}
	f.landTools()
	f.until("the late hold to arrive", func() bool { return f.board.seen().holdAsks == 1 })
	if seen := f.board.seen(); seen.status != "active" || len(seen.holds) != 0 || seen.fence != 1 {
		t.Fatalf("the late hold left the duty %s with %d holds, fence %d; want it refused", seen.status, len(seen.holds), seen.fence)
	}
	if text, isError := f.complete("Landed both"); isError || text != bothHeldText {
		t.Fatalf("duty_complete answered %q (error %t); want the hold of both", text, isError)
	}
	if seen, rec := f.board.seen(), f.firstWait(); len(seen.holds) != 1 || seen.wait.ID == rec {
		t.Fatalf("the board holds %+v; want one hold, naming both landings", seen.wait)
	}
	f.sessionEnds()
	f.settle()
	seen := f.board.seen()
	if seen.status != "queued" || seen.finishes != 0 || len(seen.reports) != 1 || !strings.Contains(reportOf(seen), "tools.yml passed for abcdef012345 in `tools`") {
		t.Fatalf("the duty is %s after %d finishes, told %q; want it woken with the tools deploy", seen.status, seen.finishes, reportOf(seen))
	}
}

// What the board answers a fence decides whether anything lands.
func TestWhatTheFenceAnswerDecides(t *testing.T) {
	sent := func(t *testing.T) *waitFixture {
		f := lateHoldFixture(t)
		f.run.followed = map[string]string{"": landedSHA}
		f.board.set(func(b *waitBoard) { b.unread = true })
		if _, isError := f.tryComplete("Nothing new to land"); !isError {
			t.Fatal("the complete was not refused")
		}
		return f
	}
	lands := func(t *testing.T, f *waitFixture) {
		t.Helper()
		if text, _ := f.integrate(); strings.Contains(text, "nothing was landed") {
			t.Fatalf("duty_integrate answered %q", text)
		}
	}

	t.Run("nothing sent since the fence was raised: no fence is asked", func(t *testing.T) {
		f := sent(t)
		lands(t, f)
		lands(t, f)
		if seen := f.board.seen(); len(seen.fences) != 1 {
			t.Fatalf("fences asked: %v", seen.fences)
		}
	})

	t.Run("nothing sent at all: no fence is asked", func(t *testing.T) {
		f := lateHoldFixture(t)
		f.run.fenceDue = false
		lands(t, f)
		if seen := f.board.seen(); len(seen.fences) != 0 {
			t.Fatalf("fences asked: %v", seen.fences)
		}
	})

	t.Run("the answer is lost: nothing lands, and the next asks one higher", func(t *testing.T) {
		f := sent(t)
		f.net.add("/duty/fence", fault{lose: true})
		if text, isError := f.integrate(); !isError || !strings.Contains(text, "could not learn whether the board took its fence") {
			t.Fatalf("duty_integrate answered %q (error %t)", text, isError)
		}
		// A complete sent meanwhile carries the fence asked for: whatever the board did, it is not below.
		f.board.set(func(b *waitBoard) { b.unread = true })
		f.tryComplete("Nothing new to land")
		lands(t, f)
		if seen := f.board.seen(); seen.fence != 2 || len(seen.fences) != 2 || seen.fences[1] != 2 || seen.refused != 0 {
			t.Fatalf("fence %d after %v asked, %d fenced off", seen.fence, seen.fences, seen.refused)
		}
	})

	t.Run("it never arrived: nothing lands, and the next is taken", func(t *testing.T) {
		f := sent(t)
		f.net.add("/duty/fence", fault{never: true}, fault{status: 503})
		for range 2 {
			if text, isError := f.integrate(); !isError || !strings.Contains(text, "call duty_integrate again") {
				t.Fatalf("duty_integrate answered %q (error %t)", text, isError)
			}
		}
		lands(t, f)
		if seen := f.board.seen(); seen.fence != 3 {
			t.Fatalf("fence %d after %v asked", seen.fence, seen.fences)
		}
	})

	t.Run("a board from before fences: said once, and decided as before them", func(t *testing.T) {
		f := sent(t)
		f.board.noFence = true
		lands(t, f)
		f.board.set(func(b *waitBoard) { b.unread = true })
		f.tryComplete("Nothing new to land")
		lands(t, f)
		if seen := f.board.seen(); len(seen.fences) != 1 || strings.Count(f.log.String(), "has no landing fence") != 1 {
			t.Fatalf("fences asked: %v; log:\n%s", seen.fences, f.log.String())
		}
	})

	t.Run("the board's fence is already past the one asked: it lands, and the run carries the board's", func(t *testing.T) {
		f := sent(t)
		// Raised by an earlier run since this one learned it.
		f.board.set(func(b *waitBoard) { b.fence = 5 })
		lands(t, f)
		if seen := f.board.seen(); seen.fence != 5 || len(seen.fences) != 1 || seen.fences[0] != 1 || f.run.fence != 5 {
			t.Fatalf("fence %d after %v asked; the run has %d", seen.fence, seen.fences, f.run.fence)
		}
		// Whatever this run sent before (under 0) is below it; what it sends now carries it.
		if text, isError := f.tryComplete("Nothing new to land"); isError || text != "completed by the board" {
			t.Fatalf("the next complete answered %q (error %t)", text, isError)
		}
	})

	t.Run("an answer below the fence asked is not the board's: nothing lands", func(t *testing.T) {
		f := sent(t)
		f.board.set(func(b *waitBoard) { b.fenceAnswer = -1 })
		if text, isError := f.integrate(); !isError || !strings.Contains(text, "below the one asked for") {
			t.Fatalf("duty_integrate answered %q (error %t)", text, isError)
		}
		if !f.run.fenceDue {
			t.Fatal("the fence is no longer due after an answer that was not the board's")
		}
		f.board.set(func(b *waitBoard) { b.fenceAnswer = 0 })
		lands(t, f)
	})

	t.Run("the duty is gone: nothing lands", func(t *testing.T) {
		f := sent(t)
		f.board.set(func(b *waitBoard) { b.gone = true })
		if text, isError := f.integrate(); !isError || text != "nothing was landed: duty not found" {
			t.Fatalf("duty_integrate answered %q (error %t)", text, isError)
		}
	})

	t.Run("a person moved the duty: nothing lands", func(t *testing.T) {
		f := sent(t)
		f.board.move("needs_decision")
		if text, isError := f.integrate(); !isError || !strings.Contains(text, "not an active work duty") {
			t.Fatalf("duty_integrate answered %q (error %t)", text, isError)
		}
	})

	t.Run("the duty waits for another machine's deploy: nothing lands", func(t *testing.T) {
		f := sent(t)
		f.board.set(func(b *waitBoard) {
			b.status, b.wait = "blocked", &waitOther
		})
		if text, isError := f.integrate(); !isError || !strings.Contains(text, "waits for its deploy") || strings.Contains(text, "The runner is following") {
			t.Fatalf("duty_integrate answered %q (error %t)", text, isError)
		}
	})

	t.Run("a later run fenced off by an earlier one's fence: its complete is refused, then carries it", func(t *testing.T) {
		f := lateHoldFixture(t)
		f.run.followed = map[string]string{"": landedSHA}
		f.board.set(func(b *waitBoard) { b.fence = 4 })
		if text, isError := f.tryComplete("Nothing new to land"); !isError || !strings.Contains(text, "landed more") {
			t.Fatalf("the complete answered %q (error %t)", text, isError)
		}
		if f.run.fence != 4 {
			t.Fatalf("the run's fence is %d after the board said 4", f.run.fence)
		}
		if text, isError := f.tryComplete("Nothing new to land"); isError || text != "completed by the board" {
			t.Fatalf("the next complete answered %q (error %t)", text, isError)
		}
	})
}
