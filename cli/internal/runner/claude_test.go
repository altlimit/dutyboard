package runner

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func TestActivity(t *testing.T) {
	dir := "/home/me/.dutyboard/worktrees/game/duty_1"
	cases := map[string]string{
		`{"type":"assistant","message":{"content":[{"type":"tool_use","name":"Edit","input":{"file_path":"/home/me/.dutyboard/worktrees/game/duty_1/src/ui/pause.gd"}}]}}`: "Editing src/ui/pause.gd",
		`{"type":"assistant","message":{"content":[{"type":"tool_use","name":"Bash","input":{"command":"tools/run_tests.sh --all\necho done"}}]}}`:                         "Running `tools/run_tests.sh --all …`",
		`{"type":"assistant","message":{"content":[{"type":"tool_use","name":"Bash","input":{"command":"x","description":"Run the unit tests"}}]}}`:                        "Run the unit tests",
		`{"type":"assistant","message":{"content":[{"type":"text","text":"thinking"},{"type":"tool_use","name":"mcp__dutyboard__duty_integrate","input":{}}]}}`:            "Integrating its work",
		`{"type":"assistant","message":{"content":[{"type":"text","text":"just talking"}]}}`:                                                                               "",
		`{"type":"result","result":"done"}`: "",
	}
	for line, want := range cases {
		if got := claudeActivity([]byte(line), dir, nil); got != want {
			t.Errorf("Activity(%s) = %q, want %q", line, got, want)
		}
	}
}

func TestLimitIsRead(t *testing.T) {
	var o Outcome
	readClaudeEvent([]byte(`{"type":"rate_limit_event","rate_limit_info":{"status":"rejected","resetsAt":1789410000}}`), &o)
	if !o.Limited || o.ResetsAt.Unix() != 1789410000 {
		t.Fatalf("a rejected rate limit event should mark the session limited: %+v", o)
	}
	o = Outcome{}
	readClaudeEvent([]byte(`{"type":"rate_limit_event","rate_limit_info":{"status":"allowed","resetsAt":1789410000}}`), &o)
	if o.Limited {
		t.Fatal("an allowed rate limit event is not a limit")
	}
}

func TestRefusedToolsAreRead(t *testing.T) {
	var o Outcome
	readClaudeEvent([]byte(`{"type":"result","result":"stopped","permission_denials":[{"tool_name":"PowerShell","tool_use_id":"t1","tool_input":{"command":"npm ci"}},{"tool_name":"WebFetch","tool_input":{"url":"https://x"}}]}`), &o)
	if len(o.Denied) != 2 || o.Denied[0] != "PowerShell: npm ci" || o.Denied[1] != "WebFetch" {
		t.Fatalf("denials: %q", o.Denied)
	}
}

