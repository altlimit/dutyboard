package runner

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"time"

	"github.com/altlimit/dutyboard/cli/internal/sandbox"
)

// Claude is Claude Code, run headless: `claude -p` with its stream-json output.
type Claude struct{}

func (Claude) Name() string { return DefaultAgent }

// claudeBinary is the Claude Code executable: $DUTYBOARD_CLAUDE, or `claude` on PATH.
func claudeBinary() string {
	if b := os.Getenv("DUTYBOARD_CLAUDE"); b != "" {
		return b
	}
	return "claude"
}

func (c Claude) Check(ctx context.Context) error { return c.Status(ctx).Err() }

// Status finds Claude Code and asks it whether it is signed in. A key in the environment counts as
// signed in, and a Claude Code too old to have `claude auth status` is taken on trust.
func (Claude) Status(ctx context.Context) Status {
	return claudeStatus.get(ctx, func(ctx context.Context) Status {
		s := Status{Agent: DefaultAgent, Label: "Claude Code"}
		bin := claudeBinary()
		if _, err := exec.LookPath(bin); err != nil {
			s.Detail = fmt.Sprintf("Claude Code is not installed on this machine (%v) — install it and sign in, or set DUTYBOARD_CLAUDE", err)
			s.Fix = "curl -fsSL https://claude.ai/install.sh | bash"
			return s
		}
		s.Installed = true
		if os.Getenv("ANTHROPIC_API_KEY") != "" || os.Getenv("CLAUDE_CODE_OAUTH_TOKEN") != "" {
			s.SignedIn = yes()
			return s
		}
		cctx, cancel := context.WithTimeout(ctx, 20*time.Second)
		defer cancel()
		// Signed out, it exits non-zero and still says so on stdout.
		out, _ := exec.CommandContext(cctx, bin, "auth", "status", "--json").Output()
		var st struct {
			LoggedIn *bool `json:"loggedIn"`
		}
		if json.Unmarshal(bytesTrim(out), &st) != nil || st.LoggedIn == nil {
			return s
		}
		s.SignedIn = st.LoggedIn
		if !*st.LoggedIn {
			s.Detail = "Claude Code is not signed in on this machine — run `claude auth login`"
			s.Fix = "claude auth login"
		}
		return s
	})
}

// bytesTrim is the JSON in a CLI's output: from its first brace, so a warning printed before it does
// not hide it.
func bytesTrim(b []byte) []byte {
	s := strings.TrimSpace(string(b))
	if i := strings.IndexByte(s, '{'); i > 0 {
		s = s[i:]
	}
	return []byte(s)
}

// claudeTools is what a session may use without asking when the board does not say. Headless, a
// tool that needs permission is a tool that is refused, so the list is what real work needs.
// PowerShell is Claude Code's shell tool on Windows, as Bash is elsewhere: without it every command a
// Windows session runs — node, npm, godot, the project's own scripts — waits for an approval nobody
// is there to give.
// Nested subagents ("Agent") are intentionally omitted by default because DutyBoard already splits
// work across roles and duties; boards that explicitly want them can add "Agent" to allowed_tools.
var claudeTools = []string{"Read", "Edit", "Write", "MultiEdit", "NotebookEdit", "Glob", "Grep", "Bash", "PowerShell", "TodoWrite", "WebFetch", "WebSearch"}

// claudeReadTools are a read-only session's: reading, searching, the web, and shell commands that only
// read. Claude Code checks each command of a compound one against these, so `ls; rm x` is refused.
var claudeReadTools = []string{"Read", "Glob", "Grep", "TodoWrite", "WebFetch", "WebSearch",
	"Bash(ls:*)", "Bash(cat:*)", "Bash(head:*)", "Bash(tail:*)", "Bash(wc:*)", "Bash(find:*)", "Bash(rg:*)", "Bash(grep:*)", "Bash(tree:*)",
	"Bash(git log:*)", "Bash(git show:*)", "Bash(git diff:*)", "Bash(git status:*)", "Bash(git grep:*)", "Bash(git blame:*)", "Bash(git branch:*)", "Bash(git ls-files:*)"}

