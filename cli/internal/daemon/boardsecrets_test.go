package daemon

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"log"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/altlimit/dutyboard/cli/internal/board"
	"github.com/altlimit/dutyboard/cli/internal/seal"
	"github.com/altlimit/dutyboard/cli/internal/state"
)

// secretsBoardServer is a board as a daemon storing secrets sees it: the links /machine/me answers,
// the requests waiting with their sealed input, and everything the daemon sent it.
type secretsBoardServer struct {
	mu       sync.Mutex
	links    []board.BoardView
	requests []board.Request
	down     bool // /machine/me fails
	sent     []string
	reports  []map[string]any
	notices  []string
}

func (f *secretsBoardServer) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	body, _ := io.ReadAll(r.Body)
	f.mu.Lock()
	defer f.mu.Unlock()
	f.sent = append(f.sent, r.URL.Path+" "+string(body))
	var in map[string]any
	_ = json.Unmarshal(body, &in)
	switch r.URL.Path {
	case "/machine/me":
		if f.down {
			w.WriteHeader(http.StatusServiceUnavailable)
			_, _ = w.Write([]byte(`{"error":{"message":"unavailable"}}`))
			return
		}
		_ = json.NewEncoder(w).Encode(board.Me{Links: f.links, Requests: f.requests})
		return
	case "/machine/request/report":
		if in["status"] == "done" || in["status"] == "failed" {
			f.reports = append(f.reports, in)
		}
	case "/machine/state":
		notice, _ := in["notice"].(string)
		f.notices = append(f.notices, notice)
	}
	_, _ = w.Write([]byte(`{"ok":true}`))
}

func (f *secretsBoardServer) set(links []board.BoardView, requests ...board.Request) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.links, f.requests = links, requests
}

func (f *secretsBoardServer) lastReport() map[string]any {
	f.mu.Lock()
	defer f.mu.Unlock()
	if len(f.reports) == 0 {
		return nil
	}
	return f.reports[len(f.reports)-1]
}

func (f *secretsBoardServer) everythingSent() string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return strings.Join(f.sent, "\n")
}

// syncBuffer is a log both a test and the daemon's goroutines write to.
type syncBuffer struct {
	mu sync.Mutex
	b  bytes.Buffer
}

func (s *syncBuffer) Write(p []byte) (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.b.Write(p)
}

func (s *syncBuffer) String() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.b.String()
}

func secretsDaemon(t *testing.T, handler http.Handler) (*Daemon, *syncBuffer) {
	t.Helper()
	t.Setenv("DUTYBOARD_HOME", t.TempDir())
	t.Setenv("DUTYBOARD_NO_KEYRING", "1")
	srv := httptest.NewServer(handler)
	t.Cleanup(srv.Close)
	logs := &syncBuffer{}
	return &Daemon{
		opt:        Options{Config: &state.Config{}},
		api:        board.New(srv.URL, "key"),
		log:        log.New(logs, "", 0),
		views:      map[string]board.BoardView{},
		workspaces: map[string]string{},
		inputs:     map[string]chan struct{}{},
		access:     map[string]accessCheck{},
		reported:   map[string]string{},
		reportedAt: map[string]time.Time{},
		problems:   map[string]string{},
		notices:    map[string]string{},
		polled:     map[string]board.PollBoard{},
	}, logs
}

func declaring(id string, secrets ...board.BoardSecret) board.BoardView {
	return board.BoardView{ProjectID: id, Profile: &board.Profile{Secrets: secrets}}
}

func boardSecret(t *testing.T, boardID, name string) string {
	t.Helper()
	v, err := state.Credential(state.BoardSecret(boardID, name))
	if err != nil && err != state.ErrNoCredential {
		t.Fatal(err)
	}
	return v
}

// sealFor seals a board_secrets envelope to this machine's key, as the console does.
func sealFor(t *testing.T, secrets ...boardSecretValue) string {
	t.Helper()
	pub, err := seal.PublicKey()
	if err != nil {
		t.Fatal(err)
	}
	plain, _ := json.Marshal(sealedBoardSecrets{Version: 1, Secrets: secrets})
	envelope, err := seal.Seal(pub, plain)
	if err != nil {
		t.Fatal(err)
	}
	return envelope
}

