// Package daemon is the program's long-running half: it keeps the machine connected to its
// DutyBoard, decides what to work on, and runs one agent session per duty.
//
// The loop is code, not instructions. The daemon claims the duty, prepares its worktree, starts the
// agent with that one duty, and asks the board afterwards what state the session left it in —
// finished, parked on a question, or still held because the session stopped early. The agent never
// polls, claims, or picks its own next piece of work.
package daemon

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"log"
	"os"
	"path/filepath"
	"slices"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/altlimit/dutyboard/cli/internal/board"
	"github.com/altlimit/dutyboard/cli/internal/deploy"
	"github.com/altlimit/dutyboard/cli/internal/live"
	"github.com/altlimit/dutyboard/cli/internal/localmcp"
	"github.com/altlimit/dutyboard/cli/internal/runner"
	"github.com/altlimit/dutyboard/cli/internal/state"
	"github.com/altlimit/dutyboard/cli/internal/tools"
	"github.com/altlimit/dutyboard/cli/internal/worktree"
)

// How often the daemon polls every board when nothing tells it to sooner. Board channels are the
// normal path; this catches a publish the platform dropped. Without live updates at all it polls
// much more often, because then it is the only path.
const (
	fallbackPoll = 15 * time.Minute
	pollNoLive   = 2 * time.Minute
	debounce     = 2 * time.Second
	// stopAfter is how long a duty may be missing from what this machine holds before its session is
	// stopped. A session that parks or finishes its own duty is gone well within it.
	stopAfter = 60 * time.Second
	// sweepEvery is how often the duties this machine keeps work for are checked when no event says to.
	sweepEvery = time.Hour
)

// Options configure a daemon.
type Options struct {
	Version string
	Config  *state.Config
	Key     string
	Out     io.Writer
	// Accepted are setup requests a person at this machine has agreed to, on a machine set to ask.
	Accepted []string
}

// Daemon is one machine's worker.
type Daemon struct {
	opt       Options
	api       *board.Client
	wt        *worktree.Manager
	tools     *tools.Registry
	log       *log.Logger
	logOutput *daemonLog
	exe       string
	github    deploy.GitHub // nil uses gh with the run's redactions
	// bridge is the local MCP bridge's address, which every session is given (localmcp.BridgeEnv). Set
	// in Run before any session starts.
	bridge string

	// refreshMu keeps one refresh — reading this machine's boards, then forgetting the secrets they no
	// longer name — from interleaving with another, or with storing secrets checked against the boards.
	// Taken before mu, never while holding it.
	refreshMu sync.Mutex
	// endMu lets one deploy wait at a time be closed (closeWait).
	endMu sync.Mutex

	mu           sync.Mutex
	me           *board.Me
	workspaces   map[string]string          // board → linked folder
	views        map[string]board.BoardView // board → profile and runner
	runs         map[string]*Run            // duty → session in flight
	tokens       map[string]*Run            // run token → session
	chats        map[string]*chatRun        // chat → its turn in flight (chat.go)
	chatTokens   map[string]*chatRun        // chat session's token → its turn
	secretValues map[string][]secretValue   // latest credentials of each linked board
	locks        map[string]*worktree.Lock  // board → integration lock
	rules        map[string]rulesEntry
	polled       map[string]board.PollBoard
	reported     map[string]string
	reportedAt   map[string]time.Time
	reportDue    map[string]bool
	requests     map[string]bool          // setup requests being handled
	accepted     map[string]bool          // setup requests a person here agreed to
	held         map[string]board.Request // setup requests waiting for a person here to agree
	inputs       map[string]chan struct{} // sign-ins waiting on something pasted in the console
	problems     map[string]string        // board → what stops this machine working it
	notices      map[string]string        // board → what the owner should fix, which does not stop work
	access       map[string]accessCheck
	waits        map[string]*waitWorker // duty → the worker driving its deploy wait
	follow       *deploy.Options        // how long a deploy is followed, when not deployOptions (tests)
	ghOK         bool
	ghCheckedAt  time.Time
	zoneChecked  map[string]time.Time
	readiness    readinessState
	limits       map[string]time.Time
	limitWakeAt  time.Time
	quotaRetries map[string]string
	paused       bool
	eligibility  eligibilityWake // owned by Run/tick, never session goroutines
	sweepDue     bool
	sweptAt      time.Time
	chatsSwept   time.Time // sweepChatFolders
	// moveDue asks for the worktrees still in the daemon's home to be moved out (moveWorktrees); movedAt
	// is when that was last tried, and movesWaiting how many waited then for what works in them.
	moveDue      bool
	movedAt      time.Time
	movesWaiting int
	// said is what the log last said about a topic that every session would otherwise repeat, such as
	// whether sessions are sandboxed (sayChanged).
	said map[string]string

	ctx    context.Context // Run's, for work a person starts from the control socket
	wg     sync.WaitGroup
	wakeCh chan struct{}
	relink chan struct{}
	stop   context.CancelFunc
}

