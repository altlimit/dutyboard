// Package board is DutyBoard's API as a machine sees it: pairing, its links, the batched poll, and
// the duty calls it makes on a board it is linked to.
package board

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"
)

// Client is one DutyBoard function, reached with this machine's key.
type Client struct {
	Server string // e.g. https://k3x9-fn.altengine.app/board
	Key    string // dbm_…
	HTTP   *http.Client
	// Origin is sent as x-dutyboard-origin, so the daemon can tell its own writes' echoes apart from
	// everyone else's on a board channel.
	Origin string
	// Version is this binary's, sent on every call. The board records the version a machine is
	// running now rather than the one it happened to pair with, which is what makes "that machine
	// is three releases behind" something a person can see instead of guess.
	Version string
}

// GuardsHeader goes on every call, naming what this dutyboard's bridge guards for its sessions. A
// board trusts it for the request it is on and no longer: what a machine last reported is still
// stored after the machine is rolled back to a dutyboard that guards none of it, and nothing a
// session writes reaches a header.
const GuardsHeader = "x-dutyboard-guards"

// Guards are the session tools this bridge signs and scopes: duty_set_blocker ("duty_links", the key
// of the readiness item that says the same).
const Guards = "duty_links"

// New is a client for server with key.
func New(server, key string) *Client {
	return &Client{Server: strings.TrimRight(server, "/"), Key: key, HTTP: &http.Client{Timeout: time.Minute}}
}

// Error is DutyBoard's error envelope.
type Error struct {
	Status  int
	Code    string          `json:"code"`
	Message string          `json:"message"`
	Details json.RawMessage `json:"details"`
}

func (e *Error) Error() string { return fmt.Sprintf("%d %s: %s", e.Status, e.Code, e.Message) }

// IsStatus reports whether err is a DutyBoard error with this status.
func IsStatus(err error, status int) bool {
	var e *Error
	return errors.As(err, &e) && e.Status == status
}

// Call POSTs body to path, naming board when it is not empty, and decodes the answer into out.
func (c *Client) Call(ctx context.Context, path, board string, body, out any) error {
	if body == nil {
		body = map[string]any{}
	}
	b, err := json.Marshal(body)
	if err != nil {
		return err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.Server+path, bytes.NewReader(b))
	if err != nil {
		return err
	}
	req.Header.Set("content-type", "application/json")
	if c.Key != "" {
		req.Header.Set("authorization", "Bearer "+c.Key)
	}
	if board != "" {
		req.Header.Set("x-dutyboard-board", board)
	}
	if c.Origin != "" {
		req.Header.Set("x-dutyboard-origin", c.Origin)
	}
	if c.Version != "" {
		req.Header.Set("x-dutyboard-version", c.Version)
	}
	req.Header.Set(GuardsHeader, Guards)
	res, err := c.HTTP.Do(req)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	raw, err := io.ReadAll(io.LimitReader(res.Body, 16<<20))
	if err != nil {
		return err
	}
	if res.StatusCode >= 300 {
		var env struct {
			Error Error `json:"error"`
		}
		_ = json.Unmarshal(raw, &env)
		env.Error.Status = res.StatusCode
		if env.Error.Message == "" {
			env.Error.Message = strings.TrimSpace(string(raw))
		}
		return &env.Error
	}
	if out == nil {
		return nil
	}
	return json.Unmarshal(raw, out)
}

// RawMCP forwards one JSON-RPC message to the hosted MCP endpoint for board and returns the raw
// answer (nil for a notification, which the server answers 202 with no body). It goes with the
// guards header, so msg must be what the bridge decoded and checked, written out again — never the
// bytes a session sent, which the board could read as something else.
func (c *Client) RawMCP(ctx context.Context, board string, msg []byte) ([]byte, error) {
	return c.rawMCP(ctx, "/mcp", "x-dutyboard-board", board, msg)
}

// rawMCP posts one JSON-RPC message to path, with header name set to value.
func (c *Client) rawMCP(ctx context.Context, path, name, value string, msg []byte) ([]byte, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.Server+path, bytes.NewReader(msg))
	if err != nil {
		return nil, err
	}
	req.Header.Set("content-type", "application/json")
	req.Header.Set("accept", "application/json")
	req.Header.Set("authorization", "Bearer "+c.Key)
	req.Header.Set(name, value)
	if c.Origin != "" {
		req.Header.Set("x-dutyboard-origin", c.Origin)
	}
	if c.Version != "" {
		req.Header.Set("x-dutyboard-version", c.Version)
	}
	req.Header.Set(GuardsHeader, Guards)
	res, err := c.HTTP.Do(req)
	if err != nil {
		return nil, err
	}
	defer res.Body.Close()
	raw, err := io.ReadAll(io.LimitReader(res.Body, 16<<20))
	if err != nil {
		return nil, err
	}
	if res.StatusCode == http.StatusAccepted {
		return nil, nil
	}
	if res.StatusCode >= 300 {
		return nil, fmt.Errorf("mcp: %s: %s", res.Status, strings.TrimSpace(string(raw)))
	}
	return raw, nil
}

// --- pairing ------------------------------------------------------------------------------

// Pairing is a started device flow.
type Pairing struct {
	DeviceCode string `json:"device_code"`
	UserCode   string `json:"user_code"`
	ExpiresIn  int    `json:"expires_in"`
	Interval   int    `json:"interval"`
	VerifyPath string `json:"verify_path"`
	ConsoleURL string `json:"console_url"`
}

// Paired is what the poll that finds a pairing approved hands over, once.
type Paired struct {
	Status      string `json:"status"`
	MachineKey  string `json:"machine_key"`
	MachineID   string `json:"machine_id"`
	Name        string `json:"name"`
	AgentPrefix string `json:"agent_prefix"`
	OwnerName   string `json:"owner_name"`
}

// StartPairing begins a device flow for a machine called name.
func (c *Client) StartPairing(ctx context.Context, name, os, arch, version string) (*Pairing, error) {
	var p Pairing
	return &p, c.Call(ctx, "/connect/start", "", map[string]any{"name": name, "os": os, "arch": arch, "cli_version": version}, &p)
}