func TestBoardSecretsSealedInTheConsoleAreStoredAndReplaced(t *testing.T) {
	f := &secretsBoardServer{}
	d, logs := secretsDaemon(t, f)
	ctx := context.Background()
	shop := declaring("shop", board.BoardSecret{Name: "NPM_TOKEN"}, board.BoardSecret{Name: "SIGNING_KEY", As: board.SecretFile})
	f.set([]board.BoardView{shop})
	if err := d.refresh(ctx); err != nil {
		t.Fatal(err)
	}

	const token, pem = "npm_firstvalue123", "abcd1234\n"
	f.set([]board.BoardView{shop}, board.Request{RequestID: "req_1", Kind: "board_secrets", Status: "running",
		Input: sealFor(t, boardSecretValue{"shop", "NPM_TOKEN", token}, boardSecretValue{"shop", "SIGNING_KEY", pem})})
	d.workSecrets(ctx, board.Request{RequestID: "req_1", Kind: "board_secrets"})

	if got := boardSecret(t, "shop", "NPM_TOKEN"); got != token {
		t.Fatalf("NPM_TOKEN read back as %q", got)
	}
	if got := boardSecret(t, "shop", "SIGNING_KEY"); got != pem {
		t.Fatal("SIGNING_KEY did not read back as sent")
	}
	if listed, _ := state.StoredBoardSecrets(); len(listed) != 2 {
		t.Fatalf("listed in secrets.json: %+v", listed)
	}
	rep := f.lastReport()
	if rep == nil || rep["status"] != "done" || rep["result"] != "stored board secrets NPM_TOKEN, SIGNING_KEY for shop" {
		t.Fatalf("reported %v", rep)
	}

	// Sent again with a new value: the new one is what is kept.
	const rotated = "npm_rotatedvalue456"
	f.set([]board.BoardView{shop}, board.Request{RequestID: "req_2", Kind: "board_secrets", Status: "running",
		Input: sealFor(t, boardSecretValue{"shop", "NPM_TOKEN", rotated})})
	d.workSecrets(ctx, board.Request{RequestID: "req_2", Kind: "board_secrets"})
	if got := boardSecret(t, "shop", "NPM_TOKEN"); got != rotated {
		t.Fatalf("after replacing, NPM_TOKEN is %q", got)
	}

	for _, value := range []string{token, rotated, strings.TrimSpace(pem)} {
		if strings.Contains(f.everythingSent(), value) {
			t.Fatalf("a value was sent to the board")
		}
		if strings.Contains(logs.String(), value) {
			t.Fatalf("a value is in the daemon's log:\n%s", logs.String())
		}
	}
}

func TestAnExistingProxySecretCanBeStoredAndGranted(t *testing.T) {
	f := &secretsBoardServer{}
	d, _ := secretsDaemon(t, f)
	ctx := context.Background()
	const name, value = "HTTPS_PROXY", "http://proxy.example.invalid:8080"
	shop := declaring("shop", board.BoardSecret{Name: name})
	f.set([]board.BoardView{shop}, board.Request{
		RequestID: "req_proxy", Kind: "board_secrets", Status: "running",
		Input: sealFor(t, boardSecretValue{"shop", name, value}),
	})
	d.workSecrets(ctx, board.Request{RequestID: "req_proxy", Kind: "board_secrets"})
	if rep := f.lastReport(); rep == nil || rep["status"] != "done" {
		t.Fatalf("store report = %v", rep)
	}
	d.tokens = map[string]*Run{"proxy-run": {Board: "shop", Kind: "work", Token: "proxy-run"}}
	grant, err := d.Secrets(ctx, "proxy-run", []string{name})
	if err != nil {
		t.Fatal(err)
	}
	if len(grant.Secrets) != 1 || grant.Secrets[0].Name != name || grant.Secrets[0].Value != value {
		t.Fatal("the legacy secret was not granted")
	}
}

