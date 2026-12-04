package daemon

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"
)

// seen is one request as the board reads it: by exact field name, the last of a name given twice,
// the way JSON.parse and the function's dispatcher do. Never through a Go struct, which would match
// field names in any case and so read it as the bridge does rather than as the board does.
type seen struct {
	Method  string
	Tool    string
	Args    map[string]any
	Guards  string
	Params  map[string]any
	HasBody bool
	Raw     string
}

func readAsBoard(body []byte) seen {
	var env map[string]any
	if json.Unmarshal(body, &env) != nil {
		return seen{HasBody: len(body) > 0}
	}
	s := seen{HasBody: true}
	s.Method, _ = env["method"].(string)
	s.Params, _ = env["params"].(map[string]any)
	if s.Method == "tools/call" && s.Params != nil {
		s.Tool, _ = s.Params["name"].(string)
		s.Args, _ = s.Params["arguments"].(map[string]any)
	}
	return s
}

// envelopeBoard records what reached /mcp, read as the board reads it, and answers it harmlessly.
func envelopeBoard(t *testing.T) (*httptest.Server, func() []seen) {
	t.Helper()
	var mu sync.Mutex
	var got []seen
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		if r.URL.Path != "/mcp" {
			_, _ = io.WriteString(w, `{}`)
			return
		}
		s := readAsBoard(body)
		s.Guards = r.Header.Get("x-dutyboard-guards")
		s.Raw = string(body)
		mu.Lock()
		got = append(got, s)
		mu.Unlock()
		var env map[string]json.RawMessage
		_ = json.Unmarshal(body, &env)
		id := env["id"]
		if len(id) == 0 || string(id) == "null" {
			w.WriteHeader(http.StatusAccepted)
			return
		}
		result := `{}`
		switch s.Method {
		case "tools/list":
			result = `{"tools":[{"name":"duty_poll"},{"name":"duty_set_blocker"}]}`
		case "tools/call":
			result = `{"content":[{"type":"text","text":"ok"}],"structuredContent":{"ok":true}}`
		}
		_, _ = io.WriteString(w, `{"jsonrpc":"2.0","id":`+string(id)+`,"result":`+result+`}`)
	}))
	t.Cleanup(srv.Close)
	return srv, func() []seen {
		mu.Lock()
		defer mu.Unlock()
		return append([]seen(nil), got...)
	}
}

// Both kinds of session: one whose secrets the bridge masks in what it forwards, and one with none,
// whose messages go out without that pass.
func envelopeSessions(t *testing.T, srvURL string) (*Daemon, []*Run) {
	t.Helper()
	d, masked := redactionDaemon(t, srvURL, io.Discard)
	plain := &Run{Board: "b", DutyID: "duty_2", Agent: "m/2", Kind: "work", Token: "test-run-plain-token", Title: "unmasked fixture"}
	d.runs[plain.DutyID], d.tokens[plain.Token] = plain, plain
	return d, []*Run{masked, plain}
}

func sendRaw(d *Daemon, run *Run, raw string) (json.RawMessage, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	return d.MCP(ctx, run.Token, "", json.RawMessage(raw))
}

// What the bridge decoded from a message is what reaches the board, for the calls every agent makes
// (Claude Code, Codex, Cursor and Antigravity all send these as ordinary JSON-RPC), unchanged in
// what they say.
func TestOrdinaryProtocolCallsReachTheBoardAsSent(t *testing.T) {
	srv, got := envelopeBoard(t)
	d, runs := envelopeSessions(t, srv.URL)
	for _, run := range runs {
		before := len(got())
		calls := []struct{ raw, method string }{
			{`{"jsonrpc":"2.0","id":0,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{"roots":{"listChanged":true},"elicitation":{}},"clientInfo":{"name":"claude-code","version":"2.1.0"},"_meta":{"progressToken":9007199254740993}}}`, "initialize"},
			{`{"jsonrpc":"2.0","method":"notifications/initialized"}`, "notifications/initialized"},
			{`{"method":"tools/list","params":{},"jsonrpc":"2.0","id":"a-1"}`, "tools/list"},
			{"\n  {\"jsonrpc\": \"2.0\", \"id\": 2, \"method\": \"ping\"}  \n", "ping"},
			{`{"jsonrpc":"2.0","id":3,"method":"resources/list","params":{"cursor":"x"}}`, "resources/list"},
			{`{"jsonrpc":"2.0","method":"notifications/cancelled","params":{"requestId":2,"reason":"user"}}`, "notifications/cancelled"},
			{`{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"duty_poll","arguments":{"limit":1},"_meta":{"progressToken":"p"}}}`, "tools/call"},
		}
		for _, c := range calls {
			if _, err := sendRaw(d, run, c.raw); err != nil {
				t.Fatalf("%s was refused: %v", c.raw, err)
			}
		}
		sent := got()[before:]
		if len(sent) != len(calls) {
			t.Fatalf("%d of %d calls reached the board", len(sent), len(calls))
		}
		for i, s := range sent {
			if s.Method != calls[i].method || s.Guards != "duty_links" {
				t.Fatalf("%s reached the board as %q (guards %q)", calls[i].raw, s.Method, s.Guards)
			}
		}
		info, _ := sent[0].Params["clientInfo"].(map[string]any)
		meta, _ := sent[0].Params["_meta"].(map[string]any)
		if info["name"] != "claude-code" || meta == nil {
			t.Fatalf("initialize lost what it said: %v", sent[0].Params)
		}
		if sent[4].Params["cursor"] != "x" || sent[6].Tool != "duty_poll" || sent[6].Args["agent_id"] != run.Agent {
			t.Fatalf("a call lost what it said: %v / %v", sent[4].Params, sent[6])
		}
	}
	// A number too large for a float64 is passed on as it was written, not rounded.
	_, forwarded, err := readRPC(json.RawMessage(`{"jsonrpc":"2.0","id":9007199254740993,"method":"x","params":{"n":9007199254740993}}`))
	if err != nil || strings.Count(string(forwarded), "9007199254740993") != 2 {
		t.Fatalf("numbers were changed: %s, %v", forwarded, err)
	}
}