type rulesEntry struct {
	version int
	body    string
}

// New prepares a daemon.
func New(opt Options) (*Daemon, error) {
	if opt.Out == nil {
		opt.Out = os.Stdout
	}
	exe, err := os.Executable()
	if err != nil {
		return nil, err
	}
	// What the console installed, where the PATH the service was installed with would not find it.
	for _, dir := range opt.Config.ToolPath {
		if fi, err := os.Stat(dir); err == nil && fi.IsDir() {
			prependPath(dir)
		}
	}
	// "_tools" is no board's folder: board ids are lowercase letters, digits and dashes.
	tools.UseDir(filepath.Join(ProjectsRoot(opt.Config), "_tools"))
	reg, err := tools.Load()
	if err != nil {
		return nil, fmt.Errorf("reading the tool registry: %w", err)
	}
	api := board.New(opt.Config.Server, opt.Key)
	api.Origin = opt.Config.MachineID
	// Sent on every call, so the board shows the version this machine is running rather than the
	// one it first paired with.
	api.Version = opt.Version
	logOutput := &daemonLog{out: opt.Out}
	logger := log.New(logOutput, "", log.LstdFlags)
	accepted := map[string]bool{}
	for _, id := range opt.Accepted {
		accepted[id] = true
	}
	d := &Daemon{
		opt:         opt,
		api:         api,
		wt:          &worktree.Manager{Root: WorktreesRoot(opt.Config), Earlier: state.Path("worktrees"), Recorded: recordedWorktree, Log: logWriter{logger}},
		moveDue:     true,
		tools:       reg,
		log:         logger,
		logOutput:   logOutput,
		exe:         exe,
		workspaces:  map[string]string{},
		views:       map[string]board.BoardView{},
		runs:        map[string]*Run{},
		tokens:      map[string]*Run{},
		chats:       map[string]*chatRun{},
		chatTokens:  map[string]*chatRun{},
		locks:       map[string]*worktree.Lock{},
		rules:       map[string]rulesEntry{},
		polled:      map[string]board.PollBoard{},
		reported:    map[string]string{},
		reportedAt:  map[string]time.Time{},
		reportDue:   map[string]bool{},
		zoneChecked: map[string]time.Time{},
		requests:    map[string]bool{},
		accepted:    accepted,
		held:        map[string]board.Request{},
		inputs:      map[string]chan struct{}{},
		problems:    map[string]string{},
		notices:     map[string]string{},
		access:      map[string]accessCheck{},
		wakeCh:      make(chan struct{}, 1),
		relink:      make(chan struct{}, 1),
	}
	d.wt.Environ = func() []string { return d.commandEnv() }
	return d, nil
}

// recordedWorktree is where a duty's worktree was made, as its run record says.
func recordedWorktree(board, duty string) string {
	records, err := state.RunRecords()
	if err != nil {
		return ""
	}
	if rec := records[duty]; rec.Board == board {
		return rec.Worktree
	}
	return ""
}

type logWriter struct{ l *log.Logger }

func (w logWriter) Write(p []byte) (int, error) {
	if s := strings.TrimSpace(string(p)); s != "" {
		w.l.Print(s)
	}
	return len(p), nil
}

// ErrRunning is another daemon running for this home, so this one did not start.
var ErrRunning = state.ErrDaemonRunning

// lockWait is how long a starting daemon waits for one that is stopping: shutdown gives its sessions
// 20s to end.
const lockWait = 45 * time.Second

// ErrRevoked is this machine's key, revoked in the console.
var ErrRevoked = errors.New("this machine was revoked in the console — run `dutyboard` again to pair it")

