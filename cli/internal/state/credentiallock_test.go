package state

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"reflect"
	"strings"
	"testing"
	"time"
)

func TestCredentialsFileWriterProcess(t *testing.T) {
	if os.Getenv("DUTYBOARD_TEST_CREDENTIAL_WRITER") != "1" {
		return
	}
	err := updateFileCredentials(func(creds map[string]string) bool {
		// The parent can try another update after this process has read its snapshot.
		if _, err := fmt.Fprintln(os.Stdout, "read"); err != nil {
			t.Fatal(err)
		}
		if _, err := bufio.NewReader(os.Stdin).ReadString('\n'); err != nil {
			t.Fatal(err)
		}
		creds["first"] = "first-value"
		return true
	})
	if err != nil {
		t.Fatal(err)
	}
}

func TestCredentialsFileUpdatesAcrossProcesses(t *testing.T) {
	for _, tc := range []struct {
		name   string
		update func() error
		kill   bool
		want   map[string]string
	}{
		{"set", func() error { return SetCredential("second", "second-value") }, false, map[string]string{"first": "first-value", "old": "old-value", "second": "second-value"}},
		{"delete", func() error { return DeleteCredential("old") }, false, map[string]string{"first": "first-value"}},
		{"writer killed", func() error { return SetCredential("second", "second-value") }, true, map[string]string{"old": "old-value", "second": "second-value"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			account(t)
			t.Setenv("DUTYBOARD_HOME", t.TempDir())
			t.Setenv("DUTYBOARD_NO_KEYRING", "1")
			if err := SetCredential("old", "old-value"); err != nil {
				t.Fatal(err)
			}
			ctx, cancel := context.WithTimeout(t.Context(), 8*time.Second)
			defer cancel()
			exe, err := os.Executable()
			if err != nil {
				t.Fatal(err)
			}
			child := exec.CommandContext(ctx, exe, "-test.run=^TestCredentialsFileWriterProcess$")
			child.Env = append(os.Environ(), "DUTYBOARD_TEST_CREDENTIAL_WRITER=1")
			in, err := child.StdinPipe()
			if err != nil {
				t.Fatal(err)
			}
			out, err := child.StdoutPipe()
			if err != nil {
				t.Fatal(err)
			}
			if err := child.Start(); err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() {
				if child.ProcessState == nil {
					_ = child.Process.Kill()
					_ = child.Wait()
				}
			})
			if line, err := bufio.NewReader(out).ReadString('\n'); err != nil || strings.TrimSpace(line) != "read" {
				t.Fatalf("writer did not reach its read: %q, %v", line, err)
			}

			lock, err := lockCredentialFile(Path("credentials.json.lock"), 50*time.Millisecond)
			if lock != nil {
				_ = lock.Close()
			}
			if !errors.Is(err, errCredentialsBusy) {
				t.Fatalf("the child must hold the lock while using its snapshot, got %v", err)
			}
			updated := make(chan error, 1)
			go func() { updated <- tc.update() }()
			select {
			case err := <-updated:
				t.Fatalf("the competing update returned before the writer released the lock: %v", err)
			case <-time.After(100 * time.Millisecond):
			}
			if tc.kill {
				if err := child.Process.Kill(); err != nil {
					t.Fatal(err)
				}
				if err := child.Wait(); err == nil {
					t.Fatal("the killed writer exited successfully")
				}
			} else {
				if _, err := fmt.Fprintln(in, "write"); err != nil {
					t.Fatal(err)
				}
				if err := child.Wait(); err != nil {
					t.Fatal(err)
				}
			}
			select {
			case err := <-updated:
				if err != nil {
					t.Fatal(err)
				}
			case <-ctx.Done():
				t.Fatal("the competing update did not proceed after the writer stopped")
			}
			if got, err := fileCredentials(Path("credentials.json")); err != nil || !reflect.DeepEqual(got, tc.want) {
				t.Fatalf("final credentials = %v, %v, want %v", got, err, tc.want)
			}
		})
	}
}

func TestAnInaccessibleCredentialsLockPreventsFallbackWrites(t *testing.T) {
	account(t)
	t.Setenv("DUTYBOARD_HOME", t.TempDir())
	t.Setenv("DUTYBOARD_NO_KEYRING", "1")
	if err := SetCredential("old", "old-value"); err != nil {
		t.Fatal(err)
	}
	path := Path("credentials.json.lock")
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(path, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := SetCredential("new", "new-value"); err == nil {
		t.Error("stored a fallback value without the lock")
	}
	if err := DeleteCredential("old"); err == nil {
		t.Error("deleted a fallback value without the lock")
	}
	t.Setenv("DUTYBOARD_NO_KEYRING", "")
	if err := SetCredential("old", "keyring-value"); err == nil || !strings.Contains(err.Error(), "could not remove the fallback copy") {
		t.Errorf("keyring write did not report the failed fallback cleanup: %v", err)
	}
	if got, err := Credential("old"); err != nil || got != "keyring-value" {
		t.Error("the successful keyring write should still be readable")
	}
	if got, err := fileCredentials(Path("credentials.json")); err != nil || !reflect.DeepEqual(got, map[string]string{"old": "old-value"}) {
		t.Fatalf("credentials changed without the lock: %v, %v", got, err)
	}
}