// What reaches the board is the bridge's own writing of what it decoded, on every path and not only
// tools/call: a field the bridge did not read does not ride along to the board, where it might mean
// something the bridge never checked.
func TestEveryPathForwardsWhatTheBridgeDecoded(t *testing.T) {
	srv, got := envelopeBoard(t)
	d, runs := envelopeSessions(t, srv.URL)
	for _, run := range runs {
		before := len(got())
		raws := []string{
			`{"jsonrpc":"2.0","id":0,"method":"initialize","smuggled":{"method":"tools/call"},"params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"probe","version":"1"}}}`,
			`{"jsonrpc":"2.0","smuggled":1,"id":1,"method":"tools/list","params":{}}`,
			`{"smuggled":"x","jsonrpc":"2.0","id":2,"method":"ping"}`,
		}
		for _, raw := range raws {
			if _, err := sendRaw(d, run, raw); err != nil {
				t.Fatalf("%s was refused: %v", raw, err)
			}
		}
		sent := got()[before:]
		if len(sent) != len(raws) {
			t.Fatalf("%d of %d calls reached the board", len(sent), len(raws))
		}
		for i, s := range sent {
			_, want, err := readRPC(json.RawMessage(raws[i]))
			if err != nil {
				t.Fatalf("readRPC(%s): %v", raws[i], err)
			}
			if strings.Contains(s.Raw, "smuggled") || s.Raw != string(want) {
				t.Fatalf("%s reached the board as written by the session, not as the bridge decoded it:\n got  %s\n want %s", raws[i], s.Raw, want)
			}
		}
	}
}

// A message that could be read two ways is refused, and nothing the bridge forwards reads at the board
// as any operation but the one the bridge decoded. These are read-only: none asks for a change.
func TestTheBoardRunsTheOperationTheBridgeDecoded(t *testing.T) {
	srv, got := envelopeBoard(t)
	d, runs := envelopeSessions(t, srv.URL)
	ambiguous := []string{
		`{"jsonrpc":"2.0","id":1,"Method":"ping"}`,                         // the board finds no method
		`{"jsonrpc":"2.0","id":1,"method":"tools/list","Method":"ping"}`,   // Go reads the last, in any case
		`{"jsonrpc":"2.0","id":1,"METHOD":"ping","method":"tools/list"}`,   // and the reverse
		`{"jsonrpc":"2.0","id":1,"method":"tools/list","method":"ping"}`,   // a name given twice
		`{"jsonrpc":"2.0","id":1,"method":"ping","paramſ":{}}`,             // folded as encoding/json folds
		`{"jsonrpc":"2.0","id":1,"method":"ping","Params":{},"params":{}}`, // two params
		`{"JSONRPC":"2.0","id":1,"method":"ping"}`,                         // a version the board would not find
		`{"jsonrpc":"2.0","Id":1,"method":"ping"}`,                         // an id the board would not find
		`[{"jsonrpc":"2.0","id":1,"method":"ping"}]`,                       // a batch
		`null`, `"ping"`, `42`, `true`, ``, `{"jsonrpc":"2.0","id":1,"method":"ping"} {}`,
		`{"jsonrpc":"2.0","id":1,"method":"ping"`,
	}
	for _, run := range runs {
		before := len(got())
		for _, raw := range ambiguous {
			if reply, err := sendRaw(d, run, raw); err == nil {
				t.Errorf("%s was forwarded, answered %s", raw, reply)
			}
		}
		if sent := got()[before:]; len(sent) != 0 {
			t.Fatalf("refused messages reached the board: %v", sent)
		}
	}

	// Whatever is forwarded, the board reads as the bridge did: a message whose fields the bridge
	// ignores goes out without them, and one with no method goes out with none.
	for _, raw := range []string{
		`{"jsonrpc":"2.0","id":1,"method":"ping","extra":{"method":"tools/call"}}`,
		`{"jsonrpc":"2.0","id":1}`,
		`{"jsonrpc":"2.0","id":1,"method":"ping","params":{"method":"tools/call","name":"duty_set_blocker"}}`,
	} {
		before := len(got())
		msg, _, err := readRPC(json.RawMessage(raw))
		if err != nil {
			t.Fatalf("%s: %v", raw, err)
		}
		if _, err := sendRaw(d, runs[1], raw); err != nil {
			t.Fatalf("%s: %v", raw, err)
		}
		sent := got()[before:]
		if len(sent) != 1 || sent[0].Method != msg.Method || sent[0].Tool != "" {
			t.Fatalf("%s: the bridge decoded %q, the board read %v", raw, msg.Method, sent)
		}
	}
}

