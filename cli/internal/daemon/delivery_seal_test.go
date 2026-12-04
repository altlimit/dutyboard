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
	"slices"
	"strings"
	"sync"
	"testing"

	"github.com/altlimit/dutyboard/cli/internal/board"
	"github.com/altlimit/dutyboard/cli/internal/state"
	"github.com/altlimit/dutyboard/cli/internal/worktree"
)

// sealBoard is the board a delivery parent seals, publishes and records against. Seal IDs it took
// are remembered with what became of them; the phase is written where the remote's pre-receive hook
// reads it, so every push says what the board's group was when it arrived.
type sealBoard struct {
	mu        sync.Mutex
	phase     string
	gen       int64
	total     int
	heads     []any
	seal      map[string]any
	result    map[string]any
	ops       map[string]string // seal ID: sealed, unsealed or delivered
	children  []map[string]any
	phaseFile string
	// replayStale answers a seal asked again after its unseal as sealed, as the board did before it
	// refused that replay: only the machine's own guards stand between it and a publication.
	replayStale bool
	// dropUnseal applies an unseal and loses its answer.
	dropUnseal bool
	// joined is a child that joins the group as it is abandoned.
	joined bool
	log    []string
}

func (b *sealBoard) setPhase(t *testing.T, phase string) {
	b.phase = phase
	if err := os.WriteFile(b.phaseFile, []byte(phase+"\n"), 0o644); err != nil {
		t.Error(err)
	}
}

func (b *sealBoard) duty() map[string]any {
	group := map[string]any{"protocol": 1, "phase": b.phase, "machine_id": waitMachine, "generation": b.gen,
		"counts": map[string]any{"total": b.total, "terminal": b.total, "integrated": b.total}}
	d := map[string]any{"duty_id": testRoot, "status": "active", "kind": "work", "delivery_group": group, "delivery_heads": b.heads}
	if b.phase == "" {
		delete(d, "delivery_group")
	}
	if b.seal != nil {
		d["delivery_seal"] = b.seal
	}
	if b.result != nil {
		d["delivery_result"] = b.result
	}
	return d
}

func (b *sealBoard) handler(t *testing.T) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body map[string]any
		_ = json.NewDecoder(r.Body).Decode(&body)
		op, _ := body["operation_id"].(string)
		b.mu.Lock()
		defer b.mu.Unlock()
		b.log = append(b.log, strings.TrimSpace(r.URL.Path+" "+op))
		reply := func(phase string) {
			_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "duty_id": testRoot, "parent_id": testRoot, "delivery_protocol": 1,
				"generation": b.gen, "operation_id": op, "phase": phase})
		}
		refuse := func(msg string) {
			w.WriteHeader(http.StatusConflict)
			_ = json.NewEncoder(w).Encode(map[string]any{"error": map[string]any{"code": "CONFLICT", "message": msg}})
		}
		switch r.URL.Path {
		case "/duty/get":
			_ = json.NewEncoder(w).Encode(map[string]any{"duty": b.duty()})
		case "/duty/children":
			_ = json.NewEncoder(w).Encode(map[string]any{"children": b.children})
		case "/duty/delivery/seal":
			if was, ok := b.ops[op]; ok {
				if was == "unsealed" && !b.replayStale {
					refuse("this delivery seal was rolled back by unseal; start a new operation")
					return
				}
				reply("sealed")
				return
			}
			if b.phase != "open" {
				refuse("delivery can only seal an open group")
				return
			}
			b.ops[op] = "sealed"
			b.seal = map[string]any{"operation_id": op, "generation": b.gen, "repos": body["repos"]}
			b.setPhase(t, "sealed")
			reply("sealed")
		case "/duty/delivery/unseal":
			if b.phase == "sealed" && b.seal["operation_id"] == op {
				b.ops[op], b.seal = "unsealed", nil
				b.setPhase(t, "open")
			} else if b.ops[op] != "unsealed" {
				refuse("this delivery seal is no longer pending")
				return
			}
			if b.dropUnseal {
				conn, _, err := w.(http.Hijacker).Hijack()
				if err == nil {
					_ = conn.Close()
				}
				return
			}
			reply("open")
		case "/duty/delivery/result":
			if b.phase != "sealed" || b.seal["operation_id"] != op {
				refuse("this delivery seal is no longer pending")
				return
			}
			b.ops[op] = "delivered"
			b.result = map[string]any{"operation_id": op, "generation": b.gen, "repos": body["repos"]}
			b.setPhase(t, "delivered")
			reply("delivered")
		case "/duty/delivery/abandon":
			if b.phase != "open" || b.total != 0 || b.joined {
				refuse("only an open delivery group no child has joined can be abandoned")
				return
			}
			b.setPhase(t, "")
			reply("abandoned")
		default:
			_, _ = io.WriteString(w, "{}")
		}
	})
}