// Run works the boards until ctx ends or the machine is revoked.
func (d *Daemon) Run(ctx context.Context) error {
	ctx, cancel := context.WithCancel(ctx)
	d.stop = cancel
	d.ctx = ctx
	defer cancel()
	defer d.eligibility.stop()

	// Before anything else: the bridge, which is what `dutyboard` asks to see one running, opens only
	// once this has started, after a refresh and a tool check that take seconds.
	lock, err := state.LockDaemon(ctx, lockWait)
	if err != nil {
		return err
	}
	defer lock.Close()

	if err := d.refresh(ctx); err != nil {
		if board.IsStatus(err, 401) {
			_ = state.DeleteCredential(state.MachineKey)
			return ErrRevoked
		}
		return err
	}
	d.log.Printf("dutyboard %s — machine %q, %d board(s) linked", d.opt.Version, d.me.Machine.Name, len(d.me.Links))
	for _, missing := range d.tools.VerifyAll(ctx) {
		d.log.Printf("tool %s no longer works; its next setup duty will reinstall it", missing)
	}

	removeLeftSecretFiles(d.log)
	d.sayWhatIsHidden()
	d.sandboxing() // says at the start whether sessions will be sandboxed, rather than at the first one
	bridge, err := localmcp.Listen(d.opt.Version)
	if err != nil {
		return fmt.Errorf("opening the local MCP bridge: %w", err)
	}
	d.bridge = bridge.Addr()
	serveErr := make(chan error, 1)
	go func() { serveErr <- bridge.Serve(ctx, d) }()
	interval := pollNoLive
	if d.me.Live {
		interval = fallbackPoll
		go d.liveLoop(ctx)
	} else {
		d.log.Printf("live updates are not configured on this DutyBoard; polling every %s", pollNoLive)
	}
	go func() {
		t := time.NewTicker(interval)
		defer t.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-t.C:
				d.wake()
			}
		}
	}()

	d.startWaits(ctx)
	d.wake()
	for {
		select {
		case <-ctx.Done():
			return d.shutdown()
		case err := <-serveErr:
			if err != nil && ctx.Err() == nil {
				return fmt.Errorf("the local MCP bridge stopped: %w", err)
			}
		case <-d.eligibility.channel():
			d.eligibility.fired()
			d.wake()
		case <-d.wakeCh:
			// Events come in bursts — a person files five duties, an interrupt moves two — and one
			// poll after the burst answers all of them.
			timer := time.NewTimer(debounce)
		drain:
			for {
				select {
				case <-d.wakeCh:
				case <-timer.C:
					break drain
				case <-ctx.Done():
					timer.Stop()
					return d.shutdown()
				}
			}
			if err := d.tick(ctx); err != nil {
				if errors.Is(err, ErrRevoked) {
					cancel()
					d.shutdown()
					return err
				}
				d.log.Printf("poll: %v", err)
			}
		}
	}
}

// shutdown stops every session. Their duties stay held: the next start finds them and resumes.
func (d *Daemon) shutdown() error {
	done := make(chan struct{})
	go func() { d.wg.Wait(); close(done) }()
	select {
	case <-done:
	case <-time.After(20 * time.Second):
		d.log.Printf("some sessions did not stop within 20s")
	}
	return nil
}

func (d *Daemon) wake() {
	select {
	case d.wakeCh <- struct{}{}:
	default:
	}
}

// Busy is how many sessions are in flight. An app that hosts the daemon asks before doing something
// that would interrupt them, such as restarting itself into an update.
func (d *Daemon) Busy() int {
	d.mu.Lock()
	defer d.mu.Unlock()
	return len(d.runs)
}

// Reload is called by another `dutyboard` invocation that has just linked a folder.
// Stop shuts the daemon down, as asked by `dutyboard --stop` or a restart.
func (d *Daemon) Stop() {
	d.log.Printf("stopping, as asked on this machine; the duties it holds are resumed next time")
	if d.stop != nil {
		d.stop()
	}
}

func (d *Daemon) Reload() {
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	d.mu.Lock()
	d.access = map[string]accessCheck{} // a reload is often a new deploy key: check again now
	d.readiness.due = true
	d.mu.Unlock()
	if err := d.refresh(ctx); err != nil {
		d.log.Printf("reload: %v", err)
	}
	d.relinkLive()
	d.wake()
}

