package localmcp

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/altlimit/dutyboard/cli/internal/state"
)

type fakeDaemon struct {
	notes map[string]string
	grant func(runToken string, names []string) (*Grant, error)
}

func (fakeDaemon) MCP(context.Context, string, string, json.RawMessage) (json.RawMessage, error) {
	return nil, nil
}
func (fakeDaemon) Reload()       {}
func (fakeDaemon) Stop()         {}
func (fakeDaemon) Accept(string) {}
func (f fakeDaemon) Notes(_ context.Context, runToken string) string {
	return f.notes[runToken]
}
func (f fakeDaemon) Secrets(_ context.Context, runToken string, names []string) (*Grant, error) {
	return f.grant(runToken, names)
}

func serveFake(t *testing.T, h Handler) {
	t.Helper()
	t.Setenv("DUTYBOARD_HOME", t.TempDir())
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	go func() { _ = Serve(ctx, h, "test") }()
	for deadline := time.Now().Add(5 * time.Second); !Running(); time.Sleep(10 * time.Millisecond) {
		if time.Now().After(deadline) {
			t.Fatal("the daemon's socket never came up")
		}
	}
}

func TestSecretsCrossTheBridge(t *testing.T) {
	serveFake(t, fakeDaemon{grant: func(runToken string, names []string) (*Grant, error) {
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

func TestHookAsksTheDaemon(t *testing.T) {
	t.Setenv("DUTYBOARD_HOME", t.TempDir())
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go func() {
		_ = Serve(ctx, fakeDaemon{notes: map[string]string{"tok": "A person wrote on this duty"}}, "test")
	}()
	for deadline := time.Now().Add(5 * time.Second); !Running(); time.Sleep(10 * time.Millisecond) {
		if time.Now().After(deadline) {
			t.Fatal("the daemon's socket never came up")
		}
	}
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
	for deadline := time.Now().Add(5 * time.Second); Running(); time.Sleep(10 * time.Millisecond) {
		if time.Now().After(deadline) {
			t.Fatal("the daemon's socket never went down")
		}
	}
	if got := hook("tok"); got != "" {
		t.Fatalf("with no daemon the hook says nothing, got %q", got)
	}
}

// A daemon stopping removes the endpoint it wrote, and nothing else: not one at wherever
// DUTYBOARD_HOME points by then, nor one another daemon has written over its own.
func TestStoppingRemovesOnlyTheEndpointThisDaemonWrote(t *testing.T) {
	serve := func() (context.CancelFunc, string) {
		home := t.TempDir()
		t.Setenv("DUTYBOARD_HOME", home)
		ctx, cancel := context.WithCancel(context.Background())
		go func() { _ = Serve(ctx, fakeDaemon{}, "test") }()
		for deadline := time.Now().Add(5 * time.Second); !Running(); time.Sleep(10 * time.Millisecond) {
			if time.Now().After(deadline) {
				t.Fatal("the daemon's socket never came up")
			}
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
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			defer c.Close()
		}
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
	defer c.Close()
	started := time.Now()
	_, err = c.Secrets("tok", []string{"API_KEY"}, 200*time.Millisecond)
	if !errors.Is(err, ErrNoAnswer) || err.Error() != "the dutyboard daemon did not answer within 200ms" {
		t.Fatalf("asked a daemon that never answers: %v", err)
	}
	if waited := time.Since(started); waited > 2*time.Second {
		t.Fatalf("waited %s for a daemon that never answers", waited)
	}
}
