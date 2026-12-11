package daemon

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/altlimit/dutyboard/cli/internal/board"
	"github.com/altlimit/dutyboard/cli/internal/localmcp"
	"github.com/altlimit/dutyboard/cli/internal/runner"
	"github.com/altlimit/dutyboard/cli/internal/state"
)

// Chats (docs/design/chats.md): a person talking with one of this machine's agents, outside any duty.
// Each message is a turn: the board wakes this machine, which claims the turn, runs the agent in the
// chat's own folder resuming its conversation, and replies. The agent reads the boards the chat reaches
// through the DutyBoard tools — which act as the person, on the board's side — and their folders here,
// and writes nowhere but its own folder.

const (
	// maxChatTurns is how many chats this machine answers at once, apart from its duty sessions: a chat
	// never takes a duty's place.
	maxChatTurns = 2
	// chatTimeout ends a turn that runs this long. The board stops counting a turn after 40 minutes.
	chatTimeout = 30 * time.Minute
	// chatActivityEvery is how often the person is told what the agent is doing.
	chatActivityEvery = 3 * time.Second
)

// unconfinedAgents have no read-only mode of their own: without the machine's sandbox, only the
// machine's owner chats with them.
var unconfinedAgents = map[string]bool{"cursor": true, "antigravity": true}

// chatRun is one chat turn in flight.
type chatRun struct {
	ID      string
	Token   string // what its session's DutyBoard tools are known by at the bridge
	cancel  context.CancelFunc
	stopped atomic.Bool
	mu      sync.Mutex
	turn    string
}

func (c *chatRun) setTurn(t string) {
	c.mu.Lock()
	c.turn = t
	c.mu.Unlock()
}

func (c *chatRun) stop() {
	c.stopped.Store(true)
	c.cancel()
}

// takeChat answers chat id's waiting turn, unless it is already being answered or this machine is
// answering as many as it does at once — then a later poll finds it still waiting.
func (d *Daemon) takeChat(ctx context.Context, id string) {
	if id == "" || ctx == nil {
		return
	}
	d.mu.Lock()
	if _, busy := d.chats[id]; busy || len(d.chats) >= maxChatTurns {
		d.mu.Unlock()
		return
	}
	rctx, cancel := context.WithCancel(ctx)
	c := &chatRun{ID: id, Token: randomHex(24), cancel: cancel}
	d.chats[id] = c
	d.chatTokens[c.Token] = c
	d.mu.Unlock()

	d.wg.Add(1)
	go func() {
		defer d.wg.Done()
		defer cancel()
		d.answerChat(ctx, rctx, c)
		d.mu.Lock()
		delete(d.chats, id)
		delete(d.chatTokens, c.Token)
		d.mu.Unlock()
		if ctx.Err() == nil {
			d.wake() // another chat may be waiting for the slot
		}
	}()
}

// stopChat stops the turn a person asked to stop.
func (d *Daemon) stopChat(id string) {
	d.mu.Lock()
	c := d.chats[id]
	d.mu.Unlock()
	if c != nil {
		d.log.Printf("chat %s: stopped from the console", id)
		c.stop()
	}
}

func (d *Daemon) chatSession(token string) *chatRun {
	d.mu.Lock()
	defer d.mu.Unlock()
	return d.chatTokens[token]
}