func (d *Daemon) relinkLive() {
	select {
	case d.relink <- struct{}{}:
	default:
	}
}

// refresh re-reads this machine's settings, links and linked folders, then forgets the board secrets
// its boards no longer name.
func (d *Daemon) refresh(ctx context.Context) error {
	d.refreshMu.Lock()
	defer d.refreshMu.Unlock()
	me, err := d.api.Me(ctx)
	if err != nil {
		return err
	}
	ws, err := state.Workspaces()
	if err != nil {
		return err
	}
	values := make(map[string][]secretValue, len(me.Links))
	for _, l := range me.Links {
		values[l.ProjectID] = boardSecretValues(l)
	}
	d.mu.Lock()
	d.secretValues = values
	for _, run := range d.runs {
		run.redactions.add(values[run.Board]...)
	}
	d.rebuildLogMask()
	d.me = me
	d.workspaces = map[string]string{}
	for _, w := range ws {
		d.workspaces[w.Board] = w.Path
	}
	d.views = map[string]board.BoardView{}
	for _, l := range me.Links {
		d.views[l.ProjectID] = l
	}
	d.mu.Unlock()
	// Only here, after a refresh that succeeded: one that failed must not read as every board gone.
	if d.pruneBoardSecrets(me.Links) {
		d.mu.Lock()
		d.readiness.due = true
		d.mu.Unlock()
	}
	return nil
}

func (d *Daemon) liveLoop(ctx context.Context) {
	for {
		lctx, lcancel := context.WithCancel(ctx)
		done := make(chan struct{})
		go func() {
			defer close(done)
			_ = live.Run(lctx, live.Options{
				Server: d.opt.Config.Server,
				Mint: func(ctx context.Context) (*live.Token, error) {
					t, err := d.api.Live(ctx)
					if err != nil {
						return nil, err
					}
					return &live.Token{Token: t.Token, WSEndpoint: t.WSEndpoint, WSURL: t.WSURL, ExpiresAt: t.ExpiresAt, Channels: t.Channels}, nil
				},
				OnEvent:     d.onEvent,
				OnConnected: d.wake,
				OnState: func(s string) {
					if s != "live" {
						d.log.Printf("live: %s", s)
					}
				},
			})
		}()
		select {
		case <-ctx.Done():
			lcancel()
			<-done
			return
		case <-d.relink:
			lcancel()
			<-done
		}
	}
}

func (d *Daemon) onEvent(ev live.Event) {
	if strings.HasPrefix(ev.Channel, "machine.") {
		switch ev.T() {
		case "revoked":
			d.log.Printf("this machine was revoked in the console; stopping")
			_ = state.DeleteCredential(state.MachineKey)
			if d.stop != nil {
				d.stop()
			}
		case "links":
			go d.Reload()
		case "retry":
			// A person fixed what this machine reported and wants it checked now: forget every answer kept
			// to save asking again — the deploy key's access, the GitHub CLI, the agent's sign-in.
			d.log.Printf("checking again, as asked from the console")
			d.mu.Lock()
			d.access = map[string]accessCheck{}
			d.ghCheckedAt = time.Time{}
			d.readiness.due = true
			d.mu.Unlock()
			runner.ForgetChecks()
			go func() {
				ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
				defer cancel()
				if err := d.refresh(ctx); err != nil {
					d.log.Printf("reloading settings: %v", err)
				}
				d.wake()
			}()
		case "input":
			if id, _ := ev.Data["request_id"].(string); id != "" {
				d.inputArrived(id)
			}
		case "chat":
			// A person sent a message to one of this machine's agents (chat.go).
			d.mu.Lock()
			ctx := d.ctx
			d.mu.Unlock()
			d.takeChat(ctx, ev.Str("chat_id"))
		case "chat_stop":
			d.stopChat(ev.Str("chat_id"))
		case "chat_steer":
			d.steerChat(ev.Str("chat_id"))
		case "chat_deleted":
			d.chatDeleted(ev.Str("chat_id"))
		case "chat_moved":
			d.chatMoved(ev.Str("chat_id"))
		default: // setup, pause, resume, config
			d.wake()
		}
		return
	}
	switch ev.T() {
	case "duty", "thread":
		id, status := ev.Str("id"), ev.Str("status")
		d.mu.Lock()
		run := d.runs[id]
		d.mu.Unlock()
		// A person moved the duty a session is working on. Stop the session: whatever it does next
		// is work nobody asked for any more. Our own writes echo back with our origin, and a session
		// parking its own duty is not a cancellation.
		if run != nil && status != "" && status != "active" && ev.Str("o") != d.opt.Config.MachineID {
			d.log.Printf("%s was moved to %s on the board; stopping its session", id, status)
			run.cancelByBoard()
		}
		// A person wrote on it: the session is shown the note at its next step (see takeNotes).
		if run != nil && ev.Data["pn"] != nil {
			run.notesWaiting.Store(true)
		}
		if status == "queued" || status == "done" || status == "failed" || status == "deleted" {
			if run == nil && status != "queued" {
				// Possibly a duty parked here: its worktree is waiting for it, and now nothing will come.
				if records, _ := state.RunRecords(); records[id].Board != "" {
					d.mu.Lock()
					d.sweepDue = true
					d.mu.Unlock()
				}
			}
			d.wake()
		}
	case "board":
		// A profile or rules change: re-read settings, but the channels this machine listens on are
		// the same, so the socket stays as it is.
		board, what := strings.TrimPrefix(ev.Channel, "board."), ev.Str("what")
		d.mu.Lock()
		delete(d.rules, board)
		// A recurring duty that was just written or re-timed has its zone confirmed on the next
		// pass rather than at the top of the next hour.
		if what == "schedules" {
			delete(d.zoneChecked, board)
		}
		d.mu.Unlock()
		go func() {
			ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
			defer cancel()
			if err := d.refresh(ctx); err != nil {
				d.log.Printf("reloading settings: %v", err)
			} else if what == "profile" {
				// The secrets the board and its MCP servers name may have changed, and the checklist says
				// which this machine has: send it again now, from the profile just read.
				d.mu.Lock()
				d.readiness.due = true
				d.mu.Unlock()
			}
			d.wake()
		}()
	}
}

