package daemon

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"net/http"
	"os"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/altlimit/dutyboard/cli/internal/board"
	"github.com/altlimit/dutyboard/cli/internal/deploy"
	"github.com/altlimit/dutyboard/cli/internal/state"
	"github.com/altlimit/dutyboard/cli/internal/worktree"
)

// On a board that checks each deploy before a duty is done (profile.deploy.check_after), a session's
// duty_complete is held when the duty landed something CI deploys: the duty waits, blocked, while
// this machine follows the deploy. When every followed repository has settled, the board is told how
// it went — which wakes the same conversation to check the deployed work — or, when no workflow
// started anywhere, the duty is completed with no session.
//
// How this machine and the board agree on a wait is docs/design/post-deploy-wait.md. In short: the
// machine names the wait, from what landed, and records it before it asks; the board keeps the name
// and says, to any question about it, whether the duty still waits in it and how it ended; a session
// only asks for the hold (holdForDeploy), one worker per duty drives the wait from its record
// (driveWait), and one function ends it (closeWait). Nothing here guesses what the board did.

// maxDeployReport is what the board keeps of a deploy's report, with room to spare.
const maxDeployReport = 3900

// deployOptions are how long a deploy is followed: deploy.Follow's own, unless
// DUTYBOARD_DEPLOY_SECONDS shortens them for tests, to that many seconds for each of its minutes.
func deployOptions() deploy.Options {
	s, err := strconv.Atoi(os.Getenv("DUTYBOARD_DEPLOY_SECONDS"))
	if err != nil || s <= 0 {
		return deploy.Options{}
	}
	minute := time.Duration(s) * time.Second
	return deploy.Options{Poll: minute / 3, Grace: 3 * minute, Late: 20 * minute, Within: 60 * minute}
}

// followOptions are deployOptions, unless the daemon was given its own.
func (d *Daemon) followOptions() deploy.Options {
	if d.follow != nil {
		return *d.follow
	}
	return deployOptions()
}

// waitID is this machine's name for the wait of a duty for the deploy of landings: the same
// landings give the same name, in any session and after any restart.
func waitID(duty string, landings []landing) string {
	parts := make([]string, len(landings))
	for i, l := range landings {
		parts[i] = l.spec.Name + "\x00" + l.commit
	}
	slices.Sort(parts)
	sum := sha256.Sum256([]byte(duty + "\n" + strings.Join(parts, "\n")))
	return hex.EncodeToString(sum[:16])
}

// reportID names a report by what it says: the same outcomes give the same report.
func reportID(report string, complete bool) string {
	sum := sha256.Sum256([]byte(strconv.FormatBool(complete) + "\x00" + report))
	return hex.EncodeToString(sum[:16])
}

// reportLine is one outcome as the woken session is told it: what happened, which is always said;
// what only helps to look further (the run's address, a command), said whole or not at all; and the
// end of a failing run's log, as much of it as there is room for. When there is no room for every
// line's head, each says how it went (verdict), of what and where, in as few words as fit.
type reportLine struct {
	head, rest, log      string
	verdict, what, where string
}

// waitLine is a line a wait took, for which landing, and what taking it put off: a failed run's own
// duty (file), which is filed after all if the duty leaves the wait without having been told of it.
type waitLine struct {
	reportLine
	landing int
	failed  int64 // the failed run's id; zero for any other outcome
	file    func()
}

// deployWait is a wait being followed: its landings, and what has been seen of them. It is the
// worker's memory of one record; the record and the board are what is true.
type deployWait struct {
	id       string
	since    time.Time
	landings []landing
	mask     func(string) string
	opts     deploy.Options
	changed  chan struct{} // told, without blocking, whenever something below changes

	mu sync.Mutex
	// open is this machine answering for the duty's deploy: outcomes are gathered and nothing is
	// filed apart. closeWait ends it; after that an outcome is reported as any landing's is.
	open    bool
	settled []bool // per landing
	none    int    // landings no workflow started for
	started bool   // something other than "nothing to deploy" was seen
	lines   []waitLine
}

func newDeployWait(id string, since time.Time, landings []landing, mask func(string) string) *deployWait {
	return &deployWait{id: id, since: since, landings: landings, mask: mask, open: true,
		settled: make([]bool, len(landings)), changed: make(chan struct{}, 1)}
}

func (w *deployWait) tell() {
	select {
	case w.changed <- struct{}{}:
	default:
	}
}

// landingWatch is one landing's part in a wait. A nil one is a landing nothing is held for, and takes
// nothing.
type landingWatch struct {
	wait  *deployWait
	index int
	// worker is the wait's worker, which alone may end the wait for what the watch learns.
	worker *waitWorker
}

// add takes one line of the report, while this machine answers for the duty's deploy, and says
// whether it was taken. Once the wait is closed, an outcome is reported as any landing's is. The
// line is masked here, before any of it is cut to fit. failed and file are a failed run's id and
// what to do about it should the duty leave the wait without a report that told of it.
func (lw *landingWatch) add(kind deploy.OutcomeKind, line reportLine, failed int64, file func()) bool {
	if lw == nil {
		return false
	}
	w := lw.wait
	line.head, line.rest, line.log = w.mask(line.head), w.mask(line.rest), w.mask(line.log)
	line.what, line.where = w.mask(line.what), w.mask(line.where)
	w.mu.Lock()
	defer w.mu.Unlock()
	if !w.open {
		return false
	}
	if kind == deploy.None {
		w.none++
	} else {
		w.started = true
	}
	w.lines = append(w.lines, waitLine{line, lw.index, failed, file})
	w.tell()
	return true
}

// settle counts the landing as settled, however often it is said.
func (lw *landingWatch) settle() {
	if lw == nil {
		return
	}
	w := lw.wait
	w.mu.Lock()
	defer w.mu.Unlock()
	if !w.settled[lw.index] {
		w.settled[lw.index] = true
		w.tell()
	}
}

// unsettle takes back a landing's settling: a run of it was first seen after its watch had settled.
// The wait then waits for that run's outcome, which is what says that something deployed.
func (lw *landingWatch) unsettle() {
	if lw == nil {
		return
	}
	w := lw.wait
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.open {
		w.settled[lw.index] = false
		w.tell()
	}
}

// waitSnapshot is a wait at one moment when every landing was settled: what the board is told.
type waitSnapshot struct {
	report   string
	complete bool    // nothing deployed at all: every landing said so, and nothing said otherwise
	failed   []int64 // the failed runs the report tells of
}

// snapshot answers, in one look, whether the wait is open with every landing settled and, if so,
// what is reported: never a report of a wait in which a run is known and not yet told. The lines are
// in the order of their landings, then their workflows, so that the same outcomes always make the
// same report.
func (w *deployWait) snapshot() (waitSnapshot, bool) {
	w.mu.Lock()
	defer w.mu.Unlock()
	if !w.open || slices.Contains(w.settled, false) {
		return waitSnapshot{}, false
	}
	if len(w.lines) == 0 {
		return waitSnapshot{report: "The runner saw nothing of this deploy."}, true
	}
	sorted := slices.Clone(w.lines)
	slices.SortStableFunc(sorted, func(a, b waitLine) int {
		if a.landing != b.landing {
			return a.landing - b.landing
		}
		return strings.Compare(a.what+"\x00"+a.head, b.what+"\x00"+b.head)
	})
	snap := waitSnapshot{complete: !w.started && w.none == len(w.landings)}
	lines := make([]reportLine, len(sorted))
	for i, line := range sorted {
		lines[i] = line.reportLine
		if line.failed != 0 {
			snap.failed = append(snap.failed, line.failed)
		}
	}
	snap.report = renderReport(lines, maxDeployReport)
	return snap, true
}

