// Package runner starts the agent that does a duty. An Agent is one coding agent — Claude Code today
// — and a Job says what a session needs in terms that are not any one agent's: the worktree, the
// prompt, the MCP servers, what it may do. Each agent turns a Job into its own command line and reads
// its own output back into an Outcome, so the daemon never learns an agent's flags or event format.
package runner

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"sort"
	"strings"
	"time"

	"github.com/altlimit/dutyboard/cli/internal/redact"
	"github.com/altlimit/dutyboard/cli/internal/sandbox"
	"github.com/altlimit/dutyboard/cli/internal/streamio"
)

// Agent is a coding agent the runner can start.
type Agent interface {
	// Name is how a board names it in `runner.agent`.
	Name() string
	// Status says whether this machine has it installed and signed in, remembering the answer for a
	// few minutes. ForgetChecks makes the next call ask again.
	Status(ctx context.Context) Status
	// Check is Status as an error: nil when this machine can run it.
	Check(ctx context.Context) error
	// Run works one session to its end.
	Run(ctx context.Context, j Job) Outcome
}

// DefaultAgent is the agent a board that names none gets.
const DefaultAgent = "claude-code"

var agents = map[string]Agent{
	DefaultAgent:  Claude{},
	"codex":       Codex{},
	"cursor":      Cursor{},
	"antigravity": Antigravity{},
}

// For answers the agent a board names, "" being the default.
func For(name string) (Agent, error) {
	if name == "" {
		name = DefaultAgent
	}
	if a, ok := agents[name]; ok {
		return a, nil
	}
	return nil, fmt.Errorf("this version of dutyboard cannot run the %q agent (it knows %s)", name, strings.Join(Names(), ", "))
}

// Names are the agents this build can run.
func Names() []string {
	out := make([]string, 0, len(agents))
	for n := range agents {
		out = append(out, n)
	}
	sort.Strings(out)
	return out
}

// Job is one session.
type Job struct {
	Dir          string // the duty's worktree; the session runs in it
	Prompt       string // the duty
	Instructions string // how to work a duty, the rules and the project, added to the agent's own
	SessionID    string // a UUID; with Resume, the conversation to continue
	Resume       bool
	Name         string // a label for the session, where the agent keeps one
	Model        string // the board's choice, in the agent's terms; "" for the agent's default
	NativeEffort bool   // effort came from this CLI's model catalog
	Effort       string
	// SessionDir is a private folder for the session's own files (an MCP config, say). The agent may
	// write there; the runner removes it when the session ends.
	SessionDir string
	MCPServers []MCPServer
	Access     Access
	AddDirs    []string // folders outside the worktree the session may read, such as the board's local files
	// Writable are folders outside the worktree a sandboxed agent must be able to write: the
	// repository's git data (a worktree's commits land there), the tools folder.
	Writable []string
	// Sandbox, when set, keeps the agent and everything it starts from writing anywhere else than the
	// paths it names and the agent's own state.
	Sandbox *Sandbox
	// Inherit is the environment the session starts from, Env added after it; nil is this process's
	// own. The daemon gives its own without what leads to its home.
	Inherit []string
	Env     []string
	// Mark is an entry of Env unique to this session. Stopping the session also stops every process
	// carrying it, wherever it has got to.
	Mark string
	// Hook is a command an agent that runs hooks runs after each tool it uses and before it stops, in
	// the session's environment: what a person has written on the duty since is put before the agent
	// then (see HookReply). An agent without hooks hears it from the board's tools instead.
	Hook    []string
	Log     io.Writer // the agent's raw output, one event per line
	Timeout time.Duration
	// OnActivity receives a short line each time the agent starts something: "Editing
	// src/ui/pause.gd", "Running `npm test`". Called from the reading goroutine; keep it cheap.
	OnActivity func(string)
	// OnText receives what the agent writes as it goes — "text" between its steps, and "thinking" where
	// the agent shows it — for a chat's live trail. Agents that do not stream it say nothing.
	OnText func(kind, text string)
	// SecretMasker supplies the current run's matcher before diagnostics and activity are shortened.
	SecretMasker func() *redact.Masker
}

func (j Job) maskText(s string) string {
	if j.SecretMasker == nil {
		return s
	}
	return j.SecretMasker().String(s)
}

func activityText(mask func(string) string, s string) string {
	if mask != nil {
		s = mask(s)
	}
	return strings.TrimSpace(s)
}