// tick is one look at every board: settings, setup requests, and whatever can start now.
func (d *Daemon) tick(ctx context.Context) error {
	p, err := d.api.Poll(ctx)
	if err != nil {
		d.eligibility.failed()
	} else {
		d.eligibility.update(p)
	}
	if board.IsStatus(err, 401) {
		_ = state.DeleteCredential(state.MachineKey)
		return ErrRevoked
	}
	if err != nil {
		return err
	}
	if err := d.applyQuotaRetries(p.QuotaRetries); err != nil {
		d.log.Printf("retrying usage limits: %v", err)
	}
	d.mu.Lock()
	d.paused = p.Paused
	// Availability is a machine-wide policy, so a missed config event must not
	// leave the next session using stale choices. Nil keeps older servers compatible.
	if p.AgentOptions != nil && d.me != nil {
		if d.me.Machine.AgentOptions == nil || !slices.Equal(d.me.Machine.AgentOptions, p.AgentOptions) {
			d.readiness.due = true
		}
		d.me.Machine.AgentOptions = p.AgentOptions
	}
	for _, b := range p.Boards {
		d.polled[b.ProjectID] = b
	}
	d.stopMissing(p.Boards)
	maxSessions := 3
	if d.me != nil && d.me.Machine.MaxSessions > 0 {
		maxSessions = d.me.Machine.MaxSessions
	}
	d.mu.Unlock()

	for _, req := range p.Requests {
		if req.Status == "pending" {
			d.handleRequest(ctx, req)
		}
	}
	// Chats with a turn waiting: what their live events said, in case one went astray.
	for _, id := range p.Chats {
		d.takeChat(ctx, id)
	}
	// Every linked board gets its clone here, before anything is claimed on it — a board linked from
	// the console, or whose repository just changed, is ready by the time its duties are.
	d.ensureWorkspaces(ctx)
	// Before anything starts: a worktree with no session in it is moved out of the daemon's home now,
	// one with a session once that ends.
	d.moveWorktrees(ctx)
	// The set of held duties can change while the quota notice stays the same.
	for _, b := range p.Boards {
		d.report(ctx, b.ProjectID)
	}
	// What duties need from this machine, for the console's checklist — in the background, since it
	// asks every agent's CLI.
	d.checkReadiness(ctx)
	// And its recurring duties keep the hour they were set for: this machine has a timezone
	// database and the board does not.
	d.syncZones(ctx, p.Boards)
	d.sweepFinished(ctx)
	d.sweepChatFolders(ctx)
	if p.Paused {
		return nil
	}

	// Boards in a rotating order, one start per board per pass, so a board with a long queue cannot
	// take every session while another waits.
	boards := append([]board.PollBoard(nil), p.Boards...)
	sort.Slice(boards, func(i, j int) bool { return boards[i].ProjectID < boards[j].ProjectID })
	if n := len(boards); n > 0 {
		shift := int(time.Now().Unix()/60) % n
		boards = append(boards[shift:], boards[:shift]...)
	}
	started := map[string]int{}
	tried := map[string]bool{}
	for progress := true; progress; {
		progress = false
		for _, b := range boards {
			if d.running() >= maxSessions {
				return nil
			}
			// A board is ready once it has its clone — or, with no repository, as soon as it is linked.
			if (d.folder(b.ProjectID) == "" && !d.view(b.ProjectID).Folder()) || d.problem(b.ProjectID) != "" {
				continue
			}
			if d.startOne(ctx, b, started, tried) {
				progress = true
			}
		}
	}
	return nil
}