// WaitForApproval polls until the pairing is approved, denied or expires.
func (c *Client) WaitForApproval(ctx context.Context, p *Pairing) (*Paired, error) {
	interval := time.Duration(p.Interval) * time.Second
	if interval <= 0 {
		interval = 3 * time.Second
	}
	for {
		var out Paired
		err := c.Call(ctx, "/connect/poll", "", map[string]any{"device_code": p.DeviceCode}, &out)
		if IsStatus(err, 404) {
			return nil, errors.New("the pairing code expired before anyone approved it — run again for a new one")
		}
		if err != nil {
			return nil, err
		}
		switch out.Status {
		case "approved":
			return &out, nil
		case "denied":
			return nil, errors.New("the pairing was denied in the console")
		}
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-time.After(interval):
		}
	}
}

// --- the machine's own view ---------------------------------------------------------------

// Profile is a board's profile, as the daemon uses it. Unknown fields are ignored.
type Profile struct {
	// Workspace is "files" for a board of one-off tasks with no repository, "service" for an account
	// run through the board's MCP servers (no repository either); "" or "repo" otherwise.
	Workspace     string   `json:"workspace"`
	Type          string   `json:"type"`
	Description   string   `json:"description"`
	RepoURL       string   `json:"repo_url"`
	DefaultBranch string   `json:"default_branch"`
	TestCommand   string   `json:"test_command"`
	Stack         []string `json:"stack"`
	Toolchain     []struct {
		Name    string `json:"name"`
		Version string `json:"version"`
		Why     string `json:"why"`
	} `json:"toolchain"`
	Deploy Deploy `json:"deploy"`
	Git    struct {
		Mode        string `json:"mode"`
		AuthorName  string `json:"author_name"`
		AuthorEmail string `json:"author_email"`
		SSHCommand  string `json:"ssh_command"`
	} `json:"git"`
	Worktree   WorktreeSettings `json:"worktree"`
	MCPServers []MCPServer      `json:"mcp_servers"`
	// Repos are the board's repositories besides its main one, above.
	Repos []Repo `json:"repos"`
	// Secrets are the credentials the board names, never their values. A board from before them sends
	// none. Read them through BoardView.DeclaredSecrets, which keeps only what this machine may hold.
	Secrets []BoardSecret `json:"secrets"`
}

// WorktreeSettings are how a fresh checkout of a repository is made ready to work in.
type WorktreeSettings struct {
	Prep       string   `json:"prep"`
	PrepInputs []string `json:"prep_inputs"`
	Cache      []string `json:"cache"`
	Copy       []string `json:"copy"`
}

// Repo is one of a board's other repositories.
type Repo struct {
	Name          string           `json:"name"`
	RepoURL       string           `json:"repo_url"`
	DefaultBranch string           `json:"default_branch"`
	TestCommand   string           `json:"test_command"`
	Worktree      WorktreeSettings `json:"worktree"`
	Deploy        Deploy           `json:"deploy"`
}

// Deploy is how a repository ships.
type Deploy struct {
	Method     string   `json:"method"`
	Workflow   string   `json:"workflow"`
	Workflows  []string `json:"workflows,omitempty"`
	Branch     string   `json:"branch"`
	Command    string   `json:"command"`
	CheckAfter bool     `json:"check_after"`
	CheckNote  string   `json:"check_note"`
	Secrets    []string `json:"secrets"`
	// AltengineInstances are names a board allowed before targets had a kind: either kind of deploy.
	AltengineInstances []string          `json:"altengine_instances"`
	AltengineTargets   []AltengineTarget `json:"altengine_targets"`
}

// WatchesCI reports whether the daemon should watch CI after a push.
func (d Deploy) WatchesCI() bool {
	return d.Method == "ci" || d.Method == "ci-dispatch"
}

// Watched returns the workflow files to follow, including on boards with the legacy field only.
func (d Deploy) Watched() []string {
	if len(d.Workflows) > 0 {
		return d.Workflows
	}
	if d.Workflow != "" {
		return []string{d.Workflow}
	}
	return nil
}

// AltengineTarget is an instance a board's sessions may deploy to, and as what.
type AltengineTarget struct {
	Kind     string `json:"kind"` // "static" or "functions"; "" for a plain name, which allows either
	Instance string `json:"instance"`
}

// Targets are every altengine deploy target, the plain names among them with no kind.
func (d Deploy) Targets() []AltengineTarget {
	out := append([]AltengineTarget{}, d.AltengineTargets...)
	for _, name := range d.AltengineInstances {
		out = append(out, AltengineTarget{Instance: name})
	}
	return out
}

// Describe is one target as a person reads it: "static site cadence".
func (t AltengineTarget) Describe() string {
	switch t.Kind {
	case "static":
		return "static site " + t.Instance
	case "functions":
		return "functions instance " + t.Instance
	}
	return t.Instance + " (static or functions)"
}

// MCPServer is an MCP server a board's sessions are connected to. Nothing in it is secret: Secrets
// only names the environment variables (for a command) or headers (for a URL) whose values each
// machine keeps.
type MCPServer struct {
	Name    string            `json:"name"`
	Command string            `json:"command"`
	Args    []string          `json:"args"`
	URL     string            `json:"url"`
	Env     map[string]string `json:"env"`
	Secrets []string          `json:"secrets"`
	Tools   []string          `json:"tools"`
	Note    string            `json:"note"`
}

// Runner is a board's runner settings.
type AgentOption struct {
	Agent  string `json:"agent"`
	Model  string `json:"model"`
	Effort string `json:"effort"`
}

// Choices uses this machine's saved order when inherited. Nil or empty machine
// availability enables nothing; legacy boards retain their single-agent behavior.
func (r *Runner) Choices(enabled []AgentOption) []AgentOption {
	if r != nil && r.UseMachineDefaults {
		return enabled
	}
	if r == nil {
		return []AgentOption{{Agent: "claude-code"}}
	}
	if r.Options != nil {
		return r.Options
	}
	agent := r.Agent
	if agent == "" {
		agent = "claude-code"
	}
	return []AgentOption{{Agent: agent, Model: r.Model, Effort: r.Effort}}
}

