package state

import (
	"errors"
	"fmt"
	"maps"
	"os"
	"slices"
	"sync"
	"time"
)

var wsMu sync.Mutex

// Workspace is a linked folder: the board it works, and where its repository is on this machine.
type Workspace struct {
	Board    string `json:"board"`
	Path     string `json:"path"`
	LinkedAt int64  `json:"linked_at"`
}

// Workspaces reads workspaces.json.
func Workspaces() ([]Workspace, error) {
	wsMu.Lock()
	defer wsMu.Unlock()
	return readWorkspaces()
}

func readWorkspaces() ([]Workspace, error) {
	var out []Workspace
	err := readJSON(Path("workspaces.json"), &out)
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	return out, err
}

// SetWorkspace records that board is worked from path, replacing any folder it had before.
func SetWorkspace(board, path string) error {
	wsMu.Lock()
	defer wsMu.Unlock()
	list, err := readWorkspaces()
	if err != nil {
		return err
	}
	kept := list[:0]
	for _, w := range list {
		if w.Board != board {
			kept = append(kept, w)
		}
	}
	kept = append(kept, Workspace{Board: board, Path: path, LinkedAt: time.Now().Unix()})
	return WriteJSON(Path("workspaces.json"), kept, 0o600)
}

// RemoveWorkspace forgets a board's folder.
func RemoveWorkspace(board string) error {
	wsMu.Lock()
	defer wsMu.Unlock()
	list, err := readWorkspaces()
	if err != nil {
		return err
	}
	kept := list[:0]
	for _, w := range list {
		if w.Board != board {
			kept = append(kept, w)
		}
	}
	return WriteJSON(Path("workspaces.json"), kept, 0o600)
}

// RunRecord is what the daemon remembers about a duty it has worked, across restarts: which agent
// holds it, which conversation to resume, and how often a session has stopped without finishing.
type RunRecord struct {
	ExecutionAgent  string `json:"execution_agent,omitempty"`
	ExecutionModel  string `json:"execution_model,omitempty"`
	ExecutionEffort string `json:"execution_effort,omitempty"`
	Board           string `json:"board"`
	Agent           string `json:"agent"`
	Session         string `json:"session"`
	// Worktree is the folder the duty's sessions ran in. A conversation is kept with its folder, and
	// the paths in it lead there: one from a folder the worktree has moved from is not continued.
	// Empty in a record an older dutyboard wrote.
	Worktree string `json:"worktree,omitempty"`
	Attempts int    `json:"attempts"`
	// Repos are the board's other repositories the duty has opened a worktree of.
	Repos []string `json:"repos,omitempty"`
	// Landed maps each repository name (empty for main) to the last commit pushed for the duty.
	Landed map[string]string `json:"landed,omitempty"`
	// Deploy is the deploy the duty waits for, or was asked to be held for, on a board that checks
	// each deploy before a duty is done; nil when there is none. Followed maps each repository name
	// to the last commit a wait the board held followed, so a landing is waited for once. Only the
	// functions below change either (AskRunDeploy and the rest).
	Deploy   *DeployWait       `json:"deploy,omitempty"`
	Followed map[string]string `json:"followed,omitempty"`
	// Check is what the schedule's check said when it woke an agent for the duty.
	Check string `json:"check,omitempty"`
	// Role is the role on the board's team the last session worked the duty as. A different role
	// starts a conversation of its own, in the same worktree.
	Role string `json:"role,omitempty"`
	// Sessions are the conversations of the roles that worked the duty before the current one, by
	// role. A role the duty comes back to — a builder whose work was sent back — picks its own up
	// again, rather than reading its own work as a stranger would.
	Sessions map[string]RoleSession `json:"sessions,omitempty"`
	// Delivery is a delivery parent's publication of its sealed combined work, kept until the board
	// records its result: a retry, a lost reply and a restart publish each repository once.
	Delivery *DeliveryPublication `json:"delivery,omitempty"`
}

