package withsecrets

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"os/signal"
	"path/filepath"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/altlimit/dutyboard/cli/internal/localmcp"
)

const (
	apiKey   = "api-key-value-0123456789"
	certPEM  = "-----BEGIN CERTIFICATE-----\nMIIBszCCAVmgAwIBAgIUQ2VydGlmaWNhdGU\n-----END CERTIFICATE-----\n"
	other    = "other-value-not-given-42"
	runToken = "run-token-for-these-tests-0123"
)

var values = []string{apiKey, certPEM, "MIIBszCCAVmgAwIBAgIUQ2VydGlmaWNhdGU", other, runToken}

// The test binary is also the command the wrapper starts: with WITHSECRETS_HELPER set it does what
// that names, instead of running the tests.
func TestMain(m *testing.M) {
	if os.Getenv("WITHSECRETS_AS_WRAPPER") != "" {
		// The wrapper itself, as a process of its own with real signals. The command it starts must not
		// be the wrapper again.
		_ = os.Unsetenv("WITHSECRETS_AS_WRAPPER")
		args := os.Args[1:]
		if len(args) > 0 && args[0] == "with-secrets" {
			args = args[1:]
		}
		os.Exit(Main(args))
	}
	switch os.Getenv("WITHSECRETS_HELPER") {
	case "report":
		os.Exit(reportAndPrint())
	case "wait":
		os.Exit(waitToBeStopped())
	}
	os.Exit(m.Run())
}

// report is what the command saw, written where only the test reads it.
type report struct {
	Args     []string `json:"args"`
	APIKey   string   `json:"api_key"`
	CertPath string   `json:"cert_path"`
	CertMode string   `json:"cert_mode"`
	DirMode  string   `json:"dir_mode"`
	Cert     string   `json:"cert"`
	Mark     string   `json:"mark"`
}

// reportAndPrint records what the command was given, then prints every value — the one in a split
// write too — copies its stdin to its stdout, and exits with $HELPER_EXIT.
func reportAndPrint() int {
	r := report{Args: os.Args[1:], APIKey: os.Getenv("API_KEY"), CertPath: os.Getenv("CERT"), Mark: os.Getenv("DUTYBOARD_RUN_TOKEN")}
	if info, err := os.Stat(r.CertPath); err == nil {
		r.CertMode = info.Mode().Perm().String()
	}
	if info, err := os.Stat(filepath.Dir(r.CertPath)); err == nil {
		r.DirMode = info.Mode().Perm().String()
	}
	cert, _ := os.ReadFile(r.CertPath)
	r.Cert = string(cert)
	b, _ := json.Marshal(r)
	_ = os.WriteFile(os.Getenv("HELPER_REPORT"), b, 0o600)

	fmt.Printf("env: %s\n", r.APIKey)
	fmt.Printf("file: %s\n", strings.TrimSpace(r.Cert))
	fmt.Printf("other: %s\n", other)
	fmt.Printf("token: %s\n", r.Mark)
	fmt.Print("split: " + r.APIKey[:6])
	time.Sleep(50 * time.Millisecond)
	fmt.Print(r.APIKey[6:] + "\n")
	fmt.Print("stdin: ")
	_, _ = io.Copy(os.Stdout, os.Stdin)
	fmt.Fprintf(os.Stderr, "err: %s\n", r.APIKey)
	code, _ := strconv.Atoi(os.Getenv("HELPER_EXIT"))
	return code
}

// waitToBeStopped says where its file secret is, then waits to be stopped. With $HELPER_ON_TERM it
// catches SIGTERM, writes there whether its file secret went while it was stopping, and exits 3.
func waitToBeStopped() int {
	cert := os.Getenv("CERT")
	onTerm := os.Getenv("HELPER_ON_TERM")
	term := make(chan os.Signal, 1)
	if onTerm != "" {
		signal.Notify(term, syscall.SIGTERM)
	}
	_ = os.WriteFile(os.Getenv("HELPER_READY"), []byte(cert), 0o600)
	select {
	case <-term:
	case <-time.After(30 * time.Second):
		return 0
	}
	seen := "there"
	for deadline := time.Now().Add(5 * time.Second); time.Now().Before(deadline); time.Sleep(10 * time.Millisecond) {
		if _, err := os.Stat(cert); errors.Is(err, os.ErrNotExist) {
			seen = "gone"
			break
		}
	}
	_ = os.WriteFile(onTerm, []byte(seen), 0o600)
	return 3
}

// daemon answers the bridge as the daemon would for a session on a board declaring API_KEY and CERT
// (a file), with one more value it masks but does not give. dir is the session's folder for file
// secrets; answer, when set, is what it answers instead.
type daemon struct {
	mu     sync.Mutex
	asked  [][]string
	dir    string
	answer func(names []string) *localmcp.Grant
}