// close ends this machine's answering for the duty's deploy, and answers the failed runs it had
// gathered. Nothing, and false, when it was closed already.
func (w *deployWait) close() ([]waitLine, bool) {
	if w == nil {
		return nil, false
	}
	w.mu.Lock()
	defer w.mu.Unlock()
	if !w.open {
		return nil, false
	}
	w.open = false
	w.tell()
	var failed []waitLine
	for _, line := range w.lines {
		if line.file != nil {
			failed = append(failed, line)
		}
	}
	return failed, true
}

func (w *deployWait) closed() bool {
	w.mu.Lock()
	defer w.mu.Unlock()
	return !w.open
}

// What a failing run's log is given in, when there is room for it and when there is little.
const (
	logOpen, logClose = " Failing steps (tail):\n```\n", "\n```"
	logBrief          = " — "
	// maxLineHead bounds what one line always says, so that one long name leaves room for the rest.
	maxLineHead = 400
)

// renderReport fits the lines of a deploy's report in budget bytes. Every line keeps what happened
// — a board may name five workflows in each of nine repositories — and what is left is shared out,
// the lines that need least first: a run's address whole or not at all, and the end of a failing
// log, where its error is.
func renderReport(lines []reportLine, budget int) string {
	heads := make([]string, len(lines))
	room := budget - (len(lines) - 1) // the line breaks
	total := 0
	for i, line := range lines {
		heads[i] = cutEnd(line.head, maxLineHead)
		total += len(heads[i])
	}
	if total > room {
		for i, line := range lines {
			heads[i] = line.brief(room / len(lines))
		}
		return strings.Join(heads, "\n")
	}
	room -= total

	need := func(i int) int {
		n := len(lines[i].rest)
		if lines[i].log != "" {
			n += len(logOpen) + len(lines[i].log) + len(logClose)
		}
		return n
	}
	order := make([]int, 0, len(lines))
	for i := range lines {
		if need(i) > 0 {
			order = append(order, i)
		}
	}
	slices.SortStableFunc(order, func(a, b int) int { return need(a) - need(b) })
	out := slices.Clone(heads)
	for n, i := range order {
		allowed := min(need(i), room/(len(order)-n))
		more := lineExtra(lines[i], allowed)
		room -= len(more)
		out[i] += more
	}
	return strings.Join(out, "\n")
}

// brief is the line in at most n bytes when its head does not fit: how it went first, then of what
// and where, each keeping its start and its end — names that differ only at one end still differ.
func (line reportLine) brief(n int) string {
	if len(line.head) <= n {
		return line.head
	}
	if line.verdict == "" {
		return cutEnd(line.head, n)
	}
	left := n - len(line.verdict) - 2 // ": ", and " " between what and where below
	if line.where == "" || left < 16 {
		return cutEnd(line.verdict+": "+cutMiddle(line.what, max(0, left)), n)
	}
	where := cutMiddle(line.where, max(8, min(len(line.where), (left-1)*2/5)))
	return cutEnd(line.verdict+": "+cutMiddle(line.what, left-1-len(where))+" "+where, n)
}

// lineExtra is what follows a line's head in at most allowed bytes.
func lineExtra(line reportLine, allowed int) string {
	fenced := len(line.rest) + len(logOpen) + len(logClose)
	switch {
	case line.log == "":
		if allowed >= len(line.rest) {
			return line.rest
		}
	case allowed >= fenced+min(len(line.log), 60):
		return line.rest + logOpen + cutStart(line.log, allowed-fenced) + logClose
	case allowed >= len(logBrief)+20:
		// Too little room for the run's address and a log worth reading: the log says more.
		return logBrief + cutStart(strings.Join(strings.Fields(line.log), " "), allowed-len(logBrief))
	case allowed >= len(line.rest):
		return line.rest
	}
	return ""
}

// secretMarker is what a masked value reads as (redact). A cut never leaves part of one: half a
// marker says nothing, and reads as if something of the value were left.
var secretMarker = regexp.MustCompile(`\[secret:[^\]\n]*\]`)

const ellipsis = "…"

// cutEnd is s in at most n bytes, losing its end, on a whole character and a whole secret marker.
func cutEnd(s string, n int) string {
	s = strings.TrimSpace(s)
	if len(s) <= n {
		return s
	}
	if n < len(ellipsis) {
		return ""
	}
	at := n - len(ellipsis)
	for _, m := range secretMarker.FindAllStringIndex(s, -1) {
		if m[0] < at && at < m[1] {
			at = m[0]
		}
	}
	for at > 0 && !utf8.RuneStart(s[at]) {
		at--
	}
	return strings.TrimSpace(s[:at]) + ellipsis
}

// cutStart is s in at most n bytes, losing its start: the end of a log is where its error is.
func cutStart(s string, n int) string {
	s = strings.TrimSpace(s)
	if len(s) <= n {
		return s
	}
	if n < len(ellipsis) {
		return ""
	}
	at := len(s) - (n - len(ellipsis))
	for _, m := range secretMarker.FindAllStringIndex(s, -1) {
		if m[0] < at && at < m[1] {
			at = m[1]
		}
	}
	for at < len(s) && !utf8.RuneStart(s[at]) {
		at++
	}
	return ellipsis + s[at:]
}

// cutMiddle is s in at most n bytes, losing its middle.
func cutMiddle(s string, n int) string {
	s = strings.TrimSpace(s)
	if len(s) <= n {
		return s
	}
	keep := n - len(ellipsis)
	if keep < 2 {
		return cutEnd(s, n)
	}
	front := strings.TrimSuffix(cutEnd(s, keep/2+len(ellipsis)), ellipsis)
	return front + cutStart(s, n-len(front))
}

// waitingFor names what a wait follows: "deploy-site.yml, release.yml for 3f2a9c1b7d4e".
func waitingFor(landings []landing) string {
	parts := make([]string, len(landings))
	for i, l := range landings {
		parts[i] = strings.Join(l.settings.Watched(), ", ") + " for " + l.label()
	}
	return strings.Join(parts, "; ")
}

// followable are the landings this machine can follow: a named workflow, a clone, and a GitHub CLI
// that is signed in there.
func (d *Daemon) followable(ctx context.Context, landings []landing) []landing {
	var out []landing
	for _, l := range landings {
		if len(l.settings.Watched()) == 0 || l.spec.Repo == "" {
			continue
		}
		if d.github == nil {
			check, cancel := context.WithTimeout(ctx, 20*time.Second)
			available := deploy.Available(check, l.spec.Repo)
			cancel()
			if !available {
				continue
			}
		}
		out = append(out, l)
	}
	return out
}

// checksDeploys reports whether a run's completion can be held for a deploy at all: work in a
// repository, on a board that checks each deploy before a duty is done. A child of a delivery lands
// nothing of its own: its parent's landing is what deploys.
func (d *Daemon) checksDeploys(run *Run) bool {
	if run == nil || run.Files || run.Child || (run.Kind != "" && run.Kind != "work") {
		return false
	}
	v := d.view(run.Board)
	return v.Profile != nil && v.Profile.Deploy.CheckAfter
}

// waitsHere reports whether the board has a duty waiting for its deploy on this machine, and in
// which wait; "" when it does not.
func (d *Daemon) waitsHere(duty *board.Duty) string {
	d.mu.Lock()
	defer d.mu.Unlock()
	if duty == nil || d.me == nil || duty.DeployWait == nil || !duty.DeployWait.Waiting || duty.DeployWait.MachineID != d.me.Machine.MachineID {
		return ""
	}
	return duty.DeployWait.ID
}

// deployRecord is the wait on a duty's record, or nil.
func deployRecord(duty string) *state.DeployWait {
	records, _ := state.RunRecords()
	return records[duty].Deploy
}

func recordLandings(landings []landing) []state.DeployLanding {
	out := make([]state.DeployLanding, len(landings))
	for i, l := range landings {
		out[i] = state.DeployLanding{Repo: l.spec.Name, Clone: l.spec.Repo, Base: l.spec.Base, Commit: l.commit,
			Method: l.settings.Method, Workflows: l.settings.Watched()}
	}
	return out
}

