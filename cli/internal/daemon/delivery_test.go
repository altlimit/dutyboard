package daemon

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"

	"github.com/altlimit/dutyboard/cli/internal/board"
	"github.com/altlimit/dutyboard/cli/internal/deploy"
	"github.com/altlimit/dutyboard/cli/internal/worktree"
)

const testRoot = "duty_01M8Y4GKVAWJF5T2WYRQF279H6"

func childFields() map[string]any {
	return map[string]any{"delivery_parent_id": testRoot, "delivery_protocol": 1, "delivery_machine_id": waitMachine,
		"delivery_contribution": map[string]any{"state": "integrated"}}
}

// countingGitHub counts every listing of runs: a watcher, a follow or a dispatch's look.
func countingGitHub(n *atomic.Int32) shipGitHub {
	return shipGitHub{list: func(string, string) ([]deploy.Run, error) {
		n.Add(1)
		return []deploy.Run{shipRun("deploy-site.yml", 43, "completed", "success")}, nil
	}}
}

// A delivery child's complete is passed straight on: never held for a deploy, even with landings on
// its record, and nothing it has is watched, followed or dispatched.
func TestADeliveryChildIsNeverHeldWatchedOrDispatched(t *testing.T) {
	f := newWaitFixture(t)
	f.board.set(func(b *waitBoard) { b.extra = childFields() })
	f.run.Child, f.run.Parent = true, testRoot
	var lists atomic.Int32
	f.d.github = countingGitHub(&lists)
	f.d.views[f.run.Board].Profile.Deploy.Method = "ci-dispatch"

	if text, isError := f.complete("Built the piece"); isError || text != "completed by the board" {
		t.Fatalf("a child's complete answered %q (error %t); want it passed on", text, isError)
	}
	f.d.watchDeploy(f.ctx, f.run, f.d.view(f.run.Board), fastFollow)
	f.d.followDeploy(f.ctx, f.run, landing{f.run.Spec, landedSHA, f.d.view(f.run.Board).Profile.Deploy}, fastFollow, nil)
	f.settle()
	seen := f.board.seen()
	rec, _ := f.record()
	if seen.holdAsks != 0 || len(seen.holds) != 0 || seen.asked != 0 || len(seen.notes) != 0 || len(seen.fixes) != 0 || lists.Load() != 0 || rec.Deploy != nil {
		t.Fatalf("holds asked %d, reports %d, notes %q, fixes %d, GitHub listings %d, record %+v; want none for a delivery child",
			seen.holdAsks, seen.asked, seen.notes, len(seen.fixes), lists.Load(), rec.Deploy)
	}
}

// A wait recovered from the record of a duty the board now says is a delivery child follows nothing
// and tells the board nothing: the record is dropped.
func TestARecoveredChildWaitFollowsNothing(t *testing.T) {
	f := newWaitFixture(t)
	if text, _ := f.complete("Shipped it"); text != heldText {
		t.Fatalf("the setup's complete was not held: %q", text)
	}
	before := f.board.seen()
	f.board.set(func(b *waitBoard) { b.extra = childFields() })
	var lists atomic.Int32
	f.d.github = countingGitHub(&lists)
	f.d.views[f.run.Board].Profile.Deploy.Method = "ci-dispatch"
	f.sessionEnds()
	f.settle()
	f.restart()
	f.settle()
	seen := f.board.seen()
	rec, _ := f.record()
	if rec.Deploy != nil || seen.asked != before.asked || len(seen.holds) != len(before.holds) || len(seen.notes) != 0 || lists.Load() != 0 {
		t.Fatalf("record %+v, reports %d, holds %d, notes %q, GitHub listings %d; want the child's stale wait dropped untouched",
			rec.Deploy, seen.asked, len(seen.holds), seen.notes, lists.Load())
	}

	// And a session of the child holding that stale record is not held either.
	f2 := newWaitFixture(t)
	f2.complete("Shipped it")
	f2.board.set(func(b *waitBoard) { b.extra = childFields(); b.wait = nil; b.status = "active" })
	f2.run.Child, f2.run.Parent = true, testRoot
	asks := f2.board.seen().holdAsks
	if text, _ := f2.complete("Built the piece"); text == heldText || f2.board.seen().holdAsks != asks {
		t.Fatalf("a child with a held record answered %q after %d more hold asks; want it passed on", text, f2.board.seen().holdAsks-asks)
	}
}