// AvailableChoices applies the machine owner's allowlist to the selected policy.
// An unconfigured machine keeps legacy single-agent boards working, but cannot
// opt itself into an explicit priority list or machine defaults.
func (r *Runner) AvailableChoices(enabled []AgentOption) []AgentOption {
	choices := r.Choices(enabled)
	if enabled == nil && (r == nil || !r.UseMachineDefaults && r.Options == nil) {
		return choices
	}
	var out []AgentOption
	for _, choice := range choices {
		for _, allowed := range enabled {
			if choice == allowed {
				out = append(out, choice)
				break
			}
		}
	}
	return out
}

type Runner struct {
	UseMachineDefaults bool          `json:"use_machine_defaults"`
	Options            []AgentOption `json:"options"`
	Agent              string        `json:"agent"`
	Model              string        `json:"model"`
	Effort             string        `json:"effort"`
	Instructions       string        `json:"instructions"`
	PermissionMode     string        `json:"permission_mode"`
	AllowedTools       []string      `json:"allowed_tools"`
	SessionMinutes     int           `json:"session_minutes"`
	Parallel           int           `json:"parallel"`
}

// BoardView is a board with its profile.
type BoardView struct {
	ProjectID    string   `json:"project_id"`
	Name         string   `json:"name"`
	Role         string   `json:"role"`
	Linked       bool     `json:"linked"`
	Profile      *Profile `json:"profile"`
	Runner       *Runner  `json:"runner"`
	RulesVersion int      `json:"rules_version"`
	// HasBoardLinks is non-nil when the server reports whether this board has any outgoing board_access grants.
	HasBoardLinks *bool `json:"has_board_links,omitempty"`
	// Roster says whether the board has a team; nil or an empty Intake means it has none.
	Roster *struct {
		Version int    `json:"version"`
		Intake  string `json:"intake"`
	} `json:"roster"`
}

// Folder reports whether the board's duties are worked in a folder of their own, with no repository:
// one-off tasks, or an account run through the board's MCP servers.
func (v BoardView) Folder() bool {
	return v.Profile != nil && (v.Profile.Workspace == "files" || v.Profile.Workspace == "service")
}

// Service reports whether the board runs an account through its MCP servers: its duties are done when
// the change is made there, and the servers are what it works with.
func (v BoardView) Service() bool { return v.Profile != nil && v.Profile.Workspace == "service" }

// Request is something a person asked this machine for from the console: "setup" to work a board,
// "create_repo" to make the board's repository on GitHub first, or "install_tool" and "sign_in" for
// the tools duties need.
type Request struct {
	RequestID string   `json:"request_id"`
	ProjectID string   `json:"project_id"`
	Kind      string   `json:"kind"`
	Path      string   `json:"path"`
	RepoURL   string   `json:"repo_url"`
	Repo      *NewRepo `json:"repo"`
	Status    string   `json:"status"`
	// Tool is what an install_tool or sign_in request is about: claude-code, codex, cursor, antigravity or gh.
	Tool string `json:"tool"`
	// Input is what a person pasted back for a sign-in waiting on it.
	Input string `json:"input"`
}

// NewRepo is the GitHub repository a create_repo request makes. An empty Owner is the account the
// machine's GitHub CLI is signed in as.
type NewRepo struct {
	Name        string `json:"name"`
	Owner       string `json:"owner"`
	Private     bool   `json:"private"`
	Description string `json:"description"`
}

// Machine is this machine's settings.
type Machine struct {
	AgentOptions  []AgentOption `json:"agent_options"`
	MachineID     string        `json:"machine_id"`
	Name          string        `json:"name"`
	AgentPrefix   string        `json:"agent_prefix"`
	Paused        bool          `json:"paused"`
	MaxSessions   int           `json:"max_sessions"`
	RemoteSetup   string        `json:"remote_setup"`
	WorkspaceRoot string        `json:"workspace_root"`
}

// Me is /machine/me.
type Me struct {
	Machine  Machine     `json:"machine"`
	Links    []BoardView `json:"links"`
	Requests []Request   `json:"requests"`
	Live     bool        `json:"live"`
}

// Me reads this machine's settings and links.
func (c *Client) Me(ctx context.Context) (*Me, error) {
	var m Me
	return &m, c.Call(ctx, "/machine/me", "", nil, &m)
}

// Boards lists the boards this machine may link.
func (c *Client) Boards(ctx context.Context) ([]BoardView, error) {
	var out struct {
		Boards []BoardView `json:"boards"`
	}
	return out.Boards, c.Call(ctx, "/machine/boards", "", nil, &out)
}

// CreateBoard makes a board for this machine's owner.
func (c *Client) CreateBoard(ctx context.Context, body map[string]any) (string, error) {
	var out struct {
		ProjectID string `json:"project_id"`
	}
	return out.ProjectID, c.Call(ctx, "/machine/boards/create", "", body, &out)
}

// Linked is /machine/link's answer.
type Linked struct {
	Created     bool   `json:"created"`
	SetupDutyID string `json:"setup_duty_id"`
	RulesDutyID string `json:"rules_duty_id"`
}

// Link links a board; idempotent.
func (c *Client) Link(ctx context.Context, projectID, pathHint string) (*Linked, error) {
	var l Linked
	return &l, c.Call(ctx, "/machine/link", "", map[string]any{"project_id": projectID, "path_hint": pathHint}, &l)
}

// Unlink takes this machine off a board.
func (c *Client) Unlink(ctx context.Context, projectID string) error {
	return c.Call(ctx, "/machine/unlink", "", map[string]any{"project_id": projectID}, nil)
}

