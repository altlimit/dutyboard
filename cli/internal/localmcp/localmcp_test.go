package localmcp

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/altlimit/dutyboard/cli/internal/state"
)

type fakeDaemon struct {
	notes map[string]string
	grant func(runToken string, names []string) (*Grant, error)
	proxy func(runToken, server string, msg json.RawMessage) (json.RawMessage, error)
	// asked counts what reached the handler other than notes and secrets.
	asked *atomic.Int32
}

func (f fakeDaemon) MCP(context.Context, string, string, json.RawMessage) (json.RawMessage, error) {
	f.count()
	return nil, nil
}
func (f fakeDaemon) MCPProxy(_ context.Context, runToken, server string, msg json.RawMessage) (json.RawMessage, error) {
	f.count()
	if f.proxy != nil {
		return f.proxy(runToken, server, msg)
	}
	return nil, nil
}
func (f fakeDaemon) Reload()       { f.count() }
func (f fakeDaemon) Stop()         { f.count() }
func (f fakeDaemon) Accept(string) { f.count() }
func (f fakeDaemon) Notes(_ context.Context, runToken string) string {
	return f.notes[runToken]
}
func (f fakeDaemon) Secrets(_ context.Context, runToken string, names []string) (*Grant, error) {
	return f.grant(runToken, names)
}

func (f fakeDaemon) count() {
	if f.asked != nil {
		f.asked.Add(1)
	}
}

// serve runs h on a bridge with its endpoint in a home of its own, and answers the bridge's address.
// A session's bridge address, which a test run inside a session inherits, is cleared: it is the
// daemon running that session, not this one.
func serve(t *testing.T, h Handler) string {
	t.Helper()
	t.Setenv("DUTYBOARD_HOME", t.TempDir())
	t.Setenv(BridgeEnv, "")
	b, err := Listen("test")
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	t.Cleanup(func() { cancel(); <-done })
	go func() { _ = b.Serve(ctx, h); close(done) }()
	return b.Addr()
}

// asSession makes this process a session the daemon at addr started, as the daemon starts one: given
// the bridge's address and its run token, and a home that is not the daemon's.
func asSession(t *testing.T, addr, runToken string) {
	t.Helper()
	t.Setenv("DUTYBOARD_HOME", t.TempDir())
	t.Setenv(BridgeEnv, addr)
	t.Setenv("DUTYBOARD_RUN_TOKEN", runToken)
}

func TestSecretsCrossTheBridge(t *testing.T) {
	serve(t, fakeDaemon{grant: func(runToken string, names []string) (*Grant, error) {
		if runToken != "tok" || len(names) != 1 || names[0] != "API_KEY" {
			return nil, errors.New("board shop declares no secret " + strings.Join(names, ", "))
		}
		return &Grant{
			Secrets: []Secret{{Name: "API_KEY", As: "env", Value: "value-of-api-key"}},
			Mask:    []Masked{{Label: "API_KEY", Value: "value-of-api-key"}, {Label: "DUTYBOARD_RUN_TOKEN", Value: "tok"}},
		}, nil
	}})
	c, err := Dial()
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	grant, err := c.Secrets("tok", []string{"API_KEY"}, 5*time.Second)
	if err != nil {
		t.Fatal(err)
	}
	if len(grant.Secrets) != 1 || grant.Secrets[0] != (Secret{Name: "API_KEY", As: "env", Value: "value-of-api-key"}) || len(grant.Mask) != 2 {
		t.Fatalf("granted %+v", grant)
	}
	if _, err := c.Secrets("tok", []string{"NOPE"}, 5*time.Second); err == nil || err.Error() != "board shop declares no secret NOPE" {
		t.Fatalf("a refusal came back as %v", err)
	}
}