func (*daemon) MCP(context.Context, string, string, json.RawMessage) (json.RawMessage, error) {
	return nil, nil
}
func (*daemon) MCPProxy(context.Context, string, string, json.RawMessage) (json.RawMessage, error) {
	return nil, nil
}
func (*daemon) Reload()                              {}
func (*daemon) Stop()                                {}
func (*daemon) Accept(string)                        {}
func (*daemon) Notes(context.Context, string) string { return "" }

func (d *daemon) Secrets(_ context.Context, token string, names []string) (*localmcp.Grant, error) {
	d.mu.Lock()
	d.asked = append(d.asked, names)
	d.mu.Unlock()
	if token != runToken {
		return nil, errors.New("this is not a session the dutyboard daemon is running")
	}
	if d.answer != nil {
		return d.answer(names), nil
	}
	grant := &localmcp.Grant{Mask: []localmcp.Masked{
		{Label: "API_KEY", Value: apiKey}, {Label: "CERT", Value: certPEM},
		{Label: "OTHER", Value: other}, {Label: "DUTYBOARD_RUN_TOKEN", Value: runToken},
	}}
	for _, name := range names {
		switch name {
		case "API_KEY":
			grant.Secrets = append(grant.Secrets, localmcp.Secret{Name: name, As: "env", Value: apiKey})
		case "CERT":
			grant.Secrets = append(grant.Secrets, localmcp.Secret{Name: name, As: "file", Value: certPEM})
			grant.Dir = d.dir
		default:
			return nil, fmt.Errorf("board shop declares no secret %s; it declares API_KEY, CERT", name)
		}
	}
	return grant, nil
}

func (d *daemon) calls() int {
	d.mu.Lock()
	defer d.mu.Unlock()
	return len(d.asked)
}

// session is a session the daemon started, as the daemon starts one: given the bridge's address and its
// run token, and not the daemon's home, which is somewhere else.
func session(t *testing.T) *daemon {
	t.Helper()
	t.Setenv("DUTYBOARD_HOME", t.TempDir())
	d := &daemon{dir: filepath.Join(t.TempDir(), "secrets")}
	if err := os.Mkdir(d.dir, 0o700); err != nil {
		t.Fatal(err)
	}
	b, err := localmcp.Listen("test")
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	go func() { _ = b.Serve(ctx, d) }()
	t.Setenv("DUTYBOARD_HOME", t.TempDir())
	t.Setenv(localmcp.BridgeEnv, b.Addr())
	t.Setenv("DUTYBOARD_RUN_TOKEN", runToken)
	return d
}

// closedAddress is a loopback address nothing listens at.
func closedAddress(t *testing.T) string {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	addr := ln.Addr().String()
	ln.Close()
	return addr
}

type result struct {
	code           int
	stdout, stderr string
}

func wrap(stdin string, signals <-chan os.Signal, args ...string) result {
	var stdout, stderr bytes.Buffer
	code := Run(args, strings.NewReader(stdin), &stdout, &stderr, signals)
	return result{code, stdout.String(), stderr.String()}
}

func assertNoValue(t *testing.T, where, text string) {
	t.Helper()
	for _, v := range values {
		if strings.Contains(text, v) {
			t.Fatalf("a value is in %s:\n%s", where, text)
		}
	}
}

