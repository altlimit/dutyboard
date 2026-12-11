package state

import (
	"context"
	"errors"
	"testing"
	"time"
)

// A second daemon for the same home does not start while the first holds the lock, and starts once it
// has let it go.
func TestOneDaemonPerHome(t *testing.T) {
	t.Setenv("DUTYBOARD_HOME", t.TempDir())
	ctx := context.Background()
	first, err := LockDaemon(ctx, time.Second)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := LockDaemon(ctx, 100*time.Millisecond); !errors.Is(err, ErrDaemonRunning) {
		t.Fatalf("second daemon: %v, want ErrDaemonRunning", err)
	}
	// One that is stopping: the next start waits for it rather than giving up.
	go func() { time.Sleep(150 * time.Millisecond); first.Close() }()
	second, err := LockDaemon(ctx, 5*time.Second)
	if err != nil {
		t.Fatalf("after the first stopped: %v", err)
	}
	defer second.Close()

	// Stopped while waiting is not another daemon running.
	cancelled, cancel := context.WithCancel(ctx)
	cancel()
	if _, err := LockDaemon(cancelled, time.Second); err == nil || errors.Is(err, ErrDaemonRunning) {
		t.Fatalf("cancelled wait: %v", err)
	}
}
