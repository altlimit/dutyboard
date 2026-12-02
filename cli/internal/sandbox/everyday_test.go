//go:build !windows

package sandbox

import (
	"os"
	"path/filepath"
	"slices"
	"testing"
)

// Every session may write the temporary folders, the devices, /proc and the usual caches. The caches
// npm and go make on first use are made for them when those tools are installed, and no others.
func TestEverydayIsTheTemporaryFoldersDevicesAndCaches(t *testing.T) {
	for _, env := range []string{"XDG_CACHE_HOME", "npm_config_cache", "NPM_CONFIG_CACHE", "GOPATH", "GOCACHE", "GOMODCACHE", "PLAYWRIGHT_BROWSERS_PATH", "PNPM_HOME", "BUN_INSTALL", "DENO_DIR", "CARGO_HOME", "RUSTUP_HOME", "GRADLE_USER_HOME"} {
		t.Setenv(env, "")
	}
	withTools, without := t.TempDir(), t.TempDir()
	bin := filepath.Join(t.TempDir(), "bin")
	for _, tool := range []string{"npm", "go"} {
		if err := os.MkdirAll(bin, 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(bin, tool), []byte("#!/bin/sh\n"), 0o755); err != nil {
			t.Fatal(err)
		}
	}

	t.Setenv("HOME", withTools)
	t.Setenv("PATH", bin)
	paths := Everyday()
	for _, want := range []string{"/tmp", "/var/tmp", os.TempDir(), "/dev", "/proc", filepath.Join(withTools, ".cache"), filepath.Join(withTools, ".npm"), filepath.Join(withTools, "go"), filepath.Join(withTools, ".cargo")} {
		if !slices.Contains(paths, want) {
			t.Errorf("a session may not write %s: %v", want, paths)
		}
	}
	for _, made := range []string{".cache", ".npm", "go"} {
		if _, err := os.Stat(filepath.Join(withTools, made)); err != nil {
			t.Errorf("~/%s was not made: %v", made, err)
		}
	}
	if _, err := os.Stat(filepath.Join(withTools, ".cargo")); err == nil {
		t.Error("~/.cargo was made, for a toolchain this machine does not have")
	}
	if slices.Contains(paths, withTools) {
		t.Error("a session may write the home folder itself")
	}

	t.Setenv("HOME", without)
	t.Setenv("PATH", t.TempDir())
	t.Setenv("GOCACHE", "/elsewhere/go-build")
	if paths := Everyday(); !slices.Contains(paths, "/elsewhere/go-build") {
		t.Errorf("GOCACHE is not given: %v", paths)
	}
	entries, _ := os.ReadDir(without)
	if len(entries) != 1 || entries[0].Name() != ".cache" {
		t.Errorf("without npm or go, the home folder now holds %v", entries)
	}
}
