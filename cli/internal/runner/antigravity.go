package runner

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"github.com/altlimit/dutyboard/cli/internal/streamio"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"time"
)

// Antigravity is Google's Antigravity CLI, run headless: `agy --input-format stream-json
// --output-format stream-json`, with the prompt on stdin. Each of these was checked against agy
// 1.5.22, and shapes this file:
//
//   - Headless, a tool that would ask for approval is refused, and by default every command asks. A
//     board's session is given allow rules — every command, the web, its MCP servers' tools — in
//     `--settings`, which adds to the user's own settings.json for the run without saving it: their
//     deny rules still hold. A board that bypasses permissions approves everything instead. Its
//     terminal sandbox is never asked for: it cuts a session off the network, and an approved command
//     runs outside it anyway.
//   - MCP servers are read from the workspace's .agents/mcp_config.json, which the runner writes into
//     the worktree for the session, as Cursor's. It has no envFile and expands no variables, and
//     Antigravity starts a server with its own environment, which every command it runs gets too. So
//     no secret is ever written there: the daemon proxies every board MCP server over
//     `dutyboard mcp --server <name>` using the run token already in the session's environment, and
//     any direct caller passing an un-proxied server with another secret is still skipped here
//     (AntigravitySkipped).
//   - A server in the user's own ~/.gemini/config/mcp_config.json is started in place of a workspace
//     server of the same name, even one it marks disabled.
//   - The prompt goes on stdin as a stream-json message, with the instructions at its top, so neither
//     is on the command line: no limit on its length, and no `pkill -f` matching it.
//   - Its conversation ids are its own, announced in its first event, and kept as "antigravity:<id>".
//   - Effort is part of a model's name (`gemini-4-neon-high`). `--effort` fails the whole session for a
//     model that does not take it, so it is never passed.
type Antigravity struct{}

func (Antigravity) Name() string { return "antigravity" }

// antigravityBinary is Antigravity's CLI: $DUTYBOARD_ANTIGRAVITY, or `agy` on PATH.
func antigravityBinary() string {
	if b := os.Getenv("DUTYBOARD_ANTIGRAVITY"); b != "" {
		return b
	}
	return "agy"
}

// antigravityInstall is the command that installs Antigravity's CLI on this machine.
func antigravityInstall() string {
	if runtime.GOOS == "windows" {
		return "irm https://antigravity.google/cli/install.ps1 | iex"
	}
	return "curl -fsSL https://antigravity.google/cli/install.sh | bash"
}

func (a Antigravity) Check(ctx context.Context) error { return a.Status(ctx).Err() }

// Status finds the CLI and asks it for its models, which it lists only to a machine signed in — with
// Google, or a Gemini API key — and without prompting for anything.
func (Antigravity) Status(ctx context.Context) Status {
	return antigravityStatus.get(ctx, func(ctx context.Context) Status {
		s := Status{Agent: "antigravity", Label: "Antigravity"}
		bin := antigravityBinary()
		if _, err := exec.LookPath(bin); err != nil {
			s.Detail = fmt.Sprintf("Antigravity's CLI is not installed on this machine (%v) — install it (%s) and run `agy` to sign in, or set DUTYBOARD_ANTIGRAVITY", err, antigravityInstall())
			s.Fix = antigravityInstall()
			return s
		}
		s.Installed = true
		cctx, cancel := context.WithTimeout(ctx, 20*time.Second)
		defer cancel()
		if _, err := antigravityCatalog(cctx, bin); err != nil {
			s.SignedIn = no()
			s.Detail = fmt.Sprintf("Antigravity's CLI is not signed in on this machine — run `agy` and sign in with Google, or give it a Gemini API key (%v)", err)
			s.Fix = "agy"
			return s
		}
		s.SignedIn = yes()
		return s
	})
}

// antigravityCatalog runs `agy models`, away from any project, and answers what it printed.
func antigravityCatalog(ctx context.Context, bin string) (string, error) {
	cmd := exec.CommandContext(ctx, bin, "models")
	cmd.Dir = os.TempDir()
	cmd.Env = append(os.Environ(), "NO_COLOR=1", "TERM=dumb")
	cmd.WaitDelay = time.Second
	var stdout, stderr strings.Builder
	cmd.Stdout = streamio.Prefix(&stdout, 256<<10)
	cmd.Stderr = streamio.Prefix(&stderr, 8<<10)
	if err := cmd.Run(); err != nil {
		if why := lastLine(ansiEscape.ReplaceAllString(stderr.String(), "")); why != "" {
			return "", fmt.Errorf("%s", oneLine(why, 200))
		}
		return "", err
	}
	return stdout.String(), nil
}

