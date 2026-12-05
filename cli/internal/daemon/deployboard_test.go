package daemon

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"regexp"
	"slices"
	"sync"
	"testing"
	"time"
	"unicode/utf16"

	"github.com/altlimit/dutyboard/cli/internal/board"
	"github.com/altlimit/dutyboard/cli/internal/deploy"
	"github.com/altlimit/dutyboard/cli/internal/state"
	"github.com/altlimit/dutyboard/cli/internal/worktree"
)

const (
	waitMachine = "machine_wait"
	nextSHA     = "fedcba9876543210fedcba9876543210fedcba98"
	toolsSHA    = "abcdef0123456789abcdef0123456789abcdef01"
)

var waitIDPattern = regexp.MustCompile(`^[a-z0-9]{16,64}$`)

// waitBoard is the board a deploy wait talks to, as docs/design/post-deploy-wait.md has it: it keeps
// the duty's latest deploy wait and how it ended, answers a repeated hold or report as it answered
// the first, and refuses an agent's complete on a duty that waits. Faults are not its business:
// they are made in front of it, by faultTransport.
type waitBoard struct {
	mu sync.Mutex

	// The duty.
	status, agent string
	gone          bool
	wait          *board.DeployWait // as stored: By, ReportID and Status are empty until it ends
	// old is a function without the two routes: it answers them 404.
	old bool
	// fence is the duty's landing fence; noFence a function from before fences, which answers
	// /duty/fence 404 and looks at no complete's fence.
	fence   int64
	noFence bool
	fences  []int64 // the fences asked for, in order
	// fenceAnswer, when set, is the fence /duty/fence answers instead of the board's own.
	fenceAnswer int64
	// lane is the duty the run's agent holds active, as the board's agents row says ("" none). A filing
	// of an immediate_blocker in that agent's name parks it, as the function does — unless it is spawned
	// by another duty; oldBlocker is a function from before that rule, which parks it regardless.
	// parkOnFix parks the fixture's duty on any filing: the board changing it meanwhile.
	lane                  string
	oldBlocker, parkOnFix bool
	takeOnFix             bool     // another lane takes the duty on any filing
	parked                []string // duties a filing parked
	// parkAfterRead parks the duty once a read has answered it active: a person between two reads.
	parkAfterRead bool
	// unread is a person's note written while the session worked: the next complete is refused for it,
	// once, as the function refuses it.
	unread bool
	// extra is what else a read of the duty says: its delivery fields, for a group's duties.
	extra map[string]any

	// What it took, and what it was asked.
	holds     []map[string]any // holds taken
	asks      []map[string]any // every hold that reached it, taken or not
	reports   []map[string]any // reports applied
	holdAsks  int
	asked     int // reports received
	notes     []string
	fixes     []map[string]any
	completes []string // outcome summaries of the duty_complete calls that finished the duty
	refused   int      // completes refused because the duty waited
	finishes  int
	gets      int
	// log is every request that reached it, in order: "path" or "path status".
	log []string
}

// view is deploy_wait as every answer gives it (deployWaitOf).
func (b *waitBoard) view() *board.DeployWait {
	if b.wait == nil {
		return nil
	}
	v := *b.wait
	v.Waiting = b.status == "blocked" && v.By == ""
	if !v.Waiting && v.By == "" {
		v.By, v.Status = "moved", b.status
	}
	return &v
}