// DeliveryPublication is a delivery parent's publication of one seal. Intents is the exact commit
// about to be pushed for each repository, written before the push; Outcomes is how each repository
// was delivered once it settled. Only the functions below change it (ChangeRunDelivery).
//
// Spent is a seal never to be asked for again under its ID: an unseal of it was sent, whose answer may
// have been lost, or the board refused it or did not hold it when it was to be published.
type DeliveryPublication struct {
	Seal       string                     `json:"seal"`
	Generation int64                      `json:"generation"`
	Intents    map[string]string          `json:"intents,omitempty"`
	Outcomes   map[string]DeliveryOutcome `json:"outcomes,omitempty"`
	Spent      bool                       `json:"spent,omitempty"`
}

// Pushes are the commits this publication pushed or was about to push, by repository: what a later
// seal of the same duty carries forward, so a commit it pushed is never taken for no change.
func (p *DeliveryPublication) Pushes() map[string]string {
	if p == nil {
		return nil
	}
	out := map[string]string{}
	for k, c := range p.Intents {
		out[k] = c
	}
	for k, o := range p.Outcomes {
		if o.Mode == "push" || o.Mode == "squash" {
			out[k] = o.Head
		}
	}
	if len(out) == 0 {
		return nil
	}
	return out
}

// DeliveryOutcome is how one sealed repository was delivered: push, squash, pr, branch or no_changes.
type DeliveryOutcome struct {
	Head   string `json:"head"`
	Mode   string `json:"mode"`
	Number int    `json:"number,omitempty"`
}

// Published is a repository whose publication began or finished: unsealing would hide it.
func (p *DeliveryPublication) Published() bool {
	if p == nil {
		return false
	}
	for _, o := range p.Outcomes {
		if o.Mode != "no_changes" {
			return true
		}
	}
	return len(p.Intents) > 0
}

// ChangeRunDelivery changes a duty's delivery publication in place, without overwriting the session's
// record. change gets nil when there is none, and its answer replaces it.
func ChangeRunDelivery(duty string, change func(*DeliveryPublication) *DeliveryPublication) error {
	return changeRun(duty, func(rec *RunRecord) {
		var current *DeliveryPublication
		if rec.Delivery != nil {
			c := *rec.Delivery
			c.Intents, c.Outcomes = maps.Clone(c.Intents), maps.Clone(c.Outcomes)
			current = &c
		}
		rec.Delivery = change(current)
	})
}

// DeployWait is a duty this machine asked the board to hold before it is done, while the deploy of
// what it landed is followed. It is written before the board is asked, and every change to it names
// its ID: one duty can wait more than once, and what ends one wait must not touch the next.
type DeployWait struct {
	// ID is the wait's name, which this machine chose from what landed and the board keeps.
	ID string `json:"id"`
	// Since is when the hold was first asked for, in Unix milliseconds: the deploy's deadlines count
	// from here.
	Since int64 `json:"since"`
	// Held is set once the board has said it holds the duty in this wait. Until then the record is
	// only what was asked.
	Held bool `json:"held,omitempty"`
	// Landings are what is followed, as it was when the hold was first asked for: a retry, the end
	// of the session and a restart all follow these, whatever the board's profile says by then.
	Landings []DeployLanding `json:"landings"`
	// Seen is everything the duty had landed when the hold was first asked for, by repository: a
	// landing since then means what was asked no longer covers what landed.
	Seen map[string]string `json:"seen,omitempty"`
	// Dispatched are the workflows a dispatch was begun for ("repository NUL workflow"), written
	// before each is sent: none is ever dispatched twice.
	Dispatched []string `json:"dispatched,omitempty"`
	// Sent are the distinct reports sent to the board, so that when the board says which one ended
	// the wait, what that report told is known.
	Sent []DeployReport `json:"sent,omitempty"`
}

// DeployReport is one report of a wait: its id, and the failed runs it told of.
type DeployReport struct {
	ID     string  `json:"id"`
	Failed []int64 `json:"failed,omitempty"`
}

// DeployLanding is one repository's landed commit and how its deploy is followed.
type DeployLanding struct {
	Repo      string   `json:"repo"`  // the repository's name on the board; empty for the main one
	Clone     string   `json:"clone"` // its clone on this machine
	Base      string   `json:"base,omitempty"`
	Commit    string   `json:"commit"`
	Method    string   `json:"method"` // "ci" or "ci-dispatch"
	Workflows []string `json:"workflows"`
}