// A session's hook reaches the daemon with the bridge's address and its run token: the daemon's home
// is nowhere in its environment.
func TestHookAsksTheDaemon(t *testing.T) {
	t.Setenv("DUTYBOARD_HOME", t.TempDir())
	b, err := Listen("test")
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	served := make(chan struct{})
	go func() {
		_ = b.Serve(ctx, fakeDaemon{notes: map[string]string{"tok": "A person wrote on this duty"}})
		close(served)
	}()
	asSession(t, b.Addr(), "")
	reply := func(event, text string) []byte {
		if text == "" {
			return nil
		}
		return []byte(event + ": " + text)
	}
	hook := func(token string) string {
		t.Setenv("DUTYBOARD_RUN_TOKEN", token)
		var out bytes.Buffer
		Hook(strings.NewReader(`{"hook_event_name":"PostToolUse","tool_name":"Bash"}`), &out, reply)
		return out.String()
	}
	if got := hook("tok"); got != "PostToolUse: A person wrote on this duty\n" {
		t.Fatalf("hook printed %q", got)
	}
	if got := hook("other"); got != "" {
		t.Fatalf("nothing to say prints nothing, got %q", got)
	}
	if got := hook(""); got != "" {
		t.Fatalf("outside a session the hook says nothing, got %q", got)
	}
	cancel()
	<-served
	if got := hook("tok"); got != "" {
		t.Fatalf("with no daemon the hook says nothing, got %q", got)
	}
}

// A session started by a dutyboard older than the bridge's address in its environment was given the
// daemon's home instead, and its hook still finds the daemon there.
func TestHookOfASessionAnOlderDaemonStarted(t *testing.T) {
	serve(t, fakeDaemon{notes: map[string]string{"tok": "A person wrote"}})
	t.Setenv("DUTYBOARD_RUN_TOKEN", "tok")
	var out bytes.Buffer
	Hook(strings.NewReader(`{"hook_event_name":"Stop"}`), &out, func(event, text string) []byte { return []byte(text) })
	if out.String() != "A person wrote\n" {
		t.Fatalf("hook printed %q", out.String())
	}
}

// Without the bridge's secret, a run token asks only what a session's own commands ask, MCP included,
// which the daemon answers as that session. Stopping the daemon, reloading it, accepting a setup or
// speaking MCP as an interactive session all need the secret, which is in the daemon's home and not in
// any session's environment.
func TestARunTokenAloneAsksOnlyWhatASessionMay(t *testing.T) {
	asked := &atomic.Int32{}
	addr := serve(t, fakeDaemon{asked: asked, notes: map[string]string{"tok": "note"}})
	ask := func(req map[string]any) string {
		t.Helper()
		c, err := net.DialTimeout("tcp", addr, 3*time.Second)
		if err != nil {
			t.Fatal(err)
		}
		defer c.Close()
		_ = c.SetDeadline(time.Now().Add(5 * time.Second))
		b, _ := json.Marshal(req)
		if _, err := c.Write(append(b, '\n')); err != nil {
			t.Fatal(err)
		}
		line, err := bufio.NewReader(c).ReadBytes('\n')
		if err != nil {
			t.Fatal(err)
		}
		return strings.TrimSpace(string(line))
	}
	message := map[string]any{"jsonrpc": "2.0", "id": 1, "method": "tools/list"}
	for _, op := range []string{"stop", "reload", "accept", "ping"} {
		if got := ask(map[string]any{"op": op, "run_token": "tok", "message": message}); got != `{"error":"refused"}` {
			t.Errorf("%s with only a run token was answered: %s", op, got)
		}
	}
	for _, op := range []string{"stop", "reload", "accept", "mcp", "ping"} {
		if got := ask(map[string]any{"op": op, "secret": "a guess", "run_token": "tok"}); got != `{"error":"refused"}` {
			t.Errorf("%s with a wrong secret was answered: %s", op, got)
		}
	}
	for _, op := range []string{"notes", "mcp"} {
		if got := ask(map[string]any{"op": op, "cwd": "/", "message": message}); got != `{"error":"refused"}` {
			t.Errorf("%s with neither a secret nor a run token was answered: %s", op, got)
		}
	}
	if n := asked.Load(); n != 0 {
		t.Fatalf("%d refused requests reached the daemon", n)
	}
	if got := ask(map[string]any{"op": "notes", "run_token": "tok"}); got != `{"reply":"note"}` {
		t.Errorf("a session's own notes were not answered: %s", got)
	}
	if got := ask(map[string]any{"op": "mcp", "run_token": "tok", "message": message}); got != `{}` {
		t.Errorf("a session's own MCP was not answered: %s", got)
	}
	if got := ask(map[string]any{"op": "mcp", "server": "shop", "run_token": "tok", "message": message}); got != `{}` {
		t.Errorf("a session's own proxied MCP was not answered: %s", got)
	}
	if n := asked.Load(); n != 2 {
		t.Fatalf("a session's own MCP reached the daemon %d times, want 2", n)
	}
}

