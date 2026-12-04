package daemon

import (
	"slices"
	"strings"
	"testing"
)

// parentFields is what a read of a delivery parent says of its group.
func parentFields(phase string) map[string]any {
	return map[string]any{"delivery_group": map[string]any{"protocol": 1, "phase": phase, "machine_id": waitMachine, "generation": 2,
		"counts": map[string]any{"total": 2, "terminal": 2, "integrated": 2}}}
}

// after is the requests the board took after the first one to path, or nil when none went to it.
// The notes the bridge reads after every tool call are left out: they change nothing.
func after(log []string, path string) []string {
	i := slices.Index(log, path)
	if i < 0 {
		return nil
	}
	return slices.DeleteFunc(slices.Clone(log[i+1:]), func(p string) bool { return p == "/duty/notes" })
}

// A grouped parent's complete and hold are sent under its landing fence, as any duty's are
// (docs/design/parent-child-delivery.md, "Landing fence").
func TestAGroupedParentsCompletesAndHoldsCarryTheFence(t *testing.T) {
	t.Run("a hold", func(t *testing.T) {
		f := newWaitFixture(t)
		f.board.set(func(b *waitBoard) { b.extra = parentFields("delivered"); b.fence = 4 })
		f.run.grouped.Store(true)
		f.run.fence = 4
		if text, _ := f.complete("Delivered the pieces"); !strings.HasPrefix(text, "Not done yet") {
			t.Fatalf("the parent's complete answered %q; want it held for the combined deploy", text)
		}
		if seen := f.board.seen(); len(seen.holds) != 1 || seen.holds[0]["landing_fence"] != float64(4) {
			t.Fatalf("holds %v; want one, under the fence 4", seen.holds)
		}
	})
	t.Run("a complete passed on", func(t *testing.T) {
		f := newWaitFixture(t)
		f.board.set(func(b *waitBoard) { b.extra = parentFields("delivered"); b.fence = 4 })
		f.run.grouped.Store(true)
		f.run.followed = map[string]string{"": landedSHA}
		f.run.fence = 3 // behind the board's: a complete that carries it is refused
		if text, isError := f.complete("Delivered the pieces"); !isError || f.board.seen().refused != 1 {
			t.Fatalf("a parent's complete under a stale fence answered %q (error %t); want it refused as fenced, which only a fence it carried can be", text, isError)
		}
		if text, isError := f.complete("Delivered the pieces"); isError || f.board.seen().finishes != 1 {
			t.Fatalf("the next complete answered %q (error %t); want it under the board's fence, and taken", text, isError)
		}
	})
}

// A grouped parent's publication is a landing: the fence is raised past every complete it sent before
// anything is sealed or published, and nothing is when the fence is refused. A delivery child's
// contribution lands nothing anyone deploys, and raises no fence.
func TestTheFenceGuardsAParentsPublicationAndNotAChildsContribution(t *testing.T) {
	t.Run("the parent raises the fence first", func(t *testing.T) {
		f := newWaitFixture(t)
		f.board.set(func(b *waitBoard) { b.extra = parentFields("open") })
		f.run.grouped.Store(true)
		f.run.fenceDue = true // a complete went before, as after a restart or a resume
		f.integrate()
		seen := f.board.seen()
		if len(seen.fences) != 1 || !slices.Contains(after(seen.log, "/duty/fence"), "/duty/get") || slices.Contains(seen.log[:slices.Index(seen.log, "/duty/fence")], "/duty/get") {
			t.Fatalf("fences %v, requests %v; want the fence raised, and only then the group read", seen.fences, seen.log)
		}
	})
	t.Run("a refused fence publishes nothing", func(t *testing.T) {
		f := newWaitFixture(t)
		f.board.set(func(b *waitBoard) { b.extra = parentFields("sealed"); b.status = "done" })
		f.run.grouped.Store(true)
		f.run.fenceDue = true
		text, isError := f.integrate()
		seen := f.board.seen()
		if !isError || text != finishedWords || len(seen.fences) != 1 || len(after(seen.log, "/duty/fence 409")) != 0 {
			t.Fatalf("integrate answered %q (error %t) after %v; want the finished duty told so, and nothing asked after the fence", text, isError, seen.log)
		}
	})
	t.Run("a child raises none", func(t *testing.T) {
		f := newWaitFixture(t)
		f.board.set(func(b *waitBoard) { b.extra = childFields() })
		f.run.Child, f.run.Parent = true, testRoot
		f.run.fenceDue = true
		f.integrate()
		seen := f.board.seen()
		if len(seen.fences) != 0 || slices.Contains(seen.log, "/duty/fence") || !slices.Contains(seen.log, "/duty/get") {
			t.Fatalf("fences %v, requests %v; want the child's contribution tried with no fence raised", seen.fences, seen.log)
		}
	})
	t.Run("a finished child contributes nothing", func(t *testing.T) {
		f := newWaitFixture(t)
		f.board.set(func(b *waitBoard) { b.extra = childFields() })
		f.run.Child, f.run.Parent = true, testRoot
		f.run.finish = finishDone
		before := len(f.board.seen().log)
		text, isError := f.integrate()
		asked := slices.DeleteFunc(f.board.seen().log[before:], func(p string) bool { return p == "/duty/notes" })
		if !isError || text != finishedWords || len(asked) != 0 {
			t.Fatalf("integrate answered %q (error %t) and asked %v; want the finished duty told so, and nothing asked", text, isError, asked)
		}
	})
}