func (c Claude) Run(ctx context.Context, j Job) Outcome {
	if err := c.Check(ctx); err != nil {
		return Outcome{Err: err}
	}
	if j.SessionDir == "" && j.Instructions != "" {
		dir, err := os.MkdirTemp("", "dutyboard-claude-*")
		if err != nil {
			return Outcome{Err: err}
		}
		j.SessionDir = dir
	}
	if j.SessionDir != "" {
		defer os.RemoveAll(j.SessionDir)
	}
	args, err := claudeArgs(j)
	if err != nil {
		return Outcome{Err: err}
	}
	j.Env = claudeEnv(j.Env)
	j.Sandbox = j.Sandbox.with(claudeState(j)...)
	out := runProcess(ctx, j, claudeBinary(), args, strings.NewReader(j.Prompt), &claudeStream{dir: j.Dir, last: time.Now(), mask: j.maskText})
	if j.Resume && !out.SessionNotFound && out.Err != nil && strings.Contains(out.Err.Error(), "No conversation found with session ID") {
		out.SessionNotFound = true
	}
	return out
}

// claudeState is what Claude Code writes as it works: its conversations, settings and refreshed
// sign-in in ~/.claude, and ~/.claude.json. That one is a file in the home folder, which a sandboxed
// session may change but not replace: Claude Code then writes it in place.
func claudeState(j Job) []string {
	paths := j.homePaths(".claude", ".claude.json")
	if dir := sandbox.Getenv(j.Environ(), "CLAUDE_CONFIG_DIR"); dir != "" {
		paths = append(paths, dir)
	}
	return paths
}

// commandCeiling is how long one command in a session may run. Claude Code's own ceiling is ten
// minutes, and a project's full test suite can take longer; a session cannot run it in the
// background instead, because the session ends when it stops replying.
const commandCeiling = 2 * time.Hour

// claudeEnv raises Claude Code's ceiling on one command to commandCeiling, unless the machine's
// owner has set it themselves.
func claudeEnv(env []string) []string {
	const key = "BASH_MAX_TIMEOUT_MS"
	if _, set := os.LookupEnv(key); set {
		return env
	}
	for _, kv := range env {
		if strings.HasPrefix(kv, key+"=") {
			return env
		}
	}
	return append(env, fmt.Sprintf("%s=%d", key, commandCeiling.Milliseconds()))
}

// claudeArgs builds the command line for a job, writing the session's instructions, MCP config and
// hook settings into its SessionDir. The prompt is not on the command line: Claude.Run feeds it on
// stdin so long prompts and system instructions never exceed Windows' 32,767-character CreateProcess
// limit.
func claudeArgs(j Job) ([]string, error) {
	args := []string{"-p", "--output-format", "stream-json", "--verbose"}
	// A session another agent started (its id carries that agent's prefix) is not one Claude Code can
	// continue: it starts a new one, and says its id in its first event.
	if id := j.SessionID; id != "" && !strings.Contains(id, ":") {
		if j.Resume {
			args = append(args, "--resume", id)
		} else {
			args = append(args, "--session-id", id)
		}
	}
	if j.Instructions != "" {
		if j.SessionDir != "" {
			p, err := writeClaudeInstructions(j)
			if err != nil {
				return nil, err
			}
			args = append(args, "--append-system-prompt-file", p)
		} else {
			args = append(args, "--append-system-prompt", j.Instructions)
		}
	}
	if len(j.MCPServers) > 0 {
		p, err := writeClaudeMCPConfig(j)
		if err != nil {
			return nil, err
		}
		// Only these servers: whatever else is in this user's own Claude Code setup is theirs, not the
		// board's, and a session should reach nothing a board's owner did not put on it.
		args = append(args, "--mcp-config", p, "--strict-mcp-config")
	}
	if len(j.Hook) > 0 && j.SessionDir != "" {
		p, err := writeClaudeSettings(j)
		if err != nil {
			return nil, err
		}
		args = append(args, "--settings", p)
	}
	mode := j.Access.Mode
	if mode == "" {
		mode = "acceptEdits"
	}
	if j.Access.ReadOnly && j.Sandbox == nil {
		// Nothing outside the allowed tools runs: in print mode a tool that would ask is refused.
		mode = "default"
	}
	args = append(args, "--permission-mode", mode)
	args = append(args, "--allowedTools", strings.Join(claudeAllowed(j), ","))
	if j.Model != "" {
		args = append(args, "--model", j.Model)
	}
	if j.Effort != "" {
		args = append(args, "--effort", j.Effort)
	}
	for _, d := range j.AddDirs {
		args = append(args, "--add-dir", d)
	}
	if j.Name != "" {
		args = append(args, "-n", j.Name)
	}
	return args, nil
}

