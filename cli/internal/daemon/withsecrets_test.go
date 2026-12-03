package daemon

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/altlimit/dutyboard/cli/internal/board"
	"github.com/altlimit/dutyboard/cli/internal/localmcp"
	"github.com/altlimit/dutyboard/cli/internal/prompt"
	"github.com/altlimit/dutyboard/cli/internal/state"
	"github.com/altlimit/dutyboard/cli/internal/tools"
)

const (
	npmToken   = "npm_shopvalue_123"
	signingKey = "-----BEGIN KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASC\n-----END KEY-----\n"
	stripeKey  = "rk_live_mcpserver_456"
	otherToken = "other_board_value_789"
)

// grantingDaemon is a daemon running sessions on two boards: shop declares NPM_TOKEN (set),
// SIGNING_KEY (a file, set) and UNSET_TOKEN, and an MCP server with a secret; other declares
// OTHER_TOKEN, set too. A value is also kept for a name shop no longer declares.
func grantingDaemon(t *testing.T) (*Daemon, *syncBuffer) {
	t.Helper()
	d, logs := secretsDaemon(t, &secretsBoardServer{})
	shop := declaring("shop",
		board.BoardSecret{Name: "NPM_TOKEN", Note: "publishes the package"},
		board.BoardSecret{Name: "SIGNING_KEY", As: board.SecretFile},
		board.BoardSecret{Name: "UNSET_TOKEN"},
	)
	shop.Profile.MCPServers = []board.MCPServer{{Name: "stripe", Command: "stripe-mcp", Secrets: []string{"STRIPE_KEY"}}}
	d.views["shop"] = shop
	d.views["other"] = declaring("other", board.BoardSecret{Name: "OTHER_TOKEN"})
	for _, s := range []struct{ board, name, value string }{
		{"shop", "NPM_TOKEN", npmToken}, {"shop", "SIGNING_KEY", signingKey},
		{"shop", "DROPPED_TOKEN", "dropped_value_000"}, {"other", "OTHER_TOKEN", otherToken},
	} {
		if err := state.SetBoardSecret(s.board, s.name, s.value); err != nil {
			t.Fatal(err)
		}
	}
	if err := state.SetCredential(state.MCPSecret("shop", "stripe", "STRIPE_KEY"), stripeKey); err != nil {
		t.Fatal(err)
	}
	d.tokens = map[string]*Run{}
	for kind, token := range map[string]string{
		"work": "tok-work", "setup": "tok-setup", "note_review": "tok-review",
		"rules": "tok-rules", "roster": "tok-roster", "retro": "tok-retro",
	} {
		d.tokens[token] = &Run{Board: "shop", DutyID: "duty_" + kind, Kind: kind, Title: "Publish v2", Token: token, SecretsDir: state.Path("run", "secrets", kind)}
	}
	d.tokens["tok-legacy"] = &Run{Board: "shop", DutyID: "duty_legacy", Title: "Old work", Token: "tok-legacy"}
	d.tokens["tok-other"] = &Run{Board: "other", DutyID: "duty_o", Kind: "work", Title: "Other work", Token: "tok-other"}
	return d, logs
}

func TestASessionIsGivenItsBoardsSecretsAndEveryValueToMask(t *testing.T) {
	d, logs := grantingDaemon(t)
	grant, err := d.Secrets(context.Background(), "tok-work", []string{"NPM_TOKEN", "SIGNING_KEY", "NPM_TOKEN"})
	if err != nil {
		t.Fatal(err)
	}
	want := []localmcp.Secret{{Name: "NPM_TOKEN", As: "env", Value: npmToken}, {Name: "SIGNING_KEY", As: "file", Value: signingKey}}
	if fmt.Sprint(grant.Secrets) != fmt.Sprint(want) {
		t.Fatalf("given %+v", grant.Secrets)
	}
	masked := map[string]string{}
	for _, m := range grant.Mask {
		masked[m.Label] = m.Value
	}
	wantMask := map[string]string{"NPM_TOKEN": npmToken, "SIGNING_KEY": signingKey, "stripe/STRIPE_KEY": stripeKey, "DUTYBOARD_RUN_TOKEN": "tok-work"}
	if fmt.Sprint(masked) != fmt.Sprint(wantMask) {
		t.Fatalf("masked %v, want %v", masked, wantMask)
	}
	if line := logs.String(); line != "shop: gave NPM_TOKEN, SIGNING_KEY to a command of \"Publish v2\"\n" {
		t.Fatalf("logged %q", line)
	}

	// Setup sessions, and a duty from a board too old to say its kind, are given them too.
	for _, token := range []string{"tok-setup", "tok-legacy"} {
		if _, err := d.Secrets(context.Background(), token, []string{"NPM_TOKEN"}); err != nil {
			t.Fatalf("%s: %v", token, err)
		}
	}
}