func TestClaudeArgs(t *testing.T) {
	dir := t.TempDir()
	j := Job{
		Dir: dir, Prompt: "do it", Instructions: "how", SessionID: "s1", SessionDir: filepath.Join(dir, "session"),
		Access: Access{Tools: []string{"Bash(git log:*)"}},
		MCPServers: []MCPServer{
			{Name: "dutyboard", Command: "/bin/dutyboard", Args: []string{"mcp"}, Secrets: map[string]string{"DUTYBOARD_RUN_TOKEN": "t"}},
			{Name: "playwright", Command: "npx", Args: []string{"@playwright/mcp"}, Tools: []string{"browser_take_screenshot"}},
			{Name: "docs", URL: "https://docs.example/mcp", Secrets: map[string]string{"Authorization": "Bearer x"}},
		},
	}
	args, err := claudeArgs(j)
	if err != nil {
		t.Fatal(err)
	}
	flag := func(name string) string {
		for i, a := range args {
			if a == name && i+1 < len(args) {
				return args[i+1]
			}
		}
		return ""
	}
	if flag("--session-id") != "s1" || flag("--permission-mode") != "acceptEdits" {
		t.Errorf("args: %q", args)
	}
	if flag("--append-system-prompt") != "" {
		t.Errorf("instructions must not be placed inline on argv when SessionDir is set: %q", args)
	}
	instFile := flag("--append-system-prompt-file")
	if instFile != filepath.Join(j.SessionDir, "instructions.md") {
		t.Errorf("--append-system-prompt-file = %q, want instructions.md in SessionDir", instFile)
	}
	if got, err := os.ReadFile(instFile); err != nil || string(got) != "how" {
		t.Errorf("instructions file %q = %q (%v), want %q", instFile, got, err, "how")
	}
	for _, a := range args {
		if a == j.Prompt {
			t.Errorf("prompt must travel on stdin, not on argv: %q", args)
		}
	}
	allowed := flag("--allowedTools")
	for _, want := range []string{"Bash", "Edit", "Bash(git log:*)", "mcp__dutyboard", "mcp__playwright__browser_take_screenshot", "mcp__docs"} {
		if !strings.Contains(","+allowed+",", ","+want+",") {
			t.Errorf("--allowedTools %q lacks %q", allowed, want)
		}
	}
	if strings.Contains(allowed, "mcp__playwright,") {
		t.Errorf("a server that lists its tools should not be allowed whole: %q", allowed)
	}
	if strings.Contains(","+allowed+",", ",Agent,") {
		t.Errorf("nested Claude Agent subagents should not be enabled by default: %q", allowed)
	}
	jWithAgent := j
	jWithAgent.Access.Tools = append([]string{}, j.Access.Tools...)
	jWithAgent.Access.Tools = append(jWithAgent.Access.Tools, "Agent")
	withAgentArgs, err := claudeArgs(jWithAgent)
	if err != nil {
		t.Fatal(err)
	}
	var allowedWithAgent string
	for i, a := range withAgentArgs {
		if a == "--allowedTools" && i+1 < len(withAgentArgs) {
			allowedWithAgent = withAgentArgs[i+1]
		}
	}
	if !strings.Contains(","+allowedWithAgent+",", ",Agent,") {
		t.Errorf("explicitly allowed Agent tool should be passed through: %q", allowedWithAgent)
	}

	b, err := os.ReadFile(flag("--mcp-config"))
	if err != nil {
		t.Fatal(err)
	}
	var cfg struct {
		Servers map[string]map[string]any `json:"mcpServers"`
	}
	if err := json.Unmarshal(b, &cfg); err != nil {
		t.Fatal(err)
	}
	if cfg.Servers["dutyboard"]["command"] != "/bin/dutyboard" || cfg.Servers["docs"]["type"] != "http" || cfg.Servers["docs"]["url"] != "https://docs.example/mcp" {
		t.Errorf("mcp config: %s", b)
	}

	j.Resume, j.Access.Mode = true, "bypassPermissions"
	args, _ = claudeArgs(j)
	if flag("--resume") != "s1" || flag("--session-id") != "" || flag("--permission-mode") != "bypassPermissions" {
		t.Errorf("resuming args: %q", args)
	}

	// Without a SessionDir, claudeArgs still falls back to inline --append-system-prompt.
	noDir := Job{Dir: dir, Prompt: "do it", Instructions: "how"}
	args, err = claudeArgs(noDir)
	if err != nil {
		t.Fatal(err)
	}
	if flag("--append-system-prompt") != "how" || flag("--append-system-prompt-file") != "" {
		t.Errorf("without SessionDir: %q", args)
	}
}

func TestClaudeLargePromptAndInstructionsStayOffArgv(t *testing.T) {
	dir := t.TempDir()
	big := strings.Repeat("x", 40000)
	j := Job{
		Dir: dir, Prompt: big, Instructions: big, SessionDir: filepath.Join(dir, "session"),
	}
	args, err := claudeArgs(j)
	if err != nil {
		t.Fatal(err)
	}
	if n := windowsCmdLineLen(`C:\Users\Administrator\.local\bin\claude.exe`, args); n > windowsMaxCmdLine {
		t.Fatalf("command line length %d exceeds Windows CreateProcess budget %d", n, windowsMaxCmdLine)
	}
	got, err := os.ReadFile(filepath.Join(j.SessionDir, "instructions.md"))
	if err != nil || string(got) != big {
		t.Fatalf("instructions file len=%d err=%v, want %d", len(got), err, len(big))
	}
}