// claudeAllowed is the default tools, the board's own, and each MCP server's: all of a server's
// tools by its prefix, or the ones it lists.
func claudeAllowed(j Job) []string {
	base := claudeTools
	if j.Access.ReadOnly && j.Sandbox == nil {
		base = claudeReadTools
	}
	out := append([]string{}, base...)
	seen := map[string]bool{}
	for _, t := range out {
		seen[t] = true
	}
	add := func(t string) {
		if t != "" && !seen[t] {
			seen[t] = true
			out = append(out, t)
		}
	}
	for _, t := range j.Access.Tools {
		add(t)
	}
	for _, s := range j.MCPServers {
		if len(s.Tools) == 0 {
			add("mcp__" + s.Name)
			continue
		}
		for _, t := range s.Tools {
			add("mcp__" + s.Name + "__" + t)
		}
	}
	return out
}

func writeClaudeInstructions(j Job) (string, error) {
	if err := os.MkdirAll(j.SessionDir, 0o700); err != nil {
		return "", err
	}
	p := filepath.Join(j.SessionDir, "instructions.md")
	return p, os.WriteFile(p, []byte(j.Instructions), 0o600)
}

func writeClaudeMCPConfig(j Job) (string, error) {
	if j.SessionDir == "" {
		return "", fmt.Errorf("a session with MCP servers needs a SessionDir for its config")
	}
	servers := map[string]any{}
	for _, s := range j.MCPServers {
		if s.URL != "" {
			entry := map[string]any{"type": "http", "url": s.URL}
			if len(s.Secrets) > 0 {
				entry["headers"] = s.Secrets
			}
			servers[s.Name] = entry
			continue
		}
		entry := map[string]any{"type": "stdio", "command": s.Command, "args": s.Args}
		if s.Args == nil {
			entry["args"] = []string{}
		}
		env := map[string]string{}
		for k, v := range s.Env {
			env[k] = v
		}
		for k, v := range s.Secrets {
			env[k] = v
		}
		if len(env) > 0 {
			entry["env"] = env
		}
		servers[s.Name] = entry
	}
	b, err := json.MarshalIndent(map[string]any{"mcpServers": servers}, "", "  ")
	if err != nil {
		return "", err
	}
	if err := os.MkdirAll(j.SessionDir, 0o700); err != nil {
		return "", err
	}
	p := filepath.Join(j.SessionDir, "mcp.json")
	// 0600: the servers' environment carries the session's own credentials.
	return p, os.WriteFile(p, b, 0o600)
}

// writeClaudeSettings gives the session the job's hook: after every tool, and when it is about to
// stop. Claude Code adds these settings to the user's own rather than replacing them.
func writeClaudeSettings(j Job) (string, error) {
	hook := []any{map[string]any{"type": "command", "command": ShellCommand(j.Hook), "timeout": 30}}
	settings := map[string]any{"hooks": map[string]any{
		"PostToolUse": []any{map[string]any{"matcher": "*", "hooks": hook}},
		"Stop":        []any{map[string]any{"hooks": hook}},
	}}
	b, err := json.MarshalIndent(settings, "", "  ")
	if err != nil {
		return "", err
	}
	if err := os.MkdirAll(j.SessionDir, 0o700); err != nil {
		return "", err
	}
	p := filepath.Join(j.SessionDir, "settings.json")
	return p, os.WriteFile(p, b, 0o600)
}

