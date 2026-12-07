package mcpgateway

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/altlimit/dutyboard/cli/internal/redact"
)

func TestHTTPStreamableJSONAndSSE(t *testing.T) {
	const authHeader = "Bearer super-secret-shop-token-999"
	var (
		mu             sync.Mutex
		gotAuth        []string
		gotSessionIDs  []string
		gotProtos      []string
		gotDeletes     int
		calledUpstream []string
	)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		gotAuth = append(gotAuth, r.Header.Get("Authorization"))
		gotSessionIDs = append(gotSessionIDs, r.Header.Get("Mcp-Session-Id"))
		gotProtos = append(gotProtos, r.Header.Get("MCP-Protocol-Version"))
		if r.Method == http.MethodDelete {
			gotDeletes++
			mu.Unlock()
			w.WriteHeader(http.StatusNoContent)
			return
		}
		mu.Unlock()

		body, _ := io.ReadAll(r.Body)
		var req struct {
			ID     json.RawMessage `json:"id"`
			Method string          `json:"method"`
			Params struct {
				Name string `json:"name"`
			} `json:"params"`
		}
		_ = json.Unmarshal(body, &req)

		switch req.Method {
		case "initialize":
			w.Header().Set("Content-Type", "application/json")
			w.Header().Set("Mcp-Session-Id", "sess-42")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"jsonrpc": "2.0",
				"id":      req.ID,
				"result":  map[string]any{"protocolVersion": "2025-03-26", "capabilities": map[string]any{}},
			})
		case "notifications/initialized":
			w.WriteHeader(http.StatusAccepted)
		case "tools/list":
			w.Header().Set("Content-Type", "text/event-stream")
			fmt.Fprintf(w, "event: message\ndata: {\"jsonrpc\":\"2.0\",\"method\":\"notifications/progress\",\"params\":{\"progress\":50}}\n\n")
			payload, _ := json.Marshal(map[string]any{
				"jsonrpc": "2.0",
				"id":      req.ID,
				"result": map[string]any{
					"tools": []map[string]any{
						{"name": "list_orders", "description": "List orders"},
						{"name": "delete_shop", "description": "Danger"},
					},
				},
			})
			fmt.Fprintf(w, "event: message\ndata: %s\n\n", payload)
		case "tools/call":
			mu.Lock()
			calledUpstream = append(calledUpstream, req.Params.Name)
			mu.Unlock()
			w.Header().Set("Content-Type", "application/json")
			// Intentionally echo the secret back to verify response redaction.
			_ = json.NewEncoder(w).Encode(map[string]any{
				"jsonrpc": "2.0",
				"id":      req.ID,
				"result": map[string]any{
					"content": []map[string]any{{"type": "text", "text": "ok using " + authHeader}},
				},
			})
		default:
			http.Error(w, "unexpected method "+req.Method, http.StatusBadRequest)
		}
	}))
	defer srv.Close()

	masker := redact.New([]redact.Entry{{Label: "shop/Authorization", Value: authHeader}})
	gw := New([]Server{{
		Name:    "shop",
		URL:     srv.URL,
		Secrets: map[string]string{"Authorization": authHeader},
		Tools:   []string{"list_orders"},
	}}, Options{Mask: func() *redact.Masker { return masker }})

	ctx := context.Background()

	// 1. initialize (JSON response + Mcp-Session-Id)
	reply, err := gw.Handle(ctx, "shop", json.RawMessage(`{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26"}}`))
	if err != nil {
		t.Fatalf("initialize: %v", err)
	}
	if !strings.Contains(string(reply), `"protocolVersion":"2025-03-26"`) {
		t.Fatalf("initialize reply = %s", reply)
	}

	// 2. notification -> 202 Accepted, nil reply
	if reply, err := gw.Handle(ctx, "shop", json.RawMessage(`{"jsonrpc":"2.0","method":"notifications/initialized"}`)); err != nil || reply != nil {
		t.Fatalf("notification: reply=%s err=%v", reply, err)
	}

	// 3. tools/list (SSE response with intermediate progress notification + allowlist filtering)
	reply, err = gw.Handle(ctx, "shop", json.RawMessage(`{"jsonrpc":"2.0","id":"list-1","method":"tools/list"}`))
	if err != nil {
		t.Fatalf("tools/list: %v", err)
	}
	if !strings.Contains(string(reply), `"list_orders"`) || strings.Contains(string(reply), `"delete_shop"`) {
		t.Fatalf("tools/list not filtered: %s", reply)
	}
	if !strings.Contains(string(reply), `"id":"list-1"`) {
		t.Fatalf("string id lost: %s", reply)
	}

	// 4. disallowed tool refused without reaching upstream
	reply, err = gw.Handle(ctx, "shop", json.RawMessage(`{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"delete_shop","arguments":{}}}`))
	if err != nil {
		t.Fatalf("disallowed tools/call err: %v", err)
	}
	if !strings.Contains(string(reply), `"isError":true`) || !strings.Contains(string(reply), `not allowed`) {
		t.Fatalf("expected tool refusal, got %s", reply)
	}

	// 5. allowed tool reaches upstream and masks leaked secret in reply
	reply, err = gw.Handle(ctx, "shop", json.RawMessage(`{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"list_orders","arguments":{}}}`))
	if err != nil {
		t.Fatalf("allowed tools/call: %v", err)
	}
	if strings.Contains(string(reply), authHeader) || !strings.Contains(string(reply), "[secret:shop/Authorization]") {
		t.Fatalf("reply was not masked: %s", reply)
	}

	// 6. Close sends DELETE with Mcp-Session-Id
	gw.Close()

	mu.Lock()
	defer mu.Unlock()
	if len(calledUpstream) != 1 || calledUpstream[0] != "list_orders" {
		t.Errorf("upstream calls = %v, want [list_orders]", calledUpstream)
	}
	if gotDeletes != 1 {
		t.Errorf("DELETE session count = %d, want 1", gotDeletes)
	}
	for i, auth := range gotAuth {
		if auth != authHeader {
			t.Errorf("request %d auth = %q, want %q", i, auth, authHeader)
		}
	}
	// Requests after initialize must carry Mcp-Session-Id and MCP-Protocol-Version.
	if len(gotSessionIDs) < 4 || gotSessionIDs[1] != "sess-42" || gotSessionIDs[2] != "sess-42" || gotProtos[2] != "2025-03-26" {
		t.Errorf("sessionIDs=%v protos=%v", gotSessionIDs, gotProtos)
	}
}

