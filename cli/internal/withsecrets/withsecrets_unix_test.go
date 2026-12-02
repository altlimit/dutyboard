//go:build !windows

package withsecrets

import (
	"bufio"
	"bytes"
	"io"
	"os"
	"os/exec"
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

// wrapperProcess starts the wrapper as a process of its own, with real signals, as a session runs it.
func wrapperProcess(t *testing.T, stdout *os.File, args ...string) (*exec.Cmd, *bytes.Buffer) {
	t.Helper()
	cmd := exec.Command(os.Args[0], args...)
	cmd.Env = append(os.Environ(), "WITHSECRETS_AS_WRAPPER=1")
	cmd.Stdout = stdout
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = cmd.Process.Kill() })
	return cmd, &stderr
}

func exitOf(t *testing.T, cmd *exec.Cmd, stderr *bytes.Buffer) int {
	t.Helper()
	waited := make(chan error, 1)
	go func() { waited <- cmd.Wait() }()
	select {
	case <-waited:
	case <-time.After(10 * time.Second):
		t.Fatalf("the wrapper is still running; stderr: %s", stderr.String())
	}
	if cmd.ProcessState.ExitCode() < 0 {
		t.Fatalf("the wrapper itself was killed (%s) instead of ending with its command; stderr: %s", cmd.ProcessState, stderr.String())
	}
	return cmd.ProcessState.ExitCode()
}

// readyPath waits for the command to say where its file secret is.
func readyPath(t *testing.T, ready string) string {
	t.Helper()
	for deadline := time.Now().Add(10 * time.Second); time.Now().Before(deadline); time.Sleep(10 * time.Millisecond) {
		if b, _ := os.ReadFile(ready); strings.HasSuffix(string(b), "\n") {
			return strings.TrimSpace(string(b))
		}
	}
	t.Fatal("the command never started")
	return ""
}

func assertGone(t *testing.T, d *daemon, certPath string) {
	t.Helper()
	if _, err := os.Stat(filepath.Dir(certPath)); !os.IsNotExist(err) {
		t.Fatalf("the file secret's folder is still there: %v", err)
	}
	if left, _ := os.ReadDir(d.dir); len(left) != 0 {
		t.Fatalf("left in the session's folder: %v", left)
	}
}

// `… | head -1`: what reads the output goes away. The wrapper removes the file secret, the command is
// ended as the closed pipe would have ended it, and neither is left running.
func TestAReaderThatGoesAwayLeavesNothingBehind(t *testing.T) {
	d := session(t)
	ready := filepath.Join(t.TempDir(), "ready")
	t.Setenv("HELPER_READY", ready)
	r, w, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	cmd, stderr := wrapperProcess(t, w, "CERT", "--", "sh", "-c", `echo "$CERT" > "$HELPER_READY"; while :; do echo line; done`)
	w.Close()
	if line, err := bufio.NewReader(r).ReadString('\n'); err != nil || line != "line\n" {
		t.Fatalf("read %q, %v", line, err)
	}
	certPath := readyPath(t, ready)
	r.Close()
	if code := exitOf(t, cmd, stderr); code != 128+int(syscall.SIGPIPE) {
		t.Fatalf("exit %d, want %d: the command ended by the closed pipe", code, 128+int(syscall.SIGPIPE))
	}
	assertGone(t, d, certPath)
}

// A signal the wrapper is sent reaches the command, and the file secret goes.
func TestAHangUpReachesTheCommandAndLeavesNothingBehind(t *testing.T) {
	d := session(t)
	ready := filepath.Join(t.TempDir(), "ready")
	t.Setenv("HELPER_READY", ready)
	cmd, stderr := wrapperProcess(t, nil, "CERT", "--", "sh", "-c", `echo "$CERT" > "$HELPER_READY"; exec sleep 30`)
	certPath := readyPath(t, ready)
	if err := cmd.Process.Signal(syscall.SIGHUP); err != nil {
		t.Fatal(err)
	}
	if code := exitOf(t, cmd, stderr); code != 128+int(syscall.SIGHUP) {
		t.Fatalf("exit %d, want %d: the command ended by the hang-up", code, 128+int(syscall.SIGHUP))
	}
	assertGone(t, d, certPath)
}

// Stopped while it waits for a daemon that does not answer, the wrapper ends at once.
func TestTheWrapperCanBeStoppedWhileTheDaemonIsAsked(t *testing.T) {
	for _, sig := range []syscall.Signal{syscall.SIGTERM, syscall.SIGINT} {
		accepted := hungDaemon(t)
		r, w, err := os.Pipe()
		if err != nil {
			t.Fatal(err)
		}
		cmd, stderr := wrapperProcess(t, w, "API_KEY", "--", "sh", "-c", "echo ran")
		w.Close()
		select {
		case <-accepted:
		case <-time.After(10 * time.Second):
			t.Fatal("the wrapper never asked the daemon")
		}
		if err := cmd.Process.Signal(sig); err != nil {
			t.Fatal(err)
		}
		if code := exitOf(t, cmd, stderr); code != 128+int(sig) {
			t.Fatalf("%s: exit %d, want %d", sig, code, 128+int(sig))
		}
		if out, _ := io.ReadAll(r); len(out) != 0 {
			t.Fatalf("%s: the command ran: %q", sig, out)
		}
		r.Close()
	}
}

// A removal that fails — on Windows, a file the command still holds open — is tried again at the end.
func TestAFailedRemovalIsTriedAgain(t *testing.T) {
	if os.Getuid() == 0 {
		t.Skip("root removes what a folder's mode forbids")
	}
	f := &secretFiles{root: t.TempDir()}
	path, err := f.write("CERT", certPEM)
	if err != nil {
		t.Fatal(err)
	}
	dir := filepath.Dir(path)
	if err := os.Chmod(dir, 0o500); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(dir, 0o700) })
	f.remove()
	if _, err := os.Stat(path); err != nil {
		t.Fatalf("the first removal was meant to fail: %v", err)
	}
	if err := os.Chmod(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	f.remove()
	if _, err := os.Stat(dir); !os.IsNotExist(err) {
		t.Fatalf("the second removal did not remove it: %v", err)
	}
}
