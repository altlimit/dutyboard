package daemon

import (
	"context"
	"errors"
	"fmt"
	"io"
	"maps"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/altlimit/dutyboard/cli/internal/board"
	"github.com/altlimit/dutyboard/cli/internal/deploy"
	"github.com/altlimit/dutyboard/cli/internal/hints"
	"github.com/altlimit/dutyboard/cli/internal/localmcp"
	"github.com/altlimit/dutyboard/cli/internal/mcpgateway"
	"github.com/altlimit/dutyboard/cli/internal/prompt"
	"github.com/altlimit/dutyboard/cli/internal/runner"
	"github.com/altlimit/dutyboard/cli/internal/state"
	"github.com/altlimit/dutyboard/cli/internal/tools"
	"github.com/altlimit/dutyboard/cli/internal/worktree"
)

// maxAttempts is how many sessions may stop without finishing a duty before it goes to a person.
const maxAttempts = 3

// retryDelay is the wait before the next attempt, times the attempt number. DUTYBOARD_RETRY_SECONDS
// shortens it for tests.
func retryDelay() time.Duration {
	if s, err := strconv.Atoi(os.Getenv("DUTYBOARD_RETRY_SECONDS")); err == nil && s >= 0 {
		return time.Duration(s) * time.Second
	}
	return 30 * time.Second
}

// Run is one duty being worked on this machine.
type Run struct {
	Board, DutyID, Agent, Kind, Title string
	Token                             string
	Spec                              worktree.Spec
	Worktree                          string
	Report                            bool // the claimed duty produces a report
	// Files is a duty worked in a folder of its own, with no repository: on a board of one-off tasks,
	// or on one that runs an account through its MCP servers (Service).
	Files   bool
	Service bool
	// SecretsDir is where the session's commands are given file secrets (`dutyboard with-secrets`):
	// removed when the run ends, so one killed outright leaves nothing behind it.
	SecretsDir string
	redactions runRedactions
	repoMu     sync.Mutex // serializes worktree operations and protects landed, followed and held
	landed     map[string]string
	// stack is the open pull request the duty's work builds on (stack.go), under repoMu; nil for the
	// board's base.
	stack      *board.Stack
	followed   map[string]string // repository → the last commit a deploy wait followed
	deployTold map[string]string // repository → the last landed commit duty_integrate said to deploy (deploysOwed)
	// holdMu makes a duty_complete — asking for the duty to be held for its deploy, or passing the
	// complete on to the board — and a duty_integrate one at a time: a landing waits for the board's
	// answer to a complete in flight, and is then decided by it. It guards the fields below.
	holdMu sync.Mutex
	// holdSummary is the outcome summary the last hold was asked with; holdUnsure is the board's
	// answer to that hold not being known, so that the request may still reach the board and take
	// effect. Nothing lands until a hold asked again under the same name has been answered.
	holdSummary string
	holdUnsure  bool
	// holdReport is what the last hold's complete said of being a report (nil: nothing), asked with it.
	holdReport *bool
	// finish is what became of the last complete passed on to the board (see passedOn).
	finish finishState
	// fence is the duty's landing fence as this run knows it, and fenceAsked a raise of it whose answer
	// was lost; every complete carries the higher (completeFence). fenceDue is a complete — passed on,
	// or asked as a hold — having been sent since the fence was last raised: before anything lands, the
	// fence is raised past it, so that complete cannot take effect late (raiseFence). fenceless is a
	// board too old to have fences: what was done before them is done instead.
	fence, fenceAsked   int64
	fenceDue, fenceless bool
	// Child is a duty whose work is delivered through its parent's landing, never its own; Parent is
	// that parent. grouped is a delivery parent: a duty with a group of children.
	Child   bool
	Parent  string
	grouped atomic.Bool

	mu         sync.Mutex
	st, det    string
	fallback   string            // which option reached its usage limit and which one took over; see hitLimit
	team       *board.Team       // who this session is on the board's team; nil on a board with none
	choice     board.AgentOption // the agent, model and effort the current session runs with
	integrated *worktree.Result
	opened     []string // the board's other repositories this duty has a worktree of
	cancel     context.CancelFunc
	byBoard    atomic.Bool
	// notesWaiting is a person having written on the duty since the session was last shown its notes
	// (see takeNotes); notesAsked and notesFailed are when the board was last asked, and last could not answer.
	notesWaiting            atomic.Bool
	notesAsked, notesFailed time.Time
	// missingSince is when the board first answered without this duty among those this machine holds.
	missingSince time.Time
	// gateway proxies this session attempt's board MCP servers inside the daemon.
	gateway *mcpgateway.Gateway
}

func (r *Run) set(s, detail string) {
	r.mu.Lock()
	r.st, r.det = s, r.mask(detail)
	r.mu.Unlock()
}

func (r *Run) state() string {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.st == "" {
		return "working"
	}
	return r.st
}

func (r *Run) detail() string {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.det
}

func (r *Run) setFallback(line string) {
	r.mu.Lock()
	r.fallback = r.mask(line)
	r.mu.Unlock()
}

func (r *Run) fallbackLine() string {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.fallback
}

func (r *Run) setTeam(t *board.Team) {
	r.mu.Lock()
	r.team = t
	r.mu.Unlock()
}

func (r *Run) setChoice(c board.AgentOption) {
	r.mu.Lock()
	r.choice = c
	r.mu.Unlock()
}

// Choice is the agent, model and effort the current session runs with.
func (r *Run) Choice() board.AgentOption {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.choice
}

// Team is who this session is on the board's team for its duty, or nil on a board with none.
func (r *Run) Team() *board.Team {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.team
}

func (r *Run) setGateway(g *mcpgateway.Gateway) {
	r.mu.Lock()
	old := r.gateway
	r.gateway = g
	r.mu.Unlock()
	if old != nil && old != g {
		old.Close()
	}
}

func (r *Run) mcpGateway() *mcpgateway.Gateway {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.gateway
}

func (r *Run) closeGateway() {
	r.setGateway(nil)
}

func (r *Run) cancelByBoard() {
	r.byBoard.Store(true)
	r.cancel()
}

// sentBefore is a run starting on a duty a session of which ran here before — this daemon's, or one a
// restart cut off — and may have sent a complete whose answer it never had: nothing lands in this run
// until the duty's fence is raised past it (raiseFence).
func (r *Run) sentBefore(rec state.RunRecord, resuming bool) {
	r.holdMu.Lock()
	r.fenceDue = r.fenceDue || resuming || rec.Session != ""
	r.holdMu.Unlock()
}