func TestSecretsAreRefusedNamingNamesNeverValues(t *testing.T) {
	d, logs := grantingDaemon(t)
	tooMany := make([]string, localmcp.MaxSecretNames+1)
	for i := range tooMany {
		tooMany[i] = "NPM_TOKEN"
	}
	d.tokens["tok-stopping"] = &Run{Board: "shop", Kind: "work", Token: "tok-stopping"}
	d.tokens["tok-stopping"].byBoard.Store(true)

	cases := []struct {
		name, token string
		names       []string
		want        string
	}{
		{"no token", "", []string{"NPM_TOKEN"}, "not a session the dutyboard daemon is running"},
		{"a token no session holds", "tok-gone", []string{"NPM_TOKEN"}, "not a session the dutyboard daemon is running"},
		{"a session being stopped", "tok-stopping", []string{"NPM_TOKEN"}, "being stopped"},
		{"a note review", "tok-review", []string{"NPM_TOKEN"}, "a note review session is not given secrets"},
		{"a rules session", "tok-rules", []string{"NPM_TOKEN"}, "a rules session is not given secrets"},
		{"a roster session", "tok-roster", []string{"NPM_TOKEN"}, "a roster session is not given secrets"},
		{"a retro session", "tok-retro", []string{"NPM_TOKEN"}, "a retro session is not given secrets"},
		{"no names", "tok-work", nil, "name at least one secret"},
		{"too many names", "tok-work", tooMany, "at most 30 secrets"},
		{"an unknown name", "tok-work", []string{"NPM_TOKEN", "NOPE"}, "board shop declares no secret NOPE; it declares NPM_TOKEN, SIGNING_KEY, UNSET_TOKEN"},
		{"another board's name", "tok-work", []string{"OTHER_TOKEN"}, "board shop declares no secret OTHER_TOKEN"},
		{"a name the board dropped", "tok-work", []string{"DROPPED_TOKEN"}, "board shop declares no secret DROPPED_TOKEN"},
		{"an MCP server's secret", "tok-work", []string{"STRIPE_KEY"}, "board shop declares no secret STRIPE_KEY"},
		{"a value where a name goes", "tok-work", []string{npmToken}, "declares no secret (a name no secret can have)"},
		{"an unset name", "tok-work", []string{"NPM_TOKEN", "UNSET_TOKEN"}, "this machine has no value for UNSET_TOKEN — ask on the board for the owner to set it under board settings → Secrets"},
		{"the other board's session asking for this one's", "tok-other", []string{"NPM_TOKEN"}, "board other declares no secret NPM_TOKEN; it declares OTHER_TOKEN"},
	}
	for _, c := range cases {
		grant, err := d.Secrets(context.Background(), c.token, c.names)
		if err == nil {
			t.Errorf("%s: given %+v", c.name, grant)
			continue
		}
		if !strings.Contains(err.Error(), c.want) {
			t.Errorf("%s: refused with %q, want %q", c.name, err, c.want)
		}
		for _, value := range []string{npmToken, signingKey, stripeKey, otherToken, "dropped_value_000", "MIIEvQIBADANBgkqhkiG9w0BAQEFAASC"} {
			if strings.Contains(err.Error(), value) {
				t.Errorf("%s: the refusal repeats a value: %q", c.name, err)
			}
		}
	}
	if logs.String() != "" {
		t.Fatalf("a refusal was logged as a grant: %q", logs.String())
	}
}