// RoleSession is one role's conversation on a duty, and what it was held with.
type RoleSession struct {
	Session string `json:"session"`
	Agent   string `json:"agent,omitempty"`
	Model   string `json:"model,omitempty"`
	Effort  string `json:"effort,omitempty"`
}

var runsMu sync.Mutex

// RunRecords reads state.json.
func RunRecords() (map[string]RunRecord, error) {
	runsMu.Lock()
	defer runsMu.Unlock()
	return readRuns()
}

func readRuns() (map[string]RunRecord, error) {
	out := map[string]RunRecord{}
	err := readJSON(Path("state.json"), &out)
	if errors.Is(err, os.ErrNotExist) {
		return out, nil
	}
	return out, err
}

// SaveRunRecord writes one duty's record; a nil record deletes it.
func SaveRunRecord(duty string, rec *RunRecord) error {
	runsMu.Lock()
	defer runsMu.Unlock()
	all, err := readRuns()
	if err != nil {
		all = map[string]RunRecord{}
	}
	if rec == nil {
		delete(all, duty)
	} else {
		next := *rec
		// The session may have read its record before an integration pushed a newer commit, or before
		// its completion was held for a deploy.
		if len(all[duty].Landed) != 0 {
			next.Landed = all[duty].Landed
		}
		next.Deploy, next.Followed, next.Delivery = all[duty].Deploy, all[duty].Followed, all[duty].Delivery
		all[duty] = next
	}
	return WriteJSON(Path("state.json"), all, 0o600)
}

// SaveRunLanding records a push without overwriting changes to the session's record.
func SaveRunLanding(duty, repo, commit string) error {
	runsMu.Lock()
	defer runsMu.Unlock()
	all, err := readRuns()
	if err != nil {
		return err
	}
	rec, ok := all[duty]
	if !ok {
		return fmt.Errorf("no run record for %s", duty)
	}
	if rec.Landed == nil {
		rec.Landed = map[string]string{}
	}
	rec.Landed[repo] = commit
	all[duty] = rec
	return WriteJSON(Path("state.json"), all, 0o600)
}

// AskRunDeploy records the wait a duty's machine is about to ask the board to hold: not held yet,
// and none of its commits followed. Like a landing, it does not overwrite the session's record.
func AskRunDeploy(duty string, wait DeployWait) error {
	wait.Held = false
	return changeRun(duty, func(rec *RunRecord) { rec.Deploy = &wait })
}

// ConfirmRunDeploy records that the board holds duty in wait, and its commits as followed: the only
// time a commit becomes followed. A record removed meanwhile is put back, as base with the wait. It
// is refused, and answers false, when the duty's record names another wait.
func ConfirmRunDeploy(duty string, base RunRecord, wait DeployWait) (bool, error) {
	runsMu.Lock()
	defer runsMu.Unlock()
	all, err := readRuns()
	if err != nil {
		return false, err
	}
	rec, ok := all[duty]
	if !ok {
		rec = base
		rec.Deploy, rec.Followed = nil, nil
	}
	switch {
	case rec.Deploy == nil:
		rec.Deploy = &wait
	case rec.Deploy.ID != wait.ID:
		return false, nil
	}
	held := *rec.Deploy
	held.Held = true
	rec.Deploy = &held
	followed := make(map[string]string, len(rec.Followed)+len(held.Landings))
	for repo, commit := range rec.Followed {
		followed[repo] = commit
	}
	for _, l := range held.Landings {
		followed[l.Repo] = l.Commit
	}
	rec.Followed = followed
	all[duty] = rec
	return true, WriteJSON(Path("state.json"), all, 0o600)
}

// ConfirmAskedRunDeploy is ConfirmRunDeploy for whoever did not ask for the hold itself, and so may
// have been overtaken: it confirms only a wait the record still names, and puts nothing back.
func ConfirmAskedRunDeploy(duty, id string) (confirmed bool, err error) {
	err = changeRun(duty, func(rec *RunRecord) {
		if rec.Deploy == nil || rec.Deploy.ID != id {
			return
		}
		held := *rec.Deploy
		held.Held = true
		rec.Deploy, confirmed = &held, true
		followed := make(map[string]string, len(rec.Followed)+len(held.Landings))
		for repo, commit := range rec.Followed {
			followed[repo] = commit
		}
		for _, l := range held.Landings {
			followed[l.Repo] = l.Commit
		}
		rec.Followed = followed
	})
	return confirmed, err
}

