package app

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/altlimit/dutyboard/cli/internal/board"
	"github.com/altlimit/dutyboard/cli/internal/state"
	"github.com/altlimit/dutyboard/cli/internal/ui"
)

// scripted is a person at a window answering --secrets: each secret question takes the next answer.
type scripted struct {
	answers []string
	confirm bool
	asked   []string
	events  []string
}

func (s *scripted) Event(kind, text string) { s.events = append(s.events, kind+": "+text) }
func (s *scripted) Ask(question, def string) (string, error) {
	return "", errors.New("not asked in this test")
}
func (s *scripted) Confirm(question string, def bool) (bool, error) { return s.confirm, nil }
func (s *scripted) Choose(question string, options []string, def int) (int, error) {
	return 0, errors.New("not asked in this test")
}
func (s *scripted) Secret(question string) (string, error) {
	s.asked = append(s.asked, question)
	if len(s.answers) == 0 {
		return "", errors.New("asked more than the script answers: " + question)
	}
	a := s.answers[0]
	s.answers = s.answers[1:]
	return a, nil
}

func pairedWith(t *testing.T, boards []board.BoardView) {
	t.Helper()
	home := t.TempDir()
	t.Setenv("DUTYBOARD_HOME", home)
	t.Setenv("DUTYBOARD_NO_KEYRING", "1")
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/machine/boards" {
			http.NotFound(w, r)
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"boards": boards})
	}))
	t.Cleanup(srv.Close)
	cfg := &state.Config{Server: srv.URL}
	if err := cfg.Save(); err != nil {
		t.Fatal(err)
	}
	if err := state.SetCredential(state.MachineKey, "dbm_test"); err != nil {
		t.Fatal(err)
	}
}

func kept(t *testing.T, name string) string {
	t.Helper()
	v, _ := state.Credential(state.BoardSecret("shop", name))
	return v
}

func TestSetBoardSecretsAsksForWhatIsMissingAndReadsFiles(t *testing.T) {
	pairedWith(t, []board.BoardView{
		{ProjectID: "shop", Linked: true, Profile: &board.Profile{Secrets: []board.BoardSecret{
			{Name: "NPM_TOKEN", Note: "publishes the package"},
			{Name: "SIGNING_KEY", As: board.SecretFile},
			{Name: "DEPLOY_TOKEN"},
			{Name: "OLD_KEY"},
		}}},
		{ProjectID: "blog", Linked: false, Profile: &board.Profile{Secrets: []board.BoardSecret{{Name: "NOT_HERE"}}}},
	})
	if err := state.SetBoardSecret("shop", "OLD_KEY", "old_value_123"); err != nil {
		t.Fatal(err)
	}
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	const pem = "-----BEGIN KEY-----\nMIIEvQIBADANBgkq\n-----END KEY-----\n"
	pemPath := filepath.Join(t.TempDir(), "signing.pem")
	if err := os.WriteFile(pemPath, []byte(pem), 0o600); err != nil {
		t.Fatal(err)
	}
	// A token kept in a file today, ending in a line break as files do.
	if err := os.WriteFile(filepath.Join(home, "deploy.token"), []byte("deploy_value_456\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	s := &scripted{confirm: true, answers: []string{
		"x7q2zk",            // NPM_TOKEN: too short, asked again
		"npm_typed_value_1", // NPM_TOKEN
		"@" + pemPath,       // SIGNING_KEY, several lines, from a file
		"@~/deploy.token",   // DEPLOY_TOKEN, from a file under the home folder
		"-",                 // OLD_KEY: removed
	}}
	if err := SetBoardSecrets(context.Background(), ui.NewRemote(s)); err != nil {
		t.Fatal(err)
	}

	if got := kept(t, "NPM_TOKEN"); got != "npm_typed_value_1" {
		t.Errorf("NPM_TOKEN = %q", got)
	}
	if got := kept(t, "SIGNING_KEY"); got != pem {
		t.Errorf("SIGNING_KEY = %q, want the file as it is", got)
	}
	if got := kept(t, "DEPLOY_TOKEN"); got != "deploy_value_456" {
		t.Errorf("DEPLOY_TOKEN = %q, want the file's one line without its line break", got)
	}
	if got := kept(t, "OLD_KEY"); got != "" {
		t.Errorf("OLD_KEY was not removed: %q", got)
	}
	if listed, _ := state.StoredBoardSecrets(); len(listed) != 3 {
		t.Errorf("secrets.json lists %+v", listed)
	}
	if len(s.asked) != 5 || !strings.HasPrefix(s.asked[0], "NPM_TOKEN, environment variable (not set") || !strings.HasPrefix(s.asked[2], "SIGNING_KEY, file (not set") {
		t.Errorf("asked %q", s.asked)
	}
	said := strings.Join(s.events, "\n")
	if !strings.Contains(said, "NPM_TOKEN is shorter than 8 characters") || !strings.Contains(said, "publishes the package") {
		t.Errorf("said:\n%s", said)
	}
	for _, value := range []string{"x7q2zk", "npm_typed_value_1", "MIIEvQIBADANBgkq", "deploy_value_456", "old_value_123"} {
		if strings.Contains(said, value) {
			t.Errorf("a value was shown: %s", value)
		}
	}
	if strings.Contains(said, "NOT_HERE") {
		t.Error("asked about a board this machine does not work")
	}
}