func (b *waitBoard) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	b.mu.Lock()
	defer b.mu.Unlock()
	var body map[string]any
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	answer := func(v any) { _ = json.NewEncoder(w).Encode(v) }
	refuse := func(status int, message string, details map[string]any) {
		b.log = append(b.log, fmt.Sprintf("%s %d", r.URL.Path, status))
		w.WriteHeader(status)
		answer(map[string]any{"error": map[string]any{"code": "refused", "message": message, "details": details}})
	}
	text := func(key string) string { s, _ := body[key].(string); return s }
	b.log = append(b.log, r.URL.Path)
	switch r.URL.Path {
	case "/duty/fence":
		n, _ := body["landing_fence"].(float64)
		b.fences = append(b.fences, int64(n))
		details := func(reason string) map[string]any {
			return map[string]any{"reason": reason, "status": b.status, "fence": b.fence, "deploy_wait": b.view()}
		}
		switch {
		case b.old || b.noFence:
			refuse(http.StatusNotFound, "no route '/duty/fence' — see /health", nil)
		case b.gone:
			refuse(http.StatusNotFound, "duty not found", nil)
		case b.status == "done" || b.status == "failed":
			refuse(http.StatusConflict, "the duty is already "+b.status, details("finished"))
		case b.view() != nil && b.view().Waiting:
			refuse(http.StatusConflict, "the duty waits for its deploy", details("waiting_for_deploy"))
		case b.status != "active" || text("agent_id") != b.agent:
			refuse(http.StatusConflict, "the duty is not an active work duty this agent holds", details("not_held"))
		case b.fenceAnswer != 0:
			// Something that is not this board's fence: answered, and nothing written.
			answer(map[string]any{"ok": true, "landing_fence": b.fenceAnswer, "raised": false})
		case int64(n) <= b.fence:
			answer(map[string]any{"ok": true, "landing_fence": b.fence, "raised": false})
		default:
			b.fence = int64(n)
			answer(map[string]any{"ok": true, "landing_fence": b.fence, "raised": true})
		}
	case "/duty/deploy-wait":
		b.holdAsks++
		b.asks = append(b.asks, body)
		id := text("wait_id")
		switch {
		case b.old:
			refuse(http.StatusNotFound, "no route '/duty/deploy-wait' — see /health", nil)
		case b.gone:
			refuse(http.StatusNotFound, "duty not found", nil)
		case !waitIDPattern.MatchString(id):
			refuse(http.StatusBadRequest, "'wait_id' is not a wait's name", nil)
		case b.wait != nil && b.wait.ID == id && b.view().Waiting:
			answer(map[string]any{"ok": true, "status": "blocked", "repeated": true, "deploy_wait": b.view()})
		case b.wait != nil && b.wait.ID == id:
			refuse(http.StatusConflict, "this deploy wait has ended", map[string]any{"reason": "wait_ended", "status": b.status, "assigned_agent_id": b.agent, "deploy_wait": b.view()})
		case b.fenced(body):
			refuse(http.StatusConflict, "sent before its machine landed more", map[string]any{"reason": "fenced", "fence": b.fence, "status": b.status, "deploy_wait": b.view()})
		case b.status != "active" || text("agent_id") != b.agent:
			refuse(http.StatusConflict, "the duty is not an active work duty this agent holds", map[string]any{"status": b.status, "deploy_wait": b.view()})
		case text("outcome_summary") == "" || len(utf16.Encode([]rune(text("outcome_summary")))) > 4000:
			refuse(http.StatusBadRequest, "'outcome_summary' is required, at most 4000 characters", nil)
		default:
			b.status = "blocked"
			b.wait = &board.DeployWait{ID: id, MachineID: waitMachine}
			b.holds = append(b.holds, body)
			answer(map[string]any{"ok": true, "status": "blocked", "repeated": false, "deploy_wait": b.view()})
		}
	case "/duty/deploy-report":
		b.asked++
		switch {
		case b.old:
			refuse(http.StatusNotFound, "no route '/duty/deploy-report' — see /health", nil)
		case b.gone:
			refuse(http.StatusNotFound, "duty not found", nil)
		case !waitIDPattern.MatchString(text("wait_id")) || !waitIDPattern.MatchString(text("report_id")):
			refuse(http.StatusBadRequest, "'wait_id' and 'report_id' are required", nil)
		case b.wait == nil || b.wait.ID != text("wait_id"):
			refuse(http.StatusConflict, "the duty's deploy wait is another one", map[string]any{"reason": "other_wait", "status": b.status, "deploy_wait": b.view()})
		case !b.view().Waiting:
			answer(map[string]any{"ok": true, "status": b.status, "applied": false, "deploy_wait": b.view()})
		case text("report") == "" || len(utf16.Encode([]rune(text("report")))) > 4000:
			refuse(http.StatusBadRequest, "'report' is required, at most 4000 characters", nil)
		default:
			b.status = "queued"
			if body["complete"] == true {
				b.status = "done"
				b.finishes++
			}
			b.wait.By, b.wait.ReportID, b.wait.Status = "report", text("report_id"), b.status
			b.reports = append(b.reports, body)
			answer(map[string]any{"ok": true, "status": b.status, "applied": true, "deploy_wait": b.view()})
		}
	case "/duty/checkpoint":
		b.notes = append(b.notes, text("message"))
		_, _ = io.WriteString(w, "{}")
	case "/duty/enqueue":
		b.fixes = append(b.fixes, body)
		spawned := text("spawned_by")
		if body["priority"] == "immediate_blocker" && text("agent_id") != "" && b.lane != "" && (b.oldBlocker || spawned == "" || spawned == b.lane) {
			b.parked = append(b.parked, b.lane)
			if b.lane == "duty_1" {
				b.status = "blocked"
			}
			b.lane = ""
		}
		if b.parkOnFix {
			b.status = "blocked"
		}
		if b.takeOnFix {
			b.agent = "m/2"
		}
		answer(map[string]string{"duty_id": fmt.Sprintf("duty_fix_%d", len(b.fixes))})
	case "/duty/get":
		b.gets++
		if b.gone {
			refuse(http.StatusNotFound, "duty not found", nil)
			return
		}
		duty := map[string]any{"id": "duty_1", "title": "Ship the change", "kind": "work", "status": b.status, "assigned_agent_id": b.agent}
		if b.fence > 0 {
			duty["landing_fence"] = b.fence
		}
		for k, v := range b.extra {
			duty[k] = v
		}
		if v := b.view(); v != nil {
			duty["deploy_wait"] = v
			if v.Waiting {
				duty["waiting_on"] = "deploy"
			}
		}
		answer(map[string]any{"duty": duty})
		if b.parkAfterRead && b.status == "active" {
			b.status, b.parkAfterRead = "blocked", false
		}
	case "/mcp":
		params, _ := body["params"].(map[string]any)
		args, _ := params["arguments"].(map[string]any)
		said := "completed by the board"
		isError := false
		var structured map[string]any
		if params["name"] == "duty_complete" {
			switch v := b.view(); {
			case b.fenced(args):
				b.refused++
				said, isError = "CONFLICT: sent before its machine landed more", true
				structured = map[string]any{"error": map[string]any{"code": "CONFLICT", "details": map[string]any{"reason": "fenced", "fence": b.fence, "status": b.status}}}
			case b.unread && b.status == "active":
				b.unread = false
				said, isError = "CONFLICT: a person wrote a note on this duty while you worked: act on it, then complete again", true
			case v != nil && v.Waiting:
				// As the function does: an agent cannot finish a duty that waits for its deploy.
				b.refused++
				said, isError = "this duty waits for its deploy: waiting_for_deploy", true
			case b.status == "done":
				said, isError = "the duty is already done", true
			default:
				summary, _ := args["outcome_summary"].(string)
				b.completes = append(b.completes, summary)
				b.status = "done"
				b.finishes++
			}
		}
		result := map[string]any{"content": []any{map[string]any{"type": "text", "text": said}}, "isError": isError}
		if structured != nil {
			result["structuredContent"] = structured
		}
		answer(map[string]any{"jsonrpc": "2.0", "id": body["id"], "result": result})
	case "/machine/state":
		_, _ = io.WriteString(w, "{}")
	default:
		http.NotFound(w, r)
	}
}