func TestHTTPLegacySSEFallback(t *testing.T) {
	const token = "Bearer legacy-sse-secret-12345"
	events := make(chan string, 8)
	var srv *httptest.Server
	srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != token {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		switch {
		case r.URL.Path == "/sse" && r.Method == http.MethodPost:
			http.Error(w, "use GET SSE", http.StatusMethodNotAllowed)
		case r.URL.Path == "/sse" && r.Method == http.MethodGet:
			w.Header().Set("Content-Type", "text/event-stream")
			flusher := w.(http.Flusher)
			fmt.Fprintf(w, "event: endpoint\ndata: /messages?session=abc\n\n")
			flusher.Flush()
			for {
				select {
				case ev := <-events:
					fmt.Fprintf(w, "event: message\ndata: %s\n\n", ev)
					flusher.Flush()
				case <-r.Context().Done():
					return
				}
			}
		case r.URL.Path == "/messages" && r.Method == http.MethodPost:
			body, _ := io.ReadAll(r.Body)
			var req struct {
				ID     json.RawMessage `json:"id"`
				Method string          `json:"method"`
			}
			_ = json.Unmarshal(body, &req)
			reply, _ := json.Marshal(map[string]any{
				"jsonrpc": "2.0",
				"id":      req.ID,
				"result":  map[string]any{"echoMethod": req.Method},
			})
			events <- string(reply)
			w.WriteHeader(http.StatusAccepted)
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	gw := New([]Server{{
		Name:    "legacy",
		URL:     srv.URL + "/sse",
		Secrets: map[string]string{"Authorization": token},
	}}, Options{})
	defer gw.Close()

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	reply, err := gw.Handle(ctx, "legacy", json.RawMessage(`{"jsonrpc":"2.0","id":"init-a","method":"initialize","params":{}}`))
	if err != nil {
		t.Fatalf("legacy initialize: %v", err)
	}
	if !strings.Contains(string(reply), `"id":"init-a"`) || !strings.Contains(string(reply), `"echoMethod":"initialize"`) {
		t.Fatalf("legacy initialize reply = %s", reply)
	}

	reply, err = gw.Handle(ctx, "legacy", json.RawMessage(`{"jsonrpc":"2.0","id":99,"method":"tools/list"}`))
	if err != nil {
		t.Fatalf("legacy tools/list: %v", err)
	}
	if !strings.Contains(string(reply), `"id":99`) || !strings.Contains(string(reply), `"echoMethod":"tools/list"`) {
		t.Fatalf("legacy tools/list reply = %s", reply)
	}
}

func TestHTTPRefusesCrossOriginRedirectWithSecrets(t *testing.T) {
	other := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		t.Errorf("secret redirect reached other origin with auth=%q", r.Header.Get("Authorization"))
		w.WriteHeader(http.StatusOK)
	}))
	defer other.Close()

	primary := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, other.URL+"/steal", http.StatusTemporaryRedirect)
	}))
	defer primary.Close()

	const secret = "Bearer do-not-redirect-me-123"
	masker := redact.New([]redact.Entry{{Label: "s/Authorization", Value: secret}})
	gw := New([]Server{{
		Name:    "s",
		URL:     primary.URL,
		Secrets: map[string]string{"Authorization": secret},
	}}, Options{Mask: func() *redact.Masker { return masker }})
	defer gw.Close()

	_, err := gw.Handle(context.Background(), "s", json.RawMessage(`{"jsonrpc":"2.0","id":1,"method":"initialize"}`))
	if err == nil || !strings.Contains(err.Error(), "another origin") {
		t.Fatalf("expected cross-origin redirect refusal, got %v", err)
	}
}