func TestABoardSecretsRequestIsRefusedWholeForOneBadEntry(t *testing.T) {
	f := &secretsBoardServer{}
	d, logs := secretsDaemon(t, f)
	ctx := context.Background()
	shop := declaring("shop", board.BoardSecret{Name: "NPM_TOKEN"})
	f.set([]board.BoardView{shop})
	if err := d.refresh(ctx); err != nil {
		t.Fatal(err)
	}
	const misplacedName, misplacedBoard, value = "ABCDEFGHIJKLMNOPQRST", "ab0123456789ef", "aws_undeclared999"
	f.set([]board.BoardView{shop}, board.Request{RequestID: "req_1", Kind: "board_secrets", Status: "running",
		Input: sealFor(t, boardSecretValue{"shop", "NPM_TOKEN", "npm_goodvalue123"}, boardSecretValue{"shop", misplacedName, value}, boardSecretValue{misplacedBoard, "NPM_TOKEN", value})})
	d.workSecrets(ctx, board.Request{RequestID: "req_1", Kind: "board_secrets"})

	rep := f.lastReport()
	if rep == nil || rep["status"] != "failed" || !strings.Contains(rep["result"].(string), "undeclared secrets for shop, an unlinked board") {
		t.Fatalf("reported %v", rep)
	}
	if boardSecret(t, "shop", "NPM_TOKEN") != "" || boardSecret(t, "shop", misplacedName) != "" || boardSecret(t, misplacedBoard, "NPM_TOKEN") != "" {
		t.Fatal("something was stored from a request that was refused")
	}
	for _, hidden := range []string{misplacedName, misplacedBoard, value} {
		if strings.Contains(logs.String(), hidden) || strings.Contains(f.everythingSent(), hidden) {
			t.Fatal("a refused value was logged or sent")
		}
	}
}

func TestBoardSecretsToStoreRefusals(t *testing.T) {
	links := []board.BoardView{
		declaring("shop", board.BoardSecret{Name: "NPM_TOKEN"}, board.BoardSecret{Name: "CERT", As: board.SecretFile}),
		{ProjectID: "no-profile"},
	}
	envelope := func(secrets ...boardSecretValue) []byte {
		b, _ := json.Marshal(sealedBoardSecrets{Version: 1, Secrets: secrets})
		return b
	}
	long := strings.Repeat("x", board.MaxEnvSecretChars+1)
	for name, tc := range map[string]struct {
		plain []byte
		want  string
	}{
		"an undeclared name":         {envelope(boardSecretValue{"shop", "OTHER_TOKEN", "value-12345"}), "undeclared secrets for shop"},
		"another board's name":       {envelope(boardSecretValue{"blog", "NPM_TOKEN", "value-12345"}), "undeclared secrets for an unlinked board"},
		"a board with no profile":    {envelope(boardSecretValue{"no-profile", "NPM_TOKEN", "value-12345"}), "undeclared secrets for no-profile"},
		"a short value":              {envelope(boardSecretValue{"shop", "NPM_TOKEN", "x7q2zk"}), "shorter than 8"},
		"a padded short env value":   {envelope(boardSecretValue{"shop", "NPM_TOKEN", " x7q2zkk "}), "shorter than 8"},
		"a padded short file":        {envelope(boardSecretValue{"shop", "CERT", "x7q2zkk\n"}), "shorter than 8"},
		"a whitespace-only file":     {envelope(boardSecretValue{"shop", "CERT", " \t\r\n \t\r\n"}), "shorter than 8"},
		"a file with a NUL":          {envelope(boardSecretValue{"shop", "CERT", "x7q2zkk\x00\n"}), "NUL"},
		"an over-long value":         {envelope(boardSecretValue{"shop", "NPM_TOKEN", long}), "one line of at most 8192"},
		"several lines in env":       {envelope(boardSecretValue{"shop", "NPM_TOKEN", "first-line\nsecond-line"}), "one line"},
		"an over-long file":          {envelope(boardSecretValue{"shop", "CERT", strings.Repeat("c", board.MaxFileSecretChars+1)}), "longer than 16384"},
		"the same name twice":        {envelope(boardSecretValue{"shop", "NPM_TOKEN", "value-12345"}, boardSecretValue{"shop", "NPM_TOKEN", "value-67890"}), "NPM_TOKEN for shop was sent twice"},
		"nothing":                    {envelope(), "no secrets were sent"},
		"a newer envelope":           {[]byte(`{"v":2,"secrets":[]}`), "update it"},
		"not what the console makes": {[]byte(`npm_plainvalue123`), "update it"},
		// A console that put the value where the name or the board goes.
		"a value as the name":  {envelope(boardSecretValue{"shop", "npm_value_in_name", "NPM_TOKEN"}), "undeclared secrets for shop"},
		"a value as the board": {envelope(boardSecretValue{"ghp_ValueInBoard/x", "NPM_TOKEN", "value-12345"}), "undeclared secrets for an unlinked board"},
	} {
		_, err := boardSecretsToStore(links, tc.plain)
		if err == nil || !strings.Contains(err.Error(), tc.want) {
			t.Errorf("%s: err = %v, want it to say %q", name, err, tc.want)
			continue
		}
		for _, value := range []string{"value-12345", "first-line", "x7q2zk", "npm_plainvalue123", long[:100], "npm_value_in_name", "ghp_ValueInBoard"} {
			if strings.Contains(err.Error(), value) {
				t.Errorf("%s: the refusal repeats a value: %v", name, err)
			}
		}
	}

	got, err := boardSecretsToStore(links, envelope(boardSecretValue{"shop", "CERT", "-----BEGIN-----\nabc\n-----END-----\n"}))
	if err != nil || len(got) != 1 {
		t.Fatalf("a file of several lines: %+v, %v", got, err)
	}
}