// MCPServer is one MCP server a session is connected to: a command the agent starts (stdio), or a
// URL it connects to (HTTP).
type MCPServer struct {
	Name    string
	Command string
	Args    []string
	Env     map[string]string // plain settings, for a command
	URL     string
	// Secrets are credentials: environment variables for a command, headers for a URL. Kept apart
	// from Env so an agent can keep them off its command line.
	Secrets map[string]string
	// Tools are the server's tools the session may call without asking; empty allows them all.
	Tools []string
}

// Sandbox is how a session is kept to writing its own folders (package sandbox): Exe, a dutyboard,
// starts the agent restricted to writing Write.
type Sandbox struct {
	Exe   string
	Write []string
}

// with is s, with paths added: an agent's own state, which it writes as it works. Nil stays nil.
func (s *Sandbox) with(paths ...string) *Sandbox {
	if s == nil {
		return nil
	}
	return &Sandbox{Exe: s.Exe, Write: append(slices.Clone(s.Write), paths...)}
}

// command is the command line that runs bin with args in the sandbox. bin is found on this process's
// PATH, as exec.Command would find it unsandboxed.
func (s *Sandbox) command(bin string, args []string) (string, []string, error) {
	path, err := exec.LookPath(bin)
	if err != nil {
		return "", nil, err
	}
	argv := sandbox.Wrap(s.Exe, s.Write, append([]string{path}, args...))
	return argv[0], argv[1:], nil
}

// homePaths are paths in the home folder the job's agent has: $HOME in the environment it starts with.
func (j Job) homePaths(rel ...string) []string {
	home := sandbox.Getenv(j.Environ(), "HOME")
	if home == "" {
		return nil
	}
	out := make([]string, len(rel))
	for i, r := range rel {
		out[i] = filepath.Join(home, r)
	}
	return out
}

// Access is what a session may do without asking, which headless is everything it may do at all.
// The default — edit files in the worktree, run commands, read the web, and use its MCP servers — is
// each agent's to express.
type Access struct {
	// Mode is a board's permission mode, in its agent's terms; "" is the default above.
	Mode string
	// Tools are more of the agent's own tools a board allows, on top of the default.
	Tools []string
	// ReadOnly keeps a session from changing files, by the agent's own means, where the machine's sandbox
	// does not: a chat (docs/design/chats.md). Claude Code gets reading tools only, Codex its read-only
	// sandbox. Cursor and Antigravity have no such means, and the daemon does not ask them.
	ReadOnly bool
}

// Usage is the token count reported by an agent CLI for one session, when available.
type Usage struct {
	InputTokens       int64 `json:"input_tokens,omitempty"`
	CacheReadTokens   int64 `json:"cache_read_tokens,omitempty"`
	CacheCreateTokens int64 `json:"cache_create_tokens,omitempty"`
	OutputTokens      int64 `json:"output_tokens,omitempty"`
}

// Empty reports whether no token counts were reported.
func (u Usage) Empty() bool {
	return u.InputTokens == 0 && u.CacheReadTokens == 0 && u.CacheCreateTokens == 0 && u.OutputTokens == 0
}

// Outcome is how a session ended. Whether the duty was done is not in here: that is asked of the
// board afterwards, because what the agent says about its work is not what the board says.
type Outcome struct {
	Err      error
	TimedOut bool
	Canceled bool
	// Limited is the agent's plan limit, hit; ResetsAt is when it lifts (zero when not said).
	Limited  bool
	ResetsAt time.Time
	// SessionNotFound means Resume was requested for a SessionID the agent no longer has (e.g. a
	// previous attempt failed before writing its conversation, or the local store was cleared).
	SessionNotFound bool
	Result          string
	IsError         bool
	Cost            float64
	Usage           Usage
	Session         string
	// Denied is each tool call the permission rules refused, as "Tool: input".
	Denied []string
}

// stream reads an agent's output, a line at a time, into the Outcome, and says what the agent just
// started doing ("" for a line that is not the start of something).
// outputGrace is how long a stopped agent's output is waited for: longer than killGrace, so anything
// still holding it has already been told twice.
const outputGrace = 15 * time.Second

type stream interface {
	Read(line []byte, out *Outcome) (activity string)
}

// texter is a stream that can also say what the agent wrote on a line: its text, or its thinking.
type texter interface {
	Text(line []byte) (kind, text string)
}