// answerChat claims chat c's turn, runs the agent, and replies.
func (d *Daemon) answerChat(dctx, rctx context.Context, c *chatRun) {
	turn, err := d.api.ClaimChat(dctx, c.ID)
	if err != nil {
		if !board.IsStatus(err, 409) && !board.IsStatus(err, 404) {
			d.log.Printf("chat %s: claiming its turn: %v", c.ID, err)
		}
		return
	}
	c.setTurn(turn.TurnID)
	reply := func(text, session string, failed bool) {
		ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		if err := d.api.ReplyChat(ctx, c.ID, turn.TurnID, text, session, failed); err != nil {
			d.log.Printf("chat %s: replying: %v", c.ID, err)
		}
	}

	d.mu.Lock()
	paused, machine := d.paused, ""
	if d.me != nil {
		machine = d.me.Machine.Name
	}
	d.mu.Unlock()
	if paused {
		reply("This machine is paused, so it is not answering chats. Its owner can resume it on the Machines page.", "", true)
		return
	}
	agent, err := runner.For(turn.Option.Agent)
	if err == nil {
		err = agent.Check(rctx)
	}
	if err != nil {
		reply(fmt.Sprintf("%s cannot run %s right now: %v", machine, turn.Option.Agent, err), "", true)
		return
	}
	sandboxed := d.sandboxing()
	if !sandboxed && !turn.Own && unconfinedAgents[turn.Option.Agent] {
		reply(fmt.Sprintf("%s has no sandbox to keep %s from changing files, so only its owner chats with it. Choose another agent.", machine, turn.Option.Agent), "", true)
		return
	}
	dir := filepath.Join(ProjectsRoot(d.opt.Config), "_chats", c.ID)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		reply("This machine could not make the chat's folder: "+err.Error(), "", true)
		return
	}
	folders := d.chatFolders(turn.Boards)
	system := chatInstructions(turn, machine, dir, folders)
	d.log.Printf("chat %s: answering %s with %s", c.ID, turn.Person, optionName(turn.Option))

	resume := turn.Session != ""
	session := turn.Session
	if !resume {
		session = newSessionID()
	}
	job := d.chatJob(c, turn, dir, system, chatTask(turn, !resume), session, resume, folders)
	if sandboxed {
		job.Sandbox = d.sessionSandbox(job)
	}
	outcome := agent.Run(rctx, job)
	if outcome.SessionNotFound && resume && !c.stopped.Load() {
		// The conversation is gone from this machine: start it again with what the chat said so far.
		session = newSessionID()
		job = d.chatJob(c, turn, dir, system, chatTask(turn, true), session, false, folders)
		if sandboxed {
			job.Sandbox = d.sessionSandbox(job)
		}
		outcome = agent.Run(rctx, job)
	}
	if outcome.Session != "" {
		session = outcome.Session
	}
	if dctx.Err() != nil && !c.stopped.Load() {
		reply("The machine stopped while answering. Send it again.", session, true)
		return
	}
	text, failed := chatAnswer(outcome, c.stopped.Load(), turn.Option)
	reply(text, session, failed)
}

// chatAnswer is what a turn's session ended with, as the chat's next message.
func chatAnswer(o runner.Outcome, stopped bool, option board.AgentOption) (string, bool) {
	switch {
	case stopped:
		return "Stopped.", true
	case o.Limited:
		msg := optionName(option) + " is at its usage limit on this machine."
		if !o.ResetsAt.IsZero() {
			msg += " It resets at " + o.ResetsAt.UTC().Format("15:04 MST, Jan 2") + "."
		}
		return msg, true
	case o.TimedOut:
		return fmt.Sprintf("The agent took longer than %d minutes and was stopped.", int(chatTimeout.Minutes())), true
	case o.Err != nil:
		return "The agent failed: " + o.Err.Error(), true
	case o.IsError:
		return strings.TrimSpace(o.Result), true
	}
	return strings.TrimSpace(o.Result), false
}

// chatFolders are the folders on this machine of the boards a chat reaches, by board id.
func (d *Daemon) chatFolders(boards []board.ChatBoard) map[string]string {
	d.mu.Lock()
	defer d.mu.Unlock()
	out := map[string]string{}
	for _, b := range boards {
		if folder := d.workspaces[b.ProjectID]; folder != "" {
			out[b.ProjectID] = folder
		}
	}
	return out
}