func TestSessionsAreToldWhichSecretsThisMachineHas(t *testing.T) {
	d, _ := grantingDaemon(t)
	got := promptSecrets(d.views["shop"])
	want := []prompt.Secret{
		{Name: "NPM_TOKEN", As: "env", Note: "publishes the package", Set: true},
		{Name: "SIGNING_KEY", As: "file", Set: true},
		{Name: "UNSET_TOKEN", As: "env", Set: false},
	}
	if fmt.Sprint(got) != fmt.Sprint(want) {
		t.Fatalf("told %+v", got)
	}
	if promptSecrets(board.BoardView{ProjectID: "none", Profile: &board.Profile{}}) != nil {
		t.Fatal("a board with no secrets has a secrets section")
	}
	for kind, uses := range map[string]bool{"": true, "work": true, "setup": true, "note_review": false, "rules": false, "roster": false, "retro": false} {
		if usesSecrets(kind) != uses {
			t.Errorf("usesSecrets(%q) = %v", kind, !uses)
		}
	}
}

func TestLegacyPaddedSecretIsWithheldUntilReplaced(t *testing.T) {
	d, _ := grantingDaemon(t)
	const padded = "old1234\n"
	if err := state.SetBoardSecret("shop", "SIGNING_KEY", padded); err != nil {
		t.Fatal(err)
	}
	v := d.views["shop"]
	if promptSecrets(v)[1].Set || !strings.Contains(boardSecretsNotice(v), "SIGNING_KEY") {
		t.Fatal("reported the legacy value as usable")
	}
	ctx := context.Background()
	grant, err := d.Secrets(ctx, "tok-work", []string{"NPM_TOKEN", "SIGNING_KEY"})
	if grant != nil || err == nil || !strings.Contains(err.Error(), "no value for SIGNING_KEY") {
		t.Fatal("the mixed grant should be refused in full")
	}
	grant, err = d.Secrets(ctx, "tok-work", []string{"NPM_TOKEN"})
	if err != nil {
		t.Fatal(err)
	}
	for _, entry := range grant.Mask {
		if entry.Label == "SIGNING_KEY" {
			t.Fatal("the legacy value was sent in another secret's grant")
		}
	}
	if got := d.tokens["tok-work"].mask(padded); got != "[secret:SIGNING_KEY]" {
		t.Fatal("the daemon lost its existing mask for the untrimmed legacy value")
	}
	if got := boardSecret(t, "shop", "SIGNING_KEY"); got != padded {
		t.Fatal("the refusal should leave the stored bytes intact")
	}
	const replacement = "new12345\n"
	if err := state.SetBoardSecret("shop", "SIGNING_KEY", replacement); err != nil {
		t.Fatal(err)
	}
	grant, err = d.Secrets(ctx, "tok-work", []string{"SIGNING_KEY"})
	if err != nil || len(grant.Secrets) != 1 || grant.Secrets[0].Value != replacement {
		t.Fatal("the active session should receive the replacement with its newline")
	}
}

func TestFileSecretsAreGivenInTheRunsOwnFolder(t *testing.T) {
	d, _ := grantingDaemon(t)
	run := d.tokens["tok-work"]
	grant, err := d.Secrets(context.Background(), "tok-work", []string{"SIGNING_KEY"})
	if err != nil {
		t.Fatal(err)
	}
	if grant.Dir != run.SecretsDir {
		t.Fatalf("file secrets go in %q, want the run's %q", grant.Dir, run.SecretsDir)
	}
	info, err := os.Stat(grant.Dir)
	if err != nil || !info.IsDir() || (runtime.GOOS != "windows" && info.Mode().Perm() != 0o700) {
		t.Fatalf("the run's folder is %v, %v", info, err)
	}
	if grant, err := d.Secrets(context.Background(), "tok-work", []string{"NPM_TOKEN"}); err != nil || grant.Dir != "" {
		t.Fatalf("a command given no file secret is given a folder: %+v, %v", grant, err)
	}
}