// completeFence is the landing fence a complete of the run carries: the highest it has asked for.
func (r *Run) completeFence() int64 {
	return max(r.fence, r.fenceAsked)
}

func (r *Run) setIntegrated(res *worktree.Result) {
	r.mu.Lock()
	r.integrated = res
	r.mu.Unlock()
}

func (r *Run) integration() *worktree.Result {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.integrated
}

func (r *Run) loadRecord() state.RunRecord {
	r.repoMu.Lock()
	defer r.repoMu.Unlock()
	records, _ := state.RunRecords()
	rec := records[r.DutyID]
	r.landed, r.followed = maps.Clone(rec.Landed), maps.Clone(rec.Followed)
	return rec
}

func (r *Run) landedCommit(repo string) string {
	r.repoMu.Lock()
	defer r.repoMu.Unlock()
	return r.landed[repo]
}

// commits are the commits the run's duty has landed, by repository, and those of them no deploy
// wait has followed. They are one reading: an integration lands all its repositories between two.
func (r *Run) commits() (landed, unfollowed map[string]string) {
	r.repoMu.Lock()
	defer r.repoMu.Unlock()
	landed, unfollowed = make(map[string]string, len(r.landed)), make(map[string]string, len(r.landed))
	for repo, commit := range r.landed {
		if commit == "" {
			continue
		}
		landed[repo] = commit
		if commit != r.followed[repo] {
			unfollowed[repo] = commit
		}
	}
	return landed, unfollowed
}

// launch starts a session for a claimed (or already held) duty.
func (d *Daemon) launch(ctx context.Context, boardID, agent string, duty *board.Duty, resuming bool) {
	rctx, cancel := context.WithCancel(ctx)
	run := &Run{Board: boardID, DutyID: duty.ID, Agent: agent, Kind: duty.Kind, Title: duty.Title, Token: randomHex(24), cancel: cancel, team: duty.Team, Report: duty.Report,
		Child: duty.IsDeliveryChild(), Parent: duty.DeliveryParentID,
		fence:      duty.LandingFence,
		SecretsDir: state.Path("run", "secrets", randomHex(12))}
	run.grouped.Store(duty.IsDeliveryParent())
	// A claim hands over the notes so far. A duty resumed after this daemon was stopped may have more,
	// written while nothing was listening.
	run.notesWaiting.Store(resuming)
	d.mu.Lock()
	values := append([]secretValue{{Label: runTokenLabel, Value: run.Token}}, d.secretValues[boardID]...)
	run.redactions.add(values...)
	d.runs[duty.ID] = run
	d.tokens[run.Token] = run
	d.rebuildLogMask()
	d.mu.Unlock()
	d.log.Printf("%s: %s %q as %s", boardID, map[bool]string{true: "resuming", false: "starting"}[resuming], duty.Title, agent)
	d.report(ctx, boardID)

	d.wg.Add(1)
	go func() {
		defer d.wg.Done()
		defer cancel()
		d.execute(ctx, rctx, run, duty, resuming)
		d.endRun(run)
		// Whatever wait is on the duty's record now has no session: its worker takes it from here.
		d.startWait(ctx, run.DutyID)
		if ctx.Err() == nil {
			report, cancelReport := context.WithTimeout(context.Background(), 30*time.Second)
			d.report(report, boardID)
			cancelReport()
			d.wake() // finishing a duty emits no event for the next one
		}
	}()
}

// endRun forgets a run whose session has ended: its token no longer answers on the bridge, and the
// files its commands were given secrets in are removed.
func (d *Daemon) endRun(run *Run) {
	d.mu.Lock()
	delete(d.runs, run.DutyID)
	delete(d.tokens, run.Token)
	d.rebuildLogMask()
	// Its worktree may be one left in the daemon's home while the session worked in it.
	d.moveDue = true
	d.mu.Unlock()
	run.closeGateway()
	d.removeSecretFiles(run)
}

func (d *Daemon) view(boardID string) board.BoardView {
	d.mu.Lock()
	defer d.mu.Unlock()
	return d.views[boardID]
}

func (d *Daemon) specFor(ctx context.Context, boardID, duty string, v board.BoardView) worktree.Spec {
	repo := d.wt.RepoOf(ctx, boardID, duty) // a duty already under way stays on its clone
	if repo == "" {
		repo = d.folder(boardID)
	}
	s := worktree.Spec{Repo: repo, Board: boardID, DutyID: duty, CopyFrom: d.localDir(boardID)}
	if p := v.Profile; p != nil {
		s.Base = p.DefaultBranch
		s.Prep, s.PrepInputs, s.Cache, s.Copy = p.Worktree.Prep, p.Worktree.PrepInputs, p.Worktree.Cache, p.Worktree.Copy
	}
	return s
}

var sharedBranch = regexp.MustCompile(`^duty/sch_[0-9A-Z]{1,40}$`)

// landsIn is s as a duty that lands its own work has it: on a board that delivers by pull request, its
// worktrees start from its pull request while that is open, which the runs of one schedule may share
// (docs/design/one-pull-request.md). branch is that shared one, as the board says it.
func landsIn(ctx context.Context, v board.BoardView, s worktree.Spec, branch string) worktree.Spec {
	if modeFor(ctx, v, s) != worktree.ModePR {
		return s
	}
	s.ByPR = true
	if sharedBranch.MatchString(branch) {
		s.PRBranch = branch
	}
	return s
}

func modeFor(ctx context.Context, v board.BoardView, s worktree.Spec) worktree.Mode {
	if worktree.Remote(ctx, s.Repo) == "" {
		return worktree.ModeBranch
	}
	if v.Profile != nil && v.Profile.Git.Mode == "pr" {
		return worktree.ModePR
	}
	if v.Profile != nil && v.Profile.Git.Mode == "squash" {
		return worktree.ModeSquash
	}
	return worktree.ModePush
}

func (d *Daemon) rulesFor(ctx context.Context, boardID string) (int, string) {
	d.mu.Lock()
	want := d.polled[boardID].RulesVersion
	have, ok := d.rules[boardID]
	d.mu.Unlock()
	if ok && have.version == want {
		return have.version, have.body
	}
	version, body, err := d.api.Rules(ctx, boardID)
	if err != nil {
		d.log.Printf("reading rules for %s: %v", boardID, err)
		return have.version, have.body
	}
	d.mu.Lock()
	d.rules[boardID] = rulesEntry{version: version, body: body}
	d.mu.Unlock()
	return version, body
}

