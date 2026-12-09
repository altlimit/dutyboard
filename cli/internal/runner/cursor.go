package runner

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"time"
)

// Cursor is Cursor's agent CLI, run headless: `cursor-agent -p --output-format stream-json`.
//
// Its CLI takes no MCP config and no extra instructions on the command line, which shapes this file:
//
//   - MCP servers are read from the workspace's `.cursor/mcp.json`. The runner writes one into the
//     worktree for the session — hidden from git, and put back as it was afterwards — naming each
//     server's secrets by an `envFile` kept in the session's own folder, never in the worktree. A URL
//     server's secret would have to be a literal header in that file, so such a server is left out.
//   - The duty's instructions go at the top of the prompt.
//   - Its session ids are its own, announced in its first event, and kept as "cursor:<id>".
//
// It also loads the MCP servers in the user's own ~/.cursor/mcp.json; unlike Claude Code, it has no
// switch to use only the board's.
type Cursor struct{}

func (Cursor) Name() string { return "cursor" }

// cursorBinary is Cursor's agent: $DUTYBOARD_CURSOR, else `cursor-agent`, else `agent` on PATH.
func cursorBinary() string {
	if b := os.Getenv("DUTYBOARD_CURSOR"); b != "" {
		return b
	}
	if _, err := exec.LookPath("cursor-agent"); err == nil {
		return "cursor-agent"
	}
	return "agent"
}

func (c Cursor) Check(ctx context.Context) error { return c.Status(ctx).Err() }

// Status finds the CLI and asks it whether it is signed in (or has CURSOR_API_KEY).
func (Cursor) Status(ctx context.Context) Status {
	return cursorStatus.get(ctx, func(ctx context.Context) Status {
		s := Status{Agent: "cursor", Label: "Cursor"}
		bin := cursorBinary()
		if _, err := exec.LookPath(bin); err != nil {
			s.Detail = fmt.Sprintf("Cursor's agent CLI is not installed on this machine (%v) — install it (curl https://cursor.com/install -fsS | bash) and run `cursor-agent login`, or set DUTYBOARD_CURSOR", err)
			s.Fix = "curl https://cursor.com/install -fsS | bash"
			return s
		}
		s.Installed = true
		if os.Getenv("CURSOR_API_KEY") != "" {
			s.SignedIn = yes()
			return s
		}
		cctx, cancel := context.WithTimeout(ctx, 20*time.Second)
		defer cancel()
		out, err := exec.CommandContext(cctx, bin, "status", "--format", "json").Output()
		var st struct {
			IsAuthenticated bool `json:"isAuthenticated"`
		}
		if err != nil || json.Unmarshal(bytes.TrimSpace(out), &st) != nil || !st.IsAuthenticated {
			s.SignedIn = no()
			s.Detail = "Cursor's agent CLI is not signed in on this machine — run `cursor-agent login`, or set CURSOR_API_KEY"
			s.Fix = bin + " login"
			return s
		}
		s.SignedIn = yes()
		return s
	})
}

func (c Cursor) Run(ctx context.Context, j Job) Outcome {
	if err := c.Check(ctx); err != nil {
		return Outcome{Err: err}
	}
	// Before the MCP config: a session that cannot start still leaves no secrets behind.
	if j.SessionDir != "" {
		defer os.RemoveAll(j.SessionDir)
	}
	restore, err := writeCursorMCP(ctx, j)
	if err != nil {
		return Outcome{Err: err}
	}
	defer restore()
	// Where Cursor's CLI keeps its settings, conversations and sign-in.
	j.Sandbox = j.Sandbox.with(j.homePaths(".cursor", filepath.Join(".config", "cursor"))...)
	return runProcess(ctx, j, cursorBinary(), cursorArgs(j), cursorInput(j), &cursorStream{dir: j.Dir, mask: j.maskText})
}

const cursorSessionPrefix = "cursor:"

// cursorArgs builds the command line. The prompt is not on it: see cursorInput.
func cursorArgs(j Job) []string {
	args := []string{"-p", "--output-format", "stream-json", "--trust", "--approve-mcps", "--workspace", j.Dir}
	resuming := j.Resume && strings.HasPrefix(j.SessionID, cursorSessionPrefix)
	if resuming {
		args = append(args, "--resume", strings.TrimPrefix(j.SessionID, cursorSessionPrefix))
	}
	// Nobody is there to approve a command: run them, as the other agents do. A board that bypasses
	// permissions also turns Cursor's sandbox off.
	args = append(args, "--force")
	if j.Access.Mode == "bypassPermissions" {
		args = append(args, "--sandbox", "disabled")
	}
	if model := j.Model; model != "" {
		if j.Effort != "" && !strings.Contains(model, "[") {
			model += "[effort=" + codexEffort(j.Effort) + "]"
		}
		args = append(args, "--model", model)
	}
	for _, d := range j.AddDirs {
		args = append(args, "--add-dir", d)
	}
	return args
}

// cursorInput is the prompt sent on stdin, with the instructions first on a new conversation
// (omitted when resuming an existing Cursor session so instructions are not duplicated into the
// conversation history).
func cursorInput(j Job) io.Reader {
	resuming := j.Resume && strings.HasPrefix(j.SessionID, cursorSessionPrefix)
	prompt := j.Prompt
	if j.Instructions != "" && !resuming {
		prompt = j.Instructions + "\n\n---\n\n" + j.Prompt
	}
	return strings.NewReader(prompt)
}