func (b *sealBoard) asked() []string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return slices.Clone(b.log)
}

// sealFixture is a delivery parent on this machine whose two children contributed, ready to seal,
// with a remote that records the board's phase at every push it takes.
type sealFixture struct {
	t      *testing.T
	ctx    context.Context
	d      *Daemon
	run    *Run
	v      board.BoardView
	group  worktree.DeliveryGroup
	board  *sealBoard
	remote string
	pushes string
	pass   string
}

func newSealFixture(t *testing.T, children int) *sealFixture {
	t.Helper()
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

	f := &sealFixture{t: t, ctx: ctx, remote: remote, pushes: filepath.Join(root, "pushes"), pass: filepath.Join(root, "pass")}
	f.board = &sealBoard{gen: int64(children), total: children, ops: map[string]string{}, phaseFile: filepath.Join(root, "phase")}
	f.board.setPhase(t, "open")
	hook := "#!/bin/sh\ncat '" + f.board.phaseFile + "' >> '" + f.pushes + "'\n"
	if err := os.WriteFile(filepath.Join(remote, "hooks", "pre-receive"), []byte(hook), 0o755); err != nil {
		t.Fatal(err)
	}
	srv := httptest.NewServer(f.board.handler(t))
	t.Cleanup(srv.Close)
	t.Setenv("DUTYBOARD_BRIDGE", "")
	t.Setenv("DUTYBOARD_RUN_TOKEN", "")
	d, run := redactionDaemon(t, srv.URL, io.Discard)
	d.opt.Config.MachineID = waitMachine
	d.me = &board.Me{Machine: board.Machine{MachineID: waitMachine}}
	d.workspaces[run.Board] = clone
	// The combined tests pass once the pass file exists.
	d.views[run.Board] = board.BoardView{ProjectID: run.Board, Profile: &board.Profile{RepoURL: "https://example.test/r.git", DefaultBranch: "main",
		TestCommand: "test -f '" + f.pass + "'"}}
	run.DutyID = testRoot
	if err := state.SaveRunRecord(testRoot, &state.RunRecord{Board: run.Board, Agent: run.Agent, Session: "conversation"}); err != nil {
		t.Fatal(err)
	}
	f.d, f.run, f.v = d, run, d.view(run.Board)

	group, err := d.deliveryGroup(ctx, run, run.Board, testRoot, f.v)
	if err != nil {
		t.Fatal(err)
	}
	f.group = group
	run.Spec = group.Repos[0]
	if _, _, err := d.wt.Ensure(ctx, group.Repos[0]); err != nil {
		t.Fatal(err)
	}
	if _, err := d.wt.PrepareDelivery(ctx, group); err != nil {
		t.Fatal(err)
	}
	for i := range children {
		child := "duty_01M8Y4GKVAWJF5T2WYRQF279J" + string(rune('A'+i))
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
		f.board.children = append(f.board.children, map[string]any{"id": child, "title": "Piece", "status": "done", "delivery_contribution": map[string]any{"state": "integrated"}})
	}
	heads, err := d.wt.DeliveryHeads(ctx, group)
	if err != nil || len(heads) != 1 || heads[0].Head == nil {
		t.Fatalf("accumulator heads %+v, %v", heads, err)
	}
	f.board.heads = []any{map[string]any{"name": mainRepoKey, "head": *heads[0].Head}}
	run.grouped.Store(true)
	return f
}

// integrate is the parent's duty_integrate as integrateGroup answers it.
func (f *sealFixture) integrate() (map[string]any, bool, string) {
	f.t.Helper()
	return f.d.integrateGroup(f.ctx, f.run, f.v)
}

