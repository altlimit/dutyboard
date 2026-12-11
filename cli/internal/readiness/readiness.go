// Package readiness is what this machine has of the things duties need from it: the agents, signed
// in; the GitHub CLI; a commit author; a deploy key; the secrets its boards and their MCP servers name.
//
// It is machine-wide, not per board. The terminal prints it after setting the machine up, and the
// daemon reports it to the console, which shows it as the machine's checklist. A board's own blocking
// problem — a clone that fails, say — stays on that board.
package readiness

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"slices"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/altlimit/dutyboard/cli/internal/altengine"
	"github.com/altlimit/dutyboard/cli/internal/board"
	"github.com/altlimit/dutyboard/cli/internal/runner"
	"github.com/altlimit/dutyboard/cli/internal/sandbox"
	"github.com/altlimit/dutyboard/cli/internal/state"
)

// States of an item.
const (
	OK      = "ok"      // ready
	Todo    = "todo"    // not ready: Detail says why, Fix how
	Unknown = "unknown" // could not tell
)

// Actions the console may ask this machine to take on an item.
const (
	ActionInstall = "install"
	ActionSignIn  = "sign_in"
)

// Item is one line of the checklist.
type Item struct {
	Models      []runner.Model `json:"models,omitempty"`
	ModelsError string         `json:"models_error,omitempty"`
	Key         string         `json:"key"`
	Label       string         `json:"label"`
	State       string         `json:"state"`
	// Needed marks a ready dependency or a blocker without a usable alternative.
	Needed bool     `json:"needed"`
	Boards []string `json:"boards,omitempty"`
	Detail string   `json:"detail,omitempty"`
	// Fix is the command that puts it right, run on this machine.
	Fix string `json:"fix,omitempty"`
	// Actions are what the console can ask this machine to do about it.
	Actions []string `json:"actions,omitempty"`
	// Secrets are the MCP secrets this machine lacks, by name, so the console can ask for exactly
	// those. Never a value.
	Secrets []MissingSecret `json:"secrets,omitempty"`
	// Stored are the MCP secrets this machine already has, by name, so the console can offer to
	// replace one. Never a value.
	Stored []MissingSecret `json:"stored,omitempty"`
	// BoardSecrets are the secrets this machine's boards name and whether it has each. A field of its
	// own, sent only on the board_secrets item: a board from before it validates Secrets and Stored, and
	// refuses the whole report over an entry it does not know, but drops a field it does not know.
	BoardSecrets []BoardSecretState `json:"board_secrets,omitempty"`
}

// BoardSecretState is one secret a board names and whether this machine has its value. Never the value.
type BoardSecretState struct {
	Board string `json:"board"`
	Name  string `json:"name"`
	As    string `json:"as"`
	Set   bool   `json:"set"`
}

// maxBoardSecretStates is as many entries as the board takes in one item.
const maxBoardSecretStates = 200

// MissingSecret names one secret an MCP server on a board needs and this machine does not have.
type MissingSecret struct {
	Board  string `json:"board"`
	Server string `json:"server"`
	Name   string `json:"name"`
	// Header is true for a URL server, whose secrets are request headers; false for a command's
	// environment variables.
	Header bool   `json:"header,omitempty"`
	Note   string `json:"note,omitempty"`
}

// Report is the whole checklist.
type Report struct {
	Items     []Item `json:"items"`
	CheckedAt int64  `json:"checked_at"`
}

// Todo are the items a board this machine works is waiting on.
func (r Report) Todo() []Item {
	var out []Item
	for _, it := range r.Items {
		if it.Needed && it.State == Todo {
			out = append(out, it)
		}
	}
	return out
}

