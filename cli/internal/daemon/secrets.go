package daemon

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"sort"
	"strings"
	"time"

	"github.com/altlimit/dutyboard/cli/internal/board"
	"github.com/altlimit/dutyboard/cli/internal/seal"
	"github.com/altlimit/dutyboard/cli/internal/state"
)

// maxSecretChars bounds one secret's value. An API token or a header is far shorter; anything longer
// is a mistake, such as a whole file pasted into the field.
const maxSecretChars = 8192

// maxRequestResult is as much of a request's result as the board keeps; it refuses more, and the
// request would then never be seen to end.
const maxRequestResult = 2000

// sealedSecrets is what the console seals to this machine: values for MCP secrets its boards name.
type sealedSecrets struct {
	Version int           `json:"v"`
	Secrets []namedSecret `json:"secrets"`
}

type namedSecret struct {
	Board  string `json:"board"`
	Server string `json:"server"`
	Name   string `json:"name"`
	Value  string `json:"value"`
}

// sealedBoardSecrets is what the console seals to this machine for its boards' own secrets.
type sealedBoardSecrets struct {
	Version int                `json:"v"`
	Secrets []boardSecretValue `json:"secrets"`
}

type boardSecretValue struct {
	Board string `json:"board"`
	Name  string `json:"name"`
	Value string `json:"value"`
}

// secretKey is a board secret by board and name.
type secretKey struct{ board, name string }

// workSecrets stores the secrets this machine's owner typed in the console: an `mcp_secrets` request's
// for its boards' MCP servers, a `board_secrets` request's for its boards' own. They arrive sealed to
// this machine's key, so the board that carried them could not read them, and are kept where
// `dutyboard --mcp-secrets` and `dutyboard --secrets` keep them: the OS keyring.
func (d *Daemon) workSecrets(ctx context.Context, req board.Request) {
	ctx, cancel := context.WithTimeout(ctx, 2*time.Minute)
	defer cancel()
	what := "MCP secrets"
	if req.Kind == "board_secrets" {
		what = "board secrets"
	}
	_ = d.api.ReportRequest(ctx, req.RequestID, "running", "")
	d.log.Printf("storing %s, as asked from the console", what)

	done, err := func() (string, error) {
		// Taking it also clears it from the board.
		sealed, err := d.awaitInput(ctx, req.RequestID)
		if err != nil {
			return "", errors.New("the sealed secrets never arrived — send them again")
		}
		plain, err := seal.Open(sealed)
		if err != nil {
			return "", err
		}
		if req.Kind == "board_secrets" {
			// Checked against the boards as they are now: a name the owner has just added may be newer than
			// the last refresh. If they cannot be read, the last refresh's are what there is.
			if err := d.refresh(ctx); err != nil {
				d.log.Printf("reading the boards before storing their secrets: %v", err)
			}
			return d.storeBoardSecrets(plain)
		}
		secrets, err := secretsToStore(d.links(), plain)
		if err != nil {
			return "", err
		}
		for _, s := range secrets {
			if err := state.SetCredential(state.MCPSecret(s.Board, s.Server, s.Name), s.Value); err != nil {
				return "", fmt.Errorf("storing %s for %s: %w", s.Name, s.Board, err)
			}
		}
		return describeStored(secrets), nil
	}()

	if err != nil {
		d.log.Printf("%s: %v", what, err)
		_ = d.api.ReportRequest(ctx, req.RequestID, "failed", shorten(err.Error(), maxRequestResult))
	} else {
		d.log.Printf("%s", done)
		_ = d.api.ReportRequest(ctx, req.RequestID, "done", shorten(done, maxRequestResult))
	}
	// Sessions started from here on have them, and the checklist says so — after a failure too, which
	// may have stored some before it.
	d.Reload()
}

// links are this machine's boards as the last refresh found them.
func (d *Daemon) links() []board.BoardView {
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.me == nil {
		return nil
	}
	return append([]board.BoardView(nil), d.me.Links...)
}

// secretsToStore reads what the console sealed and keeps only what a board this machine works
// actually names. A value for a secret no board asks for is refused rather than stored: the keyring
// is not somewhere the console may write freely.
func secretsToStore(links []board.BoardView, plain []byte) ([]namedSecret, error) {
	var in sealedSecrets
	if err := json.Unmarshal(plain, &in); err != nil || in.Version != 1 {
		return nil, errors.New("this dutyboard cannot read what was sent — update it, then send the secrets again")
	}
	if len(in.Secrets) == 0 {
		return nil, errors.New("no secrets were sent")
	}
	wanted := map[string]bool{}
	for _, b := range links {
		if b.Profile == nil {
			continue
		}
		for _, s := range b.Profile.MCPServers {
			for _, name := range s.Secrets {
				wanted[state.MCPSecret(b.ProjectID, s.Name, name)] = true
			}
		}
	}
	var unknown []string
	for _, s := range in.Secrets {
		switch {
		case !wanted[state.MCPSecret(s.Board, s.Server, s.Name)]:
			unknown = append(unknown, s.Board+"/"+s.Server+" "+s.Name)
		case s.Value == "":
			return nil, fmt.Errorf("%s for %s/%s is empty", s.Name, s.Board, s.Server)
		case len(s.Value) > maxSecretChars || strings.ContainsAny(s.Value, "\x00\r\n"):
			return nil, fmt.Errorf("%s for %s/%s is not a single value of at most %d characters", s.Name, s.Board, s.Server, maxSecretChars)
		}
	}
	if len(unknown) > 0 {
		return nil, fmt.Errorf("no board this machine works names %s — the board's MCP servers may have changed; reload the Machines page", strings.Join(unknown, ", "))
	}
	return in.Secrets, nil
}