// stopMissing stops the sessions on duties the board no longer says this machine holds. An event
// normally says so at once, but a dropped one, or a board with no live updates, would otherwise leave
// a session working on something nobody wants. Called with d.mu held.
func (d *Daemon) stopMissing(boards []board.PollBoard) {
	now := time.Now()
	for _, b := range boards {
		held := map[string]bool{}
		for _, a := range b.Active {
			held[a.DutyID] = held[a.DutyID] || a.Mine
		}
		for _, run := range d.runs {
			switch {
			case run.Board != b.ProjectID || run.byBoard.Load():
			case held[run.DutyID]:
				run.missingSince = time.Time{}
			case run.missingSince.IsZero():
				run.missingSince = now
				time.AfterFunc(stopAfter, d.wake) // no later than this, however quiet the board is
			case now.Sub(run.missingSince) >= stopAfter:
				d.log.Printf("%s is no longer held here on the board; stopping its session", run.DutyID)
				run.cancelByBoard()
			}
		}
	}
}

// sweepFinished removes the work this machine still keeps for duties that ended with no session here
// to clean up after them: parked here and then cancelled or deleted, finished on another machine, or
// ended while this one was off.
func (d *Daemon) sweepFinished(ctx context.Context) {
	d.mu.Lock()
	due := d.sweepDue || time.Since(d.sweptAt) >= sweepEvery
	if due {
		d.sweepDue, d.sweptAt = false, time.Now()
	}
	d.mu.Unlock()
	if !due {
		return
	}
	records, err := state.RunRecords()
	if err != nil {
		d.log.Printf("reading run records: %v", err)
		return
	}
	for id, rec := range records {
		d.mu.Lock()
		v, linked := d.views[rec.Board]
		d.mu.Unlock()
		if !linked || d.isRunning(id) {
			continue
		}
		duty, err := d.api.Get(ctx, rec.Board, id)
		gone := board.IsStatus(err, 404)
		if err != nil && !gone {
			continue // the next sweep asks again
		}
		if !gone && duty.Status != "done" && duty.Status != "failed" {
			continue
		}
		run := &Run{Board: rec.Board, DutyID: id, Agent: rec.Agent, Files: v.Folder(), Service: v.Service(), Spec: stacked(d.specFor(ctx, rec.Board, id, v), duty), opened: rec.Repos}
		// A duty someone marked done by hand may have no other copy than its branch, on a repository
		// with no remote. One called off leaves nothing anyone is waiting for.
		keepBranch := !gone && duty.Status == "done" && modeFor(ctx, v, run.Spec) == worktree.ModeBranch
		if !run.Files && run.Spec.Repo == "" {
			continue // the board's clone is not here yet, so there is nothing to remove it from
		}
		if !gone && duty.IsDeliveryChild() {
			// Its branch goes only once its work is in the parent's private work.
			run.Child, run.Parent = true, duty.DeliveryParentID
			d.cleanupChild(ctx, run, v, duty.Status != "done")
		} else {
			d.removeWork(ctx, run, v, keepBranch)
		}
		_ = state.SaveRunRecord(id, nil)
		d.log.Printf("%s: removed what was kept for %s, which has ended", rec.Board, id)
		if !gone && duty.Status == "failed" {
			d.noteRemoved(ctx, run, false)
		}
	}
}