// PollBoard is one board in /machine/poll.
type PollBoard struct {
	NextEligibleAt int64  `json:"next_eligible_at,omitempty"`
	ProjectID      string `json:"project_id"`
	Name           string `json:"name"`
	Parallel       int    `json:"parallel"`
	Machines       int    `json:"machines"`
	RulesVersion   int    `json:"rules_version"`
	Active         []struct {
		AgentOptions []AgentOption `json:"agent_options"`
		DutyID       string        `json:"duty_id"`
		AgentID      string        `json:"agent_id"`
		Kind         string        `json:"kind"`
		Role         string        `json:"role"`
		Mine         bool          `json:"mine"`
	} `json:"active"`
	Runnable []struct {
		AgentOptions []AgentOption `json:"agent_options"`
		DutyID       string        `json:"duty_id"`
		Title        string        `json:"title"`
		Priority     string        `json:"priority"`
		DelaySeconds int64         `json:"delay_seconds,omitempty"`
		EligibleAt   int64         `json:"eligible_at,omitempty"`
		Kind         string        `json:"kind"`
		Role         string        `json:"role"`
		Reserved     bool          `json:"reserved"`
		Resumes      bool          `json:"resumes"`
	} `json:"runnable"`
}

// Poll is /machine/poll.
// QuotaRetry is a durable request from a person. Nil Options resets all models;
// a non-nil list resets only the named board's agent/model quotas.
type QuotaRetry struct {
	ID      string        `json:"id"`
	Options []AgentOption `json:"options"`
}

type Poll struct {
	ServerNow    int64                 `json:"server_now,omitempty"`
	AgentOptions []AgentOption         `json:"agent_options"`
	QuotaRetries map[string]QuotaRetry `json:"quota_retries"`
	Paused       bool                  `json:"paused"`
	Boards       []PollBoard           `json:"boards"`
	Requests     []Request             `json:"requests"`
	// Chats with a turn waiting on this machine (docs/design/chats.md).
	Chats []string `json:"chats"`
}

// Poll reads every linked board at once.
func (c *Client) Poll(ctx context.Context) (*Poll, error) {
	var p Poll
	return &p, c.Call(ctx, "/machine/poll", "", map[string]any{"limit": 5, "delivery_protocol": DeliveryProtocol}, &p)
}

// ScheduleZones is the answer to /schedules/sync: what a board believes each of its recurring
// duties' timezones is worth, so a caller that HAS a timezone database can correct it.
type ScheduleZones struct {
	Updated int `json:"updated"`
	Zones   []struct {
		TZ        string `json:"tz"`
		OffsetMin int    `json:"offset_min"`
		CheckedAt int64  `json:"checked_at"`
	} `json:"zones"`
}

// SyncSchedules tells a board what its schedules' zones are worth right now, in minutes from UTC.
// Sent empty, it only asks.
func (c *Client) SyncSchedules(ctx context.Context, board string, offsets map[string]int) (*ScheduleZones, error) {
	var z ScheduleZones
	body := map[string]any{"project_id": board}
	if len(offsets) > 0 {
		body["offsets"] = offsets
	}
	return &z, c.Call(ctx, "/schedules/sync", board, body, &z)
}

// LiveToken is a channel subscribe token.
type LiveToken struct {
	Token      string   `json:"token"`
	WSEndpoint string   `json:"ws_endpoint"`
	WSURL      string   `json:"ws_url"`
	ExpiresAt  int64    `json:"expires_at"`
	Channels   []string `json:"channels"`
}

// Live mints this machine's channel token.
func (c *Client) Live(ctx context.Context) (*LiveToken, error) {
	var t LiveToken
	return &t, c.Call(ctx, "/machine/live", "", nil, &t)
}

// Run is one duty in flight, as /machine/state reports it.
type Run struct {
	DutyID string `json:"duty_id"`
	State  string `json:"state"`
	Detail string `json:"detail,omitempty"`
	// Fallback says which agent and model reached its usage limit and which one the duty went on
	// with. It is live status, kept beside Detail because activity lines replace Detail.
	Fallback string `json:"fallback,omitempty"`
}

// ReportState replaces what this machine says it is doing on a board, what — if anything — stops it
// working the board at all, and what the board's owner should fix that does not.
func (c *Client) ReportState(ctx context.Context, projectID string, runs []Run, problem, notice string) error {
	fitted := make([]Run, len(runs))
	for i, r := range runs {
		r.Detail, r.Fallback = fitState(r.Detail), fitState(r.Fallback)
		fitted[i] = r
	}
	return c.Call(ctx, "/machine/state", "", map[string]any{"project_id": projectID, "runs": fitted, "problem": fitState(problem), "notice": fitState(notice)}, nil)
}

// stateMax is the most /machine/state takes in a detail, fallback, problem or notice, counted as
// JavaScript counts a string's length. A session's last words can be longer, and one over the limit
// refused the whole report, every run on the board in it.
const stateMax = 300

// fitState trims s as the board does and shortens it to stateMax, ending it with "…" when cut.
func fitState(s string) string {
	s = strings.TrimSpace(s)
	if utf16Len(s) <= stateMax {
		return s
	}
	n := 0
	for i, r := range s {
		w := 1
		if r > 0xFFFF {
			w = 2
		}
		if n+w > stateMax-1 {
			return strings.TrimRight(s[:i], " \t\r\n") + "…"
		}
		n += w
	}
	return s
}

func utf16Len(s string) int {
	n := 0
	for _, r := range s {
		n++
		if r > 0xFFFF {
			n++
		}
	}
	return n
}

// ReportReadiness replaces what this machine says duties need from it: items is the readiness
// checklist, checkedAt when it was made (Unix milliseconds).
// sealKey is the public half of this machine's sealing key, which the console encrypts secrets to.
func (c *Client) ReportReadiness(ctx context.Context, items any, checkedAt int64, sealKey string) error {
	body := map[string]any{"items": items, "checked_at": checkedAt}
	if sealKey != "" {
		body["seal_key"] = sealKey
	}
	return c.Call(ctx, "/machine/readiness", "", body, nil)
}

// ReportRequest reports a setup request's progress.
func (c *Client) ReportRequest(ctx context.Context, requestID, status, result string) error {
	return c.Call(ctx, "/machine/request/report", "", map[string]any{"request_id": requestID, "status": status, "result": result}, nil)
}

// ReportPrompt tells the person following a sign-in what to do: prompt is a setup.Prompt.
func (c *Client) ReportPrompt(ctx context.Context, requestID string, prompt any) error {
	return c.Call(ctx, "/machine/request/report", "", map[string]any{"request_id": requestID, "status": "running", "prompt": prompt}, nil)
}