// describeStored says what was stored without saying any of it: names and boards only.
func describeStored(secrets []namedSecret) string {
	boards := map[string]bool{}
	for _, s := range secrets {
		boards[s.Board] = true
	}
	names := make([]string, 0, len(boards))
	for b := range boards {
		names = append(names, b)
	}
	sort.Strings(names)
	noun := "secrets"
	if len(secrets) == 1 {
		noun = "secret"
	}
	return fmt.Sprintf("stored %d MCP %s for %s", len(secrets), noun, strings.Join(names, ", "))
}

// storeBoardSecrets keeps the board secrets the console sealed to this machine. Every one is checked
// before any is stored.
func (d *Daemon) storeBoardSecrets(plain []byte) (string, error) {
	// Held from the check to the last store, so a refresh cannot forget a name in between.
	d.refreshMu.Lock()
	defer d.refreshMu.Unlock()
	secrets, err := boardSecretsToStore(d.links(), plain)
	if err != nil {
		return "", err
	}
	for i, s := range secrets {
		if err := state.SetBoardSecret(s.Board, s.Name, s.Value); err != nil {
			err = fmt.Errorf("storing %s for %s: %w", s.Name, s.Board, err)
			if i > 0 {
				err = fmt.Errorf("%w (%s)", err, describeBoardSecrets("already stored", secrets[:i]))
			}
			return "", err
		}
	}
	return describeBoardSecrets("stored board secrets", secrets), nil
}

// boardSecretsToStore reads what the console sealed for this machine's boards' own secrets, and takes
// it only when every name is one a board this machine works declares and every value is one that secret
// can take. What it says is names and boards, never a value.
func boardSecretsToStore(links []board.BoardView, plain []byte) ([]boardSecretValue, error) {
	var in sealedBoardSecrets
	if err := json.Unmarshal(plain, &in); err != nil || in.Version != 1 {
		return nil, errors.New("this dutyboard cannot read what was sent — update it, then send the secrets again")
	}
	if len(in.Secrets) == 0 {
		return nil, errors.New("no secrets were sent")
	}
	declared := map[secretKey]board.BoardSecret{}
	for _, b := range links {
		for _, s := range b.DeclaredSecrets() {
			declared[secretKey{b.ProjectID, s.Name}] = s
		}
	}
	var unknown []string
	sent := map[secretKey]bool{}
	for _, s := range in.Secrets {
		key := secretKey{s.Board, s.Name}
		spec, ok := declared[key]
		switch {
		case !ok:
			unknown = append(unknown, sentName(s))
		case sent[key]:
			return nil, fmt.Errorf("%s was sent twice", sentName(s))
		default:
			if err := spec.CheckValue(s.Value); err != nil {
				return nil, fmt.Errorf("%s: %w", s.Board, err)
			}
		}
		sent[key] = true
	}
	if len(unknown) > 0 {
		return nil, fmt.Errorf("no board this machine works declares %s — the board's secrets may have changed; reload the page and send them again", strings.Join(unknown, ", "))
	}
	return in.Secrets, nil
}

var boardIDPattern = regexp.MustCompile(`^[a-z0-9-]{1,60}$`)

// sentName is how a board and name the console sent are said back, in a refusal and in the log. What
// could not be a board's id or a secret's name is not repeated: a console that put a value in the wrong
// field must not have it written down.
func sentName(s boardSecretValue) string {
	name, id := s.Name, s.Board
	if !board.ValidSecretName(name) {
		name = "a name no secret can have"
	}
	if !boardIDPattern.MatchString(id) {
		id = "a board that cannot exist"
	}
	return name + " for " + id
}

// describeBoardSecrets names board secrets by board, never their values.
func describeBoardSecrets(verb string, secrets []boardSecretValue) string {
	byBoard := map[string][]string{}
	var boards []string
	for _, s := range secrets {
		if _, ok := byBoard[s.Board]; !ok {
			boards = append(boards, s.Board)
		}
		byBoard[s.Board] = append(byBoard[s.Board], s.Name)
	}
	sort.Strings(boards)
	parts := make([]string, len(boards))
	for i, b := range boards {
		parts[i] = strings.Join(byBoard[b], ", ") + " for " + b
	}
	return verb + " " + strings.Join(parts, "; ")
}