// landingsOf are a record's landings as they are followed: what was asked, not what the profile says.
func landingsOf(boardID, duty string, rec *state.DeployWait) []landing {
	out := make([]landing, len(rec.Landings))
	for i, l := range rec.Landings {
		out[i] = landing{
			spec:     worktree.Spec{Repo: l.Clone, Board: boardID, DutyID: duty, Name: l.Repo, Base: l.Base},
			commit:   l.Commit,
			settings: board.Deploy{Method: l.Method, Workflows: l.Workflows},
		}
	}
	return out
}

// heldAnswer is what a session is told when its completion is held, from the record alone.
func heldAnswer(run *Run, rec *state.DeployWait) string {
	return "Not done yet: this board checks each deploy before a duty is done. The runner is following " +
		cutEnd(run.mask(waitingFor(landingsOf(run.Board, run.DutyID, rec))), 490) +
		" and will wake this conversation with its outcome. Stop now."
}

// follows marks a wait's landings as followed for this run: they are not waited for, or watched, again.
func (r *Run) follows(rec *state.DeployWait) {
	r.repoMu.Lock()
	defer r.repoMu.Unlock()
	if r.followed == nil {
		r.followed = map[string]string{}
	}
	for _, l := range rec.Landings {
		r.followed[l.Repo] = l.Commit
	}
}

// confirm records that the board holds the run's duty in rec's wait: its commits are followed from
// here on, on record and for this run.
func (d *Daemon) confirm(run *Run, rec *state.DeployWait) {
	if _, err := state.ConfirmRunDeploy(run.DutyID, state.RunRecord{Board: run.Board, Agent: run.Agent}, *rec); err != nil {
		// Still held by the board: the worker confirms it again when it reads the duty.
		d.log.Printf("recording the deploy %s waits for: %v", run.DutyID, err)
	}
	run.follows(rec)
}

// unknown is whether the board's answer to a question about a wait is no answer: nothing is known
// of what it did, and the question is to be asked again.
func unknown(err error) bool {
	var refused *board.Error
	if !errors.As(err, &refused) {
		return err != nil
	}
	return refused.Status == 408 || refused.Status == 425 || refused.Status == 429 || refused.Status >= 500
}

// holdForDeploy asks the board to hold a session's duty_complete when its duty landed something
// this machine can follow the deploy of, on a board that checks each deploy before a duty is done.
// It answers the reply for the session and true, or false when the complete goes to the board as it
// is. It asks, and no more: following and reporting are the worker's (driveWait). The caller holds
// the run's holdMu until the complete has gone to the board, or not.
//
// A complete is passed on in exactly three cases: nothing to follow; the board says this landing's
// wait was held and has ended, and the duty is this session's again; and a board with no such route,
// once a read has shown the duty still active.
func (d *Daemon) holdForDeploy(ctx context.Context, s *session, id json.RawMessage, args map[string]any) (json.RawMessage, bool) {
	run := s.run
	// A delivery child's complete is never held for a deploy, whatever its record says: it deploys
	// nothing. Only its parent's landing is followed.
	if run == nil || run.Child {
		return nil, false
	}
	again := func(why string, err error) (json.RawMessage, bool) {
		d.log.Printf("holding %s for its deploy: %s: %v", run.DutyID, why, err)
		return toolText(id, "this board checks each deploy before a duty is done, and the runner could not learn whether the board holds this duty for its deploy ("+run.mask(err.Error())+") — call duty_complete again", true), true
	}
	refusal := func(words string) (json.RawMessage, bool) {
		return toolText(id, "this board checks each deploy before a duty is done, and it did not take this duty to wait for its deploy, so the duty is not complete: "+run.mask(words), true), true
	}
	held := func(rec *state.DeployWait) (json.RawMessage, bool) {
		rec, err := d.adopt(ctx, run, rec)
		if err != nil {
			return again("recording what the board holds", err)
		}
		d.log.Printf("%s: %q landed; held until %s settles", run.Board, clip(run.mask(run.Title), 60), run.mask(waitingFor(landingsOf(run.Board, run.DutyID, rec))))
		return toolText(id, heldAnswer(run, rec), false), true
	}

	// One reading of what has landed says both what is asked to be held and what had landed when it
	// was asked. Nothing lands between this and the board's answer: integrating waits for holdMu.
	landed, unfollowed := run.commits()
	rec := deployRecord(run.DutyID)
	switch {
	case rec != nil && rec.Held:
		// Held: the same answer, whatever the board's settings say by now.
		return toolText(id, heldAnswer(run, rec), false), true
	case rec != nil && maps.Equal(rec.Seen, landed):
		// Asked before, and nothing has landed since, in any repository: asked again as it was.
	case rec != nil:
		// Asked before, and more has landed since: what became of that hold comes first. When the board
		// holds the duty in it after all, it is adopted with everything landed since (adopt).
		duty, err := d.api.Get(ctx, run.Board, run.DutyID)
		if err != nil {
			return again("reading the duty", err)
		}
		if d.waitsHere(duty) == rec.ID {
			run.holdUnsure = false
			return held(rec)
		}
		if _, err := state.ForgetRunDeploy(run.DutyID, rec.ID); err != nil {
			return again("forgetting an earlier hold", err)
		}
		rec = nil
	}
	if rec == nil {
		if !d.checksDeploys(run) {
			return nil, false
		}
		landings := d.followable(ctx, d.landings(ctx, run, d.view(run.Board), unfollowed))
		if len(landings) == 0 {
			return nil, false
		}
		rec = &state.DeployWait{ID: waitID(run.DutyID, landings), Since: time.Now().UnixMilli(), Landings: recordLandings(landings), Seen: landed}
		// On record before the board is asked: whatever happens to the answer, what was asked is known.
		if err := state.AskRunDeploy(run.DutyID, *rec); err != nil {
			return again("recording what is asked", err)
		}
	}

	summary, _ := args["outcome_summary"].(string)
	// The summary goes as it is, masked: the board keeps 4,000 characters of it and refuses more,
	// as it does for any completion.
	run.holdSummary = run.mask(summary)
	// Whether it says the duty is a report goes with it: the board keeps that for the duty's finish.
	run.holdReport = nil
	if report, ok := args["report"].(bool); ok {
		run.holdReport = &report
	}
	answer := d.askHold(ctx, run, s.agent, rec)
	switch answer.outcome {
	case holdTaken:
		return held(rec)
	case holdUnknown:
		return again(answer.why, answer.err)
	case holdEnded:
		if answer.ours {
			return nil, false
		}
	case holdNoRoute:
		return nil, false
	}
	// Refused: the record stays asked, and nothing is passed on. A refusal to hold does not say the
	// board would refuse to finish.
	return refusal(answer.words)
}

// What became of asking the board to hold a duty in a wait (askHold).
type holdOutcome int

const (
	holdTaken   holdOutcome = iota // the board holds the duty in the wait, now or already
	holdUnknown                    // nothing is known of what the board did: the request may still take effect
	holdEnded                      // the wait was held and has ended: it is never held again
	holdNoRoute                    // the board has no such route, and the duty is active and the session's
	holdRefused                    // the board refused, in words
)

type holdAnswer struct {
	outcome holdOutcome
	words   string // the board's, for a refusal
	ours    bool   // holdEnded: the duty is active, and the asking agent's
	why     string // holdUnknown: what could not be learned
	err     error
}