// stillHeld reads the duty again once ending its wait may have filed something, before a session is
// started on it: a duty that is no longer this lane's active one — parked, moved, taken — is not worked.
// A read that fails starts the session, as before: its tools find out what the board says.
func (d *Daemon) stillHeld(ctx context.Context, run *Run) bool {
	fresh, err := d.api.Get(ctx, run.Board, run.DutyID)
	if err != nil {
		d.log.Printf("reading %s before starting its session: %v", run.DutyID, err)
		return true
	}
	if fresh.Status == "active" && fresh.AssignedAgentID == run.Agent {
		return true
	}
	d.log.Printf("%s: %q is %s now, not this session's to work; not starting it", run.Board, clip(run.mask(run.Title), 60), fresh.Status)
	return false
}

// execute works one duty until the board says it is no longer this session's to work. dctx is the
// daemon's own context; rctx is the session's, which a person moving the duty cancels.
func (d *Daemon) execute(dctx, rctx context.Context, run *Run, duty *board.Duty, resuming bool) {
	// A duty being worked no longer waits for a deploy: a person moved it, or it was woken. Whatever
	// wait this machine has for it ends before this session touches the duty's work, by what the
	// board says became of it.
	if d.endWait(dctx, run, duty.DeployWait) && !d.stillHeld(dctx, run) {
		return
	}
	v := d.view(run.Board)
	if records, _ := state.RunRecords(); duty.Check != "" && records[run.DutyID].Check == "" {
		if d.check(dctx, rctx, run, v, duty) {
			return
		}
	}
	spec := stacked(d.specFor(dctx, run.Board, run.DutyID, v), duty)
	if !run.Child {
		spec = landsIn(dctx, v, spec, duty.PRBranch)
	}
	spec.MaskOutput = run.mask
	run.repoMu.Lock()
	run.stack = duty.Stack
	run.repoMu.Unlock()
	// The role that reads duties first mostly reads and passes on: it does not wait for the project to
	// install. Whoever builds gets a prepared worktree, and nothing lands unprepared (see prepared).
	spec.PrepLater = routesOnly(duty) && !run.Child
	run.Spec, run.Files, run.Service = spec, v.Folder(), v.Service()
	if run.Child {
		// A delivery child is worked only on the machine its group is bound to, from its parent's
		// private work: never from a fresh worktree of the base somewhere else.
		if err := d.childReady(duty); err != nil {
			d.park(dctx, run, v, "This delivery child cannot be worked on this machine: "+err.Error())
			return
		}
	}
	run.set("working", "preparing its worktree")
	d.report(dctx, run.Board)

	var (
		path, prepFailed string
		created          bool
		files            prompt.Files
		err              error
	)
	if run.Files {
		path, created, files.Inputs, files.Missing, err = d.prepareFiles(rctx, run, duty)
		if err != nil {
			if rctx.Err() != nil {
				d.settleStopped(dctx, run, v)
				return
			}
			d.park(dctx, run, v, fmt.Sprintf("The runner on this machine could not fetch this duty's files, so it has not started:\n\n%v", err))
			return
		}
		files.Dir = path
		_, files.In, files.Out = d.filesFolder(run)
		if run.Service {
			files.Service = true
			if files.Keep, err = d.keptFolder(run.Board); err != nil {
				d.park(dctx, run, v, fmt.Sprintf("The runner on this machine could not make the board's kept folder, so this duty has not started:\n\n%v", err))
				return
			}
		}
	} else {
		if run.Child {
			created = !d.wt.Exists(spec)
			path, err = d.openChild(rctx, run, v, "")
		} else {
			// A pull request it builds on that merged since: start from the board's base instead.
			spec = d.settleStackAtStart(rctx, run, v, spec)
			path, created, err = d.wt.Ensure(rctx, spec)
		}
		if rctx.Err() != nil {
			// Whatever went wrong in there is the stopping, not something to ask a person about.
			d.settleStopped(dctx, run, v)
			return
		}
		var prepErr *worktree.PrepError
		switch {
		case errors.As(err, &prepErr) && path != "":
			// The worktree is there; only its prep failed. That is the session's to sort out — it has the
			// shell and the project in front of it — not a question for a person.
			d.log.Printf("%s: prep failed for %q, handing it to the session: %v", run.Board, run.Title, prepErr.Err)
			prepFailed = fmt.Sprintf("Command: %s\nError: %v\nOutput (tail):\n%s", prepErr.Command, prepErr.Err, prepErr.Output)
		case err != nil:
			d.park(dctx, run, v, fmt.Sprintf("The runner on this machine could not prepare a worktree for this duty, so it has not started:\n\n%v", err))
			return
		}
	}
	run.Worktree = path

	rec := run.loadRecord()
	rec.Board, rec.Agent = run.Board, run.Agent
	run.sentBefore(rec, resuming)
	// The board's other repositories: the folders for all of them, and a worktree of each the duty
	// opened before — or of every one, for a setup, which has to make the machine ready for them all.
	d.repoPlaceholders(dctx, run, v)
	for _, r := range boardRepos(v) {
		if run.Files {
			break
		}
		wanted := run.Kind == "setup"
		for _, n := range rec.Repos {
			wanted = wanted || n == r.Name
		}
		if !wanted {
			continue
		}
		if _, failed, err := d.openRepo(rctx, run, v, r.Name); err != nil {
			d.log.Printf("%s: opening repository %q for %s: %v", run.Board, r.Name, run.DutyID, err)
		} else if failed != "" {
			prepFailed += fmt.Sprintf("\n\nIn repository %s (%s):\n%s", r.Name, d.wt.PathOf(d.repoSpec(dctx, run.Board, run.DutyID, r)), failed)
		}
	}
	// A delivery parent back from its children reviews their combined work: it is merged in first.
	delivery := d.importChildren(rctx, run, duty)
	resume, newRole, continuing := prepareSessions(&rec, roleID(duty), path, created, resuming)
	var limitedOn *board.AgentOption // the option the last session stopped on for its usage limit

	for {
		if rctx.Err() != nil {
			_ = state.SaveRunRecord(run.DutyID, &rec)
			d.settleStopped(dctx, run, v)
			return
		}
		// Re-read policy between attempts, including while every option is cooling down.
		policy := v
		policy.Runner = d.view(run.Board).Runner
		policy = withDutyOptions(policy, duty.AgentOptions)
		choice, until, choiceErr := d.chooseAgent(rctx, policy, true)
		if choiceErr != nil {
			d.park(dctx, run, v, "No configured agent can continue this duty: "+choiceErr.Error())
			return
		}
		if !until.IsZero() {
			// Keep the claim and worktree but release this machine's session slot.
			// The scheduler resumes the held duty once a choice becomes available.
			_ = state.SaveRunRecord(run.DutyID, &rec)
			d.setNotice(dctx, run.Board, "All configured agent options are at their usage limit; next reset "+until.Format(time.RFC3339))
			d.wakeAt(until)
			return
		}
		v = withChoice(policy, choice)
		if limitedOn != nil {
			run.setFallback(run.fellBack(*limitedOn, choice))
			limitedOn = nil
		}
		var switched bool
		resume, switched = prepareChoice(&rec, choice, resume)
		if newRole {
			// A role starting its own conversation is not one continuing on another model.
			switched, newRole = false, false
		}
		run.setChoice(choice)
		rulesAt, rules := d.rulesFor(dctx, run.Board)
		run.setTeam(duty.Team)
		sandboxed := d.sandboxing()
		in := prompt.Input{
			Duty: *duty, Board: v, Rules: rules, RulesAt: rulesAt, Branch: spec.Branch(), Worktree: path,
			Mode: string(modeFor(dctx, v, spec)), Resuming: resume || switched || continuing, Moved: continuing, Attempt: rec.Attempts,
			ProjectRoot: spec.Repo, LocalDir: spec.CopyFrom, Tools: d.tools.Describe(d.hidden), PrepFailed: prepFailed,
			Repos: d.promptRepos(dctx, run, v), Check: rec.Check, Memory: d.memoryFor(rctx, run.Board),
			Slim: routesOnly(duty), Sandboxed: sandboxed, Delivery: delivery,
		}
		if run.Files {
			in.Files = &files
		} else if !run.Child {
			in.Carried = d.wt.Carried(dctx, spec)
		}
		servers, _ := d.boardMCPServers(v)
		for _, s := range servers {
			in.MCPServers = append(in.MCPServers, prompt.MCPServer{Name: s.Name, Tools: s.Tools, Note: noteOf(v, s.Name)})
		}
		setPromptSecrets(&in, d.exe)
		if run.Kind == "setup" || run.Kind == "rules" {
			kind := ""
			if v.Profile != nil {
				kind = v.Profile.Type
			}
			in.Hints = hints.For(kind)
		}
		if run.Kind == "setup" && !run.Files {
			base := deployBase(dctx, spec)
			in.Detected = deploy.Detect(path, base).Describe()
			// Read from what the duty started from, not the worktree: a resumed session that has
			// already built part of the first version is still building it.
			ref := base
			if remote := worktree.Remote(dctx, spec.Repo); remote != "" {
				ref = remote + "/" + base
			}
			in.Fresh = worktree.Fresh(dctx, spec.Repo, ref)
		}
		system, err := prompt.System(in)
		if err != nil {
			d.log.Printf("prompt: %v", err)
			return
		}
		task, err := prompt.Duty(in)
		if err != nil {
			d.log.Printf("prompt: %v", err)
			return
		}

		if switched {
			task += "\n\nThis duty is continuing with a different agent/model/effort. The previous session may have left unfinished changes. Read the duty thread, inspect the existing files and git diff, preserve completed work, and continue from that state. Do not assume the previous attempt finished or repeat external actions without checking their outcome."
		}
		job := d.job(run, v, path, system, task, rec, resume)
		if sandboxed {
			job.Sandbox = d.sessionSandbox(job)
		}
		run.setGateway(d.newMCPGateway(run, servers, job))
		rec.Repos = run.openRepos()
		_ = state.SaveRunRecord(run.DutyID, &rec)
		run.set("working", choice.Agent+" · "+choice.Model+" · "+choice.Effort)
		d.report(dctx, run.Board)

		agent, err := runner.For(agentName(v))
		if err != nil {
			run.closeGateway()
			d.park(dctx, run, v, "The runner on this machine could not start this duty: "+err.Error())
			return
		}
		logPath := state.Path("logs", run.Board, run.DutyID, time.Now().Format("20060102-150405.000000000")+".jsonl")
		closeLog, err := run.logEvents(&job, logPath)
		if err != nil {
			d.log.Printf("opening the session log for %s: %v", run.DutyID, err)
		}
		started := time.Now()
		outcome := agent.Run(rctx, job)
		run.closeGateway()
		continuing = false // the conversation the session after this one resumes is this one, in this folder
		if closeLog != nil {
			if err := closeLog(); err != nil {
				d.log.Printf("closing the session log for %s: %v", run.DutyID, err)
			}
		}
		d.reportUsage(dctx, run, time.Since(started), outcome.Usage, outcome.Cost)
		rec.Repos = run.openRepos()
		if len(outcome.Denied) > 0 {
			// Refused tools are the runner's business, so they are said here, where its owner looks —
			// not left to the session to raise as a duty for someone who never configured them.
			d.logDenials(run, outcome.Denied)
		}
		if outcome.Session != "" {
			rec.Session = outcome.Session
		}
		if dctx.Err() != nil {
			// The daemon is stopping. The duty stays held; the next start resumes it.
			_ = state.SaveRunRecord(run.DutyID, &rec)
			return
		}

		fresh, err := d.api.Get(dctx, run.Board, run.DutyID)
		if board.IsStatus(err, 404) {
			d.log.Printf("%s was deleted; removing its worktree", run.DutyID)
			d.removeWork(dctx, run, v, false)
			_ = state.SaveRunRecord(run.DutyID, nil)
			return
		}
		if err != nil {
			d.log.Printf("reading %s after its session: %v", run.DutyID, err)
			_ = state.SaveRunRecord(run.DutyID, &rec)
			return // a wait on its record is its worker's, which reads until the board answers
		}

		// The board has it waiting here in a wait this machine has no record of: nothing follows it.
		d.wakeIfUnknown(dctx, run, fresh)
		switch fresh.Status {
		case "done", "failed":
			if fresh.Status == "done" {
				d.watchDeploy(dctx, run, v, d.followOptions())
			}
			res := run.integration()
			keepBranch := res != nil && res.Mode == worktree.ModeBranch && !res.NoOp
			if run.Child {
				d.cleanupChild(dctx, run, v, fresh.Status != "done")
			} else {
				d.removeWork(dctx, run, v, keepBranch)
			}
			_ = state.SaveRunRecord(run.DutyID, nil)
			d.log.Printf("%s: %s %q", run.Board, fresh.Status, fresh.Title)
			if run.byBoard.Load() {
				d.noteRemoved(dctx, run, true)
			}
			return
		case "active":
			if fresh.AssignedAgentID != run.Agent {
				_ = state.SaveRunRecord(run.DutyID, nil)
				return
			}
			// Still this run's to work: a wait asked for and not taken, or one a person ended by moving
			// the duty back, is over before the next session asks again — and when ending it may have
			// filed something, the duty is read again before that session starts.
			if d.endWait(dctx, run, fresh.DeployWait) && !d.stillHeld(dctx, run) {
				d.afterPark(dctx, run, rec)
				return
			}
			if outcome.Limited && !run.byBoard.Load() {
				until := outcome.ResetsAt
				if until.IsZero() || !until.After(time.Now()) {
					until = time.Now().Add(30 * time.Minute)
				}
				_ = state.SaveRunRecord(run.DutyID, &rec)
				d.hitLimit(dctx, run, choice, until)
				limitedOn = &choice
				fresh.Notes = duty.Notes
				duty, resume = fresh, true
				continue
			}
			if resume && outcome.SessionNotFound && !run.byBoard.Load() {
				d.log.Printf("%s: session %s was not found for %q; starting a fresh conversation", run.Board, rec.Session, fresh.Title)
				rec.Session = newSessionID()
				_ = state.SaveRunRecord(run.DutyID, &rec)
				fresh.Notes = duty.Notes
				duty, resume, continuing = fresh, false, true
				continue
			}
			nextResume := resume || outcome.Session != ""
			if !nextResume {
				// The agent never started a conversation under this id; clear it so a restart or
				// retry does not pass --resume for a session that was never created.
				rec.Session = ""
			}
			rec.Attempts++
			_ = state.SaveRunRecord(run.DutyID, &rec)
			why := run.describe(outcome)
			d.log.Printf("%s: the session stopped without finishing %q (%s), attempt %d of %d", run.Board, fresh.Title, why, rec.Attempts, maxAttempts)
			if rec.Attempts >= maxAttempts {
				d.attachLog(dctx, run, logPath)
				d.giveBack(dctx, run, v, fmt.Sprintf(
					"The runner on this machine started %d sessions on this duty and each stopped before finishing it (last: %s). "+
						"The latest session log is attached.", rec.Attempts, why))
				return
			}
			run.set("waiting", fmt.Sprintf("retrying (%s)", why))
			d.report(dctx, run.Board)
			select {
			case <-dctx.Done():
				return
			case <-rctx.Done():
			case <-time.After(time.Duration(rec.Attempts) * retryDelay()):
			}
			fresh.Notes = duty.Notes // a claim hands them over; a read of the duty does not
			if rec.Session == "" {
				rec.Session = newSessionID()
			}
			duty, resume = fresh, nextResume
		default: // needs_decision, blocked, queued: the session parked it or handed it on, or a person moved it
			if fresh.Role != "" && fresh.Role != rec.Role {
				d.log.Printf("%s: %q was handed from %s to %s", run.Board, clip(run.mask(run.Title), 60), rec.Role, fresh.Role)
			}
			d.afterPark(dctx, run, rec)
			return
		}
	}
}