// runProcess runs an agent's command in the job's worktree until it exits, the job times out or the
// context ends, feeding each line of its output to s. Shared by every agent: what differs between
// them is the command and the reading, not keeping a process and its children in hand.
func runProcess(ctx context.Context, j Job, bin string, args []string, stdin io.Reader, s stream) Outcome {
	runCtx := ctx
	var cancel context.CancelFunc
	if j.Timeout > 0 {
		runCtx, cancel = context.WithTimeout(ctx, j.Timeout)
		defer cancel()
	}

	name := filepath.Base(bin)
	if j.Sandbox != nil {
		var err error
		if bin, args, err = j.Sandbox.command(bin, args); err != nil {
			return Outcome{Err: err}
		}
	}
	cmd := exec.Command(bin, args...)
	cmd.Dir = j.Dir
	cmd.Env = j.Environ()
	cmd.Stdin = stdin
	// Something the agent left behind holding its stderr must not keep Wait from returning.
	cmd.WaitDelay = outputGrace
	isolate(cmd)
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return Outcome{Err: err}
	}
	var stderr strings.Builder
	cmd.Stderr = streamio.Prefix(&stderr, 8000)
	var safeStderr *redact.Writer
	if j.SecretMasker != nil {
		// The matcher must see the whole stream. A byte limit applied first can cut a secret in two.
		safeStderr = redact.NewWriter(cmd.Stderr, j.SecretMasker)
		cmd.Stderr = safeStderr
	}
	if err := cmd.Start(); err != nil {
		return Outcome{Err: err}
	}

	// The context is watched here rather than by exec.CommandContext, because the agent starts
	// children of its own — a test run, a dev server, an MCP server — and killing only the parent
	// would leave them running with nobody to stop them.
	stopped := make(chan struct{})
	go func() {
		select {
		case <-runCtx.Done():
			killTree(cmd, j.Mark)
			// Whatever got away and still holds the agent's stdout would keep the read below waiting for ever.
			select {
			case <-stopped:
			case <-time.After(outputGrace):
				_ = stdout.Close()
			}
		case <-stopped:
		}
	}()

	out := Outcome{Session: j.SessionID}
	sc := bufio.NewScanner(stdout)
	sc.Buffer(make([]byte, 1<<20), 16<<20)
	for sc.Scan() {
		line := sc.Bytes()
		if j.Log != nil {
			j.Log.Write(line)
			j.Log.Write([]byte("\n"))
		}
		if a := s.Read(line, &out); a != "" && j.OnActivity != nil {
			j.OnActivity(a)
		}
		if t, ok := s.(texter); ok && j.OnText != nil {
			if kind, text := t.Text(line); text != "" {
				j.OnText(kind, text)
			}
		}
	}
	err = cmd.Wait()
	if safeStderr != nil {
		if flushErr := safeStderr.Close(); flushErr != nil {
			err = errors.Join(err, flushErr)
		}
	}
	close(stopped)
	if runCtx.Err() != nil {
		// Before this returns: what happens next is often removing the folder these are running in.
		finishOff(cmd, j.Mark)
	}

	switch {
	case errors.Is(runCtx.Err(), context.DeadlineExceeded) && ctx.Err() == nil:
		out.TimedOut = true
	case ctx.Err() != nil:
		out.Canceled = true
	case err != nil && !out.Limited && !errors.Is(err, exec.ErrWaitDelay):
		out.Err = fmt.Errorf("%s exited: %w: %s%s", name, err, strings.TrimSpace(stderr.String()), killedHint(err))
	}
	return out
}

// Environ is the environment a job's agent starts with: what it inherits, then its own. Of a variable
// set twice, the agent sees the later value.
func (j Job) Environ() []string {
	inherit := j.Inherit
	if inherit == nil {
		inherit = os.Environ()
	}
	return append(slices.Clone(inherit), j.Env...)
}

// killedHint explains an agent that died of a signal the runner did not send — its own stops are
// reported as a timeout or a cancellation instead. The usual cause is a command in the session that
// matched the agent's own process: `pkill -f` or `pgrep -f` on text that appears in its prompt.
func killedHint(err error) string {
	var exit *exec.ExitError
	if !errors.As(err, &exit) {
		return ""
	}
	code := exit.ExitCode()
	if code == 143 || code == 137 || code == -1 {
		return " — it was killed by something on this machine, not by the runner: often a command in the session (pkill -f, or a script's cleanup) matched the agent's own process, whose command line carries the whole prompt"
	}
	return ""
}
