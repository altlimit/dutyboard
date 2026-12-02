package withsecrets

import (
	"context"
	"os"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/altlimit/dutyboard/cli/internal/board"
	"github.com/altlimit/dutyboard/cli/internal/prompt"
	"github.com/altlimit/dutyboard/cli/internal/worktree"
)

// Execute the rendered instruction through the real wrapper and bridge client, with only the
// daemon's transport endpoint standing in for a live board. No deploy or credential file is needed.
func TestRenderedDeployRunsWithSecrets(t *testing.T) {
	if runtime.GOOS == "windows" && worktree.GitBash() == "" {
		t.Skip("the command fixture uses POSIX shell syntax; PowerShell rendering has its own tests")
	}
	d := session(t)
	t.Setenv("WITHSECRETS_AS_WRAPPER", "1")
	t.Setenv("API_KEY", "outer-shell-must-not-expand-this")
	in := prompt.Input{
		Duty: board.Duty{Kind: "work"}, Mode: "push",
		Board: board.BoardView{Profile: &board.Profile{
			Deploy:  board.Deploy{Method: "command", Command: `printf '%s\n' "shipping's credential=$API_KEY"; test -f "$CERT"`, Secrets: []string{"API_KEY", "CERT", "REMOVED", "API_KEY"}},
			Secrets: []board.BoardSecret{{Name: "API_KEY"}, {Name: "CERT", As: "file"}},
		}},
		WithSecrets: prompt.WithSecretsCommand(os.Args[0]),
	}
	system, err := prompt.System(in)
	if err != nil {
		t.Fatal(err)
	}
	assertNoValue(t, "prompt", system)
	_, fenced, found := strings.Cut(system, "deploy from the worktree with:\n~~~sh\n")
	if !found {
		t.Fatal("missing deploy instruction")
	}
	line, _, found := strings.Cut(fenced, "\n~~~")
	if !found {
		t.Fatal("missing end of deploy instruction")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	out, err := worktree.Shell(ctx, t.TempDir(), line, os.Environ())
	if err != nil || strings.TrimSpace(out) != "shipping's credential=[secret:API_KEY]" {
		t.Fatalf("rendered deploy: %q, %v", out, err)
	}
	assertNoValue(t, "deploy output", out)
	if d.calls() != 1 {
		t.Fatalf("deploy asked for secrets %d times", d.calls())
	}
	d.mu.Lock()
	asked := strings.Join(d.asked[0], ",")
	d.mu.Unlock()
	if asked != "API_KEY,CERT" {
		t.Fatalf("deploy requested %q", asked)
	}
	entries, err := os.ReadDir(d.dir)
	if err != nil || len(entries) != 0 {
		t.Fatalf("deploy left credential files: %v, %v", entries, err)
	}
}