// hitLimit puts an option that reached its usage limit on cooldown and says so in the log and in the
// run's live status. It is never written to the duty's thread: the next session reads the thread as
// part of its brief, and a run of limit notes there is only noise to it.
func (d *Daemon) hitLimit(ctx context.Context, run *Run, choice board.AgentOption, until time.Time) {
	d.markLimited(choice, until)
	d.log.Printf("%s/%s reached its usage limit until %s; trying the next configured option", choice.Agent, choice.Model, until.Format(time.RFC3339))
	run.set("waiting", optionName(choice)+" reached its usage limit; trying the next configured option")
	d.report(ctx, run.Board)
}

// optionName is an agent and its model as a person reads them. An option without a model runs the
// CLI's own default, which is left unsaid rather than shown as an empty "()".
func optionName(o board.AgentOption) string {
	if o.Model == "" {
		return o.Agent
	}
	return o.Agent + " (" + o.Model + ")"
}

// fellBack is the live line for a duty that went on with another option after one reached its limit.
// It is clipped under the server's 300-character limit on a run's fallback: two long model ids
// would otherwise get the whole state report refused.
func (r *Run) fellBack(limited, next board.AgentOption) string {
	return clip(r.mask(optionName(limited)+" at its limit, now on "+optionName(next)), 299)
}

