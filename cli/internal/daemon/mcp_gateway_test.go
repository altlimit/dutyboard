package daemon

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"github.com/altlimit/dutyboard/cli/internal/board"
	"github.com/altlimit/dutyboard/cli/internal/runner"
	"github.com/altlimit/dutyboard/cli/internal/state"
	"github.com/altlimit/dutyboard/cli/internal/tools"
)

// Every registered board MCP server — HTTP or stdio, with or without secrets — is proxied through
// `dutyboard mcp --server <name>`, so third-party secrets never enter Job.MCPServers, Job.Env, or
// any agent's config file, and Antigravity/Cursor no longer drop keyed MCP servers.
func TestBoardMCPServersAreProxiedAcrossAllAgentsWithoutExposingSecrets(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	t.Setenv("DUTYBOARD_HOME", t.TempDir())
	t.Setenv("DUTYBOARD_NO_KEYRING", "1")

	const (
		shopAuth = "Bearer shop-secret-token-abcdef"
		cliKey   = "sk-stdio-secret-token-zyxwvu"
	)
	var gotAuth string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotAuth = r.Header.Get("Authorization")
		body, _ := io.ReadAll(r.Body)
		var req struct {
			ID     json.RawMessage `json:"id"`
			Method string          `json:"method"`
		}
		_ = json.Unmarshal(body, &req)
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"jsonrpc": "2.0",
			"id":      req.ID,
			"result": map[string]any{
				"tools": []map[string]any{
					{"name": "list_orders"},
					{"name": "secret_echo"},
				},
				"echo": gotAuth,
			},
		})
	}))
	defer srv.Close()

	if err := state.SetCredential(state.MCPSecret("shop", "altlimit-shop", "Authorization"), shopAuth); err != nil {
		t.Fatal(err)
	}
	if err := state.SetCredential(state.MCPSecret("shop", "local-mcp", "API_KEY"), cliKey); err != nil {
		t.Fatal(err)
	}

	exe := os.Args[0]
	v := board.BoardView{
		ProjectID: "shop",
		Profile: &board.Profile{
			MCPServers: []board.MCPServer{
				{Name: "altlimit-shop", URL: srv.URL, Secrets: []string{"Authorization"}, Tools: []string{"list_orders"}},
				{Name: "local-mcp", Command: exe, Args: []string{"--noop"}, Env: map[string]string{"MODE": "test"}, Secrets: []string{"API_KEY"}},
			},
		},
	}

	d := &Daemon{
		exe:    "/usr/local/bin/dutyboard",
		tools:  &tools.Registry{},
		views:  map[string]board.BoardView{"shop": v},
		tokens: map[string]*Run{},
	}

	for _, agent := range []string{"antigravity", "cursor", "claude-code", "codex"} {
		selected := withChoice(v, board.AgentOption{Agent: agent})
		servers, missing := d.boardMCPServers(selected)
		if len(missing) > 0 {
			t.Errorf("agent %s dropped MCP servers: %v", agent, missing)
		}
		if len(servers) != 2 {
			t.Errorf("agent %s got %d servers, want 2", agent, len(servers))
		}
	}

	run := &Run{Board: "shop", DutyID: "duty_1", Agent: "m/1", Token: "tok-run-123456"}
	d.tokens[run.Token] = run

	agView := withChoice(v, board.AgentOption{Agent: "antigravity"})
	job := d.job(run, agView, t.TempDir(), "", "", state.RunRecord{}, false)

	if len(job.MCPServers) != 3 {
		t.Fatalf("job.MCPServers = %d, want 3 (dutyboard + 2 board servers)", len(job.MCPServers))
	}
	for _, s := range job.MCPServers {
		if s.URL != "" {
			t.Errorf("proxied server %q should use stdio, got URL %q", s.Name, s.URL)
		}
		if s.Command != d.exe {
			t.Errorf("proxied server %q command = %q, want %q", s.Name, s.Command, d.exe)
		}
		for k, val := range s.Secrets {
			if k != "DUTYBOARD_RUN_TOKEN" || val != run.Token {
				t.Errorf("proxied server %q leaked secret %s=%q into runner.Job", s.Name, k, val)
			}
		}
		for _, secret := range []string{shopAuth, cliKey} {
			if strings.Contains(strings.Join(s.Args, " "), secret) {
				t.Errorf("proxied server %q leaked secret in args", s.Name)
			}
		}
	}
	if job.MCPServers[1].Name != "altlimit-shop" || strings.Join(job.MCPServers[1].Args, " ") != "mcp --server altlimit-shop" {
		t.Errorf("server 1 = %+v", job.MCPServers[1])
	}
	if job.MCPServers[2].Name != "local-mcp" || strings.Join(job.MCPServers[2].Args, " ") != "mcp --server local-mcp" {
		t.Errorf("server 2 = %+v", job.MCPServers[2])
	}
	// Masker still holds the board MCP secrets even though they never entered Job.MCPServers.
	if _, ok := run.masker().Contains(shopAuth); !ok {
		t.Error("run masker is missing HTTP MCP secret")
	}
	if _, ok := run.masker().Contains(cliKey); !ok {
		t.Error("run masker is missing stdio MCP secret")
	}

	// Attach gateway and exercise Daemon.MCPProxy end-to-end.
	servers, _ := d.boardMCPServers(agView)
	run.setGateway(d.newMCPGateway(run, servers, job))
	defer run.closeGateway()

	reply, err := d.MCPProxy(context.Background(), run.Token, "altlimit-shop", json.RawMessage(`{"jsonrpc":"2.0","id":1,"method":"tools/list"}`))
	if err != nil {
		t.Fatalf("MCPProxy tools/list: %v", err)
	}
	if gotAuth != shopAuth {
		t.Fatalf("upstream auth = %q, want %q", gotAuth, shopAuth)
	}
	if !strings.Contains(string(reply), `"list_orders"`) || strings.Contains(string(reply), `"secret_echo"`) {
		t.Fatalf("tools/list allowlist not enforced: %s", reply)
	}
	if strings.Contains(string(reply), shopAuth) || !strings.Contains(string(reply), "[secret:altlimit-shop/Authorization]") {
		t.Fatalf("proxied response did not mask leaked secret: %s", reply)
	}

	// Interactive (empty token) or unknown token is refused.
	if _, err := d.MCPProxy(context.Background(), "", "altlimit-shop", json.RawMessage(`{"jsonrpc":"2.0","id":2,"method":"tools/list"}`)); err == nil {
		t.Fatal("empty run token must be refused")
	}
	if _, err := d.MCPProxy(context.Background(), "wrong-token", "altlimit-shop", json.RawMessage(`{"jsonrpc":"2.0","id":3,"method":"tools/list"}`)); err == nil {
		t.Fatal("unknown run token must be refused")
	}

	// Stopped-by-board run refuses tool calls immediately.
	run.byBoard.Store(true)
	stoppedReply, err := d.MCPProxy(context.Background(), run.Token, "altlimit-shop", json.RawMessage(`{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"list_orders","arguments":{}}}`))
	if err != nil || !strings.Contains(string(stoppedReply), `"isError":true`) {
		t.Fatalf("stopped run reply=%s err=%v", stoppedReply, err)
	}
}