// TakeInput says the value a person pasted for a sign-in has arrived, so the board forgets it.
func (c *Client) TakeInput(ctx context.Context, requestID string) error {
	return c.Call(ctx, "/machine/request/report", "", map[string]any{"request_id": requestID, "status": "running", "input_taken": true}, nil)
}

// ReportRepo reports the repository a create_repo request made, which becomes the board's.
func (c *Client) ReportRepo(ctx context.Context, requestID, repoURL string) error {
	return c.Call(ctx, "/machine/request/report", "", map[string]any{"request_id": requestID, "status": "running", "result": "created " + repoURL, "repo_url": repoURL}, nil)
}

// --- duties ------------------------------------------------------------------------------

// Duty is a duty as /duty/get and /duty/claim return it.
type Duty struct {
	DelaySeconds     int64         `json:"delay_seconds,omitempty"`
	EligibleAt       int64         `json:"eligible_at,omitempty"`
	AgentOptions     []AgentOption `json:"agent_options"`
	SourceNoteID     string        `json:"source_note_id"`
	SourceNoteIDs    []string      `json:"source_note_ids"`
	ID               string        `json:"id"`
	Title            string        `json:"title"`
	Brief            string        `json:"brief"`
	Priority         string        `json:"priority"`
	Kind             string        `json:"kind"`
	Report           bool          `json:"report,omitempty"`
	Status           string        `json:"status"`
	AssignedAgentID  string        `json:"assigned_agent_id"`
	OutcomeSummary   string        `json:"outcome_summary"`
	LastQuestion     string        `json:"last_question"`
	AttachmentCount  int           `json:"attachment_count"`
	ExpectFiles      int           `json:"expect_files"` // files the person filing it was still attaching
	UnblockedContext *struct {
		LastQuestion    string `json:"last_question"`
		HumanResolution string `json:"human_resolution"`
	} `json:"unblocked_context"`
	Reopened *struct {
		Note            string `json:"note"`
		PreviousOutcome string `json:"previous_outcome"`
		Times           int    `json:"times"`
	} `json:"reopened"`
	Affinity *struct {
		MachineID string `json:"machine_id"`
	} `json:"affinity"`
	Notes []Note `json:"notes"` // what people have written on it, as a claim hands them over
	// WaitingOn is "deploy" while the duty is held before it is done for the deploy of what it landed,
	// until WakeAt (Unix milliseconds) at the latest. PendingOutcome is what its session said it did.
	// DeployReport is how that deploy went, for the session woken to check it.
	// DeliveryParentID names the duty whose landing delivers this one's work, for a child of a delivery.
	// DeliveryProtocol and DeliveryMachineID are the group's protocol and the machine bound to it, and
	// DeliveryContribution the child's latest receipt. A delivery parent has DeliveryGroup instead, with
	// what a read of it tells: the accumulator's heads, a pending contribution, its seal and its result.
	DeliveryParentID        string                `json:"delivery_parent_id"`
	DeliveryProtocol        int                   `json:"delivery_protocol"`
	DeliveryMachineID       string                `json:"delivery_machine_id"`
	DeliveryContribution    *DeliveryContribution `json:"delivery_contribution"`
	DeliveryParentAvailable *bool                 `json:"delivery_parent_available"`
	DeliveryGroup           *DeliveryGroup        `json:"delivery_group"`
	DeliveryHeads           []DeliveryRepo        `json:"delivery_heads"`
	DeliveryPending         *DeliveryPending      `json:"delivery_pending"`
	DeliverySeal            *DeliverySeal         `json:"delivery_seal"`
	DeliveryResult          *DeliveryResult       `json:"delivery_result"`
	WaitingOn               string                `json:"waiting_on"`
	// DeployWait is the duty's latest deploy wait, waiting or ended; nil when it never had one.
	DeployWait *DeployWait `json:"deploy_wait"`
	// LandingFence is how far its machine has fenced the duty (Fence): a complete carries at least this.
	LandingFence int64 `json:"landing_fence,omitempty"`
	// Stack is the open pull request the duty's work builds on (SetStack); nil for the board's base.
	Stack          *Stack `json:"stack,omitempty"`
	WakeAt         int64  `json:"wake_at"`
	PendingOutcome string `json:"pending_outcome"`
	DeployReport   string `json:"deploy_report"`
	// Check is the command its schedule runs before waking an agent for it.
	Check      string `json:"check"`
	ScheduleID string `json:"schedule_id"`
	// PRBranch is the branch the runs of its schedule keep one pull request on; "" for one of its own.
	PRBranch string `json:"pr_branch"`
	// Role is the id of the role on the board's team that has the duty; "" on a board with none.
	Role string `json:"role"`
	// Team is who this session is on the board's team for this duty, as a claim or a read of the
	// duty says. Nil on a board with no team.
	Team *Team `json:"-"`
}

// DeliveryProtocol is the grouped-delivery protocol this dutyboard speaks. It goes with every request
// that may touch a delivery group's duty; the board refuses a group's work to a request without it.
const DeliveryProtocol = 1

// IsDeliveryChild is a duty whose work is delivered through its parent's landing, never its own.
func (d *Duty) IsDeliveryChild() bool { return d != nil && d.DeliveryParentID != "" }

// IsDeliveryParent is a duty with a delivery group of children.
func (d *Duty) IsDeliveryParent() bool {
	return d != nil && d.DeliveryGroup != nil && d.DeliveryParentID == ""
}

// DeliveryGroup is what a delivery parent says of its group.
type DeliveryGroup struct {
	Protocol   int            `json:"protocol"`
	Phase      string         `json:"phase"` // open, sealed, delivered or cancelled
	MachineID  string         `json:"machine_id"`
	Generation int64          `json:"generation"`
	Counts     DeliveryCounts `json:"counts"`
	Pending    bool           `json:"pending"`
	Historical bool           `json:"historical"`
}

// DeliveryCounts are a group's children by what became of them.
type DeliveryCounts struct {
	Total      int `json:"total"`
	Terminal   int `json:"terminal"`
	Integrated int `json:"integrated"`
	NoChanges  int `json:"no_changes"`
	Excluded   int `json:"excluded"`
	Failed     int `json:"failed"`
}