func TestANameDeclaredSinceTheLastRefreshIsTaken(t *testing.T) {
	f := &secretsBoardServer{}
	d, _ := secretsDaemon(t, f)
	ctx := context.Background()
	f.set([]board.BoardView{declaring("shop")})
	if err := d.refresh(ctx); err != nil {
		t.Fatal(err)
	}
	// The owner names it and sends its value before this machine has heard of the change.
	f.set([]board.BoardView{declaring("shop", board.BoardSecret{Name: "NPM_TOKEN"})}, board.Request{RequestID: "req_1",
		Kind: "board_secrets", Status: "running", Input: sealFor(t, boardSecretValue{"shop", "NPM_TOKEN", "npm_newly_named_1"})})
	d.workSecrets(ctx, board.Request{RequestID: "req_1", Kind: "board_secrets"})
	if rep := f.lastReport(); rep == nil || rep["status"] != "done" {
		t.Fatalf("reported %v", rep)
	}
	if boardSecret(t, "shop", "NPM_TOKEN") != "npm_newly_named_1" {
		t.Fatal("not stored")
	}
}

func TestBoardSecretsAreForgottenOnlyAfterARefreshThatWorked(t *testing.T) {
	f := &secretsBoardServer{}
	d, logs := secretsDaemon(t, f)
	ctx := context.Background()
	for _, s := range []state.StoredSecret{{Board: "shop", Name: "NPM_TOKEN"}, {Board: "shop", Name: "OLD_TOKEN"}, {Board: "blog", Name: "API_KEY"}, {Board: "limbo", Name: "LIMBO_KEY"}} {
		if err := state.SetBoardSecret(s.Board, s.Name, "value-of-"+s.Name); err != nil {
			t.Fatal(err)
		}
	}

	// The board cannot be reached: it says nothing about what the boards name, so nothing goes.
	f.mu.Lock()
	f.down = true
	f.mu.Unlock()
	if err := d.refresh(ctx); err == nil {
		t.Fatal("the refresh did not fail")
	}
	if listed, _ := state.StoredBoardSecrets(); len(listed) != 4 || boardSecret(t, "blog", "API_KEY") == "" {
		t.Fatalf("a failed refresh forgot secrets: %+v", listed)
	}

	// It answers: shop dropped OLD_TOKEN, blog is no longer linked, limbo's settings did not come.
	f.mu.Lock()
	f.down = false
	f.mu.Unlock()
	f.set([]board.BoardView{declaring("shop", board.BoardSecret{Name: "NPM_TOKEN"}), {ProjectID: "limbo"}})
	if err := d.refresh(ctx); err != nil {
		t.Fatal(err)
	}
	if boardSecret(t, "shop", "NPM_TOKEN") == "" || boardSecret(t, "limbo", "LIMBO_KEY") == "" {
		t.Fatal("a secret a board still names, or one whose board's profile is unknown, was forgotten")
	}
	if boardSecret(t, "shop", "OLD_TOKEN") != "" {
		t.Fatal("a secret its board stopped naming is still kept")
	}
	if boardSecret(t, "blog", "API_KEY") != "" {
		t.Fatal("a secret of a board no longer linked is still kept")
	}
	listed, _ := state.StoredBoardSecrets()
	if len(listed) != 2 {
		t.Fatalf("secrets.json still lists %+v", listed)
	}
	said := logs.String()
	if !strings.Contains(said, "OLD_TOKEN for shop (its board no longer names it)") || !strings.Contains(said, "API_KEY for blog (its board is no longer linked") {
		t.Fatalf("the log does not name what was forgotten:\n%s", said)
	}
	if strings.Contains(said, "value-of-") {
		t.Fatalf("a value is in the log:\n%s", said)
	}
	if !d.readiness.due {
		t.Fatal("forgetting secrets did not ask for the checklist to be sent again")
	}
}