// deployBoard answers a read of one duty, as configured, and lists no tools.
type deployBoard struct {
	mu   sync.Mutex
	duty map[string]any
	mcp  []map[string]any // arguments of every tool call passed on
}

func (b *deployBoard) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	b.mu.Lock()
	defer b.mu.Unlock()
	var body map[string]any
	_ = json.NewDecoder(r.Body).Decode(&body)
	switch r.URL.Path {
	case "/duty/get":
		_ = json.NewEncoder(w).Encode(map[string]any{"duty": b.duty})
	case "/mcp":
		params, _ := body["params"].(map[string]any)
		args, _ := params["arguments"].(map[string]any)
		b.mcp = append(b.mcp, args)
		_ = json.NewEncoder(w).Encode(map[string]any{"jsonrpc": "2.0", "id": body["id"], "result": map[string]any{
			"tools":   []any{map[string]any{"name": "duty_wait_children"}, map[string]any{"name": "duty_enqueue"}, map[string]any{"name": "duty_complete"}},
			"content": []any{map[string]any{"type": "text", "text": "ok"}}}})
	default:
		_, _ = io.WriteString(w, "{}")
	}
}

func deployFixture(t *testing.T, duty map[string]any) (*Daemon, *Run, *deployBoard, *atomic.Int32, *atomic.Int32) {
	t.Helper()
	t.Setenv("DUTYBOARD_BRIDGE", "")
	t.Setenv("DUTYBOARD_RUN_TOKEN", "")
	fake := &deployBoard{duty: duty}
	srv := httptest.NewServer(fake)
	t.Cleanup(srv.Close)
	var uploads, keys atomic.Int32
	alt := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		uploads.Add(1)
		http.Error(w, "no", http.StatusTeapot)
	}))
	t.Cleanup(alt.Close)
	old := readDeployKey
	readDeployKey = func() string { keys.Add(1); return "deploy-key" }
	t.Cleanup(func() { readDeployKey = old })
	d, run := redactionDaemon(t, srv.URL, io.Discard)
	d.opt.Config.Altengine = alt.URL
	d.opt.Config.MachineID = waitMachine
	run.Worktree = t.TempDir()
	d.views[run.Board] = board.BoardView{ProjectID: run.Board, Profile: &board.Profile{RepoURL: "https://example.test/r.git",
		Deploy: board.Deploy{Method: "altengine", AltengineTargets: []board.AltengineTarget{{Kind: "static", Instance: "site"}}}}}
	return d, run, fake, &uploads, &keys
}

func callTool(t *testing.T, d *Daemon, run *Run, name string, args map[string]any) (string, bool) {
	t.Helper()
	params, _ := json.Marshal(map[string]any{"name": name, "arguments": args})
	raw, _ := json.Marshal(map[string]any{"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": json.RawMessage(params)})
	reply, err := d.MCP(context.Background(), run.Token, "", raw)
	if err != nil {
		t.Fatal(err)
	}
	var out struct {
		Result struct {
			IsError bool `json:"isError"`
			Content []struct{ Text string }
		}
	}
	if err := json.Unmarshal(reply, &out); err != nil || len(out.Result.Content) == 0 {
		t.Fatalf("%s reply = %s (%v)", name, reply, err)
	}
	return out.Result.Content[0].Text, out.Result.IsError
}