// Check builds the report for the boards this machine works. It asks the agents' CLIs, which is slow,
// so they are asked at once.
func Check(ctx context.Context, linked []board.BoardView, enabled []board.AgentOption) Report {
	var (
		wg     sync.WaitGroup
		agents []runner.Status
		gh     Item
		git    Item
	)
	wg.Add(3)
	go func() { defer wg.Done(); agents = runner.All(ctx) }()
	go func() { defer wg.Done(); gh = ghItem(ctx) }()
	go func() { defer wg.Done(); git = gitItem(ctx) }()
	wg.Wait()

	required, anyReady := requiredAgents(agents, linked, enabled)
	var items []Item
	for _, s := range agents {
		it := agentItem(s)
		if s.Ready() {
			models, err := runner.Models(ctx, s.Agent)
			it.Models = models
			if err != nil {
				it.ModelsError = "Model discovery failed. Check sign-in, update the CLI, then check again."
			}
		}
		it.Boards = required[s.Agent]
		it.Needed = len(it.Boards) > 0
		items = append(items, it)
	}

	if !anyReady {
		items = append(items, Item{Key: "agents", Label: "An available agent", State: Todo, Needed: true,
			Detail: "No agent is ready on this machine. Install or sign in to at least one of Claude Code, Codex, Cursor or Antigravity; you do not need them all."})
	}

	for _, b := range linked {
		if b.Profile == nil {
			continue
		}
		if b.Profile.Git.Mode == "pr" || b.Profile.Deploy.WatchesCI() ||
			slices.ContainsFunc(b.Profile.Repos, func(r board.Repo) bool { return r.Deploy.WatchesCI() }) {
			gh.Boards = append(gh.Boards, b.ProjectID)
		}
		if !b.Folder() && b.Profile.Git.AuthorName == "" {
			git.Boards = append(git.Boards, b.ProjectID)
		}
	}
	gh.Needed, git.Needed = len(gh.Boards) > 0, len(git.Boards) > 0
	items = append(items, gh, git)

	if it, ok := deployKeyItem(linked); ok {
		items = append(items, it)
	}
	if it, ok := mcpSecretsItem(linked); ok {
		items = append(items, it)
	}
	if it, ok := boardSecretsItem(linked); ok {
		items = append(items, it)
	}
	if it, ok := sandboxItem(); ok {
		items = append(items, it)
	}
	items = append(items, dutyLinksItem(), chatsItem())
	items = append(items, deployChecksItem(linked), deliveryItem())

	// What a board is waiting on first, then the rest, each in the order above.
	sort.SliceStable(items, func(i, j int) bool { return rank(items[i]) < rank(items[j]) })
	return Report{Items: items, CheckedAt: time.Now().UnixMilli()}
}

// A missing fallback is informational if another allowed agent can work the board.
// Keep explicit overrides honest: an installed but disallowed agent is no substitute.
func requiredAgents(agents []runner.Status, linked []board.BoardView, enabled []board.AgentOption) (map[string][]string, bool) {
	ready := map[string]bool{}
	anyReady := false
	for _, agent := range agents {
		ready[agent.Agent] = agent.Ready()
		anyReady = anyReady || agent.Ready()
	}
	required := map[string][]string{}
	// With nothing ready, one aggregate item asks for an agent, rather than three installations.
	if !anyReady {
		return required, false
	}
	for _, b := range linked {
		choices := b.Runner.AvailableChoices(enabled)
		usable := false
		for _, choice := range choices {
			usable = usable || ready[choice.Agent]
		}
		seen := map[string]bool{}
		for _, choice := range choices {
			if !seen[choice.Agent] && (ready[choice.Agent] || !usable) {
				required[choice.Agent] = append(required[choice.Agent], b.ProjectID)
				seen[choice.Agent] = true
			}
		}
	}
	return required, true
}

func rank(it Item) int {
	switch {
	case it.Needed && it.State == Todo:
		return 0
	case it.Needed:
		return 1
	default:
		return 2
	}
}

func agentItem(s runner.Status) Item {
	it := Item{Key: s.Agent, Label: s.Label, Detail: s.Detail, Fix: s.Fix}
	switch {
	case !s.Installed:
		it.State, it.Actions = Todo, []string{ActionInstall}
	case s.SignedIn == nil:
		it.State, it.Detail = Unknown, "installed; this version cannot say whether it is signed in, so the first session will"
	case !*s.SignedIn:
		it.State, it.Actions = Todo, []string{ActionSignIn}
	default:
		it.State, it.Detail = OK, "installed and signed in"
	}
	return it
}

func ghItem(ctx context.Context) Item {
	it := Item{Key: "gh", Label: "GitHub CLI"}
	if _, err := exec.LookPath("gh"); err != nil {
		it.State, it.Actions = Todo, []string{ActionInstall}
		it.Detail = "not installed (https://cli.github.com) — boards that open pull requests or watch CI need it, and so does making a board's repository"
		return it
	}
	cctx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	cmd := exec.CommandContext(cctx, "gh", "auth", "status")
	cmd.Env = append(os.Environ(), "GH_PROMPT_DISABLED=1", "NO_COLOR=1")
	if err := cmd.Run(); err != nil {
		it.State, it.Actions = Todo, []string{ActionSignIn}
		it.Detail = "installed, not signed in"
		it.Fix = "gh auth login && gh auth setup-git"
		return it
	}
	it.State, it.Detail = OK, "signed in"
	// Without this, git clones private repositories over https with no credentials at all.
	out, _ := exec.CommandContext(cctx, "git", "config", "--global", "--get-regexp", `^credential\..*helper$`).Output()
	if !strings.Contains(string(out), "gh auth git-credential") {
		it.Detail = "signed in; git does not use it for https repositories yet"
		it.Fix = "gh auth setup-git"
	}
	return it
}