// DeliveryRepo is one repository's accumulator head ("_main" for the main one); nil when unopened.
type DeliveryRepo struct {
	Name string  `json:"name"`
	Head *string `json:"head"`
}

// DeliveryReceiptRepo is one repository of a child's acknowledged contribution.
type DeliveryReceiptRepo struct {
	Name string `json:"name"`
	Base string `json:"base"`
	Head string `json:"head"`
}

// DeliveryContribution is a child's latest contribution: pending, integrated, no_changes or excluded.
type DeliveryContribution struct {
	State       string                `json:"state"`
	Generation  int64                 `json:"generation"`
	OperationID string                `json:"operation_id"`
	Repos       []DeliveryReceiptRepo `json:"repos"`
	Reason      string                `json:"reason"`
}

// DeliveryPending is the one contribution a group has reserved and not yet settled.
type DeliveryPending struct {
	DutyID      string `json:"duty_id"`
	OperationID string `json:"operation_id"`
	Generation  int64  `json:"generation"`
}

// DeliverySeal is the combined work a parent sealed for publication.
type DeliverySeal struct {
	OperationID string         `json:"operation_id"`
	Generation  int64          `json:"generation"`
	Repos       []DeliveryRepo `json:"repos"`
}

// DeliveryOutcome is how one sealed repository was delivered: push, squash, pr, branch or no_changes.
type DeliveryOutcome struct {
	Name   string `json:"name"`
	Head   string `json:"head"`
	Mode   string `json:"mode"`
	Number int    `json:"number,omitempty"`
}

// DeliveryResult is a delivered group's recorded outcome.
type DeliveryResult struct {
	OperationID string            `json:"operation_id"`
	Generation  int64             `json:"generation"`
	Repos       []DeliveryOutcome `json:"repos"`
}

// DeliveryReply is the board's answer to one machine delivery operation.
type DeliveryReply struct {
	OK                 bool   `json:"ok"`
	DutyID             string `json:"duty_id"`
	ParentID           string `json:"parent_id"`
	Protocol           int    `json:"delivery_protocol"`
	Generation         int64  `json:"generation"`
	OperationID        string `json:"operation_id"`
	Phase              string `json:"phase"`
	ReservedGeneration *int64 `json:"reserved_generation"`
}

// Delivery sends one machine delivery operation — prepare, begin, ack, abort, seal, unseal, result or
// abandon — for dutyID held by agentID. The answer is checked against what was asked: a board that
// does not speak protocol 1 (an older one answers 404) is an error, never leave to carry on without it.
func (c *Client) Delivery(ctx context.Context, board, action, dutyID, agentID string, generation int64, operationID string, fields map[string]any) (*DeliveryReply, error) {
	body := map[string]any{"duty_id": dutyID, "agent_id": agentID, "delivery_protocol": DeliveryProtocol, "generation": generation, "operation_id": operationID}
	for k, v := range fields {
		body[k] = v
	}
	var out DeliveryReply
	if err := c.Call(ctx, "/duty/delivery/"+action, board, body, &out); err != nil {
		return nil, err
	}
	if !out.OK || out.Protocol != DeliveryProtocol || out.DutyID != dutyID || out.OperationID != operationID || out.ParentID == "" {
		return nil, fmt.Errorf("the board's answer to delivery %s does not match the request", action)
	}
	if want := map[string]string{"seal": "sealed", "result": "delivered", "abandon": "abandoned"}[action]; want != "" && out.Phase != want || want == "" && out.Phase != "open" {
		return nil, fmt.Errorf("the board's answer to delivery %s has phase %q", action, out.Phase)
	}
	if action == "begin" && (out.ReservedGeneration == nil || *out.ReservedGeneration != out.Generation+1) {
		return nil, errors.New("the board's answer to delivery begin reserves no next generation")
	}
	return &out, nil
}

// DeliveryChild is one child of a delivery group, as the parent's list shows it.
type DeliveryChild struct {
	ID                   string                `json:"id"`
	Title                string                `json:"title"`
	Status               string                `json:"status"`
	Role                 string                `json:"role"`
	DeliveryContribution *DeliveryContribution `json:"delivery_contribution"`
	ExclusionReason      string                `json:"exclusion_reason"`
	OutcomeSummary       string                `json:"outcome_summary"`
}

// DeliveryChildren lists a delivery parent's children, every page of them.
func (c *Client) DeliveryChildren(ctx context.Context, board, parentID string) ([]DeliveryChild, error) {
	var all []DeliveryChild
	cursor := ""
	for range 10 {
		body := map[string]any{"duty_id": parentID, "limit": 50}
		if cursor != "" {
			body["cursor"] = cursor
		}
		var out struct {
			Children []DeliveryChild `json:"children"`
			Cursor   string          `json:"cursor"`
		}
		if err := c.Call(ctx, "/duty/children", board, body, &out); err != nil {
			return nil, err
		}
		all = append(all, out.Children...)
		if cursor = out.Cursor; cursor == "" {
			break
		}
	}
	return all, nil
}

// Role is one member of a board's team, as other roles see it.
type Role struct {
	ID      string `json:"id"`
	Name    string `json:"name"`
	Summary string `json:"summary"`
	Level   string `json:"level"`
	// Charter is the role's standing instructions. Only a session's own role carries it.
	Charter string `json:"charter"`
	// Intake reads every new duty first and routes it.
	Intake bool `json:"intake"`
	// Plans marks a role whose handoff is a plan for another to carry out.
	Plans bool `json:"plans"`
	// Reviewed marks a role that cannot land or complete its own work: a reviewer does.
	Reviewed bool `json:"reviewed"`
	// Reviews marks a role that verifies others' work, lands it and completes the duty.
	Reviews bool `json:"reviews"`
}