func TestSetBoardSecretsDoesNotShowFailedFileInputs(t *testing.T) {
	pairedWith(t, []board.BoardView{{ProjectID: "shop", Linked: true, Profile: &board.Profile{Secrets: []board.BoardSecret{{Name: "NPM_TOKEN"}}}}})
	t.Setenv("HOME", "")
	t.Setenv("USERPROFILE", "")
	dir := t.TempDir()
	missing := filepath.Join(dir, "secret-value-in-place-of-a-path")
	unreadable := filepath.Join(dir, "secret-directory")
	if err := os.Mkdir(unreadable, 0o700); err != nil {
		t.Fatal(err)
	}
	file := filepath.Join(dir, "token")
	const value = "@literal-secret-value"
	if err := os.WriteFile(file, []byte(value), 0o600); err != nil {
		t.Fatal(err)
	}
	s := &scripted{answers: []string{"@" + missing, "@" + unreadable, "@~/secret-home-path", "@" + file}}
	if err := SetBoardSecrets(context.Background(), ui.NewRemote(s)); err != nil {
		t.Fatal(err)
	}
	if len(s.asked) != 4 || kept(t, "NPM_TOKEN") != value {
		t.Fatal("the CLI should re-prompt on file errors and preserve a leading @ read from a file")
	}
	said := strings.Join(s.events, "\n")
	for _, hidden := range []string{filepath.Base(missing), filepath.Base(unreadable), "secret-home-path", value} {
		if strings.Contains(said, hidden) {
			t.Error("the CLI echoed a secret input")
		}
	}
	if !strings.Contains(said, "check the path after @") || !strings.Contains(said, "use an absolute path after @") || !strings.Contains(said, "For a value that starts with @, put the value in a file") {
		t.Error("the CLI should explain the file input and how to enter a leading @")
	}
}

func TestSetBoardSecretsKeepsWhatIsSetUnlessAsked(t *testing.T) {
	pairedWith(t, []board.BoardView{{ProjectID: "shop", Linked: true, Profile: &board.Profile{Secrets: []board.BoardSecret{{Name: "NPM_TOKEN"}}}}})
	if err := state.SetBoardSecret("shop", "NPM_TOKEN", "npm_kept_value_1"); err != nil {
		t.Fatal(err)
	}
	s := &scripted{confirm: false}
	if err := SetBoardSecrets(context.Background(), ui.NewRemote(s)); err != nil {
		t.Fatal(err)
	}
	if len(s.asked) != 0 || kept(t, "NPM_TOKEN") != "npm_kept_value_1" {
		t.Fatalf("asked %q; kept %q", s.asked, kept(t, "NPM_TOKEN"))
	}

	// Asked, and Enter keeps it.
	s = &scripted{confirm: true, answers: []string{""}}
	if err := SetBoardSecrets(context.Background(), ui.NewRemote(s)); err != nil {
		t.Fatal(err)
	}
	if kept(t, "NPM_TOKEN") != "npm_kept_value_1" {
		t.Fatal("Enter did not keep it")
	}
}

func TestSetBoardSecretsReplacesLegacyPaddedFiles(t *testing.T) {
	pairedWith(t, []board.BoardView{{ProjectID: "shop", Linked: true, Profile: &board.Profile{Secrets: []board.BoardSecret{{Name: "CERT", As: board.SecretFile}}}}})
	const padded, valid = "old1234\n", "new12345\n"
	if err := state.SetBoardSecret("shop", "CERT", padded); err != nil {
		t.Fatal(err)
	}
	scratch := t.TempDir()
	path := filepath.Join(scratch, "secret.txt")
	if err := os.WriteFile(path, []byte("bad1234\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	s := &scripted{answers: []string{"@" + path, ""}}
	if err := SetBoardSecrets(context.Background(), ui.NewRemote(s)); err != nil {
		t.Fatal(err)
	}
	if len(s.asked) != 2 || !strings.Contains(s.asked[0], "needs replacement") || kept(t, "CERT") != padded {
		t.Fatal("the local CLI should prompt for a replacement and keep the stored value on refusal")
	}
	if err := os.WriteFile(path, []byte(valid), 0o600); err != nil {
		t.Fatal(err)
	}
	s = &scripted{answers: []string{"@" + path}}
	if err := SetBoardSecrets(context.Background(), ui.NewRemote(s)); err != nil {
		t.Fatal(err)
	}
	if kept(t, "CERT") != valid {
		t.Fatal("the local CLI should keep the replacement with its newline")
	}
}

func TestSetBoardSecretsNeedsAPerson(t *testing.T) {
	err := SetBoardSecrets(context.Background(), &ui.UI{Out: io.Discard})
	if err == nil || !strings.Contains(err.Error(), "run it in a terminal") {
		t.Fatalf("err = %v", err)
	}
}

func TestSecretInputRefusesAFileTooLargeToBeASecret(t *testing.T) {
	path := filepath.Join(t.TempDir(), "huge")
	if err := os.WriteFile(path, []byte(strings.Repeat("a", maxSecretFileBytes+1)), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := secretInput(board.BoardSecret{Name: "CERT", As: board.SecretFile}, "@"+path); err == nil || !strings.Contains(err.Error(), "holds more than CERT can") || strings.Contains(err.Error(), path) {
		t.Fatalf("err = %v", err)
	}
	if v, err := secretInput(board.BoardSecret{Name: "CERT"}, "typed_value"); err != nil || v != "typed_value" {
		t.Fatalf("a typed value: %q, %v", v, err)
	}
}
