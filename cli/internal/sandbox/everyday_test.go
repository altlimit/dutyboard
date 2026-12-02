//go:build !windows

package sandbox

import (
	"os"
	"path/filepath"
	"slices"
	"testing"
)

// Every session may write the temporary folders, the devices, /proc and the usual caches, where the
// session's own environment puts them: the last value of a variable set twice, as a registered tool's
// settings come after what the daemon passes on, and never the daemon's own. The caches npm and go make
// on first use are made for them when those tools are on the session's PATH, and no others.
func TestEverydayIsTheTemporaryFoldersDevicesAndCachesOfTheSession(t *testing.T) {
	t.Setenv("GOCACHE", "/the/daemons/go-build")
	withTools, without := t.TempDir(), t.TempDir()
	bin := filepath.Join(t.TempDir(), "bin")
	if err := os.MkdirAll(bin, 0o755); err != nil {
		t.Fatal(err)
	}
	for _, tool := range []string{"npm", "go"} {
		if err := os.WriteFile(filepath.Join(bin, tool), []byte("#!/bin/sh\n"), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	registered := filepath.Join(t.TempDir(), "registered-go-build")

	env := []string{"HOME=" + withTools, "PATH=/nowhere", "GOCACHE=/inherited/go-build", "TMPDIR=/session/tmp", "GOTMPDIR=/session/go-tmp", "PATH=relative:" + bin, "GOCACHE=" + registered}
	paths := Everyday(env)
	for _, want := range []string{"/tmp", "/var/tmp", "/session/tmp", "/session/go-tmp", "/dev", "/proc", registered,
		filepath.Join(withTools, ".cache"), filepath.Join(withTools, ".npm"), filepath.Join(withTools, "go"), filepath.Join(withTools, ".cargo")} {
		if !slices.Contains(paths, want) {
			t.Errorf("a session may not write %s: %v", want, paths)
		}
	}
	for _, not := range []string{"/the/daemons/go-build", "/inherited/go-build", withTools} {
		if slices.Contains(paths, not) {
			t.Errorf("a session may write %s", not)
		}
	}
	for _, made := range []string{filepath.Join(withTools, ".cache"), filepath.Join(withTools, ".npm"), filepath.Join(withTools, "go"), registered} {
		if _, err := os.Stat(made); err != nil {
			t.Errorf("%s was not made: %v", made, err)
		}
	}
	if _, err := os.Stat(filepath.Join(withTools, ".cargo")); err == nil {
		t.Error("~/.cargo was made, for a toolchain this machine does not have")
	}

	paths = Everyday([]string{"HOME=" + without, "PATH=" + t.TempDir()})
	if !slices.Contains(paths, "/tmp") || !slices.Contains(paths, filepath.Join(without, ".npm")) {
		t.Errorf("without npm or go: %v", paths)
	}
	entries, _ := os.ReadDir(without)
	if len(entries) != 1 || entries[0].Name() != ".cache" {
		t.Errorf("without npm or go, the home folder now holds %v", entries)
	}
	if paths := Everyday([]string{"PATH=" + bin}); len(slices.DeleteFunc(paths, func(p string) bool { return p == "" })) != 5 {
		t.Errorf("a session with no home folder is given %v", paths)
	}
}

func TestGetenvAnswersWhatTheProcessSees(t *testing.T) {
	env := []string{"A=1", "B=2", "A=3", "C", "AB=4"}
	for key, want := range map[string]string{"A": "3", "B": "2", "C": "", "AB": "4", "D": ""} {
		if got := Getenv(env, key); got != want {
			t.Errorf("%s: %q, want %q", key, got, want)
		}
	}
}