// fenced is a complete or a hold carrying a landing fence below the duty's: refused, as the function
// refuses it. One with none, or any on a function from before fences, is not looked at.
func (b *waitBoard) fenced(args map[string]any) bool {
	n, ok := args["landing_fence"].(float64)
	return ok && !b.old && !b.noFence && int64(n) < b.fence
}

// boardSeen is a copy of what the board took and where its duty is.
type boardSeen struct {
	status                                   string
	wait                                     *board.DeployWait // as answered: the derived view
	holds, reports, fixes                    []map[string]any
	notes, completes, log                    []string
	holdAsks, asked, refused, finishes, gets int
	fence                                    int64
	fences                                   []int64
	lane                                     string
	parked                                   []string
	asks                                     []map[string]any
}

func (b *waitBoard) seen() boardSeen {
	b.mu.Lock()
	defer b.mu.Unlock()
	return boardSeen{status: b.status, wait: b.view(), holds: slices.Clone(b.holds), reports: slices.Clone(b.reports),
		fixes: slices.Clone(b.fixes), notes: slices.Clone(b.notes), completes: slices.Clone(b.completes), log: slices.Clone(b.log),
		holdAsks: b.holdAsks, asked: b.asked, refused: b.refused, finishes: b.finishes, gets: b.gets, fence: b.fence, fences: slices.Clone(b.fences),
		lane: b.lane, parked: slices.Clone(b.parked), asks: slices.Clone(b.asks)}
}

func (b *waitBoard) set(change func(*waitBoard)) {
	b.mu.Lock()
	defer b.mu.Unlock()
	change(b)
}