func gitItem(ctx context.Context) Item {
	it := Item{Key: "git", Label: "Commit author"}
	if _, err := exec.LookPath("git"); err != nil {
		it.State, it.Detail, it.Fix = Todo, "git is not installed on this machine", "install git"
		return it
	}
	cctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	cmd := exec.CommandContext(cctx, "git", "var", "GIT_COMMITTER_IDENT")
	cmd.Dir = os.TempDir() // outside any repository, so only this machine's own config counts
	out, err := cmd.Output()
	if err != nil {
		it.State = Todo
		it.Detail = "git on this machine has no commit author — boards that set none of their own cannot commit"
		it.Fix = `git config --global user.name "Your Name" && git config --global user.email you@example.com`
		return it
	}
	ident := strings.TrimSpace(string(out))
	if i := strings.Index(ident, ">"); i > 0 {
		ident = ident[:i+1]
	}
	it.State, it.Detail = OK, ident
	return it
}

func deployKeyItem(linked []board.BoardView) (Item, bool) {
	it := Item{Key: "deploy_key", Label: "altengine deploy key"}
	for _, b := range linked {
		if b.Profile != nil && b.Profile.Deploy.Method == "altengine" {
			it.Boards = append(it.Boards, b.ProjectID)
		}
	}
	if len(it.Boards) == 0 {
		return it, false
	}
	it.Needed = true
	cfg, _ := state.LoadConfig()
	base, signedIn := "", false
	if cfg != nil {
		base, signedIn = cfg.Altengine, cfg.AltengineSignedIn
	}
	// Connecting from the console signs in with altengine for exactly these boards' targets — offered
	// whatever the state, because a target added since the key was made needs connecting again.
	if altengine.CanSignIn(base) {
		it.Actions = []string{ActionSignIn}
	}
	if k, _ := state.Credential(state.DeployKey); k != "" {
		it.State, it.Detail = OK, "set on this machine"
		return it, true
	}
	// A provisioning key from signing in reaches only the `dutyboard…` instances, so it is no
	// stand-in for a deploy key.
	if k, _ := state.Credential(state.AltengineKey); k != "" && !signedIn {
		it.State, it.Detail = OK, "using the key DutyBoard was provisioned with — a narrower deploy key is safer"
		it.Fix = "dutyboard --deploy-key"
		return it, true
	}
	// A secret: made on the machine, never sent through the board.
	it.State, it.Detail, it.Fix = Todo, "not set — boards that deploy to altengine cannot", "dutyboard --deploy-key"
	return it, true
}

func mcpSecretsItem(linked []board.BoardView) (Item, bool) {
	it := Item{Key: "mcp_secrets", Label: "MCP server secrets"}
	var missing []string
	seen := map[string]bool{}
	for _, b := range linked {
		if b.Profile == nil {
			continue
		}
		for _, s := range b.Profile.MCPServers {
			for _, name := range s.Secrets {
				if !seen[b.ProjectID] {
					seen[b.ProjectID] = true
					it.Boards = append(it.Boards, b.ProjectID)
				}
				one := MissingSecret{Board: b.ProjectID, Server: s.Name, Name: name, Header: s.URL != "", Note: s.Note}
				if v, _ := state.Credential(state.MCPSecret(b.ProjectID, s.Name, name)); v == "" {
					missing = append(missing, b.ProjectID+"/"+s.Name+" "+name)
					it.Secrets = append(it.Secrets, one)
				} else {
					it.Stored = append(it.Stored, one)
				}
			}
		}
	}
	if len(it.Boards) == 0 {
		return it, false
	}
	it.Needed = true
	if len(missing) == 0 {
		it.State, it.Detail = OK, "all set on this machine"
		return it, true
	}
	// Set from the console, sealed to this machine's key, or typed here.
	it.State, it.Fix = Todo, "dutyboard --mcp-secrets"
	it.Detail = "not set on this machine: " + strings.Join(missing, ", ")
	return it, true
}

// probeSandbox is what the kernel says it can do; a variable, so a test can stand in another kernel.
var probeSandbox = sandbox.Probe