// askHold asks the board to hold the run's duty in the wait rec, with the summary the session last
// completed with, and says what the board did, from its answer and, for a 404, a read. A wait that
// ended is cleared from the record and its commits counted as followed; a board with no such route
// leaves nothing on record. Whether the answer is known is kept on the run (holdUnsure): a request
// whose answer was lost can still reach the board and hold the duty, so nothing lands until a later
// one is answered. The caller holds the run's holdMu, and confirms a hold that was taken (adopt).
func (d *Daemon) askHold(ctx context.Context, run *Run, agent string, rec *state.DeployWait) (answer holdAnswer) {
	defer func() { run.holdUnsure = answer.outcome == holdUnknown }()
	following := cutEnd(run.mask(waitingFor(landingsOf(run.Board, run.DutyID, rec))), 490)
	// Sent under the run's fence: whatever becomes of it, nothing lands until the fence is past it.
	run.fenceDue = true
	_, err := d.api.HoldForDeploy(ctx, run.Board, run.DutyID, agent, rec.ID, run.holdSummary, following, run.completeFence(), run.holdReport)
	var refused *board.Error
	switch {
	case err == nil:
		return holdAnswer{outcome: holdTaken}
	case unknown(err) || !errors.As(err, &refused):
		return holdAnswer{outcome: holdUnknown, why: "asking the board", err: err}
	case refused.Status == http.StatusConflict && board.RefusalOf(err).Reason == "wait_ended":
		// This landing's wait was held, and has ended: it is not waited for twice.
		d.confirm(run, rec)
		if _, err := state.EndRunDeploy(run.DutyID, rec.ID); err != nil {
			d.log.Printf("clearing the deploy %s waited for: %v", run.DutyID, err)
		}
		said := board.RefusalOf(err)
		return holdAnswer{outcome: holdEnded, words: refused.Message, ours: said.Status == "active" && said.AgentID == agent}
	case refused.Status == http.StatusNotFound:
		// No such route on an older board, or no such duty: a read says which, and whether an
		// earlier try was taken before the board lost the route.
		duty, readErr := d.api.Get(ctx, run.Board, run.DutyID)
		switch {
		case board.IsStatus(readErr, http.StatusNotFound):
			return holdAnswer{outcome: holdRefused, words: refused.Message}
		case readErr != nil:
			return holdAnswer{outcome: holdUnknown, why: "reading the duty", err: readErr}
		case d.waitsHere(duty) == rec.ID:
			return holdAnswer{outcome: holdTaken}
		case duty.Status == "active" && duty.AssignedAgentID == agent:
			if _, err := state.ForgetRunDeploy(run.DutyID, rec.ID); err != nil {
				return holdAnswer{outcome: holdUnknown, why: "forgetting the hold", err: err}
			}
			d.sayChanged("deploy-checks:"+run.Board, fmt.Sprintf("%s checks each deploy before a duty is done, but its DutyBoard is too old to hold one: duties complete on landing until it is upgraded", run.Board))
			return holdAnswer{outcome: holdNoRoute}
		}
		return holdAnswer{outcome: holdRefused, words: "the board has no way to hold this duty, and the duty is " + duty.Status}
	case refused.Status == http.StatusConflict && board.RefusalOf(err).Reason == "fenced":
		// This run's fence is behind the duty's (raised by an earlier run): the next try carries it.
		run.fence = max(run.fence, board.RefusalOf(err).Fence)
	}
	return holdAnswer{outcome: holdRefused, words: refused.Message}
}

// adopt confirms that the board holds the run's duty in the asked wait rec, made to name everything
// the run has landed (widened), and answers the wait as confirmed. The caller holds holdMu, so
// nothing lands meanwhile.
func (d *Daemon) adopt(ctx context.Context, run *Run, rec *state.DeployWait) (*state.DeployWait, error) {
	if wider, widened := d.widened(ctx, run, rec); widened {
		ok, err := state.WidenRunDeploy(run.DutyID, rec.ID, wider.Landings, wider.Seen)
		if err != nil {
			return nil, err
		}
		if ok {
			d.log.Printf("%s: the board holds %s for an earlier hold; it follows what landed since too", run.Board, run.DutyID)
		}
		rec = wider
	}
	d.confirm(run, rec)
	return rec, nil
}

// widened is the asked wait rec made to follow every landing of the run it does not follow yet: the
// board took a hold whose request was sent before more landed — its answer was lost, or a refusal
// was answered to a later try — and once it holds the duty, the duty is finished or woken by this
// wait's report alone. A wait that names less than what landed could finish the duty with a landing
// unchecked. The name stays: it is the board's. A repository that landed again is followed at its
// latest commit, which is what its deploy now is. It answers false when nothing landed since rec was
// asked, or nothing of it is followable.
func (d *Daemon) widened(ctx context.Context, run *Run, rec *state.DeployWait) (*state.DeployWait, bool) {
	landed, unfollowed := run.commits()
	if maps.Equal(rec.Seen, landed) {
		return rec, false
	}
	wider := *rec
	wider.Seen = landed
	wider.Landings = slices.Clone(rec.Landings)
	for _, l := range recordLandings(d.followable(ctx, d.landings(ctx, run, d.view(run.Board), unfollowed))) {
		i := slices.IndexFunc(wider.Landings, func(x state.DeployLanding) bool { return x.Repo == l.Repo })
		switch {
		case i < 0:
			wider.Landings = append(wider.Landings, l)
		case wider.Landings[i].Commit != l.Commit:
			wider.Landings[i] = l
		}
	}
	return &wider, true
}

// finishState is what became of the last complete a session passed on to the board.
type finishState int

const (
	finishNone    finishState = iota // none was passed on, or the board refused the last one
	finishUnknown                    // its answer was lost: it may still finish the duty
	finishDone                       // the board finished the duty
)

// passedOn takes the board's answer to a complete the session passed on (reply, or err when none
// arrived), with the run's holdMu still held: an integration waiting for it then sees what it did.
// Once the board has finished the duty nothing of it lands again, and while that is not known — the
// request may still arrive and finish it — nothing lands until a later complete is answered.
func (d *Daemon) passedOn(ctx context.Context, run *Run, reply json.RawMessage, err error) {
	var answer struct {
		Result *struct {
			IsError bool `json:"isError"`
			Content []struct {
				Text string `json:"text"`
			} `json:"content"`
			Structured struct {
				Error struct {
					Details board.WaitRefusal `json:"details"`
				} `json:"error"`
			} `json:"structuredContent"`
		} `json:"result"`
	}
	defer func() {
		// Refused for a fence behind the duty's, raised by an earlier run: the next complete carries it.
		if answer.Result != nil && answer.Result.Structured.Error.Details.Reason == "fenced" {
			run.fence = max(run.fence, answer.Result.Structured.Error.Details.Fence)
		}
	}()
	switch {
	case err != nil || len(reply) == 0 || json.Unmarshal(reply, &answer) != nil || answer.Result == nil:
		// No answer, or not the tool's: whether the board took it is not known.
		if run.finish != finishDone {
			run.finish = finishUnknown
		}
	case !answer.Result.IsError:
		run.finish = finishDone
	case len(answer.Result.Content) > 0 && strings.HasPrefix(answer.Result.Content[0].Text, "internal error"):
		// The board failed while it was at it: whether it wrote is not known.
		if run.finish != finishDone {
			run.finish = finishUnknown
		}
	case run.finish == finishUnknown:
		// Refused now; an earlier complete whose answer was lost may have finished the duty since.
		duty, readErr := d.api.Get(ctx, run.Board, run.DutyID)
		switch {
		case readErr != nil:
			d.log.Printf("reading %s after its complete was refused: %v", run.DutyID, readErr)
		case duty.Status == "done" || duty.Status == "failed":
			run.finish = finishDone
		default:
			run.finish = finishNone
		}
	case run.finish != finishDone:
		run.finish = finishNone
	}
}