// clock is the function's clock waking a duty whose machine did not report.
func (b *waitBoard) clock() {
	b.set(func(b *waitBoard) {
		b.status = "queued"
		b.wait.By, b.wait.Status = "clock", "queued"
	})
}

// move is a person moving the duty: its wait, if it waited, is left as it was stored.
func (b *waitBoard) move(status string) { b.set(func(b *waitBoard) { b.status = status }) }

// A fault is what happens to one request on its way to the board, or to its answer.
type fault struct {
	// lose: the board takes the request, and its answer never arrives.
	lose bool
	// never: the request never arrives.
	never bool
	// status: something in front of the board answers this, and the board never sees the request.
	status int
	// late: the daemon gives up on the request, which reaches the board after this long.
	late time.Duration
	// gate: the request is held until the gate is closed; arrived is told when it is held.
	gate    chan struct{}
	arrived chan struct{}
	// after: the board takes the request, and its answer is held until after is closed.
	after chan struct{}
}

// faultTransport is the network between the daemon and the board: each request to a path takes the
// next fault scripted for that path, if any.
type faultTransport struct {
	mu     sync.Mutex
	faults map[string][]fault
	// late requests still on their way.
	wg sync.WaitGroup
}

func (t *faultTransport) add(path string, faults ...fault) {
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.faults == nil {
		t.faults = map[string][]fault{}
	}
	t.faults[path] = append(t.faults[path], faults...)
}

func (t *faultTransport) left(path string) int {
	t.mu.Lock()
	defer t.mu.Unlock()
	return len(t.faults[path])
}

func (t *faultTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	t.mu.Lock()
	var f fault
	if queue := t.faults[req.URL.Path]; len(queue) > 0 {
		f, t.faults[req.URL.Path] = queue[0], queue[1:]
	}
	t.mu.Unlock()
	lost := errors.New("connection reset: no answer arrived")
	if f.gate != nil {
		select {
		case f.arrived <- struct{}{}:
		default:
		}
		select {
		case <-f.gate:
		case <-req.Context().Done():
			return nil, req.Context().Err()
		}
	}
	switch {
	case f.never:
		return nil, lost
	case f.status != 0:
		body, _ := json.Marshal(map[string]any{"error": map[string]any{"code": "fault", "message": fmt.Sprintf("answered %d on the way", f.status)}})
		return &http.Response{StatusCode: f.status, Status: http.StatusText(f.status), Header: http.Header{}, Body: io.NopCloser(bytes.NewReader(body)), Request: req}, nil
	case f.late > 0:
		body, _ := io.ReadAll(req.Body)
		later, _ := http.NewRequestWithContext(context.Background(), req.Method, req.URL.String(), bytes.NewReader(body))
		later.Header = req.Header.Clone()
		t.wg.Add(1)
		go func() {
			defer t.wg.Done()
			time.Sleep(f.late)
			if res, err := http.DefaultTransport.RoundTrip(later); err == nil {
				res.Body.Close()
			}
		}()
		return nil, lost
	}
	res, err := http.DefaultTransport.RoundTrip(req)
	if f.after != nil {
		select {
		case f.arrived <- struct{}{}:
		default:
		}
		select {
		case <-f.after:
		case <-req.Context().Done():
			// The daemon gave up on the answer, as the real transport lets it.
			if err == nil {
				res.Body.Close()
			}
			return nil, req.Context().Err()
		}
	}
	if f.lose && err == nil {
		res.Body.Close()
		return nil, lost
	}
	return res, err
}

// waitFixture is a daemon whose session has landed landedSHA on a board that checks each deploy,
// with a GitHub that answers what the test scripts.
type waitFixture struct {
	t      *testing.T
	board  *waitBoard
	net    *faultTransport
	d      *Daemon
	run    *Run
	log    *syncBuffer
	ctx    context.Context // the daemon's, which a restart ends
	cancel context.CancelFunc
}

var fastFollow = deploy.Options{Poll: 3 * time.Millisecond, Grace: 30 * time.Millisecond, Late: 120 * time.Millisecond, Within: 400 * time.Millisecond}