func TestAStoredFileSecretIsRefusedAfterChangingToEnv(t *testing.T) {
	d, _ := grantingDaemon(t)
	const token, name = "tok-work", "SIGNING_KEY"
	first, err := d.Secrets(t.Context(), token, []string{name})
	if err != nil || len(first.Secrets) != 1 || first.Secrets[0].Value != signingKey || first.Secrets[0].As != board.SecretFile {
		t.Fatal("the multiline value should first be usable as a file")
	}
	d.views["shop"] = declaring("shop", board.BoardSecret{Name: name})
	grant, err := d.Secrets(t.Context(), token, []string{name})
	if grant != nil || err == nil || !strings.Contains(err.Error(), "no value for "+name) || strings.Contains(err.Error(), "BEGIN KEY") {
		t.Fatal("the current env declaration should refuse the multiline value by name")
	}
	if got := boardSecret(t, "shop", name); got != signingKey {
		t.Fatal("the refusal should leave the stored bytes intact")
	}
}

func TestAnOverlappingSecretRequestCannotRecreateTheEndedRunsFolder(t *testing.T) {
	d, _ := grantingDaemon(t)
	// A request has already read its run from d.tokens. End that run before it reaches MkdirAll.
	run := d.tokens["tok-work"]
	v := d.view(run.Board)
	if _, err := d.Secrets(t.Context(), run.Token, []string{"SIGNING_KEY"}); err != nil {
		t.Fatal(err)
	}
	d.endRun(run)
	if dir, err := d.secretFilesDir(run, v); dir != "" || !errors.Is(err, errSecretRunEnded) {
		t.Fatalf("folder request after endRun = %q, %v", dir, err)
	}
	if _, err := os.Stat(run.SecretsDir); !os.IsNotExist(err) {
		t.Fatalf("the ended run's folder was recreated: %v", err)
	}
}

func TestSecretDirectoryCreationIsAtomicWithRunTeardown(t *testing.T) {
	d, _ := grantingDaemon(t)
	run := d.tokens["tok-work"]
	v := d.view(run.Board)
	if _, err := d.secretFilesDir(run, v); err != nil {
		t.Fatal(err)
	}

	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	creating, resume := make(chan struct{}), make(chan struct{})
	created := make(chan error, 1)
	go func() {
		_, err := d.makeSecretFilesDir(run, v, func(path string, mode os.FileMode) error {
			close(creating)
			select {
			case <-resume:
				return os.MkdirAll(path, mode)
			case <-ctx.Done():
				return ctx.Err()
			}
		})
		created <- err
	}()
	select {
	case <-creating:
	case <-ctx.Done():
		t.Fatal("the request did not reach directory creation")
	}

	ended := make(chan struct{})
	go func() {
		defer close(ended)
		// Try the same lock as endRun while the request is paused just before MkdirAll. If
		// teardown can proceed, let it remove the folder before the request resumes.
		if d.mu.TryLock() {
			d.mu.Unlock()
			d.endRun(run)
			close(resume)
			return
		}
		close(resume)
		d.endRun(run)
	}()

	select {
	case err := <-created:
		if err != nil {
			t.Error(err)
		}
	case <-ctx.Done():
		t.Fatal("the request did not finish creating the directory")
	}
	select {
	case <-ended:
	case <-ctx.Done():
		t.Fatal("run teardown did not finish")
	}
	if _, err := os.Stat(run.SecretsDir); !os.IsNotExist(err) {
		t.Fatalf("directory creation raced with teardown and left the run's folder behind: %v", err)
	}
}