// pushed is the board's phase at each push the remote took.
func (f *sealFixture) pushed() []string {
	raw, err := os.ReadFile(f.pushes)
	if os.IsNotExist(err) {
		return nil
	}
	if err != nil {
		f.t.Fatal(err)
	}
	return strings.Fields(string(raw))
}

func (f *sealFixture) record() *state.DeliveryPublication {
	f.t.Helper()
	records, err := state.RunRecords()
	if err != nil {
		f.t.Fatal(err)
	}
	return records[testRoot].Delivery
}

// sealsAsked are the seal IDs asked for, in order, repeats included.
func sealsAsked(log []string) []string {
	var ids []string
	for _, l := range log {
		if id, ok := strings.CutPrefix(l, "/duty/delivery/seal "); ok {
			ids = append(ids, id)
		}
	}
	return ids
}

// The combined tests fail, the group is unsealed for the fix, and the unseal's answer is lost after
// the board applied it. The next integration seals afresh under a new ID, publishes only while the
// board holds that seal, pushes once and records the push. The board here still answers a replayed
// seal as sealed, so the machine's own guards are what this proves.
func TestALostUnsealAnswerNeverPublishesAnOpenGroup(t *testing.T) {
	f := newSealFixture(t, 2)
	f.board.replayStale, f.board.dropUnseal = true, true

	answer, isErr, refusal := f.integrate()
	if refusal != "" || !isErr || answer["ok"] != false {
		t.Fatalf("the failing integration answered %v (error %t), refusal %q; want the failed tests reported", answer, isErr, refusal)
	}
	first := sealsAsked(f.board.asked())
	if rec := f.record(); len(first) != 1 || f.board.phase != "open" || rec == nil || rec.Seal != first[0] || !rec.Spent {
		t.Fatalf("seals %v, board %s, record %+v; want one seal, unsealed on the board, spent here", first, f.board.phase, rec)
	}
	if p := f.pushed(); len(p) != 0 {
		t.Fatalf("pushes %v; want none before the tests pass", p)
	}

	f.board.dropUnseal = false
	if err := os.WriteFile(f.pass, nil, 0o644); err != nil {
		t.Fatal(err)
	}
	answer, isErr, refusal = f.integrate()
	if refusal != "" || isErr || answer["ok"] != true {
		t.Fatalf("the integration after the fix answered %v (error %t), refusal %q; want it delivered", answer, isErr, refusal)
	}
	seals := sealsAsked(f.board.asked())
	if len(seals) != 2 || seals[1] == seals[0] {
		t.Fatalf("seals asked %v; want a second one under a new ID, never the unsealed one again", seals)
	}
	if p := f.pushed(); !slices.Equal(p, []string{"sealed"}) {
		t.Fatalf("pushes arrived while the board's group was %v; want exactly one, while sealed", p)
	}
	head := gitIn(t, f.remote, "rev-parse", "main")
	repos, _ := f.board.result["repos"].([]any)
	if f.board.phase != "delivered" || f.board.result["operation_id"] != seals[1] || len(repos) != 1 ||
		repos[0].(map[string]any)["mode"] != "push" || repos[0].(map[string]any)["head"] != head {
		t.Fatalf("board %s with result %v; want delivered under %s as a push of %s", f.board.phase, f.board.result, seals[1], head)
	}
}