func TestAgents(t *testing.T) {
	if a, err := For(""); err != nil || a.Name() != "claude-code" {
		t.Fatalf("the default agent: %v %v", a, err)
	}
	if _, err := For("nobody"); err == nil || !strings.Contains(err.Error(), "claude-code") {
		t.Fatalf("an unknown agent should say which are known: %v", err)
	}
}

func TestClaudeHookSettings(t *testing.T) {
	dir := t.TempDir()
	j := Job{Dir: dir, Prompt: "do it", SessionDir: filepath.Join(dir, "session"), Hook: []string{"/opt/my tools/dutyboard", "hook"}}
	args, err := claudeArgs(j)
	if err != nil {
		t.Fatal(err)
	}
	joined := strings.Join(args, " ")
	p := filepath.Join(j.SessionDir, "settings.json")
	if !strings.Contains(joined, "--settings "+p) {
		t.Fatalf("no --settings in %q", joined)
	}
	b, err := os.ReadFile(p)
	if err != nil {
		t.Fatal(err)
	}
	var s struct {
		Hooks map[string][]struct {
			Matcher string `json:"matcher"`
			Hooks   []struct {
				Type, Command string
				Timeout       int
			} `json:"hooks"`
		} `json:"hooks"`
	}
	if err := json.Unmarshal(b, &s); err != nil {
		t.Fatal(err)
	}
	for _, event := range []string{"PostToolUse", "Stop"} {
		h := s.Hooks[event]
		if len(h) != 1 || len(h[0].Hooks) != 1 || h[0].Hooks[0].Type != "command" || h[0].Hooks[0].Command != `"/opt/my tools/dutyboard" "hook"` {
			t.Fatalf("%s hook: %s", event, b)
		}
	}
	if s.Hooks["PostToolUse"][0].Matcher != "*" {
		t.Fatalf("PostToolUse must run after every tool: %s", b)
	}

	j.Hook = nil
	if args, _ := claudeArgs(j); strings.Contains(strings.Join(args, " "), "--settings") {
		t.Fatal("no hook, no settings")
	}
}

func TestShellCommandQuotes(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("Windows paths are passed with forward slashes and hold no quotes")
	}
	if got := ShellCommand([]string{`/a/$HOME/"x"`, "hook"}); got != `"/a/\$HOME/\"x\"" "hook"` {
		t.Fatalf("ShellCommand = %s", got)
	}
}

func TestHookReply(t *testing.T) {
	if HookReply("PostToolUse", "") != nil {
		t.Fatal("nothing to say prints nothing")
	}
	var after struct {
		Out struct{ HookEventName, AdditionalContext string } `json:"hookSpecificOutput"`
	}
	if err := json.Unmarshal(HookReply("PostToolUse", "A person wrote"), &after); err != nil || after.Out.HookEventName != "PostToolUse" || after.Out.AdditionalContext != "A person wrote" {
		t.Fatalf("after a tool: %+v %v", after, err)
	}
	var stop struct{ Decision, Reason string }
	if err := json.Unmarshal(HookReply("Stop", "A person wrote"), &stop); err != nil || stop.Decision != "block" || stop.Reason != "A person wrote" {
		t.Fatalf("at a stop: %+v %v", stop, err)
	}
}

func TestClaudeEnvRaisesTheCommandCeiling(t *testing.T) {
	t.Setenv("BASH_MAX_TIMEOUT_MS", "")
	os.Unsetenv("BASH_MAX_TIMEOUT_MS")
	got := claudeEnv([]string{"A=1"})
	if len(got) != 2 || got[1] != "BASH_MAX_TIMEOUT_MS=7200000" {
		t.Fatalf("claudeEnv = %q, want the two-hour ceiling added", got)
	}
	if got := claudeEnv([]string{"BASH_MAX_TIMEOUT_MS=60000"}); len(got) != 1 {
		t.Fatalf("a job's own ceiling was overridden: %q", got)
	}
	t.Setenv("BASH_MAX_TIMEOUT_MS", "60000")
	if got := claudeEnv(nil); len(got) != 0 {
		t.Fatalf("the machine owner's ceiling was overridden: %q", got)
	}
}