// forgettable is a board secret kept here that no board this machine works names any more, and why.
type forgettable struct {
	state.StoredSecret
	why string
}

// secretsToForget are the board secrets kept here whose board is no longer linked, or whose board no
// longer names them. A board linked without a profile — its settings did not come — keeps all it has:
// nothing can be told from a profile that is not there.
func secretsToForget(stored []state.StoredSecret, links []board.BoardView) []forgettable {
	views := map[string]board.BoardView{}
	for _, l := range links {
		views[l.ProjectID] = l
	}
	var out []forgettable
	for _, s := range stored {
		v, linked := views[s.Board]
		switch {
		case !linked:
			out = append(out, forgettable{s, "its board is no longer linked to this machine"})
		case v.Profile == nil:
			// Kept, as above.
		case !declares(v, s.Name):
			out = append(out, forgettable{s, "its board no longer names it"})
		}
	}
	return out
}

func declares(v board.BoardView, name string) bool {
	for _, s := range v.DeclaredSecrets() {
		if s.Name == name {
			return true
		}
	}
	return false
}

// pruneBoardSecrets forgets the board secrets no board this machine works names any more. It is given
// only the links of a refresh that succeeded. It reports whether it forgot any.
func (d *Daemon) pruneBoardSecrets(links []board.BoardView) bool {
	stored, err := state.StoredBoardSecrets()
	if err != nil {
		d.log.Printf("board secrets: reading which are kept here: %v", err)
		return false
	}
	d.relistBoardSecrets(links, stored)
	var forgot []string
	for _, f := range secretsToForget(stored, links) {
		if err := state.DeleteBoardSecret(f.Board, f.Name); err != nil {
			d.log.Printf("board secrets: forgetting %s for %s: %v", f.Name, f.Board, err)
			continue
		}
		forgot = append(forgot, f.Name+" for "+f.Board+" ("+f.why+")")
	}
	if len(forgot) == 0 {
		return false
	}
	d.log.Printf("board secrets: forgot %s", strings.Join(forgot, ", "))
	return true
}

// relistBoardSecrets lists again a value kept for a declared name that secrets.json lost — written at
// the same moment by `dutyboard --secrets` in another process — so it is forgotten when its board stops
// naming it, like every other.
func (d *Daemon) relistBoardSecrets(links []board.BoardView, stored []state.StoredSecret) {
	listed := map[secretKey]bool{}
	for _, s := range stored {
		listed[secretKey{s.Board, s.Name}] = true
	}
	for _, b := range links {
		for _, s := range b.DeclaredSecrets() {
			if listed[secretKey{b.ProjectID, s.Name}] {
				continue
			}
			if val, _ := state.Credential(state.BoardSecret(b.ProjectID, s.Name)); val == "" {
				continue
			}
			if err := state.IndexBoardSecret(b.ProjectID, s.Name); err != nil {
				d.log.Printf("board secrets: listing %s for %s: %v", s.Name, b.ProjectID, err)
			}
		}
	}
}

// hasUsableBoardSecret is used for notices and prompts. Refused legacy values stay indexed for pruning.
func hasUsableBoardSecret(boardID string, s board.BoardSecret) bool {
	v, _ := state.Credential(state.BoardSecret(boardID, s.Name))
	return s.CheckValue(v) == nil
}

// boardSecretsNotice says which of a board's secrets this machine has no value for. The board is still
// worked — its sessions are told which they lack — so this is a notice on the link, never a problem.
func boardSecretsNotice(v board.BoardView) string {
	var unset []string
	for _, s := range v.DeclaredSecrets() {
		if !hasUsableBoardSecret(v.ProjectID, s) {
			unset = append(unset, s.Name)
		}
	}
	if len(unset) == 0 {
		return ""
	}
	// What to do first: the names after it are what a long notice loses when it is shortened.
	return "board secrets not set on this machine (set them from the console, or run `dutyboard --secrets` on it): " + strings.Join(unset, ", ")
}

// secretValue is a value this machine keeps for a board, and the label that stands in its place when
// it is masked.
type secretValue struct {
	Label string
	Value string
}

// boardSecretValues are every secret value this machine keeps for a board: its own secrets, labelled
// by name, and its MCP servers', labelled server/name. Only names the board declares now: a value it
// stopped naming is not handed to a session. This includes legacy values for the daemon's backstops.
// `with-secrets` checks the board's own values before sending them in a grant.
func boardSecretValues(v board.BoardView) []secretValue {
	if v.Profile == nil {
		return nil
	}
	var out []secretValue
	for _, s := range v.DeclaredSecrets() {
		if val, _ := state.Credential(state.BoardSecret(v.ProjectID, s.Name)); val != "" {
			out = append(out, secretValue{Label: s.Name, Value: val})
		}
	}
	for _, server := range v.Profile.MCPServers {
		for _, name := range server.Secrets {
			if val, _ := state.Credential(state.MCPSecret(v.ProjectID, server.Name, name)); val != "" {
				out = append(out, secretValue{Label: server.Name + "/" + name, Value: val})
			}
		}
	}
	return out
}
