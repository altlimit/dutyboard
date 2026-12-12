// Package prompt writes what an agent is told when it is given a duty.
//
// Two parts. The SYSTEM part is the same for every duty on a board: how a headless session works
// the board, the board's rules, and what the project is. The DUTY part is the one duty, and what
// done means for it. The loop itself is not in either — the daemon claims, runs, and checks — so
// nothing here asks the agent to poll, claim or pick its own next piece of work.
package prompt

import (
	"bytes"
	"embed"
	"strings"
	"text/template"

	"github.com/altlimit/dutyboard/cli/internal/board"
	"github.com/altlimit/dutyboard/cli/internal/worktree"
)

//go:embed templates/*.md
var files embed.FS

var tmpl = template.Must(template.New("").Funcs(template.FuncMap{
	"join": strings.Join,
}).ParseFS(files, "templates/*.md"))

// Input is everything a prompt is written from.
type Input struct {
	Duty     board.Duty
	Board    board.BoardView
	Rules    string
	RulesAt  int
	Branch   string
	Worktree string
	// Carried is set when the worktree started from a pull request already open: what it holds is done.
	Carried  *worktree.Carried
	Mode     string // push, pr, branch
	Resuming bool
	// Moved is a session resuming in a worktree that has moved since the last one: a new conversation,
	// which has only the files and the thread to go by.
	Moved       bool
	Attempt     int
	ProjectRoot string // the machine's clone of the board's repository
	LocalDir    string // where the board's untracked files live on this machine
	Tools       string // what is installed on this machine, one line each
	Hints       string // what this kind of project usually needs, for setup and rules
	Detected    string // the daemon's reading of the repository's CI, for setup
	Fresh       bool   // the repository has nothing in it yet: setup builds the project's first version
	PrepFailed  string // the board's prep command failed in this worktree: what ran and what it said
	MCPServers  []MCPServer
	// Secrets are the board's own secrets, for a session that may give them to a command; none when the
	// board declares none. WithSecrets is the command that gives them: this dutyboard, quoted, and its
	// subcommand.
	Secrets     []Secret
	WithSecrets string
	Repos       []Repo // the board's other repositories, when it has any
	Files       *Files // set on a board with no repository
	Check       string // what the schedule's check said, when it is why the session was started
	// Memory is what the board's agents have written down for whoever works here next; nil when the
	// board is too old to keep one. Who the session is on the board's team is on the duty (Duty.Team).
	Memory *board.Memory
	// Slim is a session that only reads the duty and routes it: the sections only work needs (the
	// rules in full, linked boards, notes, the machine's tools) are left to be looked up if wanted.
	Slim bool
	// Sandboxed is a session the kernel keeps from writing outside its own folders
	// (docs/design/session-sandbox.md): it is told where it can write.
	Sandboxed bool
	// Delivery is what a delivery parent resumed after its children finished is told of them.
	Delivery *Delivery
}

// DeliveryGuidance is said wherever a session can file, integrate or finish grouped work.
const DeliveryGuidance = "Delivery children never deploy. Their verified changes accumulate in their parent's private work; only the parent delivers the combined result."

// Delivery is a resumed delivery parent's children and how their combined work came into its worktree.
type Delivery struct {
	Phase    string // the group's: open (imported here), sealed (landing) or delivered (landed)
	Children []DeliveryChild
	Imported []string // the repositories the combined work was merged into ("main" for the main one)
	Problem  string   // why it could not be merged, for the session to sort out
}

// DeliveryChild is one child as its parent is told of it.
type DeliveryChild struct {
	ID, Title, Status, State, Reason string
}

// Child is a delivery child: its work goes to its parent, never anywhere it deploys from.
func (in Input) Child() bool { return in.Duty.IsDeliveryChild() }

// MayGroup is a session that may split its duty into delivery children.
func (in Input) MayGroup() bool {
	return (in.Duty.Kind == "work" || in.Duty.Kind == "") && !in.Child() && in.Files == nil
}

// DeliveryGuidance is said wherever a session can file, integrate or finish grouped work.
func (in Input) DeliveryGuidance() string { return DeliveryGuidance }

// MustHandOff reports whether this session's role hands its work to a reviewer instead of landing
// and completing the duty itself.
func (in Input) MustHandOff() bool { return in.Duty.Team.MustHandOff() }

// Files is a duty's folder on a board with no repository: one of one-off tasks, or one that runs an
// account through its MCP servers (Service).
type Files struct {
	Dir, In, Out string   // the folder, the files that came with the duty, and where what it makes goes
	Inputs       []string // what is in In
	Missing      int      // files the person filing it was still attaching when it started
	Service      bool     // the work is done in the account, through the board's MCP servers
	Keep         string   // the folder the board keeps between duties on this machine, when Service
}

// System is the part appended to the agent's own system prompt.
func System(in Input) (string, error) {
	if in.Duty.Kind == "note_review" {
		return render("note-system.md", in)
	}
	return render("system.md", in)
}

// Duty is the prompt for one session.
func Duty(in Input) (string, error) {
	switch in.Duty.Kind {
	case "note_review":
		return render("note-review.md", in)
	case "setup":
		if in.Fresh {
			return render("scaffold.md", in)
		}
		return render("setup.md", in)
	case "rules":
		return render("rules.md", in)
	case "roster":
		return render("roster.md", in)
	case "retro":
		return render("retro.md", in)
	default:
		return render("work.md", in)
	}
}

func render(name string, in Input) (string, error) {
	var b bytes.Buffer
	if err := tmpl.ExecuteTemplate(&b, name, in); err != nil {
		return "", err
	}
	return strings.TrimSpace(b.String()), nil
}

// MCPServer is one of the board's MCP servers a session is connected to, as its instructions name it.
type MCPServer struct {
	Name  string
	Tools []string // the tools it may use; empty for all of them
	Note  string   // what the board's owner says it is for
}

// Secret is one of the board's secrets as a session is told of it: never its value.
type Secret struct {
	Name string
	As   string // board.SecretEnv or board.SecretFile
	Note string // what the board's owner says it is and when to use it
	Set  bool   // this machine has a value for it
}

// Repo is one of a board's other repositories, as a session is told about it.
type Repo struct {
	Name, URL   string
	Path        string // where the duty's worktree of it is, once opened
	Open        bool
	TestCommand string
	Deploy      board.Deploy
	Detected    string // the daemon's reading of this repository's CI, for setup
}