// prepareSessions decides which conversation a duty's next session has, in the folder at path: created
// now, or found there. It answers whether to resume that conversation, whether this is a role starting
// one of its own (see prepareRole), and whether the session continues work whose conversations were
// left behind in a folder the worktree moved from — which it is told it is resuming, in a new one.
func prepareSessions(rec *state.RunRecord, role, path string, created, resuming bool) (resume, newRole, continuing bool) {
	moved := !created && leftBehind(*rec, path)
	rec.Worktree = path
	// A conversation can only be resumed where it happened: a new worktree means a new session.
	resume = !created && rec.Session != "" && (resuming || rec.Attempts > 0)
	if rec.Session == "" || created {
		rec.Session, resume = newSessionID(), false
	}
	if created {
		rec.Attempts = 0
		rec.Sessions = nil // conversations about a worktree that is gone
	}
	resume, newRole = prepareRole(rec, role, resume)
	if moved {
		// Every one of the duty's conversations was had in the folder it moved from — this role's own,
		// which prepareRole may just have taken back, too.
		rec.Session, rec.Sessions, resume = newSessionID(), nil, false
	}
	return resume, newRole, moved && !newRole
}

// leftBehind reports whether a duty's conversations were had in a folder other than path: its worktree
// moved out of the daemon's home since, or the record is from a dutyboard that did not say where, which
// had it there. None of them is continued. Claude Code keeps a conversation with its folder and finds
// none from another, and every path in one leads back to the folder it was had in.
func leftBehind(rec state.RunRecord, path string) bool {
	return rec.Session != "" && filepath.Clean(rec.Worktree) != filepath.Clean(path)
}