func antigravityModels(ctx context.Context) ([]Model, error) {
	out, err := antigravityCatalog(ctx, antigravityBinary())
	if err != nil {
		return nil, fmt.Errorf("Antigravity model discovery failed; check sign-in and update the CLI")
	}
	models := parseAntigravityModels(out)
	if len(models) == 0 {
		return nil, fmt.Errorf("Antigravity returned no recognizable models; update the CLI and check again")
	}
	return models, nil
}

var (
	antigravityModelID  = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._:/-]*$`)
	antigravityModelGap = regexp.MustCompile(`\t+|\s{2,}`)
)

// parseAntigravityModels reads `agy models`: a model's id, then its name, a tab between them (spaces
// on a terminal). Its effort is in both, so none is listed apart.
func parseAntigravityModels(output string) []Model {
	models := []Model{}
	seen := map[string]bool{}
	for _, line := range strings.Split(ansiEscape.ReplaceAllString(output, ""), "\n") {
		parts := antigravityModelGap.Split(strings.TrimSpace(line), 2)
		if len(parts) != 2 || !antigravityModelID.MatchString(parts[0]) || seen[parts[0]] {
			continue
		}
		seen[parts[0]] = true
		models = append(models, Model{ID: parts[0], Label: strings.TrimSpace(parts[1]), Efforts: []string{}})
		if len(models) == 200 {
			break
		}
	}
	return models
}

func (a Antigravity) Run(ctx context.Context, j Job) Outcome {
	if err := a.Check(ctx); err != nil {
		return Outcome{Err: err}
	}
	if j.SessionDir != "" {
		defer os.RemoveAll(j.SessionDir)
	}
	restore, err := writeAntigravityMCP(ctx, j)
	if err != nil {
		return Outcome{Err: err}
	}
	defer restore()
	// Where Antigravity keeps its settings, conversations and sign-in.
	j.Sandbox = j.Sandbox.with(j.homePaths(".gemini")...)
	return runProcess(ctx, j, antigravityBinary(), antigravityArgs(j), antigravityInput(j), &antigravityStream{dir: j.Dir, step: -1, mask: j.maskText})
}

const antigravitySessionPrefix = "antigravity:"

// antigravityArgs builds the command line. The prompt is not on it: see antigravityInput.
func antigravityArgs(j Job) []string {
	// A mode of its own, so a user's "auto" (sandboxed commands) or "plan" is not what a duty runs in;
	// slash commands off, so a prompt that starts with "/" is read as the text it is.
	args := []string{"--input-format", "stream-json", "--output-format", "stream-json", "--disable-slash-commands", "--mode", "accept-edits"}
	if j.Resume && strings.HasPrefix(j.SessionID, antigravitySessionPrefix) {
		args = append(args, "--conversation", strings.TrimPrefix(j.SessionID, antigravitySessionPrefix))
	}
	if j.Access.Mode == "bypassPermissions" {
		args = append(args, "--dangerously-skip-permissions")
	} else {
		args = append(args, "--settings", antigravitySettings(j))
	}
	if j.Model != "" {
		args = append(args, "--model", j.Model)
	}
	for _, d := range j.AddDirs {
		args = append(args, "--add-dir", d)
	}
	return args
}

// antigravitySettings is what a session that does not bypass permissions runs with on top of the
// user's own settings: their approval setting replaced by the one that asks — which headless means
// refusing — for what no rule allows, and rules allowing what a duty needs.
func antigravitySettings(j Job) string {
	b, _ := json.Marshal(map[string]any{
		"toolPermission": "request-review",
		"permissions":    map[string]any{"allow": antigravityAllowed(j)},
	})
	return string(b)
}

// antigravityAllowed is every command and web page, and each MCP server's tools: all of them, or the
// ones it lists. A board's extra tools are not among them: they are Claude Code's names.
func antigravityAllowed(j Job) []string {
	out := []string{"command(*)", "read_url(*)"}
	for _, s := range antigravityServers(j) {
		if len(s.Tools) == 0 {
			out = append(out, "mcp("+s.Name+"/*)")
			continue
		}
		for _, t := range s.Tools {
			out = append(out, "mcp("+s.Name+"/"+t+")")
		}
	}
	return out
}

// antigravityInput is the prompt as the one message of a stream-json session, which ends when its
// turn does, since stdin is then closed. Resuming an existing Antigravity conversation omits
// Instructions so the system prompt is not duplicated into conversation history on every turn.
func antigravityInput(j Job) io.Reader {
	resuming := j.Resume && strings.HasPrefix(j.SessionID, antigravitySessionPrefix)
	prompt := j.Prompt
	if j.Instructions != "" && !resuming {
		prompt = j.Instructions + "\n\n---\n\n" + j.Prompt
	}
	line, _ := json.Marshal(map[string]any{"event": "user", "message": map[string]string{"content": prompt}})
	return bytes.NewReader(append(line, '\n'))
}

// antigravityServers are the job's MCP servers an Antigravity session can be given. The daemon leaves
// out a board's that it cannot, and says why on the Machines page; this keeps any that slips through
// out of the worktree.
func antigravityServers(j Job) []MCPServer {
	env := j.Environ()
	out := make([]MCPServer, 0, len(j.MCPServers))
	for _, s := range j.MCPServers {
		if antigravitySecretSkipped(s, env) == "" {
			out = append(out, s)
		}
	}
	return out
}

// antigravitySecretSkipped says why a server's secrets cannot reach it in an Antigravity session, or
// "". env is the session's environment, which Antigravity starts each command server with: a secret
// already there with the same value needs nothing written down. That is the run token, for the
// session's own DutyBoard server; a header for a URL server never is.
func antigravitySecretSkipped(s MCPServer, env []string) string {
	for k, v := range s.Secrets {
		if s.URL != "" || envValue(env, k) != v {
			return "needs a secret, which Antigravity could only be given in the worktree or every command's environment"
		}
	}
	return ""
}

// AntigravityShadowed says why a server name cannot be given to an Antigravity session on this
// machine — because the user's own Antigravity config already defines it — or "".
func AntigravityShadowed(name string) string {
	if antigravityUserServers()[name] {
		return "shares its name with a server in this machine's own Antigravity config, which would start instead"
	}
	return ""
}

// AntigravitySkipped says why a board's MCP server is left out of Antigravity sessions on this
// machine, or "".
func AntigravitySkipped(s MCPServer) string {
	if why := antigravitySecretSkipped(s, nil); why != "" {
		return why
	}
	return AntigravityShadowed(s.Name)
}

// envValue is key's value in env as a process started with it would see it: the last one given.
func envValue(env []string, key string) string {
	value := ""
	for _, kv := range env {
		if k, v, ok := strings.Cut(kv, "="); ok && k == key {
			value = v
		}
	}
	return value
}

// antigravityUserConfig is where the user keeps the MCP servers Antigravity starts in every workspace.
func antigravityUserConfig() string {
	home, _ := os.UserHomeDir()
	return filepath.Join(home, ".gemini", "config", "mcp_config.json")
}

// antigravityUserServers are the names in the user's own MCP config: none when it is missing or
// unreadable, as Antigravity then has none either.
func antigravityUserServers() map[string]bool {
	names := map[string]bool{}
	b, err := os.ReadFile(antigravityUserConfig())
	if err != nil {
		return names
	}
	var config struct {
		Servers map[string]json.RawMessage `json:"mcpServers"`
	}
	_ = json.Unmarshal(b, &config)
	for name := range config.Servers {
		names[name] = true
	}
	return names
}

// writeAntigravityMCP puts the session's MCP servers in the worktree's .agents/mcp_config.json and
// answers how to put things back. A server whose name the user's own config already has would be
// replaced by theirs — for the session's DutyBoard server, a server signed in as someone else — so
// the session is not started at all.
func writeAntigravityMCP(ctx context.Context, j Job) (func(), error) {
	noop := func() {}
	servers := antigravityServers(j)
	if len(servers) == 0 {
		return noop, nil
	}
	theirs := antigravityUserServers()
	f, err := openSessionFile(j.Dir, ".agents/mcp_config.json")
	if err != nil {
		return noop, err
	}
	config, entries, err := f.mcpServers()
	if err != nil {
		return noop, err
	}
	for _, s := range servers {
		if theirs[s.Name] {
			return noop, fmt.Errorf("Antigravity's own MCP config (%s) has a server named %q, which Antigravity would start in place of this session's — rename or remove it there (agy mcp remove %s)", antigravityUserConfig(), s.Name, s.Name)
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
		}
		if len(s.Tools) > 0 {
			entry["enabledTools"] = s.Tools
		}
		entries[s.Name] = entry
	}
	config["mcpServers"] = entries
	data, err := json.MarshalIndent(config, "", "  ")
	if err != nil {
		return noop, err
	}
	return f.write(ctx, data, "Antigravity")
}

// antigravityLimit is how a plan limit reads in Antigravity's errors, once it has stopped retrying.
var antigravityLimit = regexp.MustCompile(`(?i)\b429\b|resource_exhausted|quota|rate limit|usage limit`)

type antigravityStream struct {
	mask func(string) string
	dir  string
	step int // the tool step last described, so its later updates are not described again
}

// Read handles Antigravity's stream-json: init (the conversation id), step_update (a tool starting is
// what it is doing), and result, with the steps headless refused. Tools are read by their parameters'
// names, leniently, so an unknown one costs an activity line and nothing else.
func (s *antigravityStream) Read(line []byte, out *Outcome) string {
	var ev struct {
		Event          string `json:"event"`
		ConversationID string `json:"conversation_id"`
		Step           *struct {
			ConversationID string `json:"conversation_id"`
			Index          int    `json:"step_index"`
			State          string `json:"state"`
			Type           string `json:"step_type"`
			Tool           *struct {
				Name       string         `json:"name"`
				Parameters map[string]any `json:"parameters"`
			} `json:"tool_info"`
		} `json:"step_update"`
		Result *struct {
			ConversationID string `json:"conversation_id"`
			Status         string `json:"status"`
			Response       string `json:"response"`
			Error          string `json:"error"`
			Usage          *struct {
				InputTokens              int64 `json:"input_tokens"`
				CachedInputTokens        int64 `json:"cached_input_tokens"`
				CacheReadInputTokens     int64 `json:"cache_read_input_tokens"`
				CacheCreationInputTokens int64 `json:"cache_creation_input_tokens"`
				OutputTokens             int64 `json:"output_tokens"`
			} `json:"usage"`
			Denied []struct {
				Action string `json:"action"`
				Name   string `json:"display_name"`
			} `json:"denied_actions"`
		} `json:"result"`
	}
	if json.Unmarshal(line, &ev) != nil {
		return ""
	}
	id := ev.ConversationID
	if ev.Step != nil && ev.Step.ConversationID != "" {
		id = ev.Step.ConversationID
	}
	if ev.Result != nil && ev.Result.ConversationID != "" {
		id = ev.Result.ConversationID
	}
	if id != "" {
		out.Session = antigravitySessionPrefix + id
	}
	switch {
	case ev.Event == "step_update" && ev.Step != nil:
		st := ev.Step
		if st.Type != "tool" || st.State != "ACTIVE" || st.Tool == nil || st.Index == s.step {
			return ""
		}
		s.step = st.Index
		return describeAntigravityTool(st.Tool.Name, st.Tool.Parameters, s.dir, s.mask)
	case ev.Event == "result" && ev.Result != nil:
		r := ev.Result
		out.IsError = r.Status != "SUCCESS"
		out.Result = r.Response
		if r.Usage != nil {
			cacheRead := r.Usage.CacheReadInputTokens
			if cacheRead == 0 {
				cacheRead = r.Usage.CachedInputTokens
			}
			out.Usage = Usage{
				InputTokens:       r.Usage.InputTokens,
				CacheReadTokens:   cacheRead,
				CacheCreateTokens: r.Usage.CacheCreationInputTokens,
				OutputTokens:      r.Usage.OutputTokens,
			}
		}
		if out.IsError && r.Error != "" {
			out.Result = r.Error
		}
		if out.IsError && antigravityLimit.MatchString(r.Error) {
			out.Limited = true
		}
		for _, d := range r.Denied {
			out.Denied = append(out.Denied, d.Name+": "+d.Action)
		}
	}
	return ""
}

func describeAntigravityTool(name string, params map[string]any, dir string, mask func(string) string) string {
	str := func(keys ...string) string {
		for _, k := range keys {
			if v, ok := params[k].(string); ok && strings.TrimSpace(v) != "" {
				return activityText(mask, v)
			}
		}
		return ""
	}
	path := func(keys ...string) string {
		p := str(keys...)
		if r, err := filepath.Rel(dir, p); err == nil && p != "" && !strings.HasPrefix(r, "..") {
			return filepath.ToSlash(r)
		}
		return p
	}
	switch name {
	case "run_command":
		return "Running `" + oneLine(str("CommandLine"), 90) + "`"
	case "read_file", "view_file", "view_file_outline", "view_code_item":
		return strings.TrimSpace("Reading " + path("Path", "AbsolutePath", "File"))
	case "write_file", "write_to_file", "edit_file", "replace_file_content", "multi_replace_file_content", "sed_file", "notebook_edit":
		return strings.TrimSpace("Editing " + path("Path", "TargetFile", "AbsolutePath"))
	case "list_dir":
		return strings.TrimSpace("Looking in " + path("DirectoryPath", "Path"))
	case "grep_search", "find_by_name":
		return "Searching for " + oneLine(str("Query", "Pattern"), 80)
	case "search_web":
		return "Searching the web for " + oneLine(str("query", "Query"), 80)
	case "read_url_content", "open_browser_url":
		return "Reading " + oneLine(str("Url", "url", "URL"), 90)
	case "update_steps", "manage_task":
		return "Planning"
	case "call_mcp_tool":
		return DescribeMCPTool(str("ServerName"), str("ToolName"))
	}
	if name != "" {
		return "Using " + name
	}
	return ""
}
