package daemon

import (
	"context"
	"errors"
	"fmt"
	"log"
	"os"
	"strings"

	"github.com/altlimit/dutyboard/cli/internal/board"
	"github.com/altlimit/dutyboard/cli/internal/localmcp"
	"github.com/altlimit/dutyboard/cli/internal/prompt"
	"github.com/altlimit/dutyboard/cli/internal/state"
)

// runTokenLabel stands in for a session's run token where it is masked.
const runTokenLabel = "DUTYBOARD_RUN_TOKEN"

var errSecretRunEnded = errors.New("this is not a session the dutyboard daemon is running — it may have been stopped")

// usesSecrets reports whether a session of this kind may give a command the board's secrets: one that
// works a duty or sets the board up. A note review, or a session that drafts the board's rules or team
// or looks back on its work, runs nothing that needs one.
func usesSecrets(kind string) bool {
	return kind == "" || kind == "work" || kind == "setup"
}

// Secrets answers `dutyboard with-secrets` (docs/design/board-secrets.md): the values of names for one
// command of the session holding runToken, and every value of its board, with the token, to mask in
// what that command prints. Only for a live work or setup session, only names its own board declares,
// and only when this machine has a usable value for every one. A refusal names names, never a value.
func (d *Daemon) Secrets(_ context.Context, runToken string, names []string) (*localmcp.Grant, error) {
	d.mu.Lock()
	run := d.tokens[runToken]
	d.mu.Unlock()
	switch {
	case runToken == "" || run == nil:
		return nil, errSecretRunEnded
	case run.byBoard.Load():
		return nil, errors.New("this duty was moved on the board and this session is being stopped: stop now")
	case !usesSecrets(run.Kind):
		return nil, fmt.Errorf("a %s session is not given secrets", strings.ReplaceAll(run.Kind, "_", " "))
	case len(names) == 0:
		return nil, errors.New("name at least one secret")
	case len(names) > localmcp.MaxSecretNames:
		return nil, fmt.Errorf("at most %d secrets can be given to one command", localmcp.MaxSecretNames)
	}

	v := d.view(run.Board)
	declared := map[string]board.BoardSecret{}
	var declaredNames []string
	for _, s := range v.DeclaredSecrets() {
		declared[s.Name] = s
		declaredNames = append(declaredNames, s.Name)
	}
	all := boardSecretValues(v)
	// A board secret is labelled by its name. An MCP server's is labelled server/NAME, which no board
	// secret's name can be, so looking a name up here finds only the board's own.
	values := map[string]string{}
	var grant localmcp.Grant
	for _, s := range all {
		// Keep the daemon's existing masks for legacy values, but leave those values out of the grant.
		if spec, ok := declared[s.Label]; ok && spec.CheckValue(s.Value) != nil {
			continue
		}
		values[s.Label] = s.Value
		grant.Mask = append(grant.Mask, localmcp.Masked{Label: s.Label, Value: s.Value})
	}

	var unknown, unset, given []string
	asked := map[string]bool{}
	for _, name := range names {
		if asked[name] {
			continue
		}
		asked[name] = true
		spec, ok := declared[name]
		switch {
		case !ok:
			unknown = append(unknown, sayName(name))
		case values[name] == "":
			unset = append(unset, name)
		default:
			grant.Secrets = append(grant.Secrets, localmcp.Secret{Name: name, As: spec.As, Value: values[name]})
			given = append(given, name)
		}
	}
	if len(unknown) > 0 {
		return nil, fmt.Errorf("board %s declares no secret %s; it declares %s", run.Board, strings.Join(unknown, ", "), listOrNone(declaredNames))
	}
	if len(unset) > 0 {
		return nil, fmt.Errorf("this machine has no value for %s — ask on the board for the owner to set it under board settings → Secrets, never for the value itself", strings.Join(unset, ", "))
	}
	d.extendRunMask(run, all...)

	for _, s := range grant.Secrets {
		if s.As != board.SecretFile {
			continue
		}
		dir, err := d.secretFilesDir(run, v)
		if err != nil {
			return nil, err
		}
		if dir == "" {
			return nil, errors.New("this session has no private folder for file secrets")
		}
		grant.Dir = dir
		break
	}
	grant.Mask = append(grant.Mask, localmcp.Masked{Label: runTokenLabel, Value: run.Token})
	d.log.Printf("%s: gave %s to a command of %q", run.Board, strings.Join(given, ", "), clip(run.mask(run.Title), 60))
	return &grant, nil
}

// secretFilesDir is the run's folder for file secrets, made for a session that may be given them on a
// board that declares any, so that a sandboxed agent can be let write there; "" otherwise.
func (d *Daemon) secretFilesDir(run *Run, v board.BoardView) (string, error) {
	return d.makeSecretFilesDir(run, v, os.MkdirAll)
}

func (d *Daemon) makeSecretFilesDir(run *Run, v board.BoardView, mkdirAll func(string, os.FileMode) error) (string, error) {
	if run.SecretsDir == "" || !usesSecrets(run.Kind) || len(v.DeclaredSecrets()) == 0 {
		return "", nil
	}
	// endRun unregisters the token under this lock before removing the directory. Keep the check
	// and creation together so even a caller already holding the Run cannot recreate it.
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.tokens[run.Token] != run {
		return "", errSecretRunEnded
	}
	if err := mkdirAll(run.SecretsDir, 0o700); err != nil {
		d.log.Printf("%s: making the folder for file secrets: %v", run.Board, err)
		return "", errors.New("this machine could not make a private folder for file secrets — its log says why")
	}
	return run.SecretsDir, nil
}

// removeSecretFiles removes the files a run's commands were given secrets in, once the run has ended:
// a wrapper killed outright (SIGKILL, or taskkill on Windows) had no moment to.
func (d *Daemon) removeSecretFiles(run *Run) {
	if run.SecretsDir == "" {
		return
	}
	if err := os.RemoveAll(run.SecretsDir); err != nil {
		d.log.Printf("%s: removing the files secrets were given in: %v", run.Board, err)
	}
}

// removeLeftSecretFiles removes the file secrets of the sessions an earlier daemon ran: one that was
// killed could not remove them, and those sessions are not this daemon's to give them to.
func removeLeftSecretFiles(l *log.Logger) {
	if err := os.RemoveAll(state.Path("run", "secrets")); err != nil {
		l.Printf("removing the file secrets an earlier run left: %v", err)
	}
}

// sayName is a name a session asked for, as a refusal repeats it. What could not be a secret's name is
// not repeated: a session that put a value where a name goes must not have it said back.
func sayName(name string) string {
	if !board.ValidSecretName(name) {
		return "(a name no secret can have)"
	}
	return name
}

func listOrNone(names []string) string {
	if len(names) == 0 {
		return "none"
	}
	return strings.Join(names, ", ")
}

func setPromptSecrets(in *prompt.Input, exe string) {
	if usesSecrets(in.Duty.Kind) {
		in.Secrets = promptSecrets(in.Board)
	}
	if usesSecrets(in.Duty.Kind) || len(in.Board.DeploySecrets()) > 0 {
		in.WithSecrets = prompt.WithSecretsCommand(exe)
	}
}

// promptSecrets are a board's secrets as its sessions are told of them: each name, how it is given, its
// note, and whether this machine has a value — never the value.
func promptSecrets(v board.BoardView) []prompt.Secret {
	var out []prompt.Secret
	for _, s := range v.DeclaredSecrets() {
		out = append(out, prompt.Secret{Name: s.Name, As: s.As, Note: s.Note, Set: hasUsableBoardSecret(v.ProjectID, s)})
	}
	return out
}
