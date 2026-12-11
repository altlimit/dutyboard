package runner

import (
	"slices"
	"strings"
	"testing"
)

// A read-only session (a chat) gets the agent's own read-only means where the machine's sandbox is not
// keeping it to its folder, and the ordinary ones where it is.
func TestReadOnlyClaude(t *testing.T) {
	j := Job{Prompt: "hi", Access: Access{ReadOnly: true}}
	args, err := claudeArgs(j)
	if err != nil {
		t.Fatal(err)
	}
	line := strings.Join(args, " ")
	if !strings.Contains(line, "--permission-mode default") {
		t.Fatalf("read-only Claude asks nothing and edits nothing: %s", line)
	}
	allowed := claudeAllowed(j)
	for _, tool := range []string{"Edit", "Write", "MultiEdit", "NotebookEdit", "Bash", "PowerShell"} {
		if slices.Contains(allowed, tool) {
			t.Errorf("%s allowed in a read-only session: %v", tool, allowed)
		}
	}
	if !slices.Contains(allowed, "Read") || !slices.Contains(allowed, "Bash(git log:*)") {
		t.Errorf("reading tools missing: %v", allowed)
	}

	j.Sandbox = &Sandbox{Exe: "dutyboard"}
	if args, _ := claudeArgs(j); !strings.Contains(strings.Join(args, " "), "--permission-mode acceptEdits") {
		t.Errorf("inside the machine's sandbox the session keeps its usual mode: %v", args)
	}
	if !slices.Contains(claudeAllowed(j), "Bash") {
		t.Error("inside the machine's sandbox the session keeps its usual tools")
	}
}

func TestReadOnlyCodex(t *testing.T) {
	args, _ := codexArgs(Job{Prompt: "hi", Access: Access{ReadOnly: true}})
	line := strings.Join(args, " ")
	if !strings.Contains(line, `sandbox_mode="read-only"`) || !strings.Contains(line, `approval_policy="never"`) || strings.Contains(line, "auto_review") {
		t.Fatalf("read-only Codex: its own read-only sandbox and nothing approved out of it: %s", line)
	}
	args, _ = codexArgs(Job{Prompt: "hi", Access: Access{ReadOnly: true}, Sandbox: &Sandbox{Exe: "dutyboard"}})
	if line := strings.Join(args, " "); !strings.Contains(line, `sandbox_mode="danger-full-access"`) {
		t.Fatalf("inside the machine's sandbox Codex runs without its own: %s", line)
	}
}
