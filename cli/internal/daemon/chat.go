package daemon

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/altlimit/dutyboard/cli/internal/board"
	"github.com/altlimit/dutyboard/cli/internal/localmcp"
	"github.com/altlimit/dutyboard/cli/internal/redact"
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
	// chatActivityEvery is how often the agent's new steps are sent to the person's tabs.
	chatActivityEvery = time.Second
	// chatHeartbeatEvery is how often a quiet turn still asks whether it was stopped or steered, for a
	// live event that went astray.
	chatHeartbeatEvery = 10 * time.Second
	// maxTrail is the most steps a turn keeps.
	maxTrail = 200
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
	// steerWaiting is the person having written while the turn runs, not yet shown to the session.
	steerWaiting atomic.Bool
	// deleted is the chat having been deleted: its folder goes once the turn ends.
	deleted atomic.Bool
	trail   chatTrail
	mu      sync.Mutex
	turn    string
	dir     string   // the chat's folder, where the person's files are put for the agent
	shared  []string // file_id of each file the agent shared this turn (chat_share), for its answer
}

func (c *chatRun) turnID() string {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.turn
}

func (c *chatRun) setTurn(t string) {
	c.mu.Lock()
	c.turn, c.shared = t, nil
	c.mu.Unlock()
}

func (c *chatRun) sharedFiles() []string {
	c.mu.Lock()
	defer c.mu.Unlock()
	return slices.Clone(c.shared)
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
		if c.deleted.Load() {
			d.removeChatFolder(id)
		}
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

// chatDeleted stops a deleted chat's turn, if one runs, and removes its folder: now, or when the turn
// has ended.
func (d *Daemon) chatDeleted(id string) {
	d.mu.Lock()
	c := d.chats[id]
	if c != nil {
		c.deleted.Store(true)
	}
	d.mu.Unlock()
	if c != nil {
		c.stop()
		return
	}
	d.removeChatFolder(id)
}

// chatMoved lets go of a chat that went on with an agent on another machine. The chat was idle when
// it moved, so there is no turn here to stop; one that runs anyway keeps its folder, for the sweep.
func (d *Daemon) chatMoved(id string) {
	d.mu.Lock()
	_, running := d.chats[id]
	d.mu.Unlock()
	if !running {
		d.removeChatFolder(id)
	}
}

// maxKnownChats is how many chat folders one sweep asks the board about: its limit for one call.
const maxKnownChats = 100

// sweepChatFolders removes the folders of chats that are no longer this machine's — deleted, or moved
// to another, while this machine was off or missed the event. Hourly, like sweepFinished.
func (d *Daemon) sweepChatFolders(ctx context.Context) {
	d.mu.Lock()
	due := time.Since(d.chatsSwept) >= sweepEvery
	if due {
		d.chatsSwept = time.Now()
	}
	d.mu.Unlock()
	if !due || d.api == nil {
		return
	}
	entries, err := os.ReadDir(filepath.Join(ProjectsRoot(d.opt.Config), "_chats"))
	if err != nil {
		return
	}
	var ids []string
	for _, e := range entries {
		if e.IsDir() && strings.HasPrefix(e.Name(), "chat_") {
			ids = append(ids, e.Name())
		}
	}
	for len(ids) > 0 {
		part := ids[:min(len(ids), maxKnownChats)]
		ids = ids[len(part):]
		known, err := d.api.KnownChats(ctx, part)
		if err != nil {
			d.log.Printf("checking chat folders: %v", err)
			return // the next sweep asks again
		}
		keep := map[string]bool{}
		for _, id := range known {
			keep[id] = true
		}
		for _, id := range part {
			d.mu.Lock()
			_, running := d.chats[id]
			d.mu.Unlock()
			if !keep[id] && !running {
				d.removeChatFolder(id)
			}
		}
	}
}

func (d *Daemon) removeChatFolder(id string) {
	if !strings.HasPrefix(id, "chat_") || strings.ContainsAny(id, `/\.`) {
		return
	}
	if err := os.RemoveAll(filepath.Join(ProjectsRoot(d.opt.Config), "_chats", id)); err != nil {
		d.log.Printf("chat %s: removing its folder: %v", id, err)
	}
}

// steerChat marks that the person wrote to the chat's running turn: its session reads it at its next step.
func (d *Daemon) steerChat(id string) {
	d.mu.Lock()
	c := d.chats[id]
	d.mu.Unlock()
	if c != nil {
		c.steerWaiting.Store(true)
	}
}

// takeSteer is what the person wrote since the session last looked, as it is to read it; "" when
// nothing, or when the board cannot say — it is kept for the next step then.
func (d *Daemon) takeSteer(ctx context.Context, c *chatRun) string {
	if c == nil || d.api == nil || !c.steerWaiting.Swap(false) {
		return ""
	}
	cctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	msgs, err := d.api.ChatSteer(cctx, c.ID, c.turnID())
	if err != nil {
		if !board.IsStatus(err, 409) && !board.IsStatus(err, 404) {
			c.steerWaiting.Store(true)
		}
		return ""
	}
	c.mu.Lock()
	dir := c.dir
	c.mu.Unlock()
	if dir != "" {
		fetchChatFiles(ctx, dir, msgs)
	}
	return steerText(msgs)
}

// steerText is the person's messages during a turn, as the session reads them.
func steerText(msgs []board.ChatMessage) string {
	if len(msgs) == 0 {
		return ""
	}
	var b strings.Builder
	b.WriteString("The person wrote while you are answering:\n")
	for _, m := range msgs {
		b.WriteString("- " + strings.ReplaceAll(strings.TrimSpace(m.Text), "\n", "\n  ") + "\n")
		writeFiles(&b, m.Files, "  ")
	}
	b.WriteString("Take it into account from here on, and answer it in this reply.")
	return b.String()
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
		text = d.chatMasker().String(text)
		if err := d.api.ReplyChat(ctx, c.ID, turn.TurnID, text, session, failed, c.trail.final(text), c.sharedFiles()); err != nil {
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
	c.mu.Lock()
	c.dir = dir // read by the bridge, for files sent mid-turn
	c.mu.Unlock()
	fetchChatFiles(rctx, dir, turn.Pending)
	if turn.Session == "" {
		// A session starting here — the chat's first, or one switched to this agent — gets the earlier files too.
		fetchChatFiles(rctx, dir, turn.Recent)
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
	flushed := d.sendTrail(rctx, c, turn.TurnID)
	defer flushed()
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
	return runner.Job{
		Dir: dir, Prompt: task, Instructions: system, SessionID: session, Resume: resume,
		Name:  "DutyBoard chat",
		Model: turn.Option.Model, Effort: turn.Option.Effort, NativeEffort: true,
		Mark:       "DUTYBOARD_RUN_TOKEN=" + c.Token,
		Timeout:    chatTimeout,
		SessionDir: state.Path("run", "sessions", c.Token),
		// What the person writes mid-turn reaches the session after its next tool, or before it stops.
		Hook: []string{d.exe, "hook"},
		// Only the DutyBoard server, through the bridge, where the token says which chat it is.
		MCPServers: []runner.MCPServer{{
			Name: "dutyboard", Command: d.exe, Args: []string{"mcp"},
			Env:     map[string]string{homeVar: state.Home()},
			Secrets: map[string]string{"DUTYBOARD_RUN_TOKEN": c.Token},
		}},
		// The boards' folders, to read. A chat changes no project: without the machine's sandbox, the
		// agent's own read-only mode keeps it to reading (runner.Access.ReadOnly).
		AddDirs:    addDirs,
		Access:     runner.Access{ReadOnly: true},
		Inherit:    d.withoutHome(os.Environ()),
		Env:        d.withoutHome(append(d.tools.SessionEnv(d.hidden), "DUTYBOARD_RUN_TOKEN="+c.Token, localmcp.BridgeEnv+"="+d.bridge)),
		OnActivity: func(line string) { c.trail.add("tool", line) },
		OnText:     func(kind, text string) { c.trail.add(kind, text) },
		// The person may not be one who sees the boards' secrets: none reaches them, as steps or answer.
		SecretMasker: d.chatMasker,
	}
}

// chatTrail is what the agent did on its way to an answer, as it happens: what was sent to the person
// so far, and what was not yet.
type chatTrail struct {
	mu    sync.Mutex
	steps []board.ChatStep
	sent  int
}

func (t *chatTrail) add(kind, text string) {
	text = strings.TrimSpace(text)
	if text == "" {
		return
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	if n := len(t.steps); n > 0 && t.steps[n-1].Kind == kind && t.steps[n-1].Text == text {
		return // the same step said twice in a row
	}
	t.steps = append(t.steps, board.ChatStep{Kind: kind, Text: text, At: time.Now().UnixMilli()})
	if over := len(t.steps) - maxTrail; over > 0 {
		t.steps = append([]board.ChatStep(nil), t.steps[over:]...)
		t.sent = max(0, t.sent-over)
	}
}

// unsent takes the steps not sent yet.
func (t *chatTrail) unsent() []board.ChatStep {
	t.mu.Lock()
	defer t.mu.Unlock()
	out := append([]board.ChatStep(nil), t.steps[t.sent:]...)
	t.sent = len(t.steps)
	return out
}

// final is the trail kept with the answer: without the answer itself, which the agent also wrote as
// its last text.
func (t *chatTrail) final(answer string) []board.ChatStep {
	t.mu.Lock()
	defer t.mu.Unlock()
	steps := t.steps
	if n := len(steps); n > 0 && steps[n-1].Kind == "text" && strings.TrimSpace(steps[n-1].Text) == strings.TrimSpace(answer) {
		steps = steps[:n-1]
	}
	return append([]board.ChatStep{}, steps...)
}

// sendTrail sends the turn's new steps to the person every chatActivityEvery, and asks every
// chatHeartbeatEvery when there are none, until the returned stop is called.
func (d *Daemon) sendTrail(ctx context.Context, c *chatRun, turnID string) (stop func()) {
	done := make(chan struct{})
	finished := make(chan struct{})
	go func() {
		defer close(finished)
		tick := time.NewTicker(chatActivityEvery)
		defer tick.Stop()
		var asked time.Time
		for {
			select {
			case <-done:
				return
			case <-ctx.Done():
				return
			case <-tick.C:
			}
			steps := c.trail.unsent()
			if len(steps) == 0 && time.Since(asked) < chatHeartbeatEvery {
				continue
			}
			asked = time.Now()
			cctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
			stopping, steer, err := d.api.ChatActivity(cctx, c.ID, turnID, steps)
			cancel()
			if err != nil {
				continue
			}
			if stopping {
				c.stop()
			}
			if steer {
				c.steerWaiting.Store(true) // a live event that went astray
			}
		}
	}()
	return func() {
		close(done)
		<-finished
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
	if turn.Focus != "" {
		fmt.Fprintf(&b, "They started this chat about the board %s.\n\n", turn.Focus)
	}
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
				switch m.Role {
				case "agent":
					who = "You"
				case "card":
					who = "You (a card)"
				case "note":
					who = "Note"
				}
				text := m.Text
				if len(m.Files) > 0 {
					names := make([]string, len(m.Files))
					for i, f := range m.Files {
						where := f.Name
						if f.Path != "" {
							where = f.Path
						}
						names[i] = where + " (file_id " + f.FileID + ")"
					}
					text = strings.TrimSpace(text + " [attached: " + strings.Join(names, ", ") + "]")
				}
				fmt.Fprintf(&b, "**%s:** %s\n\n", who, text)
			}
			b.WriteString("Now they say:\n\n")
		}
	}
	if len(turn.Decisions) > 0 {
		b.WriteString("They decided on your proposals:\n")
		for _, d := range turn.Decisions {
			fmt.Fprintf(&b, "- %s: %s", d.State, d.Summary)
			if d.Error != "" {
				fmt.Fprintf(&b, " (%s)", d.Error)
			}
			b.WriteString("\n")
		}
		b.WriteString("\n")
	}
	for i, m := range turn.Pending {
		if i > 0 {
			b.WriteString("\n\n")
		}
		b.WriteString(m.Text)
		if len(m.Files) > 0 {
			if m.Text != "" {
				b.WriteString("\n\n")
			}
			writeFiles(&b, m.Files, "")
		}
	}
	return strings.TrimRight(b.String(), "\n")
}

// chatMasker matches the secret values this machine holds for its boards, as its log does: a chat's
// person need not be someone who may see them.
func (d *Daemon) chatMasker() *redact.Masker {
	if d.logOutput == nil {
		return nil
	}
	return d.logOutput.mask.Load()
}

// shareChatFile answers chat_share: a file from the chat's own folder, put in the chat for the answer.
// Only the folder's own files — nothing a link in it points to outside.
func (d *Daemon) shareChatFile(ctx context.Context, c *chatRun, id json.RawMessage, args map[string]any) json.RawMessage {
	c.mu.Lock()
	dir, turn := c.dir, c.turn
	c.mu.Unlock()
	rel, _ := args["path"].(string)
	if dir == "" || strings.TrimSpace(rel) == "" {
		return toolText(id, "path is the file's path in your folder", true)
	}
	path := rel
	if !filepath.IsAbs(path) {
		path = filepath.Join(dir, path)
	}
	realDir, err := filepath.EvalSymlinks(dir)
	if err == nil {
		path, err = filepath.EvalSymlinks(filepath.Clean(path))
	}
	if err != nil || !within(path, realDir) {
		return toolText(id, fmt.Sprintf("%s is not a file in your folder, %s", rel, dir), true)
	}
	st, err := os.Stat(path)
	if err != nil || !st.Mode().IsRegular() {
		return toolText(id, fmt.Sprintf("%s is not a file in your folder, %s", rel, dir), true)
	}
	if st.Size() > board.AttachmentLimit {
		return toolText(id, fmt.Sprintf("%s is %s: the limit is %s", rel, sizeText(st.Size()), sizeText(board.AttachmentLimit)), true)
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return toolText(id, "reading "+rel+": "+err.Error(), true)
	}
	name := filepath.Base(path)
	if label, found := d.chatMasker().ContainsBytes(data); found {
		return toolText(id, fmt.Sprintf("%s was not shared: it contains [secret:%s]", rel, label), true)
	}
	fileID, err := d.api.ShareChatFile(ctx, c.ID, turn, name, data)
	if err != nil {
		return toolText(id, "sharing "+name+": "+err.Error(), true)
	}
	c.mu.Lock()
	if c.turn == turn {
		c.shared = append(c.shared, fileID)
	}
	c.mu.Unlock()
	return toolText(id, fmt.Sprintf("Shared %s (file_id %s): it shows on your answer.", name, fileID), false)
}

// maxChatFileBytes is the most this machine fetches of one file: the board's own limit.
const maxChatFileBytes = 50 << 20

// writeFiles lists a message's files as the agent reads them: where each is, and its id for the tools
// that attach it to a duty.
func writeFiles(b *strings.Builder, files []board.ChatFile, indent string) {
	if len(files) == 0 {
		return
	}
	b.WriteString(indent + "Attached:\n")
	for _, f := range files {
		where := f.Path
		if where == "" {
			where = f.Name + " (could not be fetched to this machine)"
		}
		fmt.Fprintf(b, "%s- %s — %s, %s, file_id %s\n", indent, where, f.ContentType, sizeText(f.Size), f.FileID)
	}
}

func sizeText(n int64) string {
	switch {
	case n >= 1<<20:
		return fmt.Sprintf("%.1f MB", float64(n)/(1<<20))
	case n >= 1<<10:
		return fmt.Sprintf("%d KB", n/(1<<10))
	}
	return fmt.Sprintf("%d bytes", n)
}

// fetchChatFiles puts the messages' files in the chat's folder, under files/, and sets each one's Path.
// A file that cannot be fetched is left without one, and the agent is told so.
func fetchChatFiles(ctx context.Context, dir string, msgs []board.ChatMessage) {
	for i := range msgs {
		for j := range msgs[i].Files {
			f := &msgs[i].Files[j]
			if f.URL == "" {
				continue
			}
			rel, err := fetchChatFile(ctx, dir, f)
			if err != nil {
				continue
			}
			f.Path = rel
		}
	}
}

func fetchChatFile(ctx context.Context, dir string, f *board.ChatFile) (string, error) {
	folder := filepath.Join(dir, "files")
	if err := os.MkdirAll(folder, 0o755); err != nil {
		return "", err
	}
	name := chatFileName(f.Name)
	path := filepath.Join(folder, name)
	if st, err := os.Stat(path); err == nil && f.Size > 0 && st.Size() == f.Size {
		// Fetched before, for an earlier turn or session of this chat.
		return filepath.ToSlash(filepath.Join("files", name)), nil
	} else if err == nil {
		ext := filepath.Ext(name)
		id := f.FileID
		if len(id) > 6 {
			id = id[len(id)-6:]
		}
		name = strings.TrimSuffix(name, ext) + "-" + strings.ToLower(id) + ext
		path = filepath.Join(folder, name)
	}
	cctx, cancel := context.WithTimeout(ctx, 5*time.Minute)
	defer cancel()
	req, err := http.NewRequestWithContext(cctx, http.MethodGet, f.URL, nil)
	if err != nil {
		return "", err
	}
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		return "", err
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return "", fmt.Errorf("fetching %s: %s", f.Name, res.Status)
	}
	tmp, err := os.CreateTemp(folder, ".fetch-*")
	if err != nil {
		return "", err
	}
	n, err := io.Copy(tmp, io.LimitReader(res.Body, maxChatFileBytes+1))
	if cerr := tmp.Close(); err == nil {
		err = cerr
	}
	if err == nil && n > maxChatFileBytes {
		err = fmt.Errorf("%s is larger than %d MB", f.Name, maxChatFileBytes>>20)
	}
	if err == nil {
		err = os.Rename(tmp.Name(), path)
	}
	if err != nil {
		os.Remove(tmp.Name())
		return "", err
	}
	return filepath.ToSlash(filepath.Join("files", name)), nil
}

// chatFileName is a file's name made safe for any filesystem this runs on.
func chatFileName(name string) string {
	name = filepath.Base(strings.ReplaceAll(name, `\`, "/"))
	name = strings.Map(func(r rune) rune {
		if r < 32 || strings.ContainsRune(`<>:"/\|?*`, r) {
			return '_'
		}
		return r
	}, name)
	name = strings.Trim(name, ". ")
	if name == "" {
		name = "file"
	}
	if len(name) > 120 {
		ext := filepath.Ext(name)
		if len(ext) > 20 {
			ext = ""
		}
		name = name[:120-len(ext)] + ext
	}
	return name
}