// Team is what a session is told about the board's team when it takes a duty.
type Team struct {
	Version  int    `json:"version"`
	Role     Role   `json:"role"`
	Others   []Role `json:"team"`
	Settings struct {
		PlanApproval bool `json:"plan_approval"`
		MaxBounces   int  `json:"max_bounces"`
		// SensitivePaths are globs; a change touching one gets a high-risk review whatever anyone said.
		SensitivePaths []string `json:"sensitive_paths"`
	} `json:"settings"`
	// Handoff is what the last role said when it passed the duty on.
	Handoff *Handoff `json:"handoff"`
	Bounces int      `json:"bounces"`
	// Risk is how careful this duty's review should be: low, normal or high.
	Risk string `json:"risk"`
}

// Handoff is how the last role left a duty for the next.
type Handoff struct {
	From     string `json:"from"`
	FromName string `json:"from_name"`
	Note     string `json:"note"`
	SentBack bool   `json:"sent_back"`
	// Checks is set when the machine that ran the last role saw the project's test command pass on
	// what was handed over — the machine's word, not the agent's.
	Checks *Checks `json:"checks"`
}

// Checks is a test run a machine saw pass on a commit.
type Checks struct {
	Command string `json:"command"`
	Commit  string `json:"commit"`
}

// Other answers the role with this id among the others on the team, and whether there is one.
func (t *Team) Other(id string) (Role, bool) {
	if t == nil {
		return Role{}, false
	}
	for _, r := range t.Others {
		if r.ID == id {
			return r, true
		}
	}
	return Role{}, false
}

// Reviewers are the roles a builder hands its work to.
func (t *Team) Reviewers() []Role {
	var out []Role
	for _, r := range t.Others {
		if r.Reviews {
			out = append(out, r)
		}
	}
	return out
}

// MustHandOff reports whether this session's role may not land or complete the duty itself.
func (t *Team) MustHandOff() bool { return t != nil && t.Role.Reviewed && len(t.Reviewers()) > 0 }

// Memory is what a board's agents have written down for whoever works there next.
type Memory struct {
	Body     string `json:"body"`
	Version  int    `json:"version"`
	Chars    int    `json:"chars"`
	MaxChars int    `json:"max_chars"`
}

// Memory reads the team's memory on board.
func (c *Client) Memory(ctx context.Context, board string) (*Memory, error) {
	var m Memory
	return &m, c.Call(ctx, "/board/memory", board, nil, &m)
}

// Note is a person's note on a duty.
type Note struct {
	From    string `json:"from"`
	Message string `json:"message"`
}

// Claimed is /duty/claim's answer.
type Claimed struct {
	Duty         Duty  `json:"duty"`
	RulesVersion int   `json:"rules_version"`
	Roster       *Team `json:"roster"`
}

// Claim claims dutyID on board as agentID.
func (c *Client) Claim(ctx context.Context, board, dutyID, agentID string) (*Claimed, error) {
	var out Claimed
	err := c.Call(ctx, "/duty/claim", board, map[string]any{"duty_id": dutyID, "agent_id": agentID, "delivery_protocol": DeliveryProtocol}, &out)
	out.Duty.Team = out.Roster
	return &out, err
}

// Get reads a duty, with who the reader is on the board's team for it.
func (c *Client) Get(ctx context.Context, board, dutyID string) (*Duty, error) {
	var out struct {
		Duty   Duty  `json:"duty"`
		Roster *Team `json:"roster"`
	}
	err := c.Call(ctx, "/duty/get", board, map[string]any{"duty_id": dutyID}, &out)
	out.Duty.Team = out.Roster
	return &out.Duty, err
}

// Checkpoint posts to a duty's thread; setStatus may be empty. affinity keeps a parked duty for
// this machine.
func (c *Client) Checkpoint(ctx context.Context, board, dutyID, agentID, kind, message, setStatus string, affinity bool) error {
	body := map[string]any{"duty_id": dutyID, "agent_id": agentID, "kind": kind, "message": message, "delivery_protocol": DeliveryProtocol}
	if setStatus != "" {
		body["set_status"] = setStatus
	}
	if affinity {
		body["affinity"] = true
	}
	return c.Call(ctx, "/duty/checkpoint", board, body, nil)
}

// UsageMetrics are optional token and cost figures a session reported alongside its wall time.
type UsageMetrics struct {
	InputTokens       int64
	CacheReadTokens   int64
	CacheCreateTokens int64
	OutputTokens      int64
	CostUSD           float64
}

// ReportUsage tells the board how long a session this machine ran on a duty lasted. The board adds
// them up, and asks a person before a duty uses more than its allowance.
func (c *Client) ReportUsage(ctx context.Context, board, dutyID string, d time.Duration) error {
	return c.ReportUsageMetrics(ctx, board, dutyID, d, UsageMetrics{})
}

// ReportUsageMetrics reports session duration along with optional token and cost totals.
func (c *Client) ReportUsageMetrics(ctx context.Context, board, dutyID string, d time.Duration, m UsageMetrics) error {
	body := map[string]any{"duty_id": dutyID, "ms": d.Milliseconds(), "delivery_protocol": DeliveryProtocol}
	if m.InputTokens > 0 {
		body["input_tokens"] = m.InputTokens
	}
	if m.CacheReadTokens > 0 {
		body["cache_read_tokens"] = m.CacheReadTokens
	}
	if m.CacheCreateTokens > 0 {
		body["cache_create_tokens"] = m.CacheCreateTokens
	}
	if m.OutputTokens > 0 {
		body["output_tokens"] = m.OutputTokens
	}
	if m.CostUSD > 0 {
		body["cost_usd"] = m.CostUSD
	}
	return c.Call(ctx, "/duty/usage", board, body, nil)
}

// DeployWait is what the board says of a duty's latest deploy wait: who holds it, whether the duty
// still waits in it, and — when it does not — what ended it and what the duty became then.
type DeployWait struct {
	ID        string `json:"id"`
	MachineID string `json:"machine_id"`
	Waiting   bool   `json:"waiting"`
	By        string `json:"by"`        // "report", "clock" or "moved" once it has ended
	ReportID  string `json:"report_id"` // the report that ended it, when by is "report"
	Status    string `json:"status"`    // the duty's status when it ended
}

// DeployWaitAnswer is the board's answer about a deploy wait: to a hold, or to a report.
type DeployWaitAnswer struct {
	Status   string      `json:"status"`
	Repeated bool        `json:"repeated"` // a hold: the duty was held in this wait already
	Applied  bool        `json:"applied"`  // a report: this report is what ended the wait
	Wait     *DeployWait `json:"deploy_wait"`
}