func newWaitFixture(t *testing.T) *waitFixture {
	t.Helper()
	t.Setenv("DUTYBOARD_BRIDGE", "")
	t.Setenv("DUTYBOARD_RUN_TOKEN", "")
	t.Setenv("DUTYBOARD_RETRY_SECONDS", "0")
	fake := &waitBoard{status: "active", agent: "m/1"}
	srv := httptest.NewServer(fake)
	t.Cleanup(srv.Close)
	out := &syncBuffer{}
	d, run := redactionDaemon(t, srv.URL, out)
	net := &faultTransport{}
	d.api.HTTP.Transport = net
	d.me = &board.Me{Machine: board.Machine{MachineID: waitMachine}}
	// The board's secret, as a refresh leaves it: what a worker with no session masks with.
	d.secretValues = map[string][]secretValue{run.Board: {{Label: "SMOKE_TOKEN", Value: runTestSecret}}}
	follow := fastFollow
	d.follow = &follow
	run.Spec = worktree.Spec{Repo: t.TempDir(), Board: run.Board, DutyID: run.DutyID}
	run.setIntegrated(&worktree.Result{OK: true, Commit: landedSHA})
	run.landed = map[string]string{"": landedSHA}
	d.workspaces[run.Board] = run.Spec.Repo
	d.views[run.Board] = board.BoardView{ProjectID: run.Board, Profile: &board.Profile{
		Deploy: board.Deploy{Method: "ci", Workflows: []string{"deploy-site.yml"}, CheckAfter: true},
	}}
	rec := state.RunRecord{Board: run.Board, Agent: run.Agent, Session: "conversation", Landed: map[string]string{"": landedSHA}}
	if err := state.SaveRunRecord(run.DutyID, &rec); err != nil {
		t.Fatal(err)
	}
	f := &waitFixture{t: t, board: fake, net: net, d: d, run: run, log: out}
	f.ctx, f.cancel = context.WithCancel(context.Background())
	t.Cleanup(func() {
		f.cancel()
		f.d.wg.Wait()
		f.net.wg.Wait()
	})
	f.github(shipRun("deploy-site.yml", 43, "completed", "success"))
	return f
}

// github makes every listing answer runs.
func (f *waitFixture) github(runs ...deploy.Run) {
	f.d.github = shipGitHub{list: func(string, string) ([]deploy.Run, error) { return runs, nil }}
}

// complete is the session calling duty_complete over the bridge. It answers what the session reads.
func (f *waitFixture) complete(summary string) (string, bool) {
	f.t.Helper()
	params, _ := json.Marshal(map[string]any{"name": "duty_complete", "arguments": map[string]any{"duty_id": f.run.DutyID, "outcome_summary": summary}})
	raw, _ := json.Marshal(map[string]any{"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": json.RawMessage(params)})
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
		f.t.Fatalf("duty_complete reply = %s (%v)", reply, err)
	}
	return out.Result.Content[0].Text, out.Result.IsError
}

// sessionEnds is what the daemon does when a run's session has ended and execute has returned: the
// run is forgotten, and whatever wait is on the duty's record gets its worker.
func (f *waitFixture) sessionEnds() {
	f.d.endRun(f.run)
	f.d.startWait(f.ctx, f.run.DutyID)
}

// settle waits until everything the daemon started has ended: workers, watches, late requests.
func (f *waitFixture) settle() {
	f.t.Helper()
	done := make(chan struct{})
	go func() {
		f.d.wg.Wait()
		f.net.wg.Wait()
		f.d.wg.Wait()
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(60 * time.Second):
		f.t.Fatalf("the daemon did not come to rest:\n%s", f.log.String())
	}
}

// follow is the session ending and the wait driven to its end.
func (f *waitFixture) follow() {
	f.t.Helper()
	f.sessionEnds()
	f.settle()
}

// until waits for what the test needs to have happened.
func (f *waitFixture) until(what string, happened func() bool) {
	f.t.Helper()
	deadline := time.Now().Add(20 * time.Second)
	for !happened() {
		if time.Now().After(deadline) {
			f.t.Fatalf("waited in vain for %s:\n%s", what, f.log.String())
		}
		time.Sleep(2 * time.Millisecond)
	}
}

// restart stops everything the daemon runs, as stopping the process does, and starts it again from
// what is on record.
func (f *waitFixture) restart() {
	f.t.Helper()
	f.cancel()
	f.d.wg.Wait()
	f.d.mu.Lock()
	f.d.waits = nil
	delete(f.d.runs, f.run.DutyID)
	f.d.mu.Unlock()
	f.ctx, f.cancel = context.WithCancel(context.Background())
	f.d.startWaits(f.ctx)
}