// landsNoMore is what a session is told when it integrates and nothing may land, and true; false when
// integrating goes ahead. The caller holds the run's holdMu, as a duty_complete does from deciding
// to its answer: so every landing is either in what a hold asked for, or lands after the board has
// answered — never beside a complete the board may still take. Nothing lands:
//
//   - once a complete passed on has finished the duty;
//   - while the duty waits for its deploy: it would be in no wait, and the duty done unchecked;
//   - after any complete — passed on, or asked as a hold — until the duty's landing fence has been
//     raised past it (raiseFence): a complete sent before, however late it arrives, is then refused.
//
// On a board too old to have fences (fallback), nothing lands while a complete's answer is not known,
// and a hold whose answer was lost is asked again under its name until an answer says what the board
// did. A read is not enough: it can come before the lost request arrives.
func (d *Daemon) landsNoMore(ctx context.Context, run *Run, agent string) (string, bool) {
	if run.finish == finishDone {
		return finishedWords, true
	}
	rec := deployRecord(run.DutyID)
	waits := func(rec *state.DeployWait) (string, bool) {
		return "nothing was landed: this duty waits for its deploy, and nothing more of it lands until then. The runner is following " +
			cutEnd(run.mask(waitingFor(landingsOf(run.Board, run.DutyID, rec))), 490) + " and will wake this conversation with its outcome. Stop now.", true
	}
	unsure := func(err error) (string, bool) {
		return "nothing was landed: this board checks each deploy before a duty is done, and the runner could not learn whether the board holds this duty for its deploy (" + run.mask(err.Error()) + ") — call duty_integrate again", true
	}
	if rec != nil && rec.Held {
		return waits(rec)
	}
	if run.fenceDue && !run.fenceless {
		// A complete was sent since the fence was last raised: it is raised past it first. Raised, the
		// board refuses that complete should it still arrive, and nothing it decided can finish or hold
		// the duty without what lands now.
		switch words, raised := d.raiseFence(ctx, run, agent, rec, waits); raised {
		case fenceRaised:
			return "", false
		case fenceRefused:
			return words, true
		}
	}
	return d.fallback(ctx, run, agent, rec, waits, unsure)
}

// fallback is how landsNoMore decides with no fence to raise: on a board too old to have one, or with
// nothing sent since the fence was last raised. rec is the asked wait on record, or nil.
func (d *Daemon) fallback(ctx context.Context, run *Run, agent string, rec *state.DeployWait,
	waits func(*state.DeployWait) (string, bool), unsure func(error) (string, bool)) (string, bool) {
	if run.finish == finishUnknown {
		return "nothing was landed: the runner could not learn whether the board took this duty's duty_complete, which may still finish it — call duty_complete again; nothing more lands until the board has answered it", true
	}
	if rec == nil {
		return "", false
	}
	if run.holdUnsure {
		// The hold's answer was lost: it is asked again, and its answer decides.
		answer := d.askHold(ctx, run, agent, rec)
		switch answer.outcome {
		case holdTaken:
			rec, err := d.adopt(ctx, run, rec)
			if err != nil {
				return unsure(err)
			}
			return waits(rec)
		case holdUnknown:
			return unsure(answer.err)
		case holdEnded:
			if !answer.ours {
				return "nothing was landed: " + run.mask(answer.words), true
			}
		}
		// Ended with the duty this session's, refused, or no such route: the board holds nothing.
		return "", false
	}
	// Asked, and answered: a read says whether the board holds the duty after all.
	duty, err := d.api.Get(ctx, run.Board, run.DutyID)
	if err != nil {
		return unsure(err)
	}
	if d.waitsHere(duty) != rec.ID {
		return "", false
	}
	rec, err = d.adopt(ctx, run, rec)
	if err != nil {
		return unsure(err)
	}
	return waits(rec)
}

const finishedWords = "nothing was landed: this duty is complete on the board, and nothing more of it lands. Stop now."

// What became of raising a run's landing fence (raiseFence).
type fenceOutcome int

const (
	fenceRaised  fenceOutcome = iota // the board's fence is past every complete sent: landing goes ahead
	fenceRefused                     // nothing lands: the words say why
	fenceOld                         // a board with no fences: decide as before them
)

// raiseFence raises the duty's landing fence past every complete the run has sent, before anything
// more lands. The fence and a complete are each one guarded write of the duty's row, so the board
// takes one before the other: raised first, the complete is refused whenever it arrives; the complete
// first, the fence is refused — the duty finished (nothing lands again) or waits for its deploy (the
// hold is confirmed, with what landed since). An answer that is not known lands nothing: it is asked
// again, one higher, at the next duty_integrate. The caller holds holdMu. rec is the asked wait on
// record, or nil.
func (d *Daemon) raiseFence(ctx context.Context, run *Run, agent string, rec *state.DeployWait,
	waits func(*state.DeployWait) (string, bool)) (string, fenceOutcome) {
	n := run.completeFence() + 1
	run.fenceAsked = n
	got, err := d.api.Fence(ctx, run.Board, run.DutyID, agent, n)
	var refused *board.Error
	switch {
	case err == nil && got < n:
		// The board keeps the higher of what it had and what was asked, so this cannot be its answer to
		// this fence: what it holds is not known, and nothing lands on it.
		d.log.Printf("fencing %s before it lands more: asked %d, answered %d", run.DutyID, n, got)
		return "nothing was landed: the board answered a fence below the one asked for (" + strconv.FormatInt(got, 10) + " < " + strconv.FormatInt(n, 10) + ") — call duty_integrate again", fenceRefused
	case err == nil:
		// Raised to n, or already at or past it (raised: false): either way the board's fence is above
		// every fence a complete of this run was sent under (each carries at most n-1), so all of them
		// are refused should they still arrive.
		run.fence, run.fenceAsked, run.fenceDue = got, 0, false
		// What was sent before can no longer take effect: neither a complete nor a hold whose answer was lost.
		run.holdUnsure = false
		if run.finish == finishUnknown {
			run.finish = finishNone
		}
		return "", fenceRaised
	case unknown(err) || !errors.As(err, &refused):
		d.log.Printf("fencing %s before it lands more: %v", run.DutyID, err)
		return "nothing was landed: the runner could not learn whether the board took its fence against an earlier duty_complete (" + run.mask(err.Error()) + ") — call duty_integrate again", fenceRefused
	case refused.Status == http.StatusNotFound:
		// No such route on an older board, or no such duty: a read says which.
		_, readErr := d.api.Get(ctx, run.Board, run.DutyID)
		switch {
		case board.IsStatus(readErr, http.StatusNotFound):
			return "nothing was landed: " + run.mask(refused.Message), fenceRefused
		case readErr != nil:
			return "nothing was landed: the runner could not read this duty (" + run.mask(readErr.Error()) + ") — call duty_integrate again", fenceRefused
		}
		run.fenceless = true
		d.sayChanged("landing-fence:"+run.Board, fmt.Sprintf("%s has no landing fence: its DutyBoard is too old, so a complete whose answer was lost is resolved by completing again before more lands, until it is upgraded", run.Board))
		return "", fenceOld
	}
	said := board.RefusalOf(err)
	switch said.Reason {
	case "finished":
		run.finish = finishDone
		return finishedWords, fenceRefused
	case "waiting_for_deploy":
		// A hold sent before took effect first. When it is the one on record, it is this run's to confirm.
		if rec != nil && d.waitsHere(&board.Duty{DeployWait: said.Wait}) == rec.ID {
			run.holdUnsure = false
			rec, err := d.adopt(ctx, run, rec)
			if err != nil {
				return "nothing was landed: the runner could not record the board's hold of this duty (" + run.mask(err.Error()) + ") — call duty_integrate again", fenceRefused
			}
			words, _ := waits(rec)
			return words, fenceRefused
		}
	}
	return "nothing was landed: " + run.mask(refused.Message), fenceRefused
}

// waitWorker is the one worker driving a duty's wait.
type waitWorker struct {
	cancel context.CancelFunc
	wait   *deployWait // what it follows, once it does; guarded by Daemon.mu
	// displaced is a session having taken the duty from it (endWait); guarded by Daemon.mu. A worker
	// that ended by itself is not displaced: what its watches still learn of its wait is theirs to end.
	displaced bool
}

