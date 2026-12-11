package daemon

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/altlimit/dutyboard/cli/internal/deploy"
)

// A failed deploy a wait gathered and nobody was told of is filed when the wait ends (closeWait). By
// then the hold has freed the lane, which may hold another duty — or this one, claimed again. The fix
// is filed in the failing duty's lineage and interrupts neither (the acceptance's F1).

// gatheredFailure is a held duty whose deploy failed, and whose report to the board is kept from
// arriving: the failure is gathered, and nobody has been told of it.
func gatheredFailure(t *testing.T, f *waitFixture) (release func()) {
	t.Helper()
	bin := t.TempDir()
	if err := os.WriteFile(filepath.Join(bin, "gh"), []byte("#!/bin/sh\nexit 1\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	// Windows runs no shell script, and would find the real gh after it: a GitHub runner has one.
	if err := os.WriteFile(filepath.Join(bin, "gh.cmd"), []byte("@exit /b 1\r\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", bin+string(os.PathListSeparator)+os.Getenv("PATH"))
	follow := deploy.Options{Poll: 3 * time.Millisecond, Grace: 30 * time.Millisecond, Late: 20 * time.Second, Within: 30 * time.Second}
	f.d.follow = &follow
	f.github(shipRun("deploy-site.yml", 43, "completed", "failure"))
	gate, arrived := make(chan struct{}), make(chan struct{}, 1)
	f.net.add("/duty/deploy-report", fault{gate: gate, arrived: arrived, never: true})
	if text, _ := f.complete("Shipped it"); text != heldText {
		t.Fatalf("duty_complete answered %q; want it held", text)
	}
	f.sessionEnds()
	f.until("the failure's note", func() bool { return len(f.board.seen().notes) == 1 })
	<-arrived
	return func() { close(gate) }
}

func TestAFailureFiledWhenAWaitEndsInterruptsNobody(t *testing.T) {
	for _, old := range []bool{false, true} {
		t.Run(map[bool]string{false: "on this board", true: "on a board from before the spawned_by rule"}[old], func(t *testing.T) {
			f := newWaitFixture(t)
			release := gatheredFailure(t, f)
			// The hold freed the lane, and it has claimed another duty; then a person moves the held one.
			f.board.set(func(b *waitBoard) { b.lane, b.oldBlocker = "duty_other", old })
			f.board.move("queued")
			release()
			f.until("the fix to be filed", func() bool { return len(f.board.seen().fixes) == 1 })
			f.settle()
			seen := f.board.seen()
			if fix := seen.fixes[0]; fix["agent_id"] != nil || fix["spawned_by"] != f.run.DutyID || fix["priority"] != "immediate_blocker" || fix["external_ref"] != "deploy-failed:43" {
				t.Fatalf("the fix was filed as %v; want it from the machine, in the failing duty's lineage", fix)
			}
			if seen.lane != "duty_other" || len(seen.parked) != 0 || seen.status != "queued" {
				t.Fatalf("the lane holds %q, parked %v, the duty is %s; want the other duty left alone", seen.lane, seen.parked, seen.status)
			}
		})
	}
}

// The same failure filed as the duty is claimed again (endWait at the start of execute): the duty just
// claimed is not parked behind it; and if the board has it otherwise by then, no session is started.
func TestExecuteReadsTheDutyAgainAfterEndingItsWait(t *testing.T) {
	for _, tc := range []struct {
		name         string
		parks, takes bool
	}{
		{name: "the filing parks nothing: the session starts"},
		{name: "the board parked it meanwhile: no session", parks: true},
		{name: "another lane took it meanwhile: no session", takes: true},
	} {
		parks := tc.parks || tc.takes
		t.Run(tc.name, func(t *testing.T) {
			f := newExecuteFixture(t)
			release := gatheredFailure(t, f.waitFixture)
			// The board's clock wakes the duty, and this machine claims it again: its lane holds it.
			f.board.clock()
			f.board.set(func(b *waitBoard) {
				b.status, b.lane, b.oldBlocker, b.parkOnFix, b.takeOnFix = "active", "duty_1", true, tc.parks, tc.takes
			})
			f.d.mu.Lock()
			f.d.runs[f.run.DutyID], f.d.tokens[f.run.Token] = f.run, f.run
			f.d.mu.Unlock()
			if !parks {
				f.execute()
				if seen := f.board.seen(); seen.status != "active" || len(seen.parked) != 0 || len(seen.fixes) != 1 {
					t.Fatalf("the duty is %s, parked %v, fixes %d; want it worked, the fix filed beside it", seen.status, seen.parked, len(seen.fixes))
				}
				release()
				f.board.move("needs_decision")
				f.end()
				return
			}
			done := make(chan struct{})
			go func() {
				defer close(done)
				f.d.execute(f.ctx, f.ctx, f.run, f.claimed(), true)
			}()
			select {
			case <-done:
			case <-time.After(20 * time.Second):
				t.Fatalf("execute started a session on a duty the board had parked:\n%s", f.log.String())
			}
			release()
			if _, err := os.Stat(filepath.Join(f.dir, "started")); err == nil {
				t.Fatal("a session was started on a parked duty")
			}
			if !strings.Contains(f.log.String(), "not starting it") || len(f.board.seen().fixes) != 1 {
				t.Fatalf("fixes %d; log:\n%s", len(f.board.seen().fixes), f.log.String())
			}
			f.settle()
		})
	}
}

// A duty parked mid-session (by a person, say) whose landing went ahead: its hold is refused, so no
// wait follows that deploy now — the landing stays on record unfollowed, and the duty's next session
// is held following it when it completes.
func TestALandingOfADutyParkedMidSessionIsFollowedAtItsNextComplete(t *testing.T) {
	f := newWaitFixture(t)
	f.board.move("blocked")
	if text, isError := f.complete("Shipped it"); !isError || !strings.Contains(text, "did not take this duty to wait for its deploy") {
		t.Fatalf("duty_complete answered %q (error %t) on a parked duty", text, isError)
	}
	if rec, _ := f.record(); rec.Landed[""] != landedSHA || rec.Followed[""] == landedSHA || (rec.Deploy != nil && rec.Deploy.Held) {
		t.Fatalf("the record is %+v; want the landing kept, unfollowed, and nothing held", rec)
	}
	f.session()
	if text, _ := f.complete("Shipped it"); text != heldText {
		t.Fatalf("the next session's duty_complete answered %q; want it held for the earlier landing", text)
	}
}

// The same between two sessions of one run: the session's complete was held, and a person moved the
// duty back to it before the session ended. That wait is ended before the next session — which may
// file what it gathered — and the duty is read again first: one the board has parked meanwhile gets
// no session.
func TestExecuteReadsTheDutyAgainBeforeItsNextSession(t *testing.T) {
	f := newExecuteFixture(t)
	t.Setenv("DUTYBOARD_RETRY_SECONDS", "0")
	f.execute()
	if text, _ := f.complete("Shipped it"); text != heldText {
		t.Fatalf("duty_complete answered %q; want it held", text)
	}
	f.board.set(func(b *waitBoard) { b.status, b.parkAfterRead = "active", true })
	if err := os.WriteFile(filepath.Join(f.dir, "end"), nil, 0o600); err != nil {
		t.Fatal(err)
	}
	select {
	case <-f.done:
	case <-time.After(20 * time.Second):
		t.Fatalf("execute started another session on a duty the board had parked:\n%s", f.log.String())
	}
	if seen := f.board.seen(); seen.status != "blocked" || !strings.Contains(f.log.String(), "not starting it") {
		t.Fatalf("the duty is %s; log:\n%s", seen.status, f.log.String())
	}
	f.settle()
}