// chatJob is one session of a chat turn.
func (d *Daemon) chatJob(c *chatRun, turn *board.ChatTurn, dir, system, task, session string, resume bool, folders map[string]string) runner.Job {
	addDirs := make([]string, 0, len(folders))
	for _, b := range turn.Boards {
		if f := folders[b.ProjectID]; f != "" {
			addDirs = append(addDirs, f)
		}
	}
	var sentAt time.Time
	var sending atomic.Bool
	return runner.Job{
		Dir: dir, Prompt: task, Instructions: system, SessionID: session, Resume: resume,
		Name:  "DutyBoard chat",
		Model: turn.Option.Model, Effort: turn.Option.Effort, NativeEffort: true,
		Mark:       "DUTYBOARD_RUN_TOKEN=" + c.Token,
		Timeout:    chatTimeout,
		SessionDir: state.Path("run", "sessions", c.Token),
		// Only the DutyBoard server, through the bridge, where the token says which chat it is.
		MCPServers: []runner.MCPServer{{
			Name: "dutyboard", Command: d.exe, Args: []string{"mcp"},
			Env:     map[string]string{homeVar: state.Home()},
			Secrets: map[string]string{"DUTYBOARD_RUN_TOKEN": c.Token},
		}},
		// The boards' folders, to read. A chat changes no project: without the machine's sandbox, the
		// agent's own read-only mode keeps it to reading (runner.Access.ReadOnly).
		AddDirs: addDirs,
		Access:  runner.Access{ReadOnly: true},
		Inherit: d.withoutHome(os.Environ()),
		Env:     d.withoutHome(append(d.tools.SessionEnv(d.hidden), "DUTYBOARD_RUN_TOKEN="+c.Token, localmcp.BridgeEnv+"="+d.bridge)),
		OnActivity: func(line string) {
			if time.Since(sentAt) < chatActivityEvery || !sending.CompareAndSwap(false, true) {
				return
			}
			sentAt = time.Now()
			go func() {
				defer sending.Store(false)
				ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
				defer cancel()
				if stopping, err := d.api.ChatActivity(ctx, c.ID, turn.TurnID, line); err == nil && stopping {
					c.stop()
				}
			}()
		},
	}
}

// chatInstructions are what a chat's agent is told about where it is, added to its own system prompt.
func chatInstructions(turn *board.ChatTurn, machine, dir string, folders map[string]string) string {
	var b strings.Builder
	person := turn.Person
	if person == "" {
		person = "a person"
	}
	fmt.Fprintf(&b, "You are chatting with %s through DutyBoard, on the machine %q. This is a conversation, not a duty: answer what they ask.\n\n", person, machine)
	if len(turn.Boards) > 0 {
		b.WriteString("Their boards you can reach (DutyBoard tools take the project_id):\n")
		for _, bd := range turn.Boards {
			fmt.Fprintf(&b, "- %s (%s)", bd.Name, bd.ProjectID)
			if f := folders[bd.ProjectID]; f != "" {
				fmt.Fprintf(&b, " — its files: %s", f)
			}
			b.WriteString("\n")
		}
		b.WriteString("\n")
	}
	fmt.Fprintf(&b, "Read those folders and the boards to answer; run only commands that read. Change nothing in them: a change to a project is a duty, filed with duty_enqueue when they ask for it. Your own folder, %s, is the only place you write. Answer in short markdown.", dir)
	return b.String()
}

// chatTask is the turn's prompt: the person's new messages, and — for a conversation starting here
// (fresh) — what was said before them.
func chatTask(turn *board.ChatTurn, fresh bool) string {
	var b strings.Builder
	if fresh {
		pending := map[int]bool{}
		for _, m := range turn.Pending {
			pending[m.Seq] = true
		}
		var earlier []board.ChatMessage
		for _, m := range turn.Recent {
			if !pending[m.Seq] && m.Role != "error" {
				earlier = append(earlier, m)
			}
		}
		if len(earlier) > 0 {
			b.WriteString("Earlier in this conversation:\n\n")
			for _, m := range earlier {
				who := "Them"
				if m.Role == "agent" {
					who = "You"
				}
				fmt.Fprintf(&b, "**%s:** %s\n\n", who, m.Text)
			}
			b.WriteString("Now they say:\n\n")
		}
	}
	for i, m := range turn.Pending {
		if i > 0 {
			b.WriteString("\n\n")
		}
		b.WriteString(m.Text)
	}
	return b.String()
}