// prepareRole keeps one role's conversation from being resumed by another. A different role on the
// board's team has its own charter, usually its own model, and must read the work rather than
// remember making it — so it gets a session of its own, with its own count of attempts. The
// worktree, and everything the earlier roles left in it, stays.
//
// A role the duty comes back to picks up its own conversation: a builder whose work was sent back
// remembers building it, and reads the findings against that instead of the whole change afresh.
// prepareChoice then starts a new one anyway if this session runs on a different agent or model.
//
// It answers whether to resume, and whether this is a role starting a conversation of its own.
func prepareRole(rec *state.RunRecord, role string, resume bool) (bool, bool) {
	if role == rec.Role {
		return resume, false
	}
	if rec.Role != "" && rec.Session != "" {
		if rec.Sessions == nil {
			rec.Sessions = map[string]state.RoleSession{}
		}
		rec.Sessions[rec.Role] = state.RoleSession{Session: rec.Session, Agent: rec.ExecutionAgent, Model: rec.ExecutionModel, Effort: rec.ExecutionEffort}
	}
	previous := rec.Role
	rec.Role, rec.Attempts = role, 0
	if kept, ok := rec.Sessions[role]; ok && kept.Session != "" {
		rec.Session, rec.ExecutionAgent, rec.ExecutionModel, rec.ExecutionEffort = kept.Session, kept.Agent, kept.Model, kept.Effort
		delete(rec.Sessions, role)
		return true, false
	}
	if previous == "" && !resume {
		return false, false // the duty's first session, on a board that has a team
	}
	rec.Session, rec.ExecutionAgent, rec.ExecutionModel, rec.ExecutionEffort = newSessionID(), "", "", ""
	return false, true
}

// routesOnly reports whether a duty's session is the role that reads duties first, which mostly
// reads the duty and passes it on.
func routesOnly(duty *board.Duty) bool {
	return duty.Team != nil && duty.Team.Role.Intake && (duty.Kind == "" || duty.Kind == "work")
}

// reportUsage tells the board how long a session ran (plus token and cost totals when reported),
// which it adds up against the duty's allowance. Best effort: a board too old to keep count is not
// asked again by this session, and a failure costs only the count.
func (d *Daemon) reportUsage(ctx context.Context, run *Run, took time.Duration, usage runner.Usage, cost float64) {
	if !usage.Empty() || cost > 0 {
		c := run.Choice()
		role := ""
		if t := run.Team(); t != nil {
			role = " role=" + t.Role.ID
		}
		d.log.Printf("%s: usage %s (%s/%s%s) in=%d cache_read=%d cache_create=%d out=%d cost=$%.4f (%s)",
			run.Board, run.DutyID, c.Agent, c.Model, role,
			usage.InputTokens, usage.CacheReadTokens, usage.CacheCreateTokens, usage.OutputTokens, cost, took.Round(time.Second))
	}
	if took <= 0 || run.Kind == "note_review" {
		return
	}
	report, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	metrics := board.UsageMetrics{
		InputTokens:       usage.InputTokens,
		CacheReadTokens:   usage.CacheReadTokens,
		CacheCreateTokens: usage.CacheCreateTokens,
		OutputTokens:      usage.OutputTokens,
		CostUSD:           cost,
	}
	if err := d.api.ReportUsageMetrics(report, run.Board, run.DutyID, took, metrics); err != nil && !board.IsStatus(err, 404) && ctx.Err() == nil {
		d.log.Printf("reporting %s of session time on %s: %v", took.Round(time.Second), run.DutyID, err)
	}
}

// roleID is the role on the board's team a duty is being worked as, "" on a board with none.
func roleID(duty *board.Duty) string {
	if duty.Team == nil {
		return ""
	}
	return duty.Team.Role.ID
}

// memoryFor reads what the board's agents have written down for whoever works there next, fresh for
// every session: the one before may have added to it. Nil from a board too old to keep one, or when
// it cannot be read — a session can work without it, and is not told to write to something missing.
func (d *Daemon) memoryFor(ctx context.Context, boardID string) *board.Memory {
	mem, err := d.api.Memory(ctx, boardID)
	if err != nil {
		if !board.IsStatus(err, 404) && ctx.Err() == nil {
			d.log.Printf("reading the team's memory for %s: %v", boardID, err)
		}
		return nil
	}
	return mem
}

// settleStopped ends a run stopped while no session was running: still being prepared, or waiting to
// retry. The board says what becomes of its work. It does nothing when the daemon itself is stopping,
// since the record is what the next start resumes from.
func (d *Daemon) settleStopped(dctx context.Context, run *Run, v board.BoardView) {
	if dctx.Err() != nil || !run.byBoard.Load() {
		return
	}
	fresh, err := d.api.Get(dctx, run.Board, run.DutyID)
	gone := board.IsStatus(err, 404)
	if err != nil && !gone {
		d.log.Printf("reading %s after stopping it: %v", run.DutyID, err)
		return
	}
	switch {
	case gone || fresh.Status == "done" || fresh.Status == "failed":
		d.removeWork(dctx, run, v, false)
		_ = state.SaveRunRecord(run.DutyID, nil)
		if !gone {
			d.noteRemoved(dctx, run, true)
		}
	case fresh.Status == "active": // moved and moved back: the next pass picks it up as held
	default:
		records, _ := state.RunRecords()
		d.afterPark(dctx, run, records[run.DutyID])
	}
}

// noteRemoved puts it on the record that this machine has let go of a duty, so whoever called it off
// can see that nothing is left running here rather than having to wonder.
func (d *Daemon) noteRemoved(ctx context.Context, run *Run, stopped bool) {
	d.mu.Lock()
	machine := ""
	if d.me != nil {
		machine = d.me.Machine.Name
	}
	d.mu.Unlock()
	what, left := "worktree", ""
	if run.Files {
		what = "folder"
		dir, _, _ := d.filesFolder(run)
		if _, err := os.Stat(dir); err == nil {
			left = dir
		}
	} else if d.wt.Exists(run.Spec) {
		left = d.wt.PathOf(run.Spec)
	}
	msg := fmt.Sprintf("Removed this duty's %s on %s.", what, machine)
	if stopped {
		msg = fmt.Sprintf("Stopped this duty's session on %s, with everything it started, and removed its %s.", machine, what)
	}
	if left != "" {
		msg = fmt.Sprintf("Stopped this duty's session on %s, but could not remove `%s`.", machine, left)
		if !stopped {
			msg = fmt.Sprintf("Could not remove this duty's %s on %s: `%s`.", what, machine, left)
		}
	}
	if err := d.api.Checkpoint(ctx, run.Board, run.DutyID, run.Agent, "note", run.mask(msg), "", false); err != nil {
		d.log.Printf("noting the clean-up on %s: %v", run.DutyID, err)
	}
}