// moveWorktrees moves the worktrees an older dutyboard made in the daemon's home out to the projects
// root (worktree.Manager.MoveEarlier): when the daemon starts, when a session ends, and hourly for what
// would not move. Called from tick, where sessions are launched, so none starts in a worktree being
// moved; one already running keeps its worktree where it is until it ends.
func (d *Daemon) moveWorktrees(ctx context.Context) {
	d.mu.Lock()
	due := d.moveDue || time.Since(d.movedAt) >= sweepEvery
	if due {
		d.moveDue, d.movedAt = false, time.Now()
	}
	d.mu.Unlock()
	if !due {
		return
	}
	// What will not move at all the worktree manager says itself, once each.
	moved, waiting := d.wt.MoveEarlier(ctx, d.isRunning)
	d.mu.Lock()
	changed := waiting != d.movesWaiting
	d.movesWaiting = waiting
	d.mu.Unlock()
	if len(moved) > 0 {
		d.log.Printf("moved %d worktree(s) out of %s, to %s", len(moved), d.wt.Earlier, d.wt.Root)
	}
	if changed && waiting > 0 {
		d.log.Printf("%d worktree(s) wait in %s while a session or another process works in them; they move once it stops", waiting, d.wt.Earlier)
	}
}

func (d *Daemon) folder(boardID string) string {
	d.mu.Lock()
	defer d.mu.Unlock()
	return d.workspaces[boardID]
}

func (d *Daemon) running() int {
	d.mu.Lock()
	defer d.mu.Unlock()
	return len(d.runs)
}

func (d *Daemon) isRunning(duty string) bool {
	d.mu.Lock()
	defer d.mu.Unlock()
	return d.runs[duty] != nil
}

// startOne starts at most one session on a board: first a duty this machine already holds but is
// not running (a restart, a plan limit that lifted), then the top of the queue.
func (d *Daemon) startOne(ctx context.Context, b board.PollBoard, started map[string]int, tried map[string]bool) bool {
	for _, a := range b.Active {
		if !a.Mine || d.isRunning(a.DutyID) || tried[a.DutyID] {
			continue
		}
		tried[a.DutyID] = true
		duty, err := d.api.Get(ctx, b.ProjectID, a.DutyID)
		if err != nil {
			d.log.Printf("reading held duty %s: %v", a.DutyID, err)
			continue
		}
		if !d.dutyReady(ctx, b.ProjectID, duty.AgentOptions) {
			continue
		}
		d.launch(ctx, b.ProjectID, a.AgentID, duty, true)
		return true
	}

	if b.Parallel > 0 && len(b.Active)+started[b.ProjectID] >= b.Parallel {
		return false
	}
	// Setup, then rules, then the queue: both change what every later duty runs against. The server
	// orders them this way too; sorting here as well keeps it so against one that does not yet.
	runnable := append(b.Runnable[:0:0], b.Runnable...)
	rank := func(kind string) int {
		switch kind {
		case "setup":
			return 0
		case "rules":
			return 1
		}
		return 2
	}
	sort.SliceStable(runnable, func(i, j int) bool { return rank(runnable[i].Kind) < rank(runnable[j].Kind) })
	for _, r := range runnable {
		if d.isRunning(r.DutyID) || tried[r.DutyID] {
			continue
		}
		tried[r.DutyID] = true
		if !d.dutyReady(ctx, b.ProjectID, r.AgentOptions) {
			continue
		}
		agent := d.freeLane(b)
		claimed, err := d.api.Claim(ctx, b.ProjectID, r.DutyID, agent)
		if err != nil {
			if board.IsStatus(err, 409) {
				var e *board.Error
				if errors.As(err, &e) && (strings.Contains(e.Message, "at a time") || strings.Contains(e.Message, "to itself")) {
					return false // the board is full; the next event or poll tries again
				}
				if errors.As(err, &e) && !strings.Contains(e.Message, "claimed by another") && !strings.Contains(e.Message, "reserved") && !strings.Contains(e.Message, "parked on machine") {
					d.log.Printf("could not claim %s on %s: %s", r.DutyID, b.ProjectID, e.Message)
				}
				continue // someone else took it, or it is parked for another machine
			}
			d.log.Printf("claiming %s on %s: %v", r.DutyID, b.ProjectID, err)
			continue
		}
		started[b.ProjectID]++
		d.launch(ctx, b.ProjectID, agent, &claimed.Duty, r.Resumes)
		return true
	}
	return false
}