func TestAValueSecretsJSONLostIsListedAgainAndCanBeForgotten(t *testing.T) {
	f := &secretsBoardServer{}
	d, _ := secretsDaemon(t, f)
	ctx := context.Background()
	// A legacy value is still eligible for cleanup even when it has lost its index entry.
	if err := state.SetCredential(state.BoardSecret("shop", "NPM_TOKEN"), " old1234 "); err != nil {
		t.Fatal(err)
	}
	f.set([]board.BoardView{declaring("shop", board.BoardSecret{Name: "NPM_TOKEN"})})
	if err := d.refresh(ctx); err != nil {
		t.Fatal(err)
	}
	if listed, _ := state.StoredBoardSecrets(); len(listed) != 1 || listed[0].Name != "NPM_TOKEN" {
		t.Fatalf("not listed again: %+v", listed)
	}
	f.set([]board.BoardView{declaring("shop")})
	if err := d.refresh(ctx); err != nil {
		t.Fatal(err)
	}
	if boardSecret(t, "shop", "NPM_TOKEN") != "" {
		t.Fatal("once listed again, it was still not forgotten")
	}
}

func TestMissingBoardSecretsAreANoticeThatFitsNeverAProblem(t *testing.T) {
	f := &secretsBoardServer{}
	d, _ := secretsDaemon(t, f)
	d.me = &board.Me{}
	var secrets []board.BoardSecret
	for _, n := range []string{"FIRST", "SECOND", "THIRD", "FOURTH", "FIFTH", "SIXTH", "SEVENTH", "EIGHTH"} {
		secrets = append(secrets, board.BoardSecret{Name: n + "_VERY_LONG_SECRET_NAME_FOR_A_SERVICE"})
	}
	v := declaring("shop", secrets...)
	v.Profile.Workspace = "files" // nothing to clone
	d.views["shop"] = v
	if err := state.SetBoardSecret("shop", "FIRST_VERY_LONG_SECRET_NAME_FOR_A_SERVICE", "value-of-first"); err != nil {
		t.Fatal(err)
	}

	d.ensureWorkspaces(context.Background())
	notice := d.notices["shop"]
	if !strings.HasPrefix(notice, "board secrets not set on this machine (set them from the console, or run `dutyboard --secrets` on it): SECOND_") {
		t.Fatalf("notice = %q", notice)
	}
	if strings.Contains(notice, "FIRST_") {
		t.Fatalf("a secret that is set is in the notice: %q", notice)
	}
	if n := utf8.RuneCountInString(notice); n > maxNotice {
		t.Fatalf("the notice is %d characters; the board refuses the report over %d", n, maxNotice)
	}
	if strings.Contains(d.problems["shop"], "secret") {
		t.Fatalf("missing board secrets stop the board: %q", d.problems["shop"])
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	if len(f.notices) == 0 || f.notices[len(f.notices)-1] != notice {
		t.Fatalf("the notice was not reported: %v", f.notices)
	}
}

func TestBoardSecretValuesAreTheBoardsAndItsMCPServers(t *testing.T) {
	f := &secretsBoardServer{}
	secretsDaemon(t, f)
	v := shopBoard()
	v.Profile.Secrets = []board.BoardSecret{{Name: "NPM_TOKEN"}, {Name: "UNSET_TOKEN"}}
	for name, value := range map[string]string{
		state.BoardSecret("shop", "NPM_TOKEN"):        "npm_value12345",
		state.BoardSecret("shop", "DROPPED_TOKEN"):    "kept_but_undeclared",
		state.MCPSecret("shop", "mail", "MAIL_TOKEN"): "mail_value12345",
		state.BoardSecret("blog", "NPM_TOKEN"):        "another_boards_value",
	} {
		if err := state.SetCredential(name, value); err != nil {
			t.Fatal(err)
		}
	}
	got := boardSecretValues(v)
	want := []secretValue{{"NPM_TOKEN", "npm_value12345"}, {"mail/MAIL_TOKEN", "mail_value12345"}}
	if len(got) != len(want) || got[0] != want[0] || got[1] != want[1] {
		t.Fatalf("boardSecretValues = %+v, want %+v", got, want)
	}
	if boardSecretValues(board.BoardView{ProjectID: "shop"}) != nil {
		t.Fatal("a board with no profile has values")
	}
}