// sandboxItem is present when this machine asks for its sessions to be sandboxed: ready when the kernel
// can, and a warning when it cannot and they run without it. A machine that has not asked shows
// nothing new. A board of any age takes the item: it is one more key, with the usual fields.
func sandboxItem() (Item, bool) {
	cfg, err := state.LoadConfig()
	if err != nil || !cfg.Sandboxed() {
		return Item{}, false
	}
	it := Item{Key: "sandbox", Label: "Session write sandbox", Needed: true}
	s := probeSandbox()
	if !s.OK() {
		it.State = Todo
		it.Detail = "sessions run without it: " + s.Why + ". `dutyboard --sandbox off` stops asking for it."
		return it, true
	}
	it.State = OK
	it.Detail = fmt.Sprintf("sessions write only in their own folders, the tools, caches and temporary folders (Landlock ABI %d)", s.ABI)
	return it, true
}

// DutyLinksKey is the item by which this dutyboard tells a board that it guards duty_set_blocker for
// its sessions: it signs the call with the session's own agent id, lets a session link only the duty
// it holds, and keeps the tool from note reviews. A board refuses the tool to a machine that does not
// say so, because a dutyboard from before it passes the call through as the session wrote it. Every
// call says it again in a header (board.GuardsHeader), which is what the board trusts per request.
const DutyLinksKey = board.Guards

func dutyLinksItem() Item {
	return Item{Key: DutyLinksKey, Label: "Duty links", State: OK,
		Detail: "a session can make its own duty wait for another on the board, or another wait for its own"}
}

// ChatsKey is the item by which this dutyboard tells the board it answers chats (docs/design/chats.md):
// a board offers a machine for chats only while it reports this item.
const ChatsKey = "chats"

func chatsItem() Item {
	return Item{Key: ChatsKey, Label: "Chats", State: OK,
		Detail: "people on this machine's boards can chat with its agents; a chat reads, and files duties, but changes no project"}
}

// deployChecksItem says this dutyboard holds a duty for its deploy on a board that checks each deploy
// before a duty is done. It is always ready: the console reads its absence to name the machines that
// run an older dutyboard and complete duties without checking.
func deployChecksItem(linked []board.BoardView) Item {
	it := Item{Key: "deploy_checks", Label: "Deploy checks", State: OK,
		Detail: "a duty whose work CI deploys waits for that deploy and is woken to check it, on boards that ask for it"}
	for _, b := range linked {
		if b.Profile != nil && b.Profile.Deploy.CheckAfter {
			it.Boards = append(it.Boards, b.ProjectID)
		}
	}
	return it
}

// DeliveryKey is the readiness item that tells the board this dutyboard runs grouped delivery
// (protocol 1): private child contributions, parent-only publication, and every deploy guard for
// children. The board offers, and lets this machine claim or change, a delivery group's duties only
// while it reports this item as ok and sends the protocol with each request.
const DeliveryKey = "parent_child_delivery_v1"

func deliveryItem() Item {
	return Item{Key: DeliveryKey, Label: "Grouped delivery", State: OK,
		Detail: "delivery children integrate privately into their parent; only the parent lands and deploys the combined work"}
}

// boardSecretsItem is present when a board this machine works names a secret of its own. Its presence
// is also how the board learns this dutyboard can keep them, and so may be sent their values.
func boardSecretsItem(linked []board.BoardView) (Item, bool) {
	it := Item{Key: "board_secrets", Label: "Board secrets"}
	var missing []string
	for _, b := range linked {
		declared := b.DeclaredSecrets()
		if len(declared) == 0 {
			continue
		}
		it.Boards = append(it.Boards, b.ProjectID)
		for _, s := range declared {
			v, _ := state.Credential(state.BoardSecret(b.ProjectID, s.Name))
			set := s.CheckValue(v) == nil
			if !set {
				missing = append(missing, b.ProjectID+" "+s.Name)
			}
			if len(it.BoardSecrets) < maxBoardSecretStates {
				it.BoardSecrets = append(it.BoardSecrets, BoardSecretState{Board: b.ProjectID, Name: s.Name, As: s.As, Set: set})
			}
		}
	}
	if len(it.Boards) == 0 {
		return it, false
	}
	it.Needed = true
	if len(missing) == 0 {
		it.State, it.Detail = OK, "all set on this machine"
		return it, true
	}
	// Missing values do not stop the board being worked: its sessions are told which they lack.
	it.State, it.Fix = Todo, "dutyboard --secrets"
	it.Detail = "not set on this machine: " + strings.Join(missing, ", ")
	return it, true
}