// cursorServerSkipped says why a server cannot be given to a Cursor session, or "".
func cursorServerSkipped(s MCPServer) string {
	if s.URL != "" && len(s.Secrets) > 0 {
		return "Cursor can only take a URL server's secret as a header written into the worktree"
	}
	return ""
}

// writeCursorMCP puts the session's MCP servers in the worktree's .cursor/mcp.json and answers how to
// put things back. A config the repository already has keeps its own servers, with the session's
// added; git is told to look away from the file for the session, so the work can still be integrated.
func writeCursorMCP(ctx context.Context, j Job) (func(), error) {
	noop := func() {}
	if len(j.MCPServers) == 0 {
		return noop, nil
	}
	if j.SessionDir == "" {
		return noop, fmt.Errorf("a Cursor session with MCP servers needs a SessionDir for their secrets")
	}
	// The repository's own config is read first: one that cannot be merged into stops the session
	// before any secret is written down.
	f, err := openSessionFile(j.Dir, ".cursor/mcp.json")
	if err != nil {
		return noop, err
	}
	config, servers, err := f.mcpServers()
	if err != nil {
		return noop, err
	}
	if err := os.MkdirAll(j.SessionDir, 0o700); err != nil {
		return noop, err
	}
	for _, s := range j.MCPServers {
		if cursorServerSkipped(s) != "" {
			continue
		}
		entry := map[string]any{}
		if s.URL != "" {
			entry["url"] = s.URL
		} else {
			entry["command"] = s.Command
			entry["args"] = append([]string{}, s.Args...)
			if len(s.Env) > 0 {
				entry["env"] = s.Env
			}
			if len(s.Secrets) > 0 {
				file := filepath.Join(j.SessionDir, "mcp-"+s.Name+".env")
				var b strings.Builder
				for _, k := range sortedKeys(s.Secrets) {
					fmt.Fprintf(&b, "%s=%s\n", k, strings.ReplaceAll(s.Secrets[k], "\n", ""))
				}
				if err := os.WriteFile(file, []byte(b.String()), 0o600); err != nil {
					return noop, err
				}
				entry["envFile"] = file
			}
		}
		if len(s.Tools) > 0 {
			entry["enabledTools"] = s.Tools
		}
		servers[s.Name] = entry
	}
	config["mcpServers"] = servers
	data, err := json.MarshalIndent(config, "", "  ")
	if err != nil {
		return noop, err
	}
	return f.write(ctx, data, "Cursor")
}

// cursorLimit is how a plan limit reads in Cursor's errors.
var cursorLimit = regexp.MustCompile(`(?i)usage limit|rate limit|out of (fast )?requests|quota`)

type cursorStream struct {
	mask func(string) string
	dir  string
}

// Read handles Cursor's stream-json: system/init (the session id), tool_call started (what it is
// doing), and result. Tool calls are an object with one key naming the tool — `shellToolCall`,
// `readToolCall` — read leniently, so an unknown one costs an activity line and nothing else.
func (s *cursorStream) Read(line []byte, out *Outcome) string {
	var ev struct {
		Type      string                     `json:"type"`
		Subtype   string                     `json:"subtype"`
		SessionID string                     `json:"session_id"`
		IsError   bool                       `json:"is_error"`
		Result    string                     `json:"result"`
		ToolCall  map[string]json.RawMessage `json:"tool_call"`
	}
	if json.Unmarshal(line, &ev) != nil {
		return ""
	}
	if ev.SessionID != "" {
		out.Session = cursorSessionPrefix + ev.SessionID
	}
	switch ev.Type {
	case "result":
		out.Result, out.IsError = ev.Result, ev.IsError
		if ev.IsError && cursorLimit.MatchString(ev.Result) {
			out.Limited = true
		}
	case "tool_call":
		if ev.Subtype == "started" {
			return describeCursorTool(ev.ToolCall, s.dir, s.mask)
		}
	}
	return ""
}

func describeCursorTool(call map[string]json.RawMessage, dir string, mask func(string) string) string {
	keys := make([]string, 0, len(call))
	for k := range call {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	for _, key := range keys {
		var body struct {
			Args map[string]any `json:"args"`
		}
		_ = json.Unmarshal(call[key], &body)
		str := func(names ...string) string {
			for _, n := range names {
				if v, ok := body.Args[n].(string); ok && strings.TrimSpace(v) != "" {
					return activityText(mask, v)
				}
			}
			return ""
		}
		rel := func(p string) string {
			if r, err := filepath.Rel(dir, p); err == nil && !strings.HasPrefix(r, "..") {
				return filepath.ToSlash(r)
			}
			return p
		}
		switch strings.TrimSuffix(key, "ToolCall") {
		case "shell":
			return "Running `" + oneLine(str("command"), 90) + "`"
		case "read":
			return "Reading " + rel(str("path", "filePath"))
		case "edit", "write", "delete":
			return "Editing " + rel(str("path", "filePath"))
		case "grep", "glob", "semSearch", "codebaseSearch":
			return "Searching for " + oneLine(str("pattern", "globPattern", "query"), 80)
		case "ls":
			return "Looking in " + rel(str("path"))
		case "webSearch":
			return "Searching the web for " + oneLine(str("query", "searchTerm"), 80)
		case "fetch":
			return "Reading " + oneLine(str("url"), 90)
		case "updateTodos", "todos", "createPlan":
			return "Planning"
		case "mcp":
			server := str("providerIdentifier", "serverName", "server")
			tool := str("toolName", "name", "tool")
			return DescribeMCPTool(server, strings.TrimPrefix(tool, server+"-"))
		}
		if key != "" {
			return "Using " + strings.TrimSuffix(key, "ToolCall")
		}
	}
	return ""
}