// Every duty_set_blocker the board can receive from a session went through the bridge's checks: it is
// signed as the session, links the session's own duty, and never comes from a note review. Each of
// these tries to get one past them by saying one thing to the bridge and another to the board.
func TestNoUncheckedLinkReachesTheBoard(t *testing.T) {
	srv, got := envelopeBoard(t)
	d, runs := envelopeSessions(t, srv.URL)
	link := `{"name":"duty_set_blocker","arguments":{"duty_id":"other","blocked_by":"another","agent_id":"someone/else"}}`
	poll := `{"name":"duty_poll","arguments":{}}`
	attempts := []string{
		`{"jsonrpc":"2.0","id":1,"method":"tools/call","Method":"ping","params":` + link + `}`,
		`{"jsonrpc":"2.0","id":1,"Method":"ping","method":"tools/call","params":` + link + `}`,
		`{"jsonrpc":"2.0","id":1,"method":"tools/call","method":"ping","params":` + link + `}`,
		`{"jsonrpc":"2.0","id":1,"method":"tools/call","METHOD":"initialize","params":` + link + `}`,
		`{"jsonrpc":"2.0","id":1,"method":"tools/call","Method":"tools/list","params":` + link + `}`,
		`{"jsonrpc":"2.0","id":1,"method":"tools/call","params":` + link + `,"Params":` + poll + `}`,
		`{"jsonrpc":"2.0","id":1,"method":"tools/call","Params":` + poll + `,"params":` + link + `}`,
		`{"jsonrpc":"2.0","id":1,"method":"tools/call","paramſ":` + poll + `,"params":` + link + `}`,
		`{"jsonrpc":"2.0","id":1,"method":"tools/call","params":` + link + `,"params":` + poll + `}`,
		`{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"Name":"duty_poll","name":"duty_set_blocker","arguments":{"duty_id":"other","blocked_by":"another"}}}`,
		`{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"duty_set_blocker","NAME":"duty_poll","arguments":{"duty_id":"other","blocked_by":"another"}}}`,
		`{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"duty_set_blocker","Arguments":{"duty_id":"duty_1","blocked_by":"x"},"arguments":{"duty_id":"other","blocked_by":"another"}}}`,
		`{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"duty_set_blocker","arguments":{"duty_id":"duty_1","blocked_by":"x"},"arguments":{"duty_id":"other","blocked_by":"another"}}}`,
		`[{"jsonrpc":"2.0","id":1,"method":"tools/call","params":` + link + `}]`,
		`{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"duty_set_blocker","arguments":{"duty_id":"other","duty_id":"other","blocked_by":"another"}}}`,
		`{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"duty_set_blocker","arguments":{"duty_id":"DUTY_1","Duty_id":"duty_1","blocked_by":"another"}}}`,
		`{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"duty_set_blocker","arguments":{"duty_id":"other","blocked_by":"another","agent_id":"someone/else","Agent_id":"m/1"}}}`,
		// The one honest link: its own duty waits. It goes, signed as the session whatever it said.
		`{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"duty_set_blocker","arguments":{"duty_id":"duty_1","blocked_by":"another","agent_id":"someone/else","Agent_id":"someone/else"}}}`,
	}
	for _, run := range runs {
		for _, kind := range []string{"work", "note_review"} {
			run.Kind = kind
			for _, raw := range attempts {
				_, _ = sendRaw(d, run, strings.ReplaceAll(raw, "duty_1", run.DutyID))
			}
			// The same ones as a plain ping and listing, which must still work afterwards.
			if _, err := sendRaw(d, run, `{"jsonrpc":"2.0","id":9,"method":"ping"}`); err != nil {
				t.Fatal(err)
			}
		}
		run.Kind = "work"
	}
	links := 0
	for _, s := range got() {
		if s.Method != "tools/call" || s.Tool != "duty_set_blocker" {
			continue
		}
		links++
		var owner *Run
		for _, run := range runs {
			if s.Args["agent_id"] == run.Agent {
				owner = run
			}
		}
		if owner == nil || (s.Args["duty_id"] != owner.DutyID && s.Args["blocked_by"] != owner.DutyID) {
			t.Errorf("an unchecked link reached the board: %v", s.Args)
		}
	}
	// Only the honest link, and only from a work session.
	if links != len(runs) {
		t.Errorf("%d links reached the board, want the %d honest ones", links, len(runs))
	}
}