func TestTheCommandGetsItsSecretsAndPrintsThemMasked(t *testing.T) {
	d := session(t)
	reportPath := filepath.Join(t.TempDir(), "report.json")
	t.Setenv("WITHSECRETS_HELPER", "report")
	t.Setenv("HELPER_REPORT", reportPath)
	t.Setenv("HELPER_EXIT", "7")
	t.Setenv("API_KEY", "what-the-session-had-before")

	res := wrap("hello from stdin\n", nil, "API_KEY", "CERT", "--", os.Args[0], "plain-arg", "an arg with spaces")

	if res.code != 7 {
		t.Fatalf("exit code %d, want the command's 7; stderr:\n%s", res.code, res.stderr)
	}
	for _, want := range []string{
		"env: [secret:API_KEY]\n",
		"file: [secret:CERT]\n",
		"other: [secret:OTHER]\n",
		"token: [secret:DUTYBOARD_RUN_TOKEN]\n",
		"split: [secret:API_KEY]\n",
		"stdin: hello from stdin\n",
	} {
		if !strings.Contains(res.stdout, want) {
			t.Errorf("stdout lacks %q:\n%s", want, res.stdout)
		}
	}
	if res.stderr != "err: [secret:API_KEY]\n" {
		t.Errorf("stderr is %q", res.stderr)
	}
	assertNoValue(t, "stdout", res.stdout)
	assertNoValue(t, "stderr", res.stderr)

	b, err := os.ReadFile(reportPath)
	if err != nil {
		t.Fatal(err)
	}
	var r report
	if err := json.Unmarshal(b, &r); err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(r.Args, []string{"plain-arg", "an arg with spaces"}) {
		t.Errorf("the command's arguments were %q", r.Args)
	}
	assertNoValue(t, "the command's arguments", strings.Join(r.Args, " "))
	if r.APIKey != apiKey {
		t.Errorf("API_KEY in the command's environment is %q", r.APIKey)
	}
	if r.Cert != certPEM {
		t.Errorf("the CERT file holds %q", r.Cert)
	}
	if r.Mark != runToken {
		t.Errorf("the command lost the session's mark: DUTYBOARD_RUN_TOKEN=%q", r.Mark)
	}
	if runtime.GOOS != "windows" && (r.CertMode != "-rw-------" || r.DirMode != "-rwx------") {
		t.Errorf("the CERT file is %s in a folder %s, want 0600 in 0700", r.CertMode, r.DirMode)
	}
	if filepath.Dir(filepath.Dir(r.CertPath)) != d.dir {
		t.Errorf("the CERT file is at %s, not in a folder of its own in the session's %s", r.CertPath, d.dir)
	}
	if _, err := os.Stat(filepath.Dir(r.CertPath)); !errors.Is(err, os.ErrNotExist) {
		t.Errorf("the CERT file's folder is still there after the command: %v", err)
	}
}

func TestOnlyWhatIsNamedIsGiven(t *testing.T) {
	session(t)
	reportPath := filepath.Join(t.TempDir(), "report.json")
	t.Setenv("WITHSECRETS_HELPER", "report")
	t.Setenv("HELPER_REPORT", reportPath)
	t.Setenv("HELPER_EXIT", "0")
	t.Setenv("CERT", "")

	res := wrap("", nil, "API_KEY", "--", os.Args[0])
	if res.code != 0 {
		t.Fatalf("exit code %d; stderr:\n%s", res.code, res.stderr)
	}
	b, _ := os.ReadFile(reportPath)
	var r report
	_ = json.Unmarshal(b, &r)
	if r.CertPath != "" || r.Cert != "" {
		t.Fatalf("CERT was given without being named: %+v", r)
	}
}

func TestTheWrapperRefusesWithoutRunningTheCommand(t *testing.T) {
	d := session(t)
	reportPath := filepath.Join(t.TempDir(), "report.json")
	t.Setenv("WITHSECRETS_HELPER", "report")
	t.Setenv("HELPER_REPORT", reportPath)

	cases := []struct {
		name string
		args []string
		want string
	}{
		{"no --", []string{"API_KEY", os.Args[0]}, "put -- between the secrets' names and the command\nusage: dutyboard with-secrets"},
		{"no names", []string{"--", os.Args[0]}, "name at least one secret before --"},
		{"no command", []string{"API_KEY", "--"}, "give the command to run after --"},
		{"an unknown name", []string{"API_KEY", "NOPE", "--", os.Args[0]}, "board shop declares no secret NOPE; it declares API_KEY, CERT"},
	}
	for _, c := range cases {
		res := wrap("", nil, c.args...)
		if res.code != 2 || !strings.Contains(res.stderr, c.want) {
			t.Errorf("%s: exit %d, stderr %q", c.name, res.code, res.stderr)
		}
	}
	if d.calls() != 1 {
		t.Errorf("the daemon was asked %d times, want once (for the unknown name)", d.calls())
	}

	t.Setenv("DUTYBOARD_RUN_TOKEN", "")
	res := wrap("", nil, "API_KEY", "--", os.Args[0])
	if res.code != 2 || !strings.Contains(res.stderr, "works only in a session the dutyboard daemon started") {
		t.Errorf("without a run token: exit %d, stderr %q", res.code, res.stderr)
	}
	if d.calls() != 1 {
		t.Error("the daemon was asked without a run token")
	}

	t.Setenv("DUTYBOARD_RUN_TOKEN", runToken)
	t.Setenv(localmcp.BridgeEnv, closedAddress(t))
	res = wrap("", nil, "API_KEY", "--", os.Args[0])
	if res.code != 2 || !strings.Contains(res.stderr, "daemon is not running") {
		t.Errorf("with no daemon: exit %d, stderr %q", res.code, res.stderr)
	}

	if _, err := os.Stat(reportPath); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("a refused command ran")
	}
}

func TestACommandThatCannotBeFoundExits127(t *testing.T) {
	session(t)
	res := wrap("", nil, "API_KEY", "--", "no-such-command-anywhere-7f3a")
	if res.code != 127 || !strings.Contains(res.stderr, "no-such-command-anywhere-7f3a") {
		t.Fatalf("exit %d, stderr %q", res.code, res.stderr)
	}
}