// A seal asked again under an ID the board already unsealed — the record of a machine from before
// seals were spent — is answered as sealed by a board that replays it. Nothing is published: the
// board, read again, does not hold it. The ID is spent, and the next integration seals afresh.
func TestAReplayedSealTheBoardNoLongerHoldsPublishesNothing(t *testing.T) {
	f := newSealFixture(t, 2)
	f.board.replayStale = true
	f.board.ops["s-stale"] = "unsealed"
	if err := state.ChangeRunDelivery(testRoot, func(*state.DeliveryPublication) *state.DeliveryPublication {
		return &state.DeliveryPublication{Seal: "s-stale", Generation: f.board.gen}
	}); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(f.pass, nil, 0o644); err != nil {
		t.Fatal(err)
	}
	_, _, refusal := f.integrate()
	asked := f.board.asked()
	if !strings.Contains(refusal, "does not hold this delivery's seal (its group is open)") || len(f.pushed()) != 0 ||
		!slices.Equal(sealsAsked(asked), []string{"s-stale"}) || slices.ContainsFunc(asked, func(l string) bool {
		return strings.HasPrefix(l, "/duty/delivery/result") || strings.HasPrefix(l, "/duty/delivery/unseal")
	}) {
		t.Fatalf("integrate refused %q after %v, pushes %v; want nothing published or settled under the stale seal", refusal, asked, f.pushed())
	}
	if rec := f.record(); rec == nil || !rec.Spent {
		t.Fatalf("record %+v; want the stale seal spent", rec)
	}
	answer, isErr, refusal := f.integrate()
	seals := sealsAsked(f.board.asked())
	if refusal != "" || isErr || answer["ok"] != true || len(seals) != 2 || seals[1] == "s-stale" || !slices.Equal(f.pushed(), []string{"sealed"}) {
		t.Fatalf("the next integration answered %v (error %t), refusal %q, seals %v, pushes %v; want a fresh seal delivered once", answer, isErr, refusal, seals, f.pushed())
	}
}

// A board that refuses a replayed seal (it was unsealed) leaves the machine nothing to publish, and
// the refused ID is spent: the next integration seals afresh.
func TestARefusedSealIsNeverAskedAgain(t *testing.T) {
	f := newSealFixture(t, 2)
	f.board.ops["s-stale"] = "unsealed"
	if err := state.ChangeRunDelivery(testRoot, func(*state.DeliveryPublication) *state.DeliveryPublication {
		return &state.DeliveryPublication{Seal: "s-stale", Generation: f.board.gen}
	}); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(f.pass, nil, 0o644); err != nil {
		t.Fatal(err)
	}
	if _, _, refusal := f.integrate(); !strings.Contains(refusal, "did not seal") || len(f.pushed()) != 0 {
		t.Fatalf("integrate refused %q, pushes %v; want the board's refusal and nothing published", refusal, f.pushed())
	}
	answer, _, refusal := f.integrate()
	seals := sealsAsked(f.board.asked())
	if refusal != "" || answer["ok"] != true || len(seals) != 2 || seals[1] == "s-stale" || !slices.Equal(f.pushed(), []string{"sealed"}) {
		t.Fatalf("the next integration answered %v, refusal %q, seals %v, pushes %v; want a fresh seal delivered once", answer, refusal, seals, f.pushed())
	}
}

// What an earlier seal of this duty pushed is carried to the next: found on the remote, it is that
// push, recorded as one — never as "no changes". The next seal is this machine's (the group read
// open), or one the board holds that this machine's record does not name.
func TestAnEarlierPushIsRecordedAsAPushUnderTheNextSeal(t *testing.T) {
	for _, phase := range []string{"open", "sealed"} {
		t.Run(phase, func(t *testing.T) {
			f := newSealFixture(t, 2)
			if err := os.WriteFile(f.pass, nil, 0o644); err != nil {
				t.Fatal(err)
			}
			// An earlier seal's publication pushed the combined work, and its record says so; the board
			// went on without a result for it (a machine before these guards).
			path := f.d.wt.PathOf(f.group.Repos[0])
			if _, err := f.d.wt.ImportDelivery(f.ctx, f.group, sealable(deliveryReposOf(f.board.heads))); err != nil {
				t.Fatal(err)
			}
			gitIn(t, path, "push", "--quiet", "origin", "HEAD:main")
			pushed := gitIn(t, path, "rev-parse", "HEAD")
			if err := os.Remove(f.pushes); err != nil {
				t.Fatal(err)
			}
			if err := state.ChangeRunDelivery(testRoot, func(*state.DeliveryPublication) *state.DeliveryPublication {
				return &state.DeliveryPublication{Seal: "s-old", Generation: f.board.gen, Intents: map[string]string{mainRepoKey: pushed}, Spent: true}
			}); err != nil {
				t.Fatal(err)
			}
			if phase == "sealed" {
				f.board.ops["s-held"] = "sealed"
				f.board.seal = map[string]any{"operation_id": "s-held", "generation": f.board.gen, "repos": f.board.heads}
				f.board.setPhase(t, "sealed")
			}
			answer, isErr, refusal := f.integrate()
			repos, _ := f.board.result["repos"].([]any)
			if refusal != "" || isErr || answer["ok"] != true || len(repos) != 1 {
				t.Fatalf("integration answered %v (error %t), refusal %q, result %v; want it delivered", answer, isErr, refusal, f.board.result)
			}
			if o := repos[0].(map[string]any); o["mode"] != "push" || o["head"] != pushed || len(f.pushed()) != 0 {
				t.Fatalf("the result says %v after pushes %v; want the earlier push of %s recorded, and nothing pushed again", o, f.pushed(), pushed)
			}
		})
	}
}