// A delivery child is not offered a deploy, and one it asks for anyway — through the bridge, or with
// a run that does not know it is a child — is refused before any key, file or upload. A delivery
// parent deploys only once its combined work is delivered by a push.
func TestDirectDeploysOfAGroupsDuties(t *testing.T) {
	args := map[string]any{"instance": "site", "path": "."}
	refusedBefore := func(t *testing.T, err error, uploads, keys *atomic.Int32, want string) {
		t.Helper()
		if err == nil || !strings.Contains(err.Error(), want) || uploads.Load() != 0 || keys.Load() != 0 {
			t.Fatalf("deploy = %v after %d key reads and %d uploads; want %q before either", err, keys.Load(), uploads.Load(), want)
		}
	}

	t.Run("child, through the bridge", func(t *testing.T) {
		d, run, fake, uploads, keys := deployFixture(t, map[string]any{"id": "duty_1", "kind": "work", "status": "active", "delivery_parent_id": testRoot})
		run.Child, run.Parent = true, testRoot
		for _, name := range []string{"altengine_deploy_static", "altengine_deploy_function"} {
			text, isError := callTool(t, d, run, name, args)
			refusedBefore(t, map[bool]error{true: errString(text)}[isError], uploads, keys, "delivery child")
		}
		if len(fake.mcp) != 0 {
			t.Fatal("a child's deploy reached the board")
		}
	})
	t.Run("child, by a run that does not know", func(t *testing.T) {
		d, run, _, uploads, keys := deployFixture(t, map[string]any{"id": "duty_1", "kind": "work", "status": "active", "delivery_parent_id": testRoot})
		_, err := d.altengineDeploy(context.Background(), &session{board: run.Board, agent: run.Agent, run: run}, "altengine_deploy_static", args)
		refusedBefore(t, err, uploads, keys, "delivery child")
	})
	t.Run("child, by a run that knows, whatever the board says", func(t *testing.T) {
		d, run, _, uploads, keys := deployFixture(t, map[string]any{"id": "duty_1", "kind": "work", "status": "active"})
		run.Child, run.Parent = true, testRoot
		_, err := d.altengineDeploy(context.Background(), &session{board: run.Board, agent: run.Agent, run: run}, "altengine_deploy_static", args)
		refusedBefore(t, err, uploads, keys, "delivery child")
	})
	t.Run("the board cannot be read", func(t *testing.T) {
		d, run, _, uploads, keys := deployFixture(t, nil)
		d.api.Server = "http://127.0.0.1:1"
		_, err := d.altengineDeploy(context.Background(), &session{board: run.Board, agent: run.Agent, run: run}, "altengine_deploy_static", args)
		refusedBefore(t, err, uploads, keys, "could not confirm")
	})
	for _, phase := range []string{"open", "sealed"} {
		t.Run("parent "+phase, func(t *testing.T) {
			d, run, _, uploads, keys := deployFixture(t, map[string]any{"id": "duty_1", "kind": "work", "status": "active",
				"delivery_group": map[string]any{"protocol": 1, "phase": phase, "machine_id": waitMachine}})
			_, err := d.altengineDeploy(context.Background(), &session{board: run.Board, agent: run.Agent, run: run}, "altengine_deploy_static", args)
			refusedBefore(t, err, uploads, keys, "combined work")
		})
	}
	t.Run("parent reopened, with an earlier generation's result", func(t *testing.T) {
		d, run, _, uploads, keys := deployFixture(t, map[string]any{"id": "duty_1", "kind": "work", "status": "active",
			"delivery_group":  map[string]any{"protocol": 1, "phase": "open", "machine_id": waitMachine, "historical": true},
			"delivery_result": map[string]any{"repos": []any{map[string]any{"name": "_main", "head": landedSHA, "mode": "push"}}}})
		_, err := d.altengineDeploy(context.Background(), &session{board: run.Board, agent: run.Agent, run: run}, "altengine_deploy_static", args)
		refusedBefore(t, err, uploads, keys, "combined work")
	})
	t.Run("parent delivered by a pull request", func(t *testing.T) {
		d, run, _, uploads, keys := deployFixture(t, map[string]any{"id": "duty_1", "kind": "work", "status": "active",
			"delivery_group":  map[string]any{"protocol": 1, "phase": "delivered", "machine_id": waitMachine},
			"delivery_result": map[string]any{"repos": []any{map[string]any{"name": "_main", "head": landedSHA, "mode": "pr", "number": 7}}}})
		_, err := d.altengineDeploy(context.Background(), &session{board: run.Board, agent: run.Agent, run: run}, "altengine_deploy_static", args)
		refusedBefore(t, err, uploads, keys, "combined work")
	})
	t.Run("parent delivered by a push", func(t *testing.T) {
		d, run, _, _, keys := deployFixture(t, map[string]any{"id": "duty_1", "kind": "work", "status": "active",
			"delivery_group":  map[string]any{"protocol": 1, "phase": "delivered", "machine_id": waitMachine},
			"delivery_result": map[string]any{"repos": []any{map[string]any{"name": "_main", "head": landedSHA, "mode": "push"}}}})
		_, err := d.altengineDeploy(context.Background(), &session{board: run.Board, agent: run.Agent, run: run}, "altengine_deploy_static", args)
		if err == nil || strings.Contains(err.Error(), "combined work") || keys.Load() != 1 {
			t.Fatalf("a delivered parent's deploy = %v after %d key reads; want it past the delivery guard", err, keys.Load())
		}
	})
	t.Run("a child's tools", func(t *testing.T) {
		d, run, _, _, _ := deployFixture(t, nil)
		run.Child, run.Parent = true, testRoot
		reply, _ := json.Marshal(map[string]any{"jsonrpc": "2.0", "id": 1, "result": map[string]any{"tools": []any{
			map[string]any{"name": "duty_wait_children"}, map[string]any{"name": "duty_enqueue"}, map[string]any{"name": "duty_complete"}}}})
		out, err := d.filterTools(reply, &session{board: run.Board, agent: run.Agent, run: run})
		if err != nil {
			t.Fatal(err)
		}
		listed := string(out)
		for _, hidden := range []string{"altengine_deploy_static", "altengine_deploy_function", "duty_wait_children"} {
			if strings.Contains(listed, `"name":"`+hidden+`"`) {
				t.Errorf("a delivery child was offered %s", hidden)
			}
		}
		for _, said := range []string{"Delivery children never deploy", "destination: parent", "joins the same delivery parent"} {
			if !strings.Contains(listed, said) {
				t.Errorf("a delivery child's tools do not say %q", said)
			}
		}
		run.Child = false
		out, _ = d.filterTools(reply, &session{board: run.Board, agent: run.Agent, run: run})
		if !strings.Contains(string(out), `"name":"altengine_deploy_static"`) || !strings.Contains(string(out), "delivery_parent_id") {
			t.Error("an ordinary duty lost its deploy tool or the grouped filing guidance")
		}
	})
}