func TestClaudeRunStreamsPromptAndInstructionsFile(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("uses a POSIX shell stand-in")
	}
	dir := t.TempDir()
	stub := filepath.Join(dir, "claude")
	outPrompt := filepath.Join(dir, "got-prompt.txt")
	outInst := filepath.Join(dir, "got-instructions.txt")
	outInstPath := filepath.Join(dir, "got-instructions-path.txt")
	script := `#!/bin/sh
inst=""
while [ $# -gt 0 ]; do
  case "$1" in
    --append-system-prompt-file) inst="$2"; shift 2 ;;
    *) shift ;;
  esac
done
cat > "` + outPrompt + `"
printf '%s' "$inst" > "` + outInstPath + `"
if [ -n "$inst" ]; then
  cat "$inst" > "` + outInst + `"
fi
printf '{"type":"result","session_id":"s1","result":"ok"}\n'
`
	if err := os.WriteFile(stub, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("DUTYBOARD_CLAUDE", stub)
	t.Setenv("ANTHROPIC_API_KEY", "test-key")
	ForgetChecks()
	t.Cleanup(ForgetChecks)

	j := Job{Dir: dir, Prompt: "line1\nline2", Instructions: "system rules"}
	out := (Claude{}).Run(context.Background(), j)
	if out.Err != nil || out.Result != "ok" {
		t.Fatalf("Claude.Run = %+v", out)
	}
	if got, err := os.ReadFile(outPrompt); err != nil || string(got) != j.Prompt {
		t.Fatalf("stdin prompt = %q (%v), want %q", got, err, j.Prompt)
	}
	if got, err := os.ReadFile(outInst); err != nil || string(got) != j.Instructions {
		t.Fatalf("instructions file content = %q (%v), want %q", got, err, j.Instructions)
	}
	instPath, err := os.ReadFile(outInstPath)
	if err != nil || len(instPath) == 0 {
		t.Fatalf("instructions path = %q (%v)", instPath, err)
	}
	if _, err := os.Stat(string(instPath)); !os.IsNotExist(err) {
		t.Fatalf("temporary instructions file %q was not cleaned up", instPath)
	}
}

func TestClaudeResumeTargetNotFound(t *testing.T) {
	line := `{"type":"result","subtype":"error_during_execution","is_error":true,"session_id":"980c98c4-47ab-4e91-a5a6-1c5d97a38ec3","errors":["No conversation found with session ID: 980c98c4-47ab-4e91-a5a6-1c5d97a38ec3"],"startup_failure_reason":"resume_target_not_found"}`
	var out Outcome
	readClaudeEvent([]byte(line), &out)
	if !out.SessionNotFound || !out.IsError {
		t.Fatalf("resume_target_not_found should mark SessionNotFound: %+v", out)
	}
	if !strings.Contains(out.Result, "No conversation found with session ID") {
		t.Fatalf("errors array should populate Result when result is empty: %q", out.Result)
	}

	var normal Outcome
	readClaudeEvent([]byte(`{"type":"result","subtype":"error_during_execution","is_error":true,"result":"tool failed"}`), &normal)
	if normal.SessionNotFound {
		t.Fatalf("an ordinary error must not mark SessionNotFound: %+v", normal)
	}
}

func TestClaudeResultUsageParsing(t *testing.T) {
	var out Outcome
	readClaudeEvent([]byte(`{"type":"result","session_id":"s1","result":"ok","total_cost_usd":0.42,"usage":{"input_tokens":1000,"cache_read_input_tokens":800,"cache_creation_input_tokens":150,"output_tokens":250}}`), &out)
	if out.Cost != 0.42 || out.Usage.InputTokens != 1000 || out.Usage.CacheReadTokens != 800 || out.Usage.CacheCreateTokens != 150 || out.Usage.OutputTokens != 250 {
		t.Fatalf("usage parsed = %+v (cost %v)", out.Usage, out.Cost)
	}
}