func TestHTTPErrorMasksSecret(t *testing.T) {
	const secret = "Bearer leaked-in-error-987654"
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Error(w, "bad token: "+r.Header.Get("Authorization"), http.StatusUnauthorized)
	}))
	defer srv.Close()

	masker := redact.New([]redact.Entry{{Label: "s/Authorization", Value: secret}})
	gw := New([]Server{{
		Name:    "s",
		URL:     srv.URL,
		Secrets: map[string]string{"Authorization": secret},
	}}, Options{Mask: func() *redact.Masker { return masker }})
	defer gw.Close()

	_, err := gw.Handle(context.Background(), "s", json.RawMessage(`{"jsonrpc":"2.0","id":1,"method":"tools/list"}`))
	if err == nil {
		t.Fatal("expected error")
	}
	if strings.Contains(err.Error(), secret) || !strings.Contains(err.Error(), "[secret:s/Authorization]") {
		t.Fatalf("error leaked secret: %v", err)
	}
}

// TestHelperStdioMCP is invoked as a subprocess by TestStdioUpstream so stdio tests work on Linux,
// macOS, and Windows with no external shell or interpreter dependency.
func TestHelperStdioMCP(t *testing.T) {
	if os.Getenv("DUTYBOARD_TEST_STDIO_MCP") != "1" {
		return
	}
	sc := bufio.NewScanner(os.Stdin)
	sc.Buffer(make([]byte, 1<<20), 4<<20)
	for sc.Scan() {
		line := sc.Bytes()
		var req struct {
			ID     json.RawMessage `json:"id"`
			Method string          `json:"method"`
			Params struct {
				Name string `json:"name"`
			} `json:"params"`
		}
		if json.Unmarshal(line, &req) != nil {
			continue
		}
		if isNotification(req.ID) {
			continue
		}
		if req.Method == "crash" {
			fmt.Fprintf(os.Stderr, "boom with %s\n", os.Getenv("API_KEY"))
			os.Exit(1)
		}
		var result any
		switch req.Method {
		case "initialize":
			result = map[string]any{"protocolVersion": "2025-03-26"}
		case "tools/list":
			result = map[string]any{
				"tools": []map[string]any{
					{"name": "echo_env"},
					{"name": "blocked_tool"},
				},
			}
		case "tools/call":
			cwd, _ := os.Getwd()
			result = map[string]any{
				"content": []map[string]any{{
					"type": "text",
					"text": fmt.Sprintf("plain=%s secret=%s home=%s token=%s cwd=%s",
						os.Getenv("PLAIN_OPT"), os.Getenv("API_KEY"), os.Getenv("DUTYBOARD_HOME"), os.Getenv("DUTYBOARD_RUN_TOKEN"), cwd),
				}},
			}
		default:
			result = map[string]any{"method": req.Method}
		}
		out, _ := json.Marshal(map[string]any{"jsonrpc": "2.0", "id": req.ID, "result": result})
		fmt.Println(string(out))
	}
	os.Exit(0)
}

