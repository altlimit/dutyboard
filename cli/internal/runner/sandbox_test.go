//go:build !windows

package runner

import (
	"context"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

// A sandboxed job's agent is started by sandbox-exec, given the job's paths and the agent's own state,
// and named by its full path, found as it would be unsandboxed. A stand-in for dutyboard prints what it
// was given.
func TestASandboxedAgentIsStartedThroughSandboxExec(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("CLAUDE_CONFIG_DIR", "")
	bin := t.TempDir()
	exe, claude := filepath.Join(bin, "dutyboard"), filepath.Join(bin, "claude")
	for path, script := range map[string]string{exe: `for a in "$@"; do echo "$a"; done`, claude: "exit 0"} {
		if err := os.WriteFile(path, []byte("#!/bin/sh\n"+script+"\n"), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	t.Setenv("PATH", bin+string(os.PathListSeparator)+os.Getenv("PATH"))
	t.Setenv("DUTYBOARD_CLAUDE", "claude")
	t.Setenv("ANTHROPIC_API_KEY", "a key counts as signed in")
	ForgetChecks()
	t.Cleanup(ForgetChecks)

	var printed strings.Builder
	j := Job{Dir: t.TempDir(), Prompt: "the duty", Log: &printed, Sandbox: &Sandbox{Exe: exe, Write: []string{"/w/tree", "/w/clone/.git"}}}
	if out := (Claude{}).Run(context.Background(), j); out.Err != nil {
		t.Fatal(out.Err)
	}
	args := strings.Split(strings.TrimSpace(printed.String()), "\n")
	want := []string{"sandbox-exec",
		"--write", "/w/tree", "--write", "/w/clone/.git",
		"--write", filepath.Join(home, ".claude"), "--write", filepath.Join(home, ".claude.json"),
		"--", claude, "-p", "--output-format", "stream-json"}
	if len(args) < len(want) || !slices.Equal(args[:len(want)], want) {
		t.Fatalf("started as %q", args)
	}
	if len(j.Sandbox.Write) != 2 {
		t.Fatalf("the job's own sandbox was changed: %v", j.Sandbox.Write)
	}
}

// Each agent writes its own state where the environment it starts with puts it — the job's, a
// registered tool's settings among them — not where the daemon's own would.
func TestEachAgentWritesItsOwnStateWhereItsEnvironmentSays(t *testing.T) {
	t.Setenv("HOME", "/the/daemons/home")
	t.Setenv("CODEX_HOME", "/the/daemons/codex")
	j := Job{Inherit: []string{"HOME=/inherited", "CODEX_HOME="}, Env: []string{"HOME=/session", "CLAUDE_CONFIG_DIR=/elsewhere/claude"}}
	if got := claudeState(j); !slices.Equal(got, []string{"/session/.claude", "/session/.claude.json", "/elsewhere/claude"}) {
		t.Errorf("Claude Code: %v", got)
	}
	if got := codexState(j); !slices.Equal(got, []string{"/session/.codex"}) {
		t.Errorf("Codex: %v", got)
	}
	j.Env = append(j.Env, "CODEX_HOME=/elsewhere/codex")
	if got := codexState(j); !slices.Equal(got, []string{"/elsewhere/codex"}) {
		t.Errorf("Codex with CODEX_HOME: %v", got)
	}
	if got := j.homePaths(".gemini"); !slices.Equal(got, []string{"/session/.gemini"}) {
		t.Errorf("Antigravity: %v", got)
	}
	var none *Sandbox
	if none.with("/anything") != nil {
		t.Error("a job without a sandbox got one")
	}
}