// removeWork removes a finished duty's worktrees — or, on a board with no repository, its folder. The
// folder a board run through its MCP servers keeps between duties stays.
func (d *Daemon) removeWork(ctx context.Context, run *Run, v board.BoardView, keepBranch bool) {
	run.repoMu.Lock()
	defer run.repoMu.Unlock()
	if run.Files {
		dir, _, _ := d.filesFolder(run)
		_ = os.RemoveAll(dir)
		return
	}
	_ = d.wt.Remove(ctx, run.Spec, keepBranch)
	d.removeRepos(ctx, run, v, keepBranch)
}

func (r *Run) describe(o runner.Outcome) string {
	switch {
	case o.TimedOut:
		return "it ran past the board's session limit"
	case o.Err != nil:
		return r.mask(o.Err.Error())
	case o.IsError:
		return "it ended with an error: " + clip(r.mask(o.Result), 300)
	case o.Result != "":
		return "it ended saying: " + clip(r.mask(o.Result), 300)
	default:
		return "no reason given"
	}
}

func (d *Daemon) logDenials(run *Run, denied []string) {
	detail := clip(run.mask(strings.Join(denied, "; ")), 400)
	d.log.Printf("%s: %q was refused %d tool call(s): %s — widen the board's allowed tools if the work needs them",
		run.Board, clip(run.mask(run.Title), 60), len(denied), detail)
}

func clip(s string, n int) string {
	s = strings.TrimSpace(s)
	if len(s) <= n {
		return s
	}
	return s[:n] + "…"
}

func noteOf(v board.BoardView, server string) string {
	for _, s := range v.Profile.MCPServers {
		if s.Name == server {
			return s.Note
		}
	}
	return ""
}

// agentName is the agent a board's duties are worked by, "" for the default.
func agentName(v board.BoardView) string {
	if v.Runner != nil {
		return v.Runner.Agent
	}
	return ""
}

// job is one session, in terms that are no one agent's: the agent turns it into its command line.
func (d *Daemon) job(run *Run, v board.BoardView, path, system, task string, rec state.RunRecord, resume bool) runner.Job {
	servers, _ := d.boardMCPServers(v)
	var values []secretValue
	for _, s := range servers {
		for name, value := range s.Secrets {
			values = append(values, secretValue{Label: s.Name + "/" + name, Value: value})
		}
	}
	d.extendRunMask(run, values...)
	j := runner.Job{
		Dir: path, Prompt: task, Instructions: system, SessionID: rec.Session, Resume: resume,
		Mark: "DUTYBOARD_RUN_TOKEN=" + run.Token,
		// Between steps, an agent that runs hooks asks the daemon whether a person wrote on the duty.
		Hook:       []string{d.exe, "hook"},
		Name:       clip(run.mask(run.Title), 80),
		Timeout:    180 * time.Minute,
		SessionDir: state.Path("run", "sessions", run.Token),
		// The local bridge is the session's DutyBoard server, and every board MCP server is proxied
		// through the same bridge (`dutyboard mcp --server <name>`) so third-party credentials never
		// leave the daemon. Only these bridge commands are told the daemon's home, where they read the
		// bridge's secret: an MCP server is started by the agent, not by the model, and its environment
		// is not the session's.
		MCPServers: d.proxiedMCPServers(run, servers),
		// A worktree's commits are written to its clone's git folder, and setup installs into the tools
		// folder: an agent that sandboxes its writes to the worktree needs both.
		Writable: append(append([]string{tools.Dir()}, d.repoWritable(v)...), d.repoPlaceholders(context.Background(), run, v)...),
		AddDirs:  d.repoPlaceholders(context.Background(), run, v),
		// The session's own commands reach the daemon at the bridge, with the run token: nothing in the
		// session's environment says where the daemon's home is.
		Inherit:      d.withoutHome(os.Environ()),
		Env:          d.withoutHome(append(d.tools.SessionEnv(d.hidden), "DUTYBOARD_RUN_TOKEN="+run.Token, localmcp.BridgeEnv+"="+d.bridge)),
		SecretMasker: run.masker,
	}
	if r := v.Runner; r != nil {
		j.NativeEffort = r.UseMachineDefaults || r.Options != nil
		if r.Model != "" {
			j.Model = r.Model
		}
		if r.Effort != "" {
			j.Effort = r.Effort
		}
		// A board's permission mode and extra tools are its agent's own terms; the agent reads them.
		j.Access = runner.Access{Mode: r.PermissionMode, Tools: r.AllowedTools}
		if r.SessionMinutes > 0 {
			j.Timeout = time.Duration(r.SessionMinutes) * time.Minute
		}
	}
	if run.Spec.Repo != "" {
		j.Writable = append(j.Writable, filepath.Join(run.Spec.Repo, ".git"))
	}
	if dir, err := d.secretFilesDir(run, v); err == nil && dir != "" {
		j.Writable = append(j.Writable, dir)
	}
	if run.Kind == "setup" && !run.Files {
		j.AddDirs = append(j.AddDirs, run.Spec.CopyFrom)
	}
	if run.Service {
		// What a board run through its MCP servers keeps between duties on this machine.
		j.AddDirs = append(j.AddDirs, d.localDir(run.Board))
		j.Writable = append(j.Writable, d.localDir(run.Board))
	}
	var loggedAt time.Time
	j.OnActivity = func(line string) {
		if run.state() != "working" {
			return // integrating and the like say more than the tool call that started them
		}
		line = run.mask(line)
		run.set("working", clip(line, 280))
		d.reportSoon(run.Board)
		// The terminal gets a line now and then, so someone watching it can see the session is alive
		// without it scrolling every file read past them.
		if time.Since(loggedAt) >= time.Minute {
			loggedAt = time.Now()
			d.log.Printf("%s: %s — %s", run.Board, clip(run.mask(run.Title), 60), clip(line, 120))
		}
	}
	return j
}