// Nothing is published unless the board, read again, holds exactly this seal.
func TestPublicationNeedsTheBoardToHoldExactlyThisSeal(t *testing.T) {
	f := newSealFixture(t, 2)
	head := f.board.heads[0].(map[string]any)["head"].(string)
	mine := &board.DeliverySeal{OperationID: "s-mine", Generation: f.board.gen, Repos: deliveryReposOf(f.board.heads)}
	for _, tc := range []struct {
		name  string
		phase string
		seal  map[string]any
		holds bool
	}{
		{"held", "sealed", map[string]any{"operation_id": "s-mine", "generation": f.board.gen, "repos": f.board.heads}, true},
		{"open", "open", nil, false},
		{"open with a stale seal", "open", map[string]any{"operation_id": "s-mine", "generation": f.board.gen, "repos": f.board.heads}, false},
		{"delivered", "delivered", map[string]any{"operation_id": "s-mine", "generation": f.board.gen, "repos": f.board.heads}, false},
		{"another seal", "sealed", map[string]any{"operation_id": "s-other", "generation": f.board.gen, "repos": f.board.heads}, false},
		{"another generation", "sealed", map[string]any{"operation_id": "s-mine", "generation": f.board.gen + 1, "repos": f.board.heads}, false},
		{"other heads", "sealed", map[string]any{"operation_id": "s-mine", "generation": f.board.gen, "repos": []any{map[string]any{"name": mainRepoKey, "head": strings.Repeat("e", len(head))}}}, false},
		{"no seal", "sealed", nil, false},
		{"no group", "", nil, false},
	} {
		f.board.mu.Lock()
		f.board.setPhase(t, tc.phase)
		f.board.seal = tc.seal
		f.board.mu.Unlock()
		if refusal := f.d.holdsSeal(f.ctx, f.run, mine); (refusal == "") != tc.holds {
			t.Errorf("%s: holdsSeal refused %q; want held %t", tc.name, refusal, tc.holds)
		}
	}
}

// A parent that prepared a group but filed no child gives the group up, and is left to integrate as
// any other duty: nothing is sealed.
func TestAnEmptyGroupIsAbandonedAndThePartIntegratesAlone(t *testing.T) {
	f := newSealFixture(t, 0)
	answer, isErr, refusal := f.integrate()
	asked := f.board.asked()
	abandoned := slices.ContainsFunc(asked, func(l string) bool { return strings.HasPrefix(l, "/duty/delivery/abandon x-") })
	if answer != nil || isErr || refusal != "" || !abandoned || len(sealsAsked(asked)) != 0 || f.run.grouped.Load() || f.board.phase != "" {
		t.Fatalf("integrateGroup answered %v (error %t), refusal %q after %v; grouped %t; want the group abandoned and the duty left to integrate alone",
			answer, isErr, refusal, asked, f.run.grouped.Load())
	}
	// Abandoning is refused by a board where a child joined first: nothing is integrated.
	g := newSealFixture(t, 0)
	g.board.joined = true
	if _, _, refusal := g.integrate(); !strings.Contains(refusal, "giving it up failed") || !g.run.grouped.Load() {
		t.Fatalf("a refused abandonment answered %q (grouped %t); want the refusal, and the duty still grouped", refusal, g.run.grouped.Load())
	}
}

// deliveryReposOf reads the board's heads as the client would.
func deliveryReposOf(heads []any) []board.DeliveryRepo {
	raw, _ := json.Marshal(heads)
	var out []board.DeliveryRepo
	_ = json.Unmarshal(raw, &out)
	return out
}