// A session's run token goes only to this machine's loopback, whatever its environment was changed to.
func TestASessionDialsOnlyTheLoopback(t *testing.T) {
	for _, addr := range []string{"10.0.0.1:80", "example.com:80", "localhost.example.com:1", "127.0.0.1", "[::1]"} {
		asSession(t, addr, "tok")
		if _, err := DialSession(); err == nil || !strings.Contains(err.Error(), "loopback") {
			t.Errorf("%s=%s: %v", BridgeEnv, addr, err)
		}
	}
	asSession(t, "127.0.0.1:1", "tok")
	if _, err := DialSession(); !errors.Is(err, ErrNotRunning) {
		t.Errorf("nothing listening at the session's address: %v", err)
	}
}

// A daemon stopping removes the endpoint it wrote, and nothing else: not one at wherever
// DUTYBOARD_HOME points by then, nor one another daemon has written over its own.
func TestStoppingRemovesOnlyTheEndpointThisDaemonWrote(t *testing.T) {
	serve := func() (context.CancelFunc, string) {
		home := t.TempDir()
		t.Setenv("DUTYBOARD_HOME", home)
		b, err := Listen("test")
		if err != nil {
			t.Fatal(err)
		}
		ctx, cancel := context.WithCancel(context.Background())
		go func() { _ = b.Serve(ctx, fakeDaemon{}) }()
		if !Running() {
			t.Fatal("the daemon's bridge is not answering")
		}
		return cancel, filepath.Join(home, "run", "daemon.json")
	}
	waitGone := func(path string) {
		t.Helper()
		for deadline := time.Now().Add(5 * time.Second); ; time.Sleep(10 * time.Millisecond) {
			if _, err := os.Stat(path); errors.Is(err, os.ErrNotExist) {
				return
			}
			if time.Now().After(deadline) {
				t.Fatalf("%s was not removed", path)
			}
		}
	}

	// DUTYBOARD_HOME points at another daemon's home by the time this one stops, as a test's does once
	// t.Setenv has put it back.
	stop, own := serve()
	other := filepath.Join(t.TempDir(), "run", "daemon.json")
	if err := os.MkdirAll(filepath.Dir(other), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(other, []byte(`{"addr":"127.0.0.1:1","secret":"another daemon's"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("DUTYBOARD_HOME", filepath.Dir(filepath.Dir(other)))
	stop()
	waitGone(own)
	if _, err := os.Stat(other); err != nil {
		t.Fatalf("stopping removed another daemon's endpoint: %v", err)
	}

	// Another daemon has written its endpoint over this one's.
	stop, own = serve()
	if err := os.WriteFile(own, []byte(`{"addr":"127.0.0.1:1","secret":"a newer daemon's"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	stop()
	time.Sleep(200 * time.Millisecond)
	if b, err := os.ReadFile(own); err != nil || !strings.Contains(string(b), "a newer daemon's") {
		t.Fatalf("stopping removed the newer daemon's endpoint: %v", err)
	}
}

// A daemon that takes the question and never answers is given up on, not waited for.
func TestSecretsGivesUpOnADaemonThatDoesNotAnswer(t *testing.T) {
	t.Setenv("DUTYBOARD_HOME", t.TempDir())
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	stop := make(chan struct{})
	defer close(stop)
	go func() {
		c, err := ln.Accept()
		if err != nil {
			return
		}
		defer c.Close()
		<-stop
	}()
	if err := os.MkdirAll(state.Path("run"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := state.WriteJSON(endpointPath(), Endpoint{Addr: ln.Addr().String(), Secret: "s"}, 0o600); err != nil {
		t.Fatal(err)
	}
	c, err := Dial()
	if err != nil {
		t.Fatal(err)
	}
	answer := make(chan error, 1)
	go func() {
		defer c.Close()
		_, err := c.Secrets("tok", []string{"API_KEY"}, 200*time.Millisecond)
		answer <- err
	}()
	select {
	case err := <-answer:
		if !errors.Is(err, ErrNoAnswer) || err.Error() != "the dutyboard daemon did not answer within 200ms" {
			t.Fatalf("asked a daemon that never answers: %v", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("the client did not give up on the unresponsive daemon within 2 seconds")
	}
}

func TestServeStdioServerRoutesToMCPProxy(t *testing.T) {
	var gotToken, gotServer string
	serve(t, fakeDaemon{proxy: func(runToken, server string, msg json.RawMessage) (json.RawMessage, error) {
		gotToken, gotServer = runToken, server
		return json.RawMessage(`{"jsonrpc":"2.0","id":1,"result":{"ok":true}}`), nil
	}})
	t.Setenv("DUTYBOARD_RUN_TOKEN", "tok-123")

	var out bytes.Buffer
	in := strings.NewReader("{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"tools/list\"}\n")
	if err := ServeStdioServer(context.Background(), "altlimit-shop", in, &out); err != nil {
		t.Fatalf("ServeStdioServer: %v", err)
	}
	if gotToken != "tok-123" || gotServer != "altlimit-shop" {
		t.Fatalf("routed token=%q server=%q", gotToken, gotServer)
	}
	if strings.TrimSpace(out.String()) != `{"jsonrpc":"2.0","id":1,"result":{"ok":true}}` {
		t.Fatalf("stdout = %q", out.String())
	}
}

// A session's `dutyboard mcp` reaches the daemon that started it, at the address it was given, even
// when the default home's run/daemon.json names another daemon: one that knows no run token of this one.
func TestServeStdioServerReachesTheSessionsOwnDaemon(t *testing.T) {
	var reached atomic.Int32
	own := serve(t, fakeDaemon{proxy: func(runToken, server string, msg json.RawMessage) (json.RawMessage, error) {
		reached.Add(1)
		return json.RawMessage(`{"jsonrpc":"2.0","id":1,"result":{"own":true}}`), nil
	}})
	// The home the session sees has another daemon's endpoint in it.
	serve(t, fakeDaemon{proxy: func(string, string, json.RawMessage) (json.RawMessage, error) {
		return nil, errors.New("this session is not one the daemon is running")
	}})
	t.Setenv(BridgeEnv, own)
	t.Setenv("DUTYBOARD_RUN_TOKEN", "tok")
	if c, err := Dial(); err != nil || c.ep.Addr == own {
		t.Fatalf("the session's home should name the other daemon: %v", err)
	} else {
		c.Close()
	}

	var out bytes.Buffer
	in := strings.NewReader("{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"tools/list\"}\n")
	if err := ServeStdioServer(context.Background(), "shop", in, &out); err != nil {
		t.Fatal(err)
	}
	if reached.Load() != 1 || strings.TrimSpace(out.String()) != `{"jsonrpc":"2.0","id":1,"result":{"own":true}}` {
		t.Fatalf("reached own daemon %d times; stdout = %q", reached.Load(), out.String())
	}
}

// A daemon older than run-token MCP refuses it without the secret: the session's `dutyboard mcp` then
// asks the old way, with the secret in run/daemon.json, as it did before.
func TestServeStdioServerAsksAnOlderDaemonWithItsSecret(t *testing.T) {
	serve(t, fakeDaemon{proxy: func(runToken, server string, msg json.RawMessage) (json.RawMessage, error) {
		return json.RawMessage(`{"jsonrpc":"2.0","id":1,"result":{"ok":true}}`), nil
	}})
	// The bridge address answers as an older daemon does: anything without the secret is refused.
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			_, _ = bufio.NewReader(c).ReadBytes('\n')
			_, _ = c.Write([]byte(`{"error":"refused"}` + "\n"))
			c.Close()
		}
	}()
	t.Setenv(BridgeEnv, ln.Addr().String())
	t.Setenv("DUTYBOARD_RUN_TOKEN", "tok")

	var out bytes.Buffer
	in := strings.NewReader("{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"tools/list\"}\n")
	if err := ServeStdioServer(context.Background(), "shop", in, &out); err != nil {
		t.Fatal(err)
	}
	if strings.TrimSpace(out.String()) != `{"jsonrpc":"2.0","id":1,"result":{"ok":true}}` {
		t.Fatalf("stdout = %q", out.String())
	}
}