type errString string

func (e errString) Error() string { return string(e) }

// Only the daemon says it speaks the delivery protocol, and only for the sessions it runs: what a
// session sends is dropped, and every call passed on for a run carries the protocol.
func TestOnlyTheDaemonSpeaksTheDeliveryProtocol(t *testing.T) {
	d, run, fake, _, _ := deployFixture(t, map[string]any{"id": "duty_1", "kind": "work", "status": "active"})
	callTool(t, d, run, "duty_checkpoint", map[string]any{"duty_id": run.DutyID, "message": "hi", "delivery_protocol": 2})
	callTool(t, d, run, "duty_enqueue", map[string]any{"title": "more", "delivery_protocol": 7})
	d.me = &board.Me{Machine: board.Machine{AgentPrefix: "m"}}
	d.workspaces[run.Board] = t.TempDir()
	params, _ := json.Marshal(map[string]any{"name": "duty_enqueue", "arguments": map[string]any{"title": "x", "delivery_protocol": 1, "delivery_parent_id": testRoot}})
	raw, _ := json.Marshal(map[string]any{"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": json.RawMessage(params)})
	if _, err := d.MCP(context.Background(), "", d.workspaces[run.Board], raw); err != nil {
		t.Fatal(err)
	}
	// Spelled otherwise, or named twice in the bytes the session wrote: the bridge forwards only what
	// it decoded, and none of it is the protocol.
	for _, args := range []string{`{"title":"y","Delivery_Protocol":1,"DELIVERY_PROTOCOL":1}`, `{"title":"z","delivery_protocol":1,"delivery_protocol":1}`} {
		raw := []byte(`{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"duty_enqueue","arguments":` + args + `}}`)
		if _, err := d.MCP(context.Background(), "", d.workspaces[run.Board], raw); err != nil {
			t.Fatal(err)
		}
	}
	// And a run's is the daemon's alone, however the session spelled its own.
	raw = []byte(`{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"duty_enqueue","arguments":{"title":"w","Delivery_Protocol":9}}}`)
	if _, err := d.MCP(context.Background(), run.Token, "", raw); err != nil {
		t.Fatal(err)
	}
	fake.mu.Lock()
	defer fake.mu.Unlock()
	protocols := func(args map[string]any) (n int) {
		for k := range args {
			if strings.EqualFold(k, "delivery_protocol") {
				n++
			}
		}
		return n
	}
	if len(fake.mcp) != 6 || fake.mcp[0]["delivery_protocol"] != float64(1) || fake.mcp[1]["delivery_protocol"] != float64(1) ||
		fake.mcp[5]["delivery_protocol"] != float64(1) || protocols(fake.mcp[5]) != 1 {
		t.Fatalf("calls passed on = %v; want the daemon's protocol, alone, on each of the run's", fake.mcp)
	}
	for _, args := range fake.mcp[2:5] {
		if protocols(args) != 0 {
			t.Fatalf("an interactive session's protocol was passed on: %v", args)
		}
	}
}