// WidenRunDeploy makes the asked wait id follow landings, and have seen seen, before it is confirmed:
// the board took a hold whose request was sent before more landed, and a confirmed wait must name
// every landing. It answers false, and changes nothing, when the record no longer names the wait or
// the wait is held already: what a held wait follows is fixed.
func WidenRunDeploy(duty, id string, landings []DeployLanding, seen map[string]string) (widened bool, err error) {
	err = changeRun(duty, func(rec *RunRecord) {
		if rec.Deploy == nil || rec.Deploy.ID != id || rec.Deploy.Held {
			return
		}
		wait := *rec.Deploy
		wait.Landings, wait.Seen = slices.Clone(landings), maps.Clone(seen)
		rec.Deploy, widened = &wait, true
	})
	return widened, err
}

// ForgetRunDeploy removes the wait id from a duty's record if the board never held it, and says
// whether it did. A wait that is held is ended (EndRunDeploy), never forgotten.
func ForgetRunDeploy(duty, id string) (forgot bool, err error) {
	err = changeRun(duty, func(rec *RunRecord) {
		if rec.Deploy != nil && rec.Deploy.ID == id && !rec.Deploy.Held {
			rec.Deploy, forgot = nil, true
		}
	})
	return forgot, err
}

// EndRunDeploy removes the wait id from a duty's record and keeps what it followed, and says whether
// it did: a wait of another id is left alone.
func EndRunDeploy(duty, id string) (ended bool, err error) {
	err = changeRun(duty, func(rec *RunRecord) {
		if rec.Deploy != nil && rec.Deploy.ID == id {
			rec.Deploy, ended = nil, true
		}
	})
	return ended, err
}

// MarkRunDispatched records, before it is sent, that a dispatch of workflow in repo is begun for the
// wait id. It answers false when the record no longer names that wait, or the dispatch was begun
// before: either way nothing is to be dispatched.
func MarkRunDispatched(duty, id, repo, workflow string) (begun bool, err error) {
	key := repo + "\x00" + workflow
	err = changeRun(duty, func(rec *RunRecord) {
		if rec.Deploy == nil || rec.Deploy.ID != id || slices.Contains(rec.Deploy.Dispatched, key) {
			return
		}
		wait := *rec.Deploy
		wait.Dispatched = append(slices.Clone(wait.Dispatched), key)
		rec.Deploy, begun = &wait, true
	})
	return begun, err
}

// RunDispatched reports whether a dispatch of workflow in repo was begun for the wait.
func (w DeployWait) RunDispatched(repo, workflow string) bool {
	return slices.Contains(w.Dispatched, repo+"\x00"+workflow)
}

// AddRunReport records a report about to be sent for the wait id, once per report id. It answers
// false when the record no longer names that wait.
func AddRunReport(duty, id string, report DeployReport) (kept bool, err error) {
	err = changeRun(duty, func(rec *RunRecord) {
		if rec.Deploy == nil || rec.Deploy.ID != id {
			return
		}
		kept = true
		if slices.ContainsFunc(rec.Deploy.Sent, func(r DeployReport) bool { return r.ID == report.ID }) {
			return
		}
		wait := *rec.Deploy
		wait.Sent = append(slices.Clone(wait.Sent), report)
		rec.Deploy = &wait
	})
	return kept, err
}

// changeRun changes one duty's record in place, which must exist.
func changeRun(duty string, change func(*RunRecord)) error {
	runsMu.Lock()
	defer runsMu.Unlock()
	all, err := readRuns()
	if err != nil {
		return err
	}
	rec, ok := all[duty]
	if !ok {
		return fmt.Errorf("no run record for %s", duty)
	}
	change(&rec)
	all[duty] = rec
	return WriteJSON(Path("state.json"), all, 0o600)
}