// startWait starts the worker for a duty's wait, from its record. It does nothing when the duty has
// a worker already, or a session of it is running: that session's end starts one.
func (d *Daemon) startWait(ctx context.Context, duty string) {
	if ctx.Err() != nil || deployRecord(duty) == nil {
		return
	}
	d.mu.Lock()
	if d.waits == nil {
		d.waits = map[string]*waitWorker{}
	}
	if d.waits[duty] != nil || d.runs[duty] != nil {
		d.mu.Unlock()
		return
	}
	wctx, cancel := context.WithCancel(ctx)
	w := &waitWorker{cancel: cancel}
	d.waits[duty] = w
	d.wg.Add(1)
	d.mu.Unlock()
	go func() {
		defer d.wg.Done()
		defer cancel()
		d.driveWait(ctx, wctx, duty, w)
		d.mu.Lock()
		if d.waits[duty] == w {
			delete(d.waits, duty)
		}
		d.mu.Unlock()
	}()
}

// startWaits starts, when the daemon starts, a worker for every wait on record: asked for or held
// when it stopped.
func (d *Daemon) startWaits(ctx context.Context) {
	records, err := state.RunRecords()
	if err != nil {
		d.log.Printf("reading run records: %v", err)
		return
	}
	for duty, rec := range records {
		if rec.Deploy != nil {
			d.startWait(ctx, duty)
		}
	}
}

// pause waits before a question is asked again: longer each time, up to ten times retryDelay.
// It answers false when ctx ended first. A wait that changed meanwhile cuts it short.
func pause(ctx context.Context, attempt int, changed <-chan struct{}) bool {
	timer := time.NewTimer(max(10*time.Millisecond, time.Duration(min(attempt, 10))*retryDelay()))
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return false
	case <-timer.C:
	case <-changed:
	}
	return true
}

// readDuty reads a duty until the board answers. gone is the board saying there is no such duty;
// nil and false is ctx ending first.
func (d *Daemon) readDuty(ctx context.Context, boardID, duty string) (read *board.Duty, gone bool) {
	for attempt := 1; ; attempt++ {
		call, cancel := context.WithTimeout(ctx, 20*time.Second)
		read, err := d.api.Get(call, boardID, duty)
		cancel()
		switch {
		case err == nil:
			return read, false
		case board.IsStatus(err, http.StatusNotFound):
			return nil, true
		}
		if attempt == 1 || attempt%10 == 0 {
			d.log.Printf("reading %s, which waits for its deploy, try %d: %v", duty, attempt, err)
		}
		if !pause(ctx, attempt, nil) {
			return nil, false
		}
	}
}

// waitRun is a duty's run as its worker knows it: from the record and the board, with no session.
func (d *Daemon) waitRun(ctx context.Context, id string, rec state.RunRecord, duty *board.Duty) *Run {
	d.mu.Lock()
	v := d.views[rec.Board]
	secrets := d.secretValues[rec.Board]
	d.mu.Unlock()
	run := &Run{Board: rec.Board, DutyID: id, Agent: rec.Agent, Kind: duty.Kind, Title: duty.Title,
		Files: v.Folder(), Service: v.Service(), Spec: stacked(d.specFor(ctx, rec.Board, id, v), duty), opened: rec.Repos, stack: duty.Stack,
		landed: rec.Landed, followed: rec.Followed, Child: duty.IsDeliveryChild(), Parent: duty.DeliveryParentID}
	run.redactions.add(secrets...)
	// And what its sessions were given for the board's MCP servers, as a session's own run masks.
	servers, _ := d.boardMCPServers(v)
	for _, server := range servers {
		for name, value := range server.Secrets {
			run.redactions.add(secretValue{Label: server.Name + "/" + name, Value: value})
		}
	}
	return run
}

// owned makes change, a write to the duty's record, unless a session has displaced the worker w,
// and says whether it did. A session that takes the duty displaces its worker before it touches the
// record (endWait), and a later hold of the same landing has the same name: so what a displaced
// worker learned, from however old a read, is never written over what the session asked for since.
func (d *Daemon) owned(w *waitWorker, change func()) bool {
	d.mu.Lock()
	defer d.mu.Unlock()
	if w.displaced {
		return false
	}
	change()
	return true
}

// driveWait drives one duty's wait from its record: it learns where the board is, follows what was
// asked to be held, and reports until the board has said what became of the wait. ctx is the
// daemon's, which what it follows outlives the worker on; wctx ends when a session takes the duty.
func (d *Daemon) driveWait(ctx, wctx context.Context, id string, w *waitWorker) {
	records, err := state.RunRecords()
	rec := records[id]
	if err != nil || rec.Deploy == nil {
		return
	}
	held := *rec.Deploy
	if held.ID == "" {
		// A record from before waits had names: nothing can be asked about it. The board's clock
		// wakes its duty.
		_, _ = state.EndRunDeploy(id, "")
		return
	}
	d.mu.Lock()
	_, linked := d.views[rec.Board]
	d.mu.Unlock()
	if !linked {
		return
	}

	// 1. Where the board is.
	duty, gone := d.readDuty(wctx, rec.Board, id)
	if gone {
		d.owned(w, func() { _, _ = state.EndRunDeploy(id, held.ID) })
		return
	}
	if duty == nil {
		return
	}
	if duty.IsDeliveryChild() {
		// A recovered wait of a delivery child follows nothing and asks the board nothing: its work
		// was never deployed. Only its parent's landing is followed.
		d.log.Printf("%s is a delivery child: dropping the deploy wait on its record", id)
		d.owned(w, func() { _, _ = state.EndRunDeploy(id, held.ID) })
		return
	}
	run := d.waitRun(ctx, id, rec, duty)
	if here := d.waitsHere(duty); here != held.ID {
		// Asked for and never taken, or held and over: either way the record's wait has ended.
		d.closeWait(ctx, run, held.ID, w, nil, duty.DeployWait)
		if here != "" {
			// And the board has the duty waiting here in a wait nothing follows.
			d.wakeUnknown(wctx, run, here)
		}
		return
	}

	// 2. Follow what was asked — and, for a hold only asked, what landed after it was asked: the board
	// took the request late, and this wait's report is what finishes or wakes the duty (widened).
	widened := false
	if !held.Held {
		if wider, ok := d.widened(ctx, run, &held); ok {
			held, widened = *wider, true
		}
	}
	landings := landingsOf(rec.Board, id, &held)
	wait := newDeployWait(held.ID, time.UnixMilli(held.Since), landings, run.mask)
	wait.opts = d.followOptions()
	for attempt := 1; ; attempt++ {
		taken, err := d.takeUp(id, w, &held, wait, widened)
		if err == nil && !taken {
			return
		}
		if err == nil {
			break
		}
		// The board holds the duty and nothing follows it yet: the record is tried again, for as long
		// as the wait is this worker's.
		if attempt == 1 || attempt%10 == 0 {
			d.log.Printf("recording that the board holds %s for its deploy, try %d: %v", id, attempt, err)
		}
		if !pause(wctx, attempt, nil) {
			return
		}
	}
	// What this wait follows is followed: when the duty is finished, none of it is watched again.
	run.follows(&held)
	d.log.Printf("%s: following the deploy %q waits for (%s)", rec.Board, clip(run.mask(run.Title), 60), run.mask(waitingFor(landings)))
	opts := wait.opts
	opts.Since = wait.since
	for i, l := range landings {
		d.wg.Add(1)
		go func() {
			defer d.wg.Done()
			d.followDeploy(ctx, run, l, opts, &landingWatch{wait: wait, index: i, worker: w})
		}()
	}

	// 3. Report, until the board has said what became of the wait.
	refusedOnce := false
	for attempt := 1; ; attempt++ {
		snap, settled := wait.snapshot()
		if wait.closed() {
			return
		}
		if !settled {
			select {
			case <-wctx.Done():
				return
			case <-wait.changed:
			}
			attempt = 0
			continue
		}
		if refusedOnce {
			// The board would not take the report as it was written: it is told where to look.
			snap = waitSnapshot{report: cutEnd(run.mask(lookYourself(landings)), maxDeployReport)}
		}
		reportID := reportID(snap.report, snap.complete)
		// On record before it is sent: when the board says which report ended the wait, what that
		// report told is known.
		if _, err := state.AddRunReport(id, held.ID, state.DeployReport{ID: reportID, Failed: snap.failed}); err != nil {
			d.log.Printf("recording the report of %s: %v", id, err)
		}
		call, cancel := context.WithTimeout(wctx, 30*time.Second)
		answer, err := d.api.ReportDeploy(call, rec.Board, id, rec.Agent, held.ID, reportID, snap.report, snap.complete)
		cancel()
		var refused *board.Error
		switch {
		case err == nil:
			d.closeWait(ctx, run, held.ID, w, wait, answer.Wait)
			return
		case wctx.Err() != nil:
			return
		case unknown(err):
		case !errors.As(err, &refused):
		case refused.Status == http.StatusBadRequest || refused.Status == http.StatusRequestEntityTooLarge:
			if refusedOnce {
				d.log.Printf("the board refuses any report of %s's deploy (%v); its clock wakes the duty", id, err)
				d.closeWait(ctx, run, held.ID, w, wait, nil)
				return
			}
			refusedOnce = true
			continue
		case d.reportRefused(wctx, rec.Board, id, err):
			d.log.Printf("%s no longer waits for this deploy here (%v)", id, err)
			d.closeWait(ctx, run, held.ID, w, wait, nil)
			return
		}
		if attempt == 1 || attempt%10 == 0 {
			d.log.Printf("reporting the deploy of %s, try %d: %v", id, attempt, err)
		}
		if !pause(wctx, attempt, wait.changed) {
			return // a session has the duty, or the daemon stops: the record is the next start's
		}
	}
}