func TestFileSecretsRequireAPrivateFolder(t *testing.T) {
	d, _ := grantingDaemon(t)
	if grant, err := d.Secrets(t.Context(), "tok-legacy", []string{"SIGNING_KEY"}); grant != nil || err == nil || !strings.Contains(err.Error(), "no private folder") {
		t.Fatal("a run without a folder must not receive a file secret")
	}
	run := d.tokens["tok-work"]
	run.SecretsDir = filepath.Join(t.TempDir(), "blocked")
	if err := os.WriteFile(run.SecretsDir, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	if grant, err := d.Secrets(t.Context(), run.Token, []string{"SIGNING_KEY"}); grant != nil || err == nil || !strings.Contains(err.Error(), "could not make a private folder") {
		t.Fatal("a filesystem error must refuse the grant")
	}
}

// A sandboxed agent may write only where it is let: the run's folder is let for a session that may be
// given secrets on a board that declares them, and for no other.
func TestTheRunsFolderIsWritableWhereSecretsCanBeGiven(t *testing.T) {
	d, _ := grantingDaemon(t)
	reg, err := tools.Load()
	if err != nil {
		t.Fatal(err)
	}
	d.tools = reg
	none := declaring("none")
	work, review := d.tokens["tok-work"], d.tokens["tok-review"]
	cases := []struct {
		name     string
		run      *Run
		v        board.BoardView
		writable bool
	}{
		{"a work session on a board with secrets", work, d.views["shop"], true},
		{"a setup session on a board with secrets", d.tokens["tok-setup"], d.views["shop"], true},
		{"a note review", review, d.views["shop"], false},
		{"a board with none", &Run{Board: "none", Kind: "work", SecretsDir: state.Path("run", "secrets", "none")}, none, false},
	}
	for _, c := range cases {
		j := d.job(c.run, c.v, t.TempDir(), "", "", state.RunRecord{}, false)
		if slices.Contains(j.Writable, c.run.SecretsDir) != c.writable {
			t.Errorf("%s: writable %v", c.name, j.Writable)
		}
		if _, err := os.Stat(c.run.SecretsDir); (err == nil) != c.writable {
			t.Errorf("%s: the folder exists: %v", c.name, err == nil)
		}
	}
}

// A run that ends takes its file secrets with it, whatever became of the command given them; a daemon
// starting removes what one before it left.
func TestFileSecretsGoWhenTheRunEndsAndWhenADaemonStarts(t *testing.T) {
	d, _ := grantingDaemon(t)
	run := d.tokens["tok-work"]
	grant, err := d.Secrets(context.Background(), "tok-work", []string{"SIGNING_KEY"})
	if err != nil {
		t.Fatal(err)
	}
	if !filepath.IsAbs(grant.Dir) {
		t.Fatalf("file secrets are given no folder: %q", grant.Dir)
	}
	// What a wrapper killed outright leaves.
	left := filepath.Join(grant.Dir, "command-1", "SIGNING_KEY")
	if err := os.MkdirAll(filepath.Dir(left), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(left, []byte(signingKey), 0o600); err != nil {
		t.Fatal(err)
	}
	d.endRun(run)
	if _, err := os.Stat(run.SecretsDir); !os.IsNotExist(err) {
		t.Fatalf("the run's folder outlived it: %v", err)
	}
	if _, err := d.Secrets(context.Background(), "tok-work", []string{"NPM_TOKEN"}); err == nil {
		t.Fatal("an ended run's token is still given secrets")
	}

	earlier := state.Path("run", "secrets", "an-earlier-run", "command-1", "SIGNING_KEY")
	if err := os.MkdirAll(filepath.Dir(earlier), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(earlier, []byte(signingKey), 0o600); err != nil {
		t.Fatal(err)
	}
	removeLeftSecretFiles(d.log)
	if _, err := os.Stat(state.Path("run", "secrets")); !os.IsNotExist(err) {
		t.Fatalf("what an earlier daemon left is still there: %v", err)
	}
}

func TestDeployPromptAlwaysHasItsWrapper(t *testing.T) {
	for _, kind := range []string{"work", "setup", "rules"} {
		for _, declared := range []bool{false, true} {
			in := prompt.Input{Duty: board.Duty{Kind: kind}, Board: board.BoardView{Profile: &board.Profile{Deploy: board.Deploy{Method: "command", Command: "npm run deploy", Secrets: []string{"API_KEY"}}}}}
			if declared {
				in.Board.Profile.Secrets = []board.BoardSecret{{Name: "API_KEY"}}
			}
			setPromptSecrets(&in, "/opt/dutyboard")
			if got, want := in.WithSecrets != "", usesSecrets(kind) || declared; got != want {
				t.Fatalf("kind=%s declared=%v: wrapper present=%v", kind, declared, got)
			}
			if len(in.Secrets) > 0 != (usesSecrets(kind) && declared) {
				t.Fatalf("kind=%s declared=%v: secret section = %+v", kind, declared, in.Secrets)
			}
			if _, err := prompt.System(in); err != nil {
				t.Fatal(err)
			}
		}
	}
}
