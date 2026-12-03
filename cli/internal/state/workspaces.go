package state

import (
	"errors"
	"fmt"
	"os"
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
	// Check is what the schedule's check said when it woke an agent for the duty.
	Check string `json:"check,omitempty"`
	// Role is the role on the board's team the last session worked the duty as. A different role
	// starts a conversation of its own, in the same worktree.
	Role string `json:"role,omitempty"`
	// Sessions are the conversations of the roles that worked the duty before the current one, by
	// role. A role the duty comes back to — a builder whose work was sent back — picks its own up
	// again, rather than reading its own work as a stranger would.
	Sessions map[string]RoleSession `json:"sessions,omitempty"`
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
		// The session may have read its record before an integration pushed a newer commit.
		if len(all[duty].Landed) != 0 {
			next.Landed = all[duty].Landed
		}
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