// reportRefused is whether the board's refusal of a report, err, is its last word on the wait the
// report named: another wait took its place (409 other_wait), it is not this machine's to report
// (401, 403), the report cannot be taken (400, 413), or the duty is gone. A 409 that does not name
// another wait is not the board's word on this one, and a 404 is a missing duty only when a read
// says so — a board that lost the route for now answers it too: both are asked again.
func (d *Daemon) reportRefused(ctx context.Context, boardID, duty string, err error) bool {
	var refused *board.Error
	switch {
	case unknown(err) || !errors.As(err, &refused):
		return false
	case refused.Status == http.StatusNotFound:
		call, cancel := context.WithTimeout(ctx, 20*time.Second)
		defer cancel()
		_, readErr := d.api.Get(call, boardID, duty)
		return board.IsStatus(readErr, http.StatusNotFound)
	case refused.Status == http.StatusConflict:
		return board.RefusalOf(err).Reason == "other_wait"
	}
	return true
}

// takeUp makes a worker's wait the duty's, once the board has said it holds the duty in it: the
// record is confirmed and the wait registered in one step with the worker still being the duty's.
// A worker a session displaced meanwhile — the session ended its wait and forgot what was asked —
// confirms nothing, restores nothing and follows nothing. A record confirmed already is not written
// again: a wait that is followed does not depend on the state file taking a write that changes
// nothing. An error is the record not taking the write, and the wait still the worker's to take up.
// widened is held made to name what landed after it was asked, written with the confirmation.
func (d *Daemon) takeUp(duty string, w *waitWorker, held *state.DeployWait, wait *deployWait, widened bool) (bool, error) {
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.waits[duty] != w {
		return false, nil
	}
	if !held.Held {
		if widened {
			ok, err := state.WidenRunDeploy(duty, held.ID, held.Landings, held.Seen)
			if err != nil {
				return false, err
			}
			if !ok {
				d.log.Printf("the deploy wait of %s is no longer on record as asked: not followed", duty)
				return false, nil
			}
			d.log.Printf("the board holds %s for an earlier hold; it follows what landed since too", duty)
		}
		confirmed, err := state.ConfirmAskedRunDeploy(duty, held.ID)
		if err != nil {
			return false, err
		}
		if !confirmed {
			d.log.Printf("the deploy wait of %s is no longer on record: not followed", duty)
			return false, nil
		}
	}
	w.wait = wait
	return true, nil
}

// lookYourself is the report for a deploy this machine cannot say more about.
func lookYourself(landings []landing) string {
	lines := make([]string, len(landings))
	for i, l := range landings {
		lines[i] = "The runner followed the deploy of " + l.label() + " and could not report how it went. Look at it yourself: `gh run list --commit " + l.commit + "`."
	}
	return strings.Join(lines, "\n")
}

// wakeUnknown wakes a duty the board has waiting on this machine in a wait this machine has no
// record of: its record was lost, or was forgotten before a late request of its own arrived. Nothing
// follows such a wait, so the duty is told to look for itself rather than left for the board's clock.
// The board is told until it answers: the same report each time, so the same report id. It stops
// when ctx ends, which a session taking the duty makes it do.
func (d *Daemon) wakeUnknown(ctx context.Context, run *Run, wait string) {
	landed, _ := run.commits()
	repos := slices.Sorted(maps.Keys(landed))
	lines := make([]string, 0, len(repos)+1)
	lines = append(lines, "The runner on this machine does not know which workflows this duty's deploy wait was following, so it did not follow them.")
	for _, repo := range repos {
		l := landing{spec: worktree.Spec{Name: repo}, commit: landed[repo]}
		lines = append(lines, "Look at the deploy of "+l.label()+" yourself: `gh run list --commit "+l.commit+"`.")
	}
	report := cutEnd(run.mask(strings.Join(lines, "\n")), maxDeployReport)
	for attempt := 1; ; attempt++ {
		call, cancel := context.WithTimeout(ctx, 30*time.Second)
		_, err := d.api.ReportDeploy(call, run.Board, run.DutyID, run.Agent, wait, reportID(report, false), report, false)
		cancel()
		switch {
		case err == nil:
			d.log.Printf("%s waited for a deploy nothing here followed; woken to look for itself", run.DutyID)
			d.wake()
			return
		case d.reportRefused(ctx, run.Board, run.DutyID, err):
			// It is another wait by now, or not this machine's. Whoever has it sees to it.
			d.log.Printf("waking %s, which waited for a deploy nothing here follows: %v", run.DutyID, err)
			return
		}
		if attempt == 1 || attempt%10 == 0 {
			d.log.Printf("waking %s, which waits for a deploy nothing here follows, try %d: %v", run.DutyID, attempt, err)
		}
		if !pause(ctx, attempt, nil) {
			return
		}
	}
}

// wakeIfUnknown wakes the run's duty when the board has it waiting here and this machine has no
// wait on record for it at all. With one on record the duty's worker starts, and sees to it. The
// waking is the duty's worker until the board has answered: a session taking the duty ends it.
func (d *Daemon) wakeIfUnknown(ctx context.Context, run *Run, duty *board.Duty) {
	here := d.waitsHere(duty)
	if here == "" || deployRecord(run.DutyID) != nil {
		return
	}
	d.mu.Lock()
	if d.waits == nil {
		d.waits = map[string]*waitWorker{}
	}
	if d.waits[run.DutyID] != nil {
		d.mu.Unlock()
		return
	}
	wctx, cancel := context.WithCancel(ctx)
	w := &waitWorker{cancel: cancel}
	d.waits[run.DutyID] = w
	d.wg.Add(1)
	d.mu.Unlock()
	go func() {
		defer d.wg.Done()
		defer cancel()
		d.wakeUnknown(wctx, run, here)
		d.mu.Lock()
		if d.waits[run.DutyID] == w {
			delete(d.waits, run.DutyID)
		}
		d.mu.Unlock()
	}()
}