// homeVar names the daemon's home in its environment (state.Home); a service sets it.
const homeVar = "DUTYBOARD_HOME"

// withoutHome is env without what leads to the daemon's home: homeVar, any other variable naming a
// hidden folder, and any such folder in a list of them, like PATH. A session that knows where the home
// is can delete it, and every worktree with it, as one did with `rm -rf "$DUTYBOARD_HOME"`; so can a
// board's own command, which is a script a session wrote.
func (d *Daemon) withoutHome(env []string) []string {
	out := make([]string, 0, len(env))
	for _, kv := range env {
		name, value, _ := strings.Cut(kv, "=")
		if sameVar(name, homeVar) {
			continue
		}
		parts := filepath.SplitList(value)
		kept := slices.DeleteFunc(slices.Clone(parts), d.hidden)
		switch {
		case len(kept) == len(parts):
			out = append(out, kv)
		case len(kept) > 0:
			out = append(out, name+"="+strings.Join(kept, string(os.PathListSeparator)))
		}
	}
	return out
}

// hidden reports whether p is a path no session, nor any board command, is told of: an absolute one
// into the daemon's home. The projects root is not, even on a machine that keeps it in the home:
// sessions work inside it, and could not without what is in it (see sayWhatIsHidden). A relative path
// leads nowhere by itself — LANG=en_US.UTF-8 is one.
func (d *Daemon) hidden(p string) bool {
	return filepath.IsAbs(p) && state.InHome(p) && !within(filepath.Clean(p), filepath.Clean(ProjectsRoot(d.opt.Config)))
}

// commandEnv is the whole environment a board's own command runs with — prep, the test command, a
// schedule's check: what a session has, the registered tools included, without what leads to the
// daemon's home; then extra.
func (d *Daemon) commandEnv(extra ...string) []string {
	env := append(d.withoutHome(os.Environ()), d.withoutHome(d.tools.SessionEnv(d.hidden))...)
	return append(env, extra...)
}

// sayWhatIsHidden logs, when the daemon starts, what its sessions are not given because it is in the
// daemon's home: tools a dutyboard older than `<projects root>/_tools` installed there. And it warns of
// a projects root kept in the home, whose sessions work where the daemon's state is.
func (d *Daemon) sayWhatIsHidden() {
	if root := ProjectsRoot(d.opt.Config); state.InHome(root) {
		d.log.Printf("the projects root %s is inside dutyboard's own folder %s: sessions work there, so they can reach this machine's state — move it with `dutyboard --root <a folder outside it>`", root, state.Home())
	}
	for _, t := range d.tools.List() {
		if !t.Missing && d.hidden(t.Path) {
			d.log.Printf("tool %s %s is in dutyboard's own folder (%s), which sessions are not told of, so they are not given it: install it again from the console, or under %s", t.Name, t.Version, t.Path, tools.Dir())
		}
	}
}

// sameVar compares the names of two environment variables, as Windows does without regard to case.
func sameVar(a, b string) bool {
	if runtime.GOOS == "windows" {
		return strings.EqualFold(a, b)
	}
	return a == b
}

// park puts a question on the duty for a person, and keeps the duty for this machine.
func (d *Daemon) park(ctx context.Context, run *Run, v board.BoardView, message string) {
	if err := d.api.Checkpoint(ctx, run.Board, run.DutyID, run.Agent, "question", run.mask(message), "needs_decision", true); err != nil {
		d.log.Printf("parking %s: %v", run.DutyID, err)
	}
	records, _ := state.RunRecords()
	d.afterPark(ctx, run, records[run.DutyID])
}

// giveBack hands a duty whose sessions keep stopping short back to the queue, to be tried again after a
// wait — here or on another machine, since this one may be what is wrong. The board asks a person
// instead once the duty has been given back as often as it allows. A board too old to take a duty
// back, or one that refuses, has it parked for a person, as it was before.
func (d *Daemon) giveBack(ctx context.Context, run *Run, v board.BoardView, message string) {
	err := d.api.Checkpoint(ctx, run.Board, run.DutyID, run.Agent, "checkpoint", run.mask(message), "queued", false)
	if err != nil {
		d.log.Printf("giving %s back to the queue: %v; asking a person instead", run.DutyID, err)
		d.park(ctx, run, v, message+" What should change before it is tried again?")
		return
	}
	records, _ := state.RunRecords()
	d.afterPark(ctx, run, records[run.DutyID])
}

// afterPark keeps a parked duty's worktree and conversation for when it comes back, and — when
// another machine could be the one to pick it up — pushes a snapshot of the work to the remote.
func (d *Daemon) afterPark(ctx context.Context, run *Run, rec state.RunRecord) {
	rec.Board, rec.Agent, rec.Attempts = run.Board, run.Agent, 0
	_ = state.SaveRunRecord(run.DutyID, &rec)
	d.mu.Lock()
	machines := d.polled[run.Board].Machines
	d.mu.Unlock()
	// A delivery group's work stays on the machine it is bound to: no snapshot is shared.
	if machines > 1 && !run.groupMember() {
		run.repoMu.Lock()
		if d.wt.Exists(run.Spec) {
			d.snapshotRepo(ctx, run, run.Spec)
			d.snapshotRepos(ctx, run, d.view(run.Board))
		}
		run.repoMu.Unlock()
	}
	d.log.Printf("%s: parked %q; its worktree waits for it", run.Board, run.Title)
}

// attachLog puts the tail of a session's event log on the duty, so the person deciding what to do
// next can see what happened.
func (d *Daemon) attachLog(ctx context.Context, run *Run, path string) {
	f, err := os.Open(path)
	if err != nil {
		return
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		d.log.Printf("reading the session log for %s: %v", run.DutyID, err)
		return
	}
	const max = 1 << 20
	offset := info.Size() - max
	if offset > 0 {
		if _, err := f.Seek(offset, io.SeekStart); err != nil {
			d.log.Printf("seeking the session log for %s: %v", run.DutyID, err)
			return
		}
	}
	b, err := io.ReadAll(io.LimitReader(f, max))
	if err != nil {
		d.log.Printf("reading the session log for %s: %v", run.DutyID, err)
		return
	}
	if len(b) == 0 {
		return
	}
	if err := d.api.Attach(ctx, run.Board, run.DutyID, run.Agent, "session-log.jsonl", "application/jsonl", b); err != nil {
		d.log.Printf("attaching the session log to %s: %v", run.DutyID, err)
	}
}