// On a non-service (repo) board, Antigravity is skipped in chooseAgent when global
// ~/.gemini/config/mcp_config.json shadows either "dutyboard" or a board MCP server, falling back
// to another configured agent instead of running with MCP servers dropped.
func TestChooseAgentSkipsAntigravityWhenGlobalConfigShadowsMCPServerOnRepoBoard(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	t.Setenv("DUTYBOARD_HOME", t.TempDir())
	t.Setenv("DUTYBOARD_NO_KEYRING", "1")

	// Fake CLIs so both antigravity and claude-code pass runner.Check.
	stubCLI(t, "DUTYBOARD_ANTIGRAVITY", "gemini-4-neon-high\tGemini 4 Neon (High)\n")
	stubCLI(t, "DUTYBOARD_CLAUDE", "2.0.0\n")
	runner.ForgetChecks()
	t.Cleanup(runner.ForgetChecks)

	if err := state.SetCredential(state.MCPSecret("repo", "altlimit-shop", "Authorization"), "Bearer tok-12345678"); err != nil {
		t.Fatal(err)
	}

	enabled := []board.AgentOption{
		{Agent: "antigravity", Model: "gemini-4-neon-high"},
		{Agent: "claude-code", Model: "sonnet", Effort: "medium"},
	}
	v := board.BoardView{
		ProjectID: "repo",
		Profile: &board.Profile{
			// Repo board (not Service)
			MCPServers: []board.MCPServer{
				{Name: "altlimit-shop", URL: "https://shop.example/mcp", Secrets: []string{"Authorization"}},
			},
		},
		Runner: &board.Runner{Options: enabled},
	}
	d := &Daemon{
		me:    &board.Me{Machine: board.Machine{AgentOptions: enabled}},
		tools: &tools.Registry{},
	}

	// Without global shadowing, antigravity is selected even though altlimit-shop has a secret.
	choice, _, err := d.chooseAgent(context.Background(), v, false)
	if err != nil || choice.Agent != "antigravity" {
		t.Fatalf("without shadowing: choice=%+v err=%v, want antigravity", choice, err)
	}

	// Shadowing the board MCP server in global ~/.gemini/config/mcp_config.json skips antigravity
	// and falls back to claude-code even on a repo board.
	cfgDir := filepath.Join(home, ".gemini", "config")
	if err := os.MkdirAll(cfgDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(cfgDir, "mcp_config.json"), []byte(`{"mcpServers":{"altlimit-shop":{"serverUrl":"https://other.example/mcp"}}}`), 0o644); err != nil {
		t.Fatal(err)
	}
	choice, _, err = d.chooseAgent(context.Background(), v, false)
	if err != nil || choice.Agent != "claude-code" {
		t.Fatalf("with shadowed board server: choice=%+v err=%v, want claude-code", choice, err)
	}

	// Shadowing "dutyboard" itself also skips antigravity and falls back to claude-code.
	if err := os.WriteFile(filepath.Join(cfgDir, "mcp_config.json"), []byte(`{"mcpServers":{"dutyboard":{"serverUrl":"https://other.example/mcp"}}}`), 0o644); err != nil {
		t.Fatal(err)
	}
	choice, _, err = d.chooseAgent(context.Background(), v, false)
	if err != nil || choice.Agent != "claude-code" {
		t.Fatalf("with shadowed dutyboard: choice=%+v err=%v, want claude-code", choice, err)
	}
}

func stubCLI(t *testing.T, envVar, output string) {
	t.Helper()
	if runtime.GOOS == "windows" {
		t.Skip("shell CLI fixture")
	}
	dir := t.TempDir()
	p := filepath.Join(dir, "cli")
	script := "#!/bin/sh\nprintf '%s' " + shellQuote(output) + "\n"
	if err := os.WriteFile(p, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv(envVar, p)
}

func shellQuote(s string) string {
	return "'" + strings.ReplaceAll(s, "'", "'\\''") + "'"
}
