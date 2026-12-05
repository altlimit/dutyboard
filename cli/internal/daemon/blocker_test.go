package daemon

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

// What reached the board's /mcp for each duty_set_blocker call a session made.
func blockerCalls(t *testing.T) (*Daemon, *Run, func() []map[string]any) {
	t.Helper()
	return forwardedCalls(t, "duty_set_blocker")
}

// What reached the board's /mcp for each call of the named tool a session made.
func forwardedCalls(t *testing.T, tool string) (*Daemon, *Run, func() []map[string]any) {
	t.Helper()
	var sent syncBuffer
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		if r.URL.Path == "/mcp" {
			_, _ = sent.Write(append(body, '\n'))
		}
		_, _ = io.WriteString(w, `{"id":1,"jsonrpc":"2.0","result":{"structuredContent":{"ok":true},"content":[{"type":"text","text":"ok"}]}}`)
	}))
	t.Cleanup(srv.Close)
	d, run := redactionDaemon(t, srv.URL, io.Discard)
	return d, run, func() []map[string]any {
		var calls []map[string]any
		for _, line := range strings.Split(strings.TrimSpace(sent.String()), "\n") {
			var msg struct {
				Params struct {
					Name      string         `json:"name"`
					Arguments map[string]any `json:"arguments"`
				} `json:"params"`
			}
			if line == "" || json.Unmarshal([]byte(line), &msg) != nil || msg.Params.Name != tool {
				continue
			}
			calls = append(calls, msg.Params.Arguments)
		}
		return calls
	}
}

func TestSetBlockerLinksOnlyTheSessionsDuty(t *testing.T) {
	d, run, calls := blockerCalls(t)
	reply, err := redactionCall(d, run, "duty_set_blocker", map[string]any{"duty_id": "other", "blocked_by": "another", "agent_id": "someone/else"})
	if err != nil || !strings.Contains(string(reply), "may only link its own duty") || len(calls()) != 0 {
		t.Fatalf("a link between two other duties was forwarded: %s, %v", reply, err)
	}

	// Its own duty waits: signed by the bridge, and kept for this machine.
	if _, err := redactionCall(d, run, "duty_set_blocker", map[string]any{"duty_id": run.DutyID, "blocked_by": "other", "agent_id": "someone/else"}); err != nil {
		t.Fatal(err)
	}
	// Another duty waits for its own: nothing is parked here, so the session cannot claim it for the machine.
	if _, err := redactionCall(d, run, "duty_set_blocker", map[string]any{"duty_id": "other", "blocked_by": run.DutyID, "affinity": true}); err != nil {
		t.Fatal(err)
	}
	got := calls()
	if len(got) != 2 {
		t.Fatalf("forwarded %d calls, want 2", len(got))
	}
	if got[0]["agent_id"] != run.Agent || got[0]["affinity"] != true || got[0]["duty_id"] != run.DutyID || got[0]["blocked_by"] != "other" {
		t.Fatalf("parking its own duty was sent as %v", got[0])
	}
	if _, set := got[1]["affinity"]; set || got[1]["agent_id"] != run.Agent {
		t.Fatalf("holding another duty back was sent as %v", got[1])
	}
}

// The board parks only the duty an immediate_blocker names as spawned_by, so a session's blocker
// always names the session's duty: one naming another would interrupt nothing, and the session
// would be told to stop for a park that never happened. Other filings keep what they say.
func TestEnqueueBlockerNamesTheSessionsDuty(t *testing.T) {
	d, run, calls := forwardedCalls(t, "duty_enqueue")
	for _, args := range []map[string]any{
		{"title": "Fix", "priority": "immediate_blocker", "spawned_by": "other"},
		{"title": "Fix", "priority": "immediate_blocker"},
		{"title": "Later", "priority": "next", "spawned_by": "other"},
		{"title": "Later", "priority": "backlog"},
	} {
		if _, err := redactionCall(d, run, "duty_enqueue", args); err != nil {
			t.Fatal(err)
		}
	}
	got := calls()
	if len(got) != 4 {
		t.Fatalf("forwarded %d filings, want 4", len(got))
	}
	for i, want := range []string{run.DutyID, run.DutyID, "other", run.DutyID} {
		if got[i]["spawned_by"] != want {
			t.Errorf("filing %d (%v) was sent with spawned_by %v; want %s", i, got[i]["priority"], got[i]["spawned_by"], want)
		}
	}
}

func TestSetBlockerIsNotForNoteReviews(t *testing.T) {
	d, run, calls := blockerCalls(t)
	run.Kind = "note_review"
	reply, err := redactionCall(d, run, "duty_set_blocker", map[string]any{"duty_id": run.DutyID, "blocked_by": "other"})
	if err != nil || !strings.Contains(string(reply), "this is a note review") || len(calls()) != 0 {
		t.Fatalf("a note review linked duties: %s, %v", reply, err)
	}
	s := &session{board: run.Board, run: run}
	raw := json.RawMessage(`{"jsonrpc":"2.0","id":1,"result":{"tools":[{"name":"duty_set_blocker","description":"upstream"},{"name":"duty_poll"}]}}`)
	out, err := d.filterTools(raw, s)
	if err != nil || strings.Contains(string(out), "duty_set_blocker") {
		t.Fatalf("a note review was offered the tool: %s, %v", out, err)
	}
	run.Kind = "work"
	out, err = d.filterTools(raw, s)
	if err != nil || !strings.Contains(string(out), "With duty_id "+run.DutyID+" and blocked_by the other") || strings.Contains(string(out), "upstream") {
		t.Fatalf("a work session was not told how to link its own duty: %s, %v", out, err)
	}
}

// A board from before the tool does not list it, so a session there is not offered it.
func TestSetBlockerIsOnlyOfferedWhenTheBoardOffersIt(t *testing.T) {
	d, run, _ := blockerCalls(t)
	raw := json.RawMessage(`{"jsonrpc":"2.0","id":1,"result":{"tools":[{"name":"duty_poll"},{"name":"duty_enqueue"}]}}`)
	out, err := d.filterTools(raw, &session{board: run.Board, run: run})
	if err != nil || strings.Contains(string(out), "duty_set_blocker") {
		t.Fatalf("offered a tool the board does not have: %s, %v", out, err)
	}
}