// endWait ends whatever wait this machine has for a duty a session is about to work, or works
// still: the duty is not waiting, so the board's word on its latest wait (how) says how it ended. A
// wait that was only asked for is forgotten: the session asks again, under the same name, and the
// board's answer says what became of the earlier try. It answers whether it closed a held wait, which
// may have filed what that wait gathered (closeWait).
func (d *Daemon) endWait(ctx context.Context, run *Run, how *board.DeployWait) (closed bool) {
	d.mu.Lock()
	w := d.waits[run.DutyID]
	delete(d.waits, run.DutyID)
	var wait *deployWait
	if w != nil {
		wait, w.displaced = w.wait, true
	}
	d.mu.Unlock()
	if w != nil {
		// It reads and reports no more. What it may still be doing changes nothing: its writes name
		// its wait, and closing a wait is one at a time.
		w.cancel()
	}
	rec := deployRecord(run.DutyID)
	switch {
	case rec == nil:
		wait.close()
	case !rec.Held:
		wait.close()
		_, _ = state.ForgetRunDeploy(run.DutyID, rec.ID)
	default:
		d.closeWait(ctx, run, rec.ID, nil, wait, how)
		return true
	}
	return false
}

// closeWait is the only code that closes a held wait: it ends this machine's answering for the
// duty's deploy, files what the wait had put off and nobody was told of, and clears the record. how
// is the board's word on the wait, or nil when that is not known. It runs once per wait: a second
// call finds the record cleared.
//
// A failed run the wait gathered is filed as any failed deploy is — unless the report that ended
// the wait told the duty of it, or how the wait ended is not known: then a later wait, or a person,
// has the duty, and filing beside them would only be noise.
//
// owner is the worker closing it, or nil for the session that has the duty. A worker a session has
// displaced closes nothing: the wait, and whatever is on record under its name by now, are the
// session's (see owned).
func (d *Daemon) closeWait(ctx context.Context, run *Run, id string, owner *waitWorker, wait *deployWait, how *board.DeployWait) {
	d.endMu.Lock()
	defer d.endMu.Unlock()
	if owner != nil && !d.owned(owner, func() {}) {
		return
	}
	failed, _ := wait.close()
	rec := deployRecord(run.DutyID)
	if rec == nil || rec.ID != id {
		return
	}
	if how != nil && (how.ID != id || how.Waiting) {
		how = nil
	}
	switch {
	case how == nil:
		d.log.Printf("%s left its deploy wait, and the board did not say how; %d failed run(s) are not filed apart", run.DutyID, len(failed))
		failed = nil
	case how.By == "report":
		sent := slices.IndexFunc(rec.Sent, func(r state.DeployReport) bool { return r.ID == how.ReportID })
		if sent < 0 {
			d.log.Printf("%s was woken by a report this machine has no record of; %d failed run(s) are not filed apart", run.DutyID, len(failed))
			failed = nil
			break
		}
		failed = slices.DeleteFunc(failed, func(line waitLine) bool { return slices.Contains(rec.Sent[sent].Failed, line.failed) })
	}
	for _, line := range failed {
		line.file()
	}
	clear := func() {
		if _, err := state.EndRunDeploy(run.DutyID, id); err != nil {
			d.log.Printf("clearing the deploy %s waited for: %v", run.DutyID, err)
		}
	}
	if owner == nil {
		clear()
	} else if !d.owned(owner, clear) {
		return
	}
	if how != nil && how.By == "report" && how.Status == "done" {
		d.log.Printf("%s: done %q; nothing deployed", run.Board, clip(run.mask(run.Title), 60))
		// What it landed that no wait could follow is said as for any finished duty. Its worktree and
		// record go the way every finished duty's do when no session is left to remove them: the
		// sweep, which the loop that starts sessions runs, so it never removes one in use.
		d.watchDeploy(ctx, run, d.view(run.Board), d.followOptions())
		d.mu.Lock()
		d.sweepDue = true
		d.mu.Unlock()
	}
	d.wake() // a woken duty is this machine's to claim
}

// dispatchHeld starts the dispatched workflows of a held duty's landing that were not started
// before, one at a time. A dispatch cannot be taken back, so before each the board is asked whether
// the duty still waits here in this wait, and the dispatch is put on record before it is sent: none
// is sent twice, and none for a wait that has moved. It answers the workflows to follow, and false
// when the wait turned out to be over.
func (d *Daemon) dispatchHeld(ctx context.Context, run *Run, l landing, watch *landingWatch, unseen func(string)) ([]string, bool) {
	if run.Child {
		return nil, false // a delivery child starts no workflow
	}
	wait := watch.wait
	var follow []string
	// Everything here is done in what is left of the wait's time: asking the board, finding the
	// branch to start it on, pausing, and the start itself. A workflow not started by then is never
	// started.
	deadline := wait.since.Add(orDuration(wait.opts.Within, 60*time.Minute))
	timed, cancel := context.WithDeadline(ctx, deadline)
	defer cancel()
	workflows := l.settings.Watched()
	late := func(from int) ([]string, bool) {
		if ctx.Err() == nil {
			unseen(fmt.Sprintf("Did not start %s for %s: the time this deploy is waited for ran out before the runner could.", strings.Join(workflows[from:], ", "), l.label()))
		}
		return follow, ctx.Err() == nil && len(follow) > 0
	}
	base := ""
	for i, workflow := range workflows {
		rec := deployRecord(run.DutyID)
		if rec == nil || rec.ID != wait.id || wait.closed() {
			return nil, false
		}
		if rec.RunDispatched(l.spec.Name, workflow) {
			follow = append(follow, workflow)
			continue
		}
		var duty *board.Duty
		for attempt := 1; duty == nil; attempt++ {
			call, cancel := context.WithTimeout(timed, 20*time.Second)
			read, err := d.api.Get(call, run.Board, run.DutyID)
			cancel()
			switch {
			case err == nil:
				duty = read
			case board.IsStatus(err, http.StatusNotFound):
				d.closeWait(ctx, run, wait.id, watch.worker, wait, nil)
				return nil, false
			case !pause(timed, attempt, nil):
				return late(i)
			}
		}
		if d.waitsHere(duty) != wait.id {
			d.closeWait(ctx, run, wait.id, watch.worker, wait, duty.DeployWait)
			return nil, false
		}
		if base == "" {
			base = deployBase(timed, l.spec)
		}
		// Asked last, with nothing but the record's write before the start: a lookup the time ran
		// out on answers a branch all the same, and it is not started on that.
		if timed.Err() != nil {
			return late(i)
		}
		begun, err := state.MarkRunDispatched(run.DutyID, wait.id, l.spec.Name, workflow)
		if err != nil || !begun {
			// Not on record, not sent: the wait is no longer this record's, or cannot be written.
			d.log.Printf("recording the dispatch of %s for %s: begun %t, %v", workflow, run.DutyID, begun, err)
			return nil, false
		}
		call, cancel := context.WithTimeout(timed, 20*time.Second)
		err = deploy.Dispatch(call, l.spec.Repo, workflow, base, run.masker)
		cancel()
		switch {
		case err == nil:
			follow = append(follow, workflow)
		case timed.Err() != nil && ctx.Err() == nil:
			// Cut off while it was being started: whether GitHub took it is not known.
			unseen(fmt.Sprintf("Starting %s for %s was cut off when the time this deploy is waited for ran out: it may or may not have started.", workflow, l.label()))
		default:
			unseen(fmt.Sprintf("Could not start %s for %s: %v", workflow, l.label(), err))
		}
	}
	return follow, true
}

func orDuration(d, fallback time.Duration) time.Duration {
	if d <= 0 {
		return fallback
	}
	return d
}