func TestAPathThatDoesNotExistExits127(t *testing.T) {
	session(t)
	res := wrap("", nil, "API_KEY", "--", "./no-such-file-7f3a")
	if res.code != 127 {
		t.Fatalf("exit %d, stderr %q", res.code, res.stderr)
	}
}

func TestAnExistingProxySecretIsExported(t *testing.T) {
	const name, value = "HTTPS_PROXY", "http://proxy.example.invalid:8080"
	env, err := environment([]localmcp.Secret{{Name: name, Value: value}}, &secretFiles{})
	if err != nil {
		t.Fatal(err)
	}
	if env[len(env)-1] != name+"="+value {
		t.Fatal("the proxy secret was not added to the command environment")
	}
}

// What the daemon answers is checked too: paths and names reserved even for saved secrets are refused.
func TestANameNoSecretCanHaveIsNotUsed(t *testing.T) {
	d := session(t)
	reportPath := filepath.Join(t.TempDir(), "report.json")
	t.Setenv("WITHSECRETS_HELPER", "report")
	t.Setenv("HELPER_REPORT", reportPath)
	for _, s := range []localmcp.Secret{
		{Name: "../x", As: "file", Value: certPEM},
		{Name: "LD_PRELOAD", As: "env", Value: apiKey},
	} {
		d.answer = func([]string) *localmcp.Grant {
			return &localmcp.Grant{Secrets: []localmcp.Secret{s}, Dir: d.dir}
		}
		res := wrap("", nil, "API_KEY", "--", os.Args[0])
		if res.code != 2 || !strings.Contains(res.stderr, "a name no secret can have") {
			t.Errorf("%s: exit %d, stderr %q", s.Name, res.code, res.stderr)
		}
		assertNoValue(t, "stderr", res.stderr)
	}
	if _, err := os.Stat(reportPath); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("the command ran")
	}
	if written, _ := os.ReadDir(d.dir); len(written) != 0 {
		t.Fatalf("written in the session's folder: %v", written)
	}
	if _, err := os.Stat(filepath.Join(filepath.Dir(d.dir), "x")); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("a file was written outside the session's folder")
	}
}

// hungDaemon is a daemon that takes a connection and never answers. accepted is told each time one is
// taken.
func hungDaemon(t *testing.T) (accepted chan struct{}) {
	t.Helper()
	t.Setenv("DUTYBOARD_HOME", t.TempDir())
	t.Setenv("DUTYBOARD_RUN_TOKEN", runToken)
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { ln.Close() })
	accepted = make(chan struct{}, 8)
	go func() {
		var held []net.Conn
		defer func() {
			for _, c := range held {
				c.Close()
			}
		}()
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			held = append(held, c)
			accepted <- struct{}{}
		}
	}()
	t.Setenv(localmcp.BridgeEnv, ln.Addr().String())
	return accepted
}

func TestADaemonThatDoesNotAnswerIsGivenUpOn(t *testing.T) {
	hungDaemon(t)
	defer func(was time.Duration) { askWithin = was }(askWithin)
	askWithin = 200 * time.Millisecond
	started := time.Now()
	res := wrap("", nil, "API_KEY", "--", os.Args[0])
	if res.code != 2 || res.stderr != "dutyboard with-secrets: the dutyboard daemon did not answer within 200ms\n" {
		t.Fatalf("exit %d, stderr %q", res.code, res.stderr)
	}
	if waited := time.Since(started); waited > 3*time.Second {
		t.Fatalf("waited %s", waited)
	}
}

// A signal while the daemon is being asked ends the wrapper there, with nothing started.
func TestASignalWhileTheDaemonIsAskedEndsTheWrapper(t *testing.T) {
	accepted := hungDaemon(t)
	reportPath := filepath.Join(t.TempDir(), "report.json")
	t.Setenv("WITHSECRETS_HELPER", "report")
	t.Setenv("HELPER_REPORT", reportPath)
	signals := make(chan os.Signal, 1)
	exit := make(chan int, 1)
	go func() { exit <- wrap("", signals, "API_KEY", "--", os.Args[0]).code }()
	<-accepted
	signals <- syscall.SIGTERM
	select {
	case code := <-exit:
		if code != 128+int(syscall.SIGTERM) {
			t.Fatalf("exit %d, want %d", code, 128+int(syscall.SIGTERM))
		}
	case <-time.After(5 * time.Second):
		t.Fatal("the wrapper went on waiting for the daemon after it was signalled")
	}
	if _, err := os.Stat(reportPath); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("the command ran")
	}
}