// ShellCommand is a command line a hook's shell, or a session's, runs as these arguments: each one
// double-quoted, which bash and cmd both read. Forward slashes on Windows, where a backslash would be
// an escape to the bash Claude Code runs hooks and commands with.
func ShellCommand(argv []string) string {
	out := make([]string, len(argv))
	for i, a := range argv {
		if runtime.GOOS == "windows" {
			a = filepath.ToSlash(a)
		} else {
			a = strings.NewReplacer(`\`, `\\`, `"`, `\"`, "$", `\$`, "`", "\\`").Replace(a)
		}
		out[i] = `"` + a + `"`
	}
	return strings.Join(out, " ")
}

// HookReply is what `dutyboard hook` prints for Claude Code, given the event it was run for (from
// the JSON on its stdin) and what to tell the session. Nothing to tell prints nothing, which lets
// the session carry on. After a tool, the text is added to what the model reads next; at a stop, the
// stop is refused with it, so the session takes it into account before it ends.
func HookReply(event, text string) []byte {
	if text == "" {
		return nil
	}
	var v any
	switch event {
	case "Stop", "SubagentStop":
		v = map[string]any{"decision": "block", "reason": text}
	default:
		v = map[string]any{"hookSpecificOutput": map[string]any{"hookEventName": event, "additionalContext": text}}
	}
	b, _ := json.Marshal(v)
	return b
}

// limitText is how a plan limit reads when it arrives as the result rather than as an event.
var limitText = regexp.MustCompile(`(?i)usage limit reached(?:\|(\d{9,}))?`)

type claudeStream struct {
	mask func(string) string
	dir  string
	last time.Time // when an activity was last said, for "Thinking"
}

func (s *claudeStream) Read(line []byte, out *Outcome) string {
	readClaudeEvent(line, out)
	if a := claudeActivity(line, s.dir, s.mask); a != "" {
		s.last = time.Now()
		return a
	}
	if claudeThinking(line) && time.Since(s.last) > 20*time.Second {
		// Long thinking between tool calls otherwise leaves the last file it read on the board as if
		// that were still happening.
		s.last = time.Now()
		return "Thinking"
	}
	return ""
}

// Text is what the assistant wrote on this line: its text, or its thinking (the last block of each).
func (s *claudeStream) Text(line []byte) (string, string) {
	if !bytes.Contains(line, []byte(`"assistant"`)) {
		return "", ""
	}
	var ev struct {
		Type    string `json:"type"`
		Message struct {
			Content []struct {
				Type     string `json:"type"`
				Text     string `json:"text"`
				Thinking string `json:"thinking"`
			} `json:"content"`
		} `json:"message"`
	}
	if json.Unmarshal(line, &ev) != nil || ev.Type != "assistant" {
		return "", ""
	}
	kind, text := "", ""
	for _, c := range ev.Message.Content {
		switch {
		case c.Type == "text" && strings.TrimSpace(c.Text) != "":
			kind, text = "text", c.Text
		case c.Type == "thinking" && strings.TrimSpace(c.Thinking) != "":
			kind, text = "thinking", c.Thinking
		}
	}
	if text == "" {
		return "", ""
	}
	return kind, s.maskText(strings.TrimSpace(text))
}

func (s *claudeStream) maskText(t string) string {
	if s.mask == nil {
		return t
	}
	return s.mask(t)
}

func readClaudeEvent(line []byte, out *Outcome) {
	var ev struct {
		Type                 string   `json:"type"`
		SessionID            string   `json:"session_id"`
		Result               string   `json:"result"`
		Errors               []string `json:"errors"`
		StartupFailureReason string   `json:"startup_failure_reason"`
		IsError              bool     `json:"is_error"`
		TotalCostUSD         float64  `json:"total_cost_usd"`
		Usage                *struct {
			InputTokens              int64 `json:"input_tokens"`
			CacheReadInputTokens     int64 `json:"cache_read_input_tokens"`
			CacheCreationInputTokens int64 `json:"cache_creation_input_tokens"`
			OutputTokens             int64 `json:"output_tokens"`
		} `json:"usage"`
		Denials []struct {
			ToolName  string         `json:"tool_name"`
			ToolInput map[string]any `json:"tool_input"`
		} `json:"permission_denials"`
		RateLimitInfo *struct {
			Status   string `json:"status"`
			ResetsAt int64  `json:"resetsAt"`
		} `json:"rate_limit_info"`
	}
	if json.Unmarshal(line, &ev) != nil {
		return
	}
	if ev.SessionID != "" {
		out.Session = ev.SessionID
	}
	switch ev.Type {
	case "rate_limit_event":
		if ev.RateLimitInfo != nil && ev.RateLimitInfo.Status == "rejected" {
			out.Limited = true
			if ev.RateLimitInfo.ResetsAt > 0 {
				out.ResetsAt = time.Unix(ev.RateLimitInfo.ResetsAt, 0)
			}
		}
	case "result":
		out.Result, out.IsError, out.Cost = ev.Result, ev.IsError, ev.TotalCostUSD
		if out.Result == "" && len(ev.Errors) > 0 {
			out.Result = strings.Join(ev.Errors, "; ")
		}
		if ev.StartupFailureReason == "resume_target_not_found" || strings.Contains(out.Result, "No conversation found with session ID") {
			out.SessionNotFound = true
		}
		if ev.Usage != nil {
			out.Usage = Usage{
				InputTokens:       ev.Usage.InputTokens,
				CacheReadTokens:   ev.Usage.CacheReadInputTokens,
				CacheCreateTokens: ev.Usage.CacheCreationInputTokens,
				OutputTokens:      ev.Usage.OutputTokens,
			}
		}
		for _, dn := range ev.Denials {
			what := dn.ToolName
			if c, ok := dn.ToolInput["command"].(string); ok {
				what += ": " + c
			}
			out.Denied = append(out.Denied, what)
		}
		if m := limitText.FindStringSubmatch(ev.Result); m != nil && ev.IsError {
			out.Limited = true
			if n, err := strconv.ParseInt(m[1], 10, 64); err == nil {
				out.ResetsAt = time.Unix(n, 0)
			}
		}
	}
}

func claudeThinking(line []byte) bool {
	return len(line) < 400 && strings.Contains(string(line), `"thinking_tokens"`)
}

// claudeActivity is the line a person reads for one stream event: what the agent just started
// doing, or "" for an event that is not the start of something. Paths are shown relative to dir.
func claudeActivity(line []byte, dir string, mask func(string) string) string {
	var ev struct {
		Type    string `json:"type"`
		Message struct {
			Content []struct {
				Type  string         `json:"type"`
				Name  string         `json:"name"`
				Input map[string]any `json:"input"`
			} `json:"content"`
		} `json:"message"`
	}
	if json.Unmarshal(line, &ev) != nil || ev.Type != "assistant" {
		return ""
	}
	last := ""
	for _, c := range ev.Message.Content {
		if c.Type == "tool_use" {
			last = describeClaudeTool(c.Name, c.Input, dir, mask)
		}
	}
	return last
}

func describeClaudeTool(name string, in map[string]any, dir string, mask func(string) string) string {
	str := func(k string) string { s, _ := in[k].(string); return activityText(mask, s) }
	rel := func(p string) string {
		if p == "" {
			return ""
		}
		if r, err := filepath.Rel(dir, p); err == nil && !strings.HasPrefix(r, "..") {
			return filepath.ToSlash(r)
		}
		return p
	}
	switch name {
	case "Edit", "MultiEdit", "Write", "NotebookEdit":
		return "Editing " + rel(str("file_path")+str("notebook_path"))
	case "Read":
		return "Reading " + rel(str("file_path"))
	case "Bash", "PowerShell":
		if d := str("description"); d != "" {
			return oneLine(d, 100)
		}
		return "Running `" + oneLine(str("command"), 90) + "`"
	case "Grep", "Glob":
		return "Searching for " + oneLine(str("pattern"), 80)
	case "Agent", "Task":
		return "Delegating: " + oneLine(str("description"), 90)
	case "WebFetch":
		return "Reading " + oneLine(str("url"), 90)
	case "WebSearch":
		return "Searching the web for " + oneLine(str("query"), 80)
	case "TodoWrite":
		return "Planning"
	}
	if server, tool, ok := strings.Cut(strings.TrimPrefix(name, "mcp__"), "__"); ok && strings.HasPrefix(name, "mcp__") {
		return DescribeMCPTool(server, tool)
	}
	return "Using " + name
}

// DescribeMCPTool is the activity line for a call to an MCP server's tool, which reads the same
// whichever agent made it.
func DescribeMCPTool(server, tool string) string {
	if server == "dutyboard" {
		switch tool {
		case "duty_integrate":
			return "Integrating its work"
		case "duty_checkpoint":
			return "Writing on the duty's thread"
		case "duty_complete":
			return "Completing the duty"
		case "board_rules_submit":
			return "Handing in the rules"
		case "board_profile_propose":
			return "Recording the project's setup"
		case "tools_register":
			return "Registering a tool"
		}
		return "Using " + tool
	}
	return "Using " + server + ": " + tool
}

func oneLine(s string, n int) string {
	if i := strings.IndexByte(s, '\n'); i >= 0 {
		s = s[:i] + " …"
	}
	if len(s) > n {
		s = s[:n] + "…"
	}
	return s
}
