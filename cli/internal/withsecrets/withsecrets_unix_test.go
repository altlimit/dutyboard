//go:build !windows

package withsecrets

import (
	"bytes"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"
)

// startWaiting runs the wrapper around a command that waits to be stopped, and answers its file
// secret's path once the command is running, the wrapper's signals, and where its exit code comes.
func startWaiting(t *testing.T) (certPath string, signals chan os.Signal, exit chan int) {
	t.Helper()
	ready := filepath.Join(t.TempDir(), "ready")
	t.Setenv("WITHSECRETS_HELPER", "wait")
	t.Setenv("HELPER_READY", ready)
	signals, exit = make(chan os.Signal, 1), make(chan int)
	var stderr bytes.Buffer
	go func() {
		exit <- Run([]string{"CERT", "--", os.Args[0]}, strings.NewReader(""), &bytes.Buffer{}, &stderr, signals)
	}()
	for deadline := time.Now().Add(10 * time.Second); certPath == ""; time.Sleep(10 * time.Millisecond) {
		if time.Now().After(deadline) {
			t.Fatalf("the command never started; stderr: %s", stderr.String())
		}
		b, _ := os.ReadFile(ready)
		certPath = string(b)
	}
	if info, err := os.Stat(certPath); err != nil || info.Mode().Perm() != 0o600 {
		t.Fatalf("while the command runs its file secret is %v, %v", info, err)
	}
	return certPath, signals, exit
}

func waitExit(t *testing.T, exit chan int) int {
	t.Helper()
	select {
	case code := <-exit:
		return code
	case <-time.After(10 * time.Second):
		t.Fatal("the signal was not forwarded: the command is still running")
		return 0
	}
}

func TestASignalIsForwardedAndTheExitCodeSaysSo(t *testing.T) {
	session(t)
	certPath, signals, exit := startWaiting(t)
	signals <- syscall.SIGTERM
	if code := waitExit(t, exit); code != 128+int(syscall.SIGTERM) {
		t.Fatalf("exit code %d, want %d for a command ended by SIGTERM", code, 128+int(syscall.SIGTERM))
	}
	if _, err := os.Stat(filepath.Dir(certPath)); !os.IsNotExist(err) {
		t.Fatalf("the file secret's folder is still there: %v", err)
	}
}

// The file secret goes when the wrapper is signalled, not only once the command has finished.
func TestASignalRemovesTheFileSecretWhileTheCommandStops(t *testing.T) {
	session(t)
	seen := filepath.Join(t.TempDir(), "seen")
	t.Setenv("HELPER_ON_TERM", seen)
	_, signals, exit := startWaiting(t)
	signals <- syscall.SIGTERM
	if code := waitExit(t, exit); code != 3 {
		t.Fatalf("exit code %d, want the command's 3", code)
	}
	if b, _ := os.ReadFile(seen); string(b) != "gone" {
		t.Fatalf("while the command was stopping, its file secret was %q", b)
	}
}