// session is the duty claimed again and a new session started on it, as the daemon does for a woken
// duty: a new run that knows what the record says, and execute ending whatever wait there was by
// what the claimed duty says of it.
func (f *waitFixture) session() {
	f.t.Helper()
	f.board.set(func(b *waitBoard) { b.status = "active" })
	run := &Run{Board: f.run.Board, DutyID: f.run.DutyID, Agent: f.run.Agent, Kind: "work", Token: f.run.Token, Title: f.run.Title, Spec: f.run.Spec}
	run.setIntegrated(&worktree.Result{OK: true, NoOp: true})
	f.d.mu.Lock()
	f.d.runs[run.DutyID], f.d.tokens[run.Token] = run, run
	f.d.mu.Unlock()
	f.d.extendRunMask(run, secretValue{Label: "SMOKE_TOKEN", Value: runTestSecret}, secretValue{Label: runTokenLabel, Value: run.Token})
	f.d.endWait(f.ctx, run, f.board.seen().wait)
	run.sentBefore(run.loadRecord(), false)
	f.run = run
}

// land is the session integrating a new commit.
func (f *waitFixture) land(commit string) {
	f.t.Helper()
	f.run.repoMu.Lock()
	if f.run.landed == nil {
		f.run.landed = map[string]string{}
	}
	f.run.landed[""] = commit
	f.run.repoMu.Unlock()
	if err := state.SaveRunLanding(f.run.DutyID, "", commit); err != nil {
		f.t.Fatal(err)
	}
}

// settledAt is whether the duty's worker follows its wait, and has landing i of it as settled.
func (f *waitFixture) settledAt(i int) (settled, followed bool) {
	f.d.mu.Lock()
	var wait *deployWait
	if w := f.d.waits[f.run.DutyID]; w != nil {
		wait = w.wait
	}
	f.d.mu.Unlock()
	if wait == nil {
		return false, false
	}
	wait.mu.Lock()
	defer wait.mu.Unlock()
	return wait.settled[i], true
}

func (f *waitFixture) record() (state.RunRecord, bool) {
	f.t.Helper()
	records, err := state.RunRecords()
	if err != nil {
		f.t.Fatal(err)
	}
	rec, ok := records[f.run.DutyID]
	return rec, ok
}

// twoRepositories adds a second repository, "tools", that CI deploys, with a commit landed in it.
func (f *waitFixture) twoRepositories() string {
	tools := f.t.TempDir()
	f.d.workspaces[workspaceKey(f.run.Board, "tools")] = tools
	f.d.views[f.run.Board].Profile.Repos = []board.Repo{{Name: "tools", Deploy: board.Deploy{Method: "ci", Workflows: []string{"tools.yml"}}}}
	f.run.landed["tools"] = toolsSHA
	if err := state.SaveRunLanding(f.run.DutyID, "tools", toolsSHA); err != nil {
		f.t.Fatal(err)
	}
	return tools
}

const heldText = "Not done yet: this board checks each deploy before a duty is done. The runner is following deploy-site.yml for 0123456789ab and will wake this conversation with its outcome. Stop now."

const sitePassed = "Deployed: deploy-site.yml passed for 0123456789ab — https://github.com/owner/repo/actions/runs/43"

const siteFailed = "deploy-site.yml failed for 0123456789ab (https://github.com/owner/repo/actions/runs/43)."

const nothingDeployed = "Nothing to deploy for 0123456789ab: deploy-site.yml did not start for this commit."

// firstWait is the name this machine gives the fixture's first wait.
func (f *waitFixture) firstWait() string {
	return waitID(f.run.DutyID, []landing{{commit: landedSHA}})
}

func isClosed(ch chan struct{}) bool {
	select {
	case <-ch:
		return true
	default:
		return false
	}
}

func reportOf(seen boardSeen) string {
	if len(seen.reports) == 0 {
		return ""
	}
	text, _ := seen.reports[len(seen.reports)-1]["report"].(string)
	return text
}

func fixRefs(seen boardSeen) []string {
	refs := make([]string, len(seen.fixes))
	for i, fix := range seen.fixes {
		refs[i], _ = fix["external_ref"].(string)
	}
	slices.Sort(refs)
	return refs
}

// pausedJobs is a GitHub whose answer about a run's jobs can be held.
type pausedJobs struct {
	list func(repo, commit string) ([]deploy.Run, error)
	jobs func()
}

func (g pausedJobs) Runs(_ context.Context, repo, commit string) ([]deploy.Run, error) {
	return g.list(repo, commit)
}

func (g pausedJobs) Jobs(context.Context, string, int64) ([]deploy.Job, error) {
	g.jobs()
	return nil, nil
}
