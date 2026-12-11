package runner

import (
	"context"
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// noUserConfig points the user's Antigravity config at an empty home, so a test never reads the real one.
func noUserConfig(t *testing.T) string {
	t.Helper()
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	return home
}

func settingsOf(t *testing.T, args []string) map[string]any {
	t.Helper()
	for i, a := range args {
		if a == "--settings" && i+1 < len(args) {
			var s map[string]any
			if err := json.Unmarshal([]byte(args[i+1]), &s); err != nil {
				t.Fatalf("--settings is not JSON: %v", err)
			}
			return s
		}
	}
	return nil
}

func TestAntigravityArgs(t *testing.T) {
	noUserConfig(t)
	j := Job{
		Dir: "/w", Prompt: "the duty", Instructions: "the rules", SessionID: "0000-daemon-uuid", Model: "gemini-4-neon-high", Effort: "high", AddDirs: []string{"/local"},
		Env: []string{"DUTYBOARD_RUN_TOKEN=tok"},
		MCPServers: []MCPServer{
			{Name: "dutyboard", Command: "/bin/dutyboard", Args: []string{"mcp"}, Secrets: map[string]string{"DUTYBOARD_RUN_TOKEN": "tok"}},
			{Name: "docs", URL: "https://docs.example/mcp", Tools: []string{"search", "fetch"}},
			{Name: "private", URL: "https://private.example/mcp", Secrets: map[string]string{"Authorization": "Bearer x"}},
		},
	}
	args := antigravityArgs(j)
	line := strings.Join(args, " ")
	for _, want := range []string{"--input-format stream-json --output-format stream-json", "--disable-slash-commands", "--mode accept-edits", "--model gemini-4-neon-high", "--add-dir /local"} {
		if !strings.Contains(line, want) {
			t.Errorf("args lack %q: %q", want, args)
		}
	}
	for _, unwanted := range []string{"the duty", "the rules", "--effort", "--conversation", "--dangerously-skip-permissions", "--sandbox", "tok"} {
		if strings.Contains(line, unwanted) {
			t.Errorf("args should not carry %q: %q", unwanted, args)
		}
	}
	settings := settingsOf(t, args)
	if settings["toolPermission"] != "request-review" {
		t.Errorf("a user's own approval setting must not decide a session's: %v", settings)
	}
	allow, _ := settings["permissions"].(map[string]any)["allow"].([]any)
	got := map[string]bool{}
	for _, r := range allow {
		got[r.(string)] = true
	}
	for _, want := range []string{"command(*)", "read_url(*)", "mcp(dutyboard/*)", "mcp(docs/search)", "mcp(docs/fetch)"} {
		if !got[want] {
			t.Errorf("allow rules lack %q: %v", want, allow)
		}
	}
	if got["mcp(docs/*)"] || got["mcp(private/*)"] {
		t.Errorf("a server listing its tools gets only those, and one left out gets none: %v", allow)
	}

	j.Resume, j.SessionID, j.Access.Mode = true, "antigravity:abc-123", "bypassPermissions"
	args = antigravityArgs(j)
	line = strings.Join(args, " ")
	if !strings.Contains(line, "--conversation abc-123") || !strings.Contains(line, "--dangerously-skip-permissions") || settingsOf(t, args) != nil {
		t.Errorf("resuming with permissions bypassed: %s", line)
	}
	for _, other := range []string{"codex:thread", "a-claude-uuid"} {
		j.SessionID = other
		if strings.Contains(strings.Join(antigravityArgs(j), " "), "--conversation") {
			t.Errorf("a session Antigravity did not start (%s) is not one to resume", other)
		}
	}
}

func TestAntigravityPromptGoesOnStdin(t *testing.T) {
	b, err := io.ReadAll(antigravityInput(Job{Prompt: "# the duty\n\nline two", Instructions: "the rules"}))
	if err != nil {
		t.Fatal(err)
	}
	if !strings.HasSuffix(string(b), "}\n") || strings.Count(string(b), "\n") != 1 {
		t.Fatalf("one stream-json line: %q", b)
	}
	var msg struct {
		Event   string `json:"event"`
		Message struct {
			Content string `json:"content"`
		} `json:"message"`
	}
	if err := json.Unmarshal(b, &msg); err != nil {
		t.Fatal(err)
	}
	if msg.Event != "user" || msg.Message.Content != "the rules\n\n---\n\n# the duty\n\nline two" {
		t.Errorf("the instructions first, then the duty: %+v", msg)
	}
	// Resuming an existing Antigravity conversation omits Instructions to avoid duplicating the system prompt.
	rb, err := io.ReadAll(antigravityInput(Job{Prompt: "follow-up", Instructions: "the rules", Resume: true, SessionID: "antigravity:c-1"}))
	if err != nil {
		t.Fatal(err)
	}
	var resumed struct {
		Message struct{ Content string `json:"content"` } `json:"message"`
	}
	if err := json.Unmarshal(rb, &resumed); err != nil {
		t.Fatal(err)
	}
	if resumed.Message.Content != "follow-up" {
		t.Errorf("resumed Antigravity session duplicated instructions: %q", resumed.Message.Content)
	}
}

// The events are as agy 1.5.22 printed them.
func TestAntigravityStream(t *testing.T) {
	s := &antigravityStream{dir: "/w", step: -1}
	var o Outcome
	read := func(l string) string { return s.Read([]byte(l), &o) }
	read(`{"event":"init","conversation_id":"c-1","init":{"cwd":"/w","tools":["run_command"],"permission_mode":"request-review"}}`)
	if o.Session != "antigravity:c-1" {
		t.Fatalf("session: %q", o.Session)
	}
	for _, c := range []struct{ line, want string }{
		{`{"event":"step_update","step_update":{"conversation_id":"c-1","step_index":0,"state":"DONE","step_type":"user_input"}}`, ""},
		{`{"event":"step_update","step_update":{"conversation_id":"c-1","step_index":1,"state":"ACTIVE","step_type":"agent_response","text_delta":"Let me"}}`, ""},
		{`{"event":"step_update","step_update":{"conversation_id":"c-1","step_index":2,"state":"ACTIVE","step_type":"tool","tool_name":"run_command","tool_info":{"name":"run_command","parameters":{"CommandLine":"npm test"}}}}`, "Running `npm test`"},
		{`{"event":"step_update","step_update":{"conversation_id":"c-1","step_index":2,"state":"ACTIVE","step_type":"tool","tool_name":"run_command","tool_info":{"name":"run_command","parameters":{"CommandLine":"npm test"}}}}`, ""},
		{`{"event":"step_update","step_update":{"conversation_id":"c-1","step_index":2,"state":"DONE","step_type":"tool","tool_name":"run_command","tool_info":{"name":"run_command","parameters":{"CommandLine":"npm test"},"output":"ok"}}}`, ""},
		{`{"event":"step_update","step_update":{"conversation_id":"c-1","step_index":3,"state":"ACTIVE","step_type":"tool","tool_name":"write_to_file","tool_info":{"name":"write_to_file","parameters":{"TargetFile":"/w/src/a.go"}}}}`, "Editing src/a.go"},
		{`{"event":"step_update","step_update":{"conversation_id":"c-1","step_index":4,"state":"ACTIVE","step_type":"tool","tool_name":"read_file","tool_info":{"name":"read_file","parameters":{"Path":"/elsewhere/b.md"}}}}`, "Reading /elsewhere/b.md"},
		{`{"event":"step_update","step_update":{"conversation_id":"c-1","step_index":5,"state":"ACTIVE","step_type":"tool","tool_name":"call_mcp_tool","tool_info":{"name":"call_mcp_tool","parameters":{"Arguments":{},"ServerName":"dutyboard","ToolName":"duty_integrate"}}}}`, "Integrating its work"},
		{`{"event":"step_update","step_update":{"conversation_id":"c-1","step_index":6,"state":"ACTIVE","step_type":"tool","tool_name":"swarm","tool_info":{"name":"swarm","parameters":{}}}}`, "Using swarm"},
		{`not json`, ""},
	} {
		if got := read(c.line); got != c.want {
			t.Errorf("%s → %q, want %q", c.line, got, c.want)
		}
	}
	read(`{"event":"result","result":{"conversation_id":"c-1","status":"SUCCESS","response":"Finished.\n","duration_seconds":0.1,"num_turns":1,"usage":{"input_tokens":10,"cached_input_tokens":4,"output_tokens":7},"denied_actions":[{"action":"command","display_name":"Bash"}]}}`)
	if o.IsError || o.Limited || o.Result != "Finished.\n" || len(o.Denied) != 1 || o.Denied[0] != "Bash: command" {
		t.Errorf("a turn that ended with a step refused: %+v", o)
	}
	if o.Usage.InputTokens != 10 || o.Usage.CacheReadTokens != 4 || o.Usage.OutputTokens != 7 {
		t.Errorf("usage not parsed: %+v", o.Usage)
	}
}

func TestAntigravityLimitAndErrors(t *testing.T) {
	for _, c := range []struct {
		line    string
		limited bool
	}{
		{`{"event":"result","result":{"conversation_id":"c-2","status":"ERROR","response":"","error":"agent executor error: generating and executing: Error 429, Message: You exceeded your current quota. Please retry in 37s., Status: RESOURCE_EXHAUSTED, Details: []","finished_reason":"error"}}`, true},
		{`{"event":"result","result":{"conversation_id":"c-2","status":"ERROR","response":"","error":"agent executor error: generating and executing: Error 400, Message: API key not valid. Please pass a valid API key., Status: INVALID_ARGUMENT","finished_reason":"error"}}`, false},
		{`{"event":"result","result":{"conversation_id":"00000000","status":"ERROR","response":"","error":"conversation \"00000000\" not found"}}`, false},
	} {
		var o Outcome
		(&antigravityStream{step: -1}).Read([]byte(c.line), &o)
		if !o.IsError || o.Limited != c.limited || o.Result == "" {
			t.Errorf("%s: %+v", c.line, o)
		}
	}
}

func TestAntigravityMCPFileStaysOutOfTheWork(t *testing.T) {
	noUserConfig(t)
	ctx := context.Background()
	servers := []MCPServer{
		{Name: "dutyboard", Command: "/bin/dutyboard", Args: []string{"mcp"}, Env: map[string]string{"DUTYBOARD_HOME": "/home/d"}, Secrets: map[string]string{"DUTYBOARD_RUN_TOKEN": "tok"}},
		{Name: "docs", URL: "https://docs.example/mcp", Tools: []string{"search"}},
		{Name: "private", URL: "https://private.example/mcp", Secrets: map[string]string{"Authorization": "Bearer x"}},
		{Name: "keyed", Command: "keyed-server", Secrets: map[string]string{"API_KEY": "s3cret"}},
	}
	for _, tracked := range []bool{false, true} {
		dir := t.TempDir()
		gitIn(t, dir, "init", "-q")
		original := `{"mcpServers":{"theirs":{"command":"their-server"}}}`
		if tracked {
			os.MkdirAll(filepath.Join(dir, ".agents"), 0o755)
			os.WriteFile(filepath.Join(dir, ".agents", "mcp_config.json"), []byte(original), 0o644)
		} else {
			os.WriteFile(filepath.Join(dir, "a.txt"), []byte("a"), 0o644)
		}
		gitIn(t, dir, "add", "-A")
		gitIn(t, dir, "commit", "-q", "-m", "start")

		// The session's environment carries the run token, as the daemon's does.
		j := Job{Dir: dir, MCPServers: servers, Inherit: []string{"PATH=/bin"}, Env: []string{"DUTYBOARD_RUN_TOKEN=tok"}}
		restore, err := writeAntigravityMCP(ctx, j)
		if err != nil {
			t.Fatal(err)
		}
		path := filepath.Join(dir, ".agents", "mcp_config.json")
		b, _ := os.ReadFile(path)
		var cfg struct {
			Servers map[string]map[string]any `json:"mcpServers"`
		}
		json.Unmarshal(b, &cfg)
		for _, secret := range []string{"tok", "Bearer x", "s3cret"} {
			if strings.Contains(string(b), secret) {
				t.Errorf("tracked=%v: a secret was written into the worktree:\n%s", tracked, b)
			}
		}
		if env, _ := cfg.Servers["dutyboard"]["env"].(map[string]any); cfg.Servers["dutyboard"]["command"] != "/bin/dutyboard" || env["DUTYBOARD_HOME"] != "/home/d" || len(env) != 1 {
			t.Errorf("the session's own server, its run token left to the environment: %v", cfg.Servers["dutyboard"])
		}
		if _, ok := cfg.Servers["private"]; ok {
			t.Error("a URL server with a secret was given to Antigravity")
		}
		if _, ok := cfg.Servers["keyed"]; ok {
			t.Error("a command server with a secret not in the session's environment was given to Antigravity")
		}
		if cfg.Servers["docs"]["url"] != "https://docs.example/mcp" || cfg.Servers["docs"]["enabledTools"] == nil {
			t.Errorf("docs server: %v", cfg.Servers["docs"])
		}
		if tracked && cfg.Servers["theirs"] == nil {
			t.Error("the repository's own servers were dropped")
		}
		if fi, err := os.Stat(path); err != nil || !permIs(fi.Mode(), 0o600) {
			t.Errorf("the session's config should be private: %v %v", fi, err)
		}
		if status := gitIn(t, dir, "status", "--porcelain"); status != "" {
			t.Errorf("tracked=%v: the worktree looks changed during the session, which integration refuses: %q", tracked, status)
		}
		restore()
		after, err := os.ReadFile(path)
		if tracked && string(after) != original || !tracked && err == nil {
			t.Errorf("tracked=%v: not put back: %q %v", tracked, after, err)
		}
		if fi, err := os.Stat(path); tracked && (err != nil || !permIs(fi.Mode(), 0o644)) {
			t.Errorf("the repository's file did not get its own mode back: %v %v", fi, err)
		}
		if _, err := os.Stat(filepath.Join(dir, ".agents")); !tracked && err == nil {
			t.Error("the folder made for the session was left behind")
		}
		if status := gitIn(t, dir, "status", "--porcelain"); status != "" {
			t.Errorf("tracked=%v: left the worktree changed: %q", tracked, status)
		}
	}
}

// A server in the user's own config takes the place of the worktree's of the same name — even one
// marked disabled, as agy 1.5.22 does — so the session's DutyBoard server must never be shadowed.
func TestAntigravityRefusesAShadowedServer(t *testing.T) {
	home := noUserConfig(t)
	os.MkdirAll(filepath.Join(home, ".gemini", "config"), 0o755)
	os.WriteFile(filepath.Join(home, ".gemini", "config", "mcp_config.json"), []byte(`{"mcpServers":{"dutyboard":{"serverUrl":"https://board.example/mcp","disabled":true},"github":{"command":"gh-mcp"}}}`), 0o644)

	dir := t.TempDir()
	gitIn(t, dir, "init", "-q")
	j := Job{Dir: dir, Env: []string{"DUTYBOARD_RUN_TOKEN=tok"}, MCPServers: []MCPServer{{Name: "dutyboard", Command: "/bin/dutyboard", Secrets: map[string]string{"DUTYBOARD_RUN_TOKEN": "tok"}}}}
	if _, err := writeAntigravityMCP(context.Background(), j); err == nil || !strings.Contains(err.Error(), `"dutyboard"`) {
		t.Fatalf("a session whose DutyBoard server would be the user's own must not start: %v", err)
	}
	if _, err := os.Stat(filepath.Join(dir, ".agents")); err == nil {
		t.Error("the refused session left a config in the worktree")
	}

	if why := AntigravitySkipped(MCPServer{Name: "github", Command: "gh-mcp"}); !strings.Contains(why, "own Antigravity config") {
		t.Errorf("a board server the user's config shadows: %q", why)
	}
	if why := AntigravitySkipped(MCPServer{Name: "keyed", Command: "k", Secrets: map[string]string{"API_KEY": "v"}}); !strings.Contains(why, "needs a secret") {
		t.Errorf("a board server needing a secret: %q", why)
	}
	if why := AntigravitySkipped(MCPServer{Name: "docs", URL: "https://docs.example/mcp"}); why != "" {
		t.Errorf("a plain server is given: %q", why)
	}
	if why := AntigravityShadowed("github"); !strings.Contains(why, "own Antigravity config") {
		t.Errorf("AntigravityShadowed(github) = %q", why)
	}
	if why := AntigravityShadowed("docs"); why != "" {
		t.Errorf("AntigravityShadowed(docs) = %q", why)
	}
}

func TestAntigravityModelList(t *testing.T) {
	models := parseAntigravityModels("Fetching available models...\ngemini-4-neon-high\tGemini 4 Neon (High)\n\x1b[1mgemini-4-neon-xhigh\x1b[0m           Gemini 4 Neon (XHigh)\ngemini-4-neon-high\tagain\n...\n\n")
	if len(models) != 2 || models[0].ID != "gemini-4-neon-high" || models[0].Label != "Gemini 4 Neon (High)" || models[1].ID != "gemini-4-neon-xhigh" || len(models[1].Efforts) != 0 {
		t.Fatalf("models: %#v", models)
	}
}

func TestAntigravityStatusAndCatalog(t *testing.T) {
	catalogCLI(t, "DUTYBOARD_ANTIGRAVITY", `
[ "$1" = models ] || exit 9
echo "Fetching available models..." >&2
printf 'gemini-4-carbon-low\tGemini 4 Carbon (Low)\n'
`)
	ForgetChecks()
	if s := (Antigravity{}).Status(context.Background()); !s.Ready() || s.SignedIn == nil || !*s.SignedIn {
		t.Fatalf("a CLI that lists its models is signed in: %+v", s)
	}
	models, err := Models(context.Background(), "antigravity")
	if err != nil || len(models) != 1 || models[0].ID != "gemini-4-carbon-low" {
		t.Fatalf("catalog: %#v %v", models, err)
	}

	catalogCLI(t, "DUTYBOARD_ANTIGRAVITY", `
echo "Fetching available models..." >&2
echo "Error: Please sign in to view available models. Launch the CLI without arguments to sign in." >&2
exit 1
`)
	ForgetChecks()
	s := (Antigravity{}).Status(context.Background())
	if s.Ready() || !s.Installed || s.SignedIn == nil || *s.SignedIn || !strings.Contains(s.Detail, "Please sign in") || s.Fix != "agy" {
		t.Fatalf("a signed-out CLI: %+v", s)
	}
	if _, err := Models(context.Background(), "antigravity"); err == nil {
		t.Fatal("a signed-out CLI has no catalog")
	}

	t.Setenv("DUTYBOARD_ANTIGRAVITY", filepath.Join(t.TempDir(), "missing"))
	ForgetChecks()
	if s := (Antigravity{}).Status(context.Background()); s.Installed || !strings.Contains(s.Fix, "antigravity.google/cli/install") {
		t.Fatalf("a missing CLI says how to install it: %+v", s)
	}
	ForgetChecks()
}