// HoldForDeploy asks the board to hold a duty agentID's session completed: it waits, not done, for
// the deploy of what it landed, with summary kept as its pending outcome. waitID is this machine's
// name for the wait: asking again under the same name is answered as the first time was.
// waitingFor names the workflows and commits.
func (c *Client) HoldForDeploy(ctx context.Context, board, dutyID, agentID, waitID, summary, waitingFor string, fence int64, report *bool) (*DeployWaitAnswer, error) {
	var out DeployWaitAnswer
	body := map[string]any{
		"duty_id": dutyID, "agent_id": agentID, "wait_id": waitID, "outcome_summary": summary, "waiting_for": waitingFor,
		"landing_fence": fence, "delivery_protocol": DeliveryProtocol,
	}
	// What the held complete said of being a report, kept for its finish; absent, as the complete had it.
	if report != nil {
		body["report"] = *report
	}
	err := c.Call(ctx, "/duty/deploy-wait", board, body, &out)
	return &out, err
}

// Fence raises a duty's landing fence to at least fence, before its machine lands more after a
// complete it is unsure of: a complete carrying a lower fence is refused from then on. It answers the
// duty's fence. A 409 says the complete took effect first (details.reason "finished" or
// "waiting_for_deploy") or the duty is not the agent's ("not_held"); a 404 is an older board.
func (c *Client) Fence(ctx context.Context, board, dutyID, agentID string, fence int64) (int64, error) {
	var out struct {
		LandingFence int64 `json:"landing_fence"`
	}
	err := c.Call(ctx, "/duty/fence", board, map[string]any{"duty_id": dutyID, "agent_id": agentID, "landing_fence": fence}, &out)
	return out.LandingFence, err
}

// ReportDeploy says how the deploy a duty waits for in waitID went: the duty is woken with report,
// or — complete, because nothing deployed — finished. The answer says what became of the wait, by
// this report or before it: sending a report again is answered as the first time was. A 409 means
// the duty's latest wait is another one.
func (c *Client) ReportDeploy(ctx context.Context, board, dutyID, agentID, waitID, reportID, report string, complete bool) (*DeployWaitAnswer, error) {
	var out DeployWaitAnswer
	err := c.Call(ctx, "/duty/deploy-report", board, map[string]any{
		"duty_id": dutyID, "agent_id": agentID, "wait_id": waitID, "report_id": reportID, "report": report, "complete": complete, "delivery_protocol": DeliveryProtocol,
	}, &out)
	return &out, err
}

// WaitRefusal is what a refused hold or report says of the duty: why (details.reason), its status
// and agent, and its latest deploy wait.
type WaitRefusal struct {
	Reason  string      `json:"reason"`
	Status  string      `json:"status"`
	AgentID string      `json:"assigned_agent_id"`
	Wait    *DeployWait `json:"deploy_wait"`
	// Fence is the duty's landing fence, on a refusal for being below it ("fenced") or of a fence.
	Fence int64 `json:"fence"`
}

// RefusalOf reads what the board's refusal says of the duty; empty for an error that is not the
// board's, or says none of it.
func RefusalOf(err error) WaitRefusal {
	var e *Error
	var out WaitRefusal
	if errors.As(err, &e) && len(e.Details) > 0 {
		_ = json.Unmarshal(e.Details, &out)
	}
	return out
}

// Stack is another duty's open pull request that a duty's work builds on: its worktrees start from
// Branch and its own pull request merges into it (docs/design/stacked-prs.md).
type Stack struct {
	PR     int    `json:"pr"`
	Branch string `json:"branch"` // the pull request's branch, duty/<duty id>
	Base   string `json:"base"`   // the branch that pull request merges into
	Head   string `json:"head"`   // its head when the duty was moved onto it
}

// SetStack records that a duty agentID holds builds on stack, or, nil, on the board's base again. A
// 409 says the duty is not the agent's active work duty ("not_held") or is in a delivery group
// ("delivery"); a 404 is an older board.
func (c *Client) SetStack(ctx context.Context, board, dutyID, agentID string, stack *Stack) error {
	return c.Call(ctx, "/duty/stack", board, map[string]any{"duty_id": dutyID, "agent_id": agentID, "stack": stack}, nil)
}

// Quiet drops a scheduled duty whose check found nothing to do.
func (c *Client) Quiet(ctx context.Context, board, dutyID, agentID string) error {
	return c.Call(ctx, "/duty/quiet", board, map[string]any{"duty_id": dutyID, "agent_id": agentID}, nil)
}

// NewNotes is what people have written on a duty agentID holds since its session was last shown
// them. Asking counts as showing: the same notes are not answered twice.
func (c *Client) NewNotes(ctx context.Context, board, dutyID, agentID string) ([]Note, error) {
	var out struct {
		Notes []Note `json:"notes"`
	}
	err := c.Call(ctx, "/duty/notes", board, map[string]any{"duty_id": dutyID, "agent_id": agentID, "delivery_protocol": DeliveryProtocol}, &out)
	return out.Notes, err
}

// Enqueue files a duty on board.
func (c *Client) Enqueue(ctx context.Context, board string, body map[string]any) (string, error) {
	var out struct {
		DutyID string `json:"duty_id"`
	}
	return out.DutyID, c.Call(ctx, "/duty/enqueue", board, body, &out)
}

// Attach stores a small file on a duty, inline.
func (c *Client) Attach(ctx context.Context, board, dutyID, agentID, name, contentType string, data []byte) error {
	return c.Call(ctx, "/duty/attach", board, map[string]any{
		"duty_id": dutyID, "agent_id": agentID, "name": name, "content_type": contentType,
		"content_base64": encodeBase64(data),
	}, nil)
}

// Rules reads a board's rules in force.
func (c *Client) Rules(ctx context.Context, board string) (version int, body string, err error) {
	var out struct {
		Version int    `json:"version"`
		Body    string `json:"body"`
	}
	err = c.Call(ctx, "/board/rules", board, nil, &out)
	return out.Version, out.Body, err
}