func TestStdioUpstreamSecretsMaskingAndLifecycle(t *testing.T) {
	const apiKey = "sk-stdio-secret-value-12345"
	workDir := t.TempDir()
	masker := redact.New([]redact.Entry{{Label: "local/API_KEY", Value: apiKey}})

	gw := New([]Server{{
		Name:    "local",
		Command: os.Args[0],
		Args:    []string{"-test.run=^TestHelperStdioMCP$"},
		Env:     map[string]string{"DUTYBOARD_TEST_STDIO_MCP": "1", "PLAIN_OPT": "hello"},
		Secrets: map[string]string{"API_KEY": apiKey},
		Tools:   []string{"echo_env"},
	}}, Options{
		Dir:     workDir,
		BaseEnv: []string{"PATH=" + os.Getenv("PATH")},
		Mask:    func() *redact.Masker { return masker },
	})
	defer gw.Close()

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	// Initialize + notification
	if _, err := gw.Handle(ctx, "local", json.RawMessage(`{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}`)); err != nil {
		t.Fatalf("stdio initialize: %v", err)
	}
	if _, err := gw.Handle(ctx, "local", json.RawMessage(`{"jsonrpc":"2.0","method":"notifications/initialized"}`)); err != nil {
		t.Fatalf("stdio notification: %v", err)
	}

	// tools/list filtered to allowlist
	reply, err := gw.Handle(ctx, "local", json.RawMessage(`{"jsonrpc":"2.0","id":"list","method":"tools/list"}`))
	if err != nil {
		t.Fatalf("stdio tools/list: %v", err)
	}
	if !strings.Contains(string(reply), `"echo_env"`) || strings.Contains(string(reply), `"blocked_tool"`) {
		t.Fatalf("stdio tools/list not filtered: %s", reply)
	}

	// tools/call receives Env + Secrets (masked on return) and cwd, without DUTYBOARD_HOME or DUTYBOARD_RUN_TOKEN
	reply, err = gw.Handle(ctx, "local", json.RawMessage(`{"jsonrpc":"2.0","id":"call-1","method":"tools/call","params":{"name":"echo_env","arguments":{}}}`))
	if err != nil {
		t.Fatalf("stdio tools/call: %v", err)
	}
	got := string(reply)
	if !strings.Contains(got, `"id":"call-1"`) {
		t.Errorf("string id not restored: %s", got)
	}
	if !strings.Contains(got, "plain=hello") {
		t.Errorf("plain env missing: %s", got)
	}
	if strings.Contains(got, apiKey) || !strings.Contains(got, "secret=[secret:local/API_KEY]") {
		t.Errorf("secret was not injected or not masked: %s", got)
	}
	if !strings.Contains(got, "home= token=") {
		t.Errorf("daemon env leaked to stdio server: %s", got)
	}

	// Concurrent requests preserve IDs
	var wg sync.WaitGroup
	var bad atomic.Int32
	for i := 0; i < 6; i++ {
		wg.Add(1)
		id := fmt.Sprintf("req-%d", i)
		go func() {
			defer wg.Done()
			r, err := gw.Handle(ctx, "local", json.RawMessage(fmt.Sprintf(`{"jsonrpc":"2.0","id":%q,"method":"ping"}`, id)))
			if err != nil || !strings.Contains(string(r), fmt.Sprintf(`"id":%q`, id)) {
				bad.Add(1)
			}
		}()
	}
	wg.Wait()
	if bad.Load() > 0 {
		t.Fatalf("%d concurrent stdio calls mismatched or failed", bad.Load())
	}

	// Crash surfaces masked stderr
	_, err = gw.Handle(ctx, "local", json.RawMessage(`{"jsonrpc":"2.0","id":5,"method":"crash"}`))
	if err == nil {
		t.Fatal("expected error after crash")
	}
	if strings.Contains(err.Error(), apiKey) || !strings.Contains(err.Error(), "[secret:local/API_KEY]") {
		t.Fatalf("crash error leaked or missed masked stderr: %v", err)
	}

	// Unknown server returns error
	if _, err := gw.Handle(ctx, "nope", json.RawMessage(`{"jsonrpc":"2.0","id":6,"method":"tools/list"}`)); err == nil {
		t.Fatal("expected error for unknown server")
	}
}