// freeLane is the lowest `<prefix>/<n>` neither running here nor holding a duty on the board.
func (d *Daemon) freeLane(b board.PollBoard) string {
	d.mu.Lock()
	defer d.mu.Unlock()
	used := map[string]bool{}
	for _, r := range d.runs {
		used[r.Agent] = true
	}
	for _, a := range b.Active {
		used[a.AgentID] = true
	}
	for n := 1; ; n++ {
		agent := fmt.Sprintf("%s/%d", d.me.Machine.AgentPrefix, n)
		if !used[agent] {
			return agent
		}
	}
}

func (d *Daemon) lock(boardID string) *worktree.Lock {
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.locks[boardID] == nil {
		d.locks[boardID] = &worktree.Lock{}
	}
	return d.locks[boardID]
}

// report tells the console what this machine is doing on a board, when that changed.
func (d *Daemon) report(ctx context.Context, boardID string) {
	d.mu.Lock()
	var runs []board.Run
	for _, r := range d.runs {
		if r.Board == boardID {
			runs = append(runs, board.Run{DutyID: r.DutyID, State: r.state(), Detail: r.detail(), Fallback: r.fallbackLine()})
		}
	}
	problem, notice := d.problems[boardID], d.notices[boardID]
	if d.me != nil {
		for _, active := range d.polled[boardID].Active {
			if !active.Mine || d.runs[active.DutyID] != nil {
				continue
			}
			v := withDutyOptions(d.views[boardID], active.AgentOptions)
			if until := quotaWait(v.Runner.AvailableChoices(d.me.Machine.AgentOptions), d.limits, time.Now()); !until.IsZero() {
				runs = append(runs, board.Run{DutyID: active.DutyID, State: "limited", Detail: "All configured agent options are at their usage limit; next reset " + until.Format(time.RFC3339)})
			}
		}
	}
	d.mu.Unlock()
	sort.Slice(runs, func(i, j int) bool { return runs[i].DutyID < runs[j].DutyID })
	key := fmt.Sprint(runs, problem, notice)
	d.mu.Lock()
	same := d.reported[boardID] == key
	d.reported[boardID] = key
	if !same {
		d.reportedAt[boardID] = time.Now()
	}
	d.mu.Unlock()
	if same {
		return
	}
	if err := d.api.ReportState(ctx, boardID, runs, problem, notice); err != nil {
		d.log.Printf("reporting state on %s: %v", boardID, err)
	}
}

// activityEvery is how often what a session is doing is reported, at most, per board. A session can
// start a dozen things a minute; the console needs to see roughly what, not every one.
func activityEvery() time.Duration {
	if s, err := strconv.Atoi(os.Getenv("DUTYBOARD_ACTIVITY_SECONDS")); err == nil && s >= 0 {
		return time.Duration(s) * time.Second
	}
	return 15 * time.Second
}

// reportSoon reports a board's state now if it has not been reported recently, and otherwise once
// the interval is up — so a burst of activity is one write, carrying its latest line.
func (d *Daemon) reportSoon(boardID string) {
	d.mu.Lock()
	if d.reportDue[boardID] {
		d.mu.Unlock()
		return
	}
	wait := activityEvery() - time.Since(d.reportedAt[boardID])
	d.reportDue[boardID] = true
	d.mu.Unlock()
	if wait < 0 {
		wait = 0
	}
	time.AfterFunc(wait, func() {
		d.mu.Lock()
		delete(d.reportDue, boardID)
		d.mu.Unlock()
		ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		d.report(ctx, boardID)
	})
}

func randomHex(n int) string {
	b := make([]byte, n)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)
}

// newSessionID is a UUID v4, which is what Claude Code takes as a session id.
func newSessionID() string {
	b := make([]byte, 16)
	_, _ = rand.Read(b)
	b[6] = (b[6] & 0x0f) | 0x40
	b[8] = (b[8] & 0x3f) | 0x80
	h := hex.EncodeToString(b)
	return h[0:8] + "-" + h[8:12] + "-" + h[12:16] + "-" + h[16:20] + "-" + h[20:]
}