// A delivery parent's filing is refused, and nothing is filed, when its group cannot be prepared: a
// different parent, a duty that already integrated, or an older board without the protocol.
func TestGroupedFilingRefusals(t *testing.T) {
	d, run, fake, _, _ := deployFixture(t, map[string]any{"id": "duty_1", "kind": "work", "status": "active"})
	run.Kind = "work"
	for _, tc := range []struct {
		args map[string]any
		prep func()
		want string
	}{
		{args: map[string]any{"title": "x", "delivery_parent_id": "duty_OTHER"}, want: "only the duty this session holds"},
		{args: map[string]any{"title": "x", "delivery_parent_id": run.DutyID}, prep: func() { run.setIntegrated(&worktree.Result{OK: true}) }, want: "already integrated"},
	} {
		if tc.prep != nil {
			tc.prep()
		}
		if text, isError := callTool(t, d, run, "duty_enqueue", tc.args); !isError || !strings.Contains(text, tc.want) {
			t.Errorf("enqueue %v = %q; want %q", tc.args, text, tc.want)
		}
	}
	run.setIntegrated(nil)
	run.Child, run.Parent = true, testRoot
	if text, isError := callTool(t, d, run, "duty_enqueue", map[string]any{"title": "x", "delivery_parent_id": "duty_OTHER"}); !isError || !strings.Contains(text, "joins its parent") {
		t.Errorf("a child filing into another group = %q", text)
	}
	if text, isError := callTool(t, d, run, "duty_wait_children", map[string]any{"duty_id": run.DutyID, "message": "m"}); !isError || !strings.Contains(text, "a delivery child does not wait for children") {
		t.Errorf("a child waiting for children = %q", text)
	}
	if len(fake.mcp) != 0 {
		t.Fatalf("refused calls reached the board: %v", fake.mcp)
	}
	if !strings.Contains(deliveryFailure("x", &board.Error{Status: 404}), "does not support grouped delivery") {
		t.Error("an older board's 404 is not said as an unsupported protocol")
	}
}
