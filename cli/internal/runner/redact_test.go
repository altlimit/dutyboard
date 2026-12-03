package runner

import (
	"fmt"
	"strings"
	"testing"

	"github.com/altlimit/dutyboard/cli/internal/redact"
)

func TestActivityMasksBeforeTheRunnerShortensTheCommand(t *testing.T) {
	const value = "test-secret-would-be-cut-off-before-the-end"
	mask := redact.New([]redact.Entry{{Label: "API_TOKEN", Value: value}}).String
	command := strings.Repeat("x", 70) + value
	cases := []struct {
		name  string
		input string
		read  stream
	}{
		{"claude", `{"type":"assistant","message":{"content":[{"type":"tool_use","name":"Bash","input":{"command":%q}}]}}`, &claudeStream{mask: mask}},
		{"codex", `{"type":"item.started","item":{"type":"command_execution","command":%q}}`, &codexStream{mask: mask}},
		{"cursor", `{"type":"tool_call","subtype":"started","tool_call":{"shellToolCall":{"args":{"command":%q}}}}`, &cursorStream{mask: mask}},
		{"antigravity", `{"event":"step_update","step_update":{"step_index":1,"state":"ACTIVE","step_type":"tool","tool_info":{"name":"run_command","parameters":{"CommandLine":%q}}}}`, &antigravityStream{mask: mask}},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			got := c.read.Read([]byte(fmt.Sprintf(c.input, command)), &Outcome{})
			want := "Running `" + strings.Repeat("x", 70) + "[secret:API_TOKEN]`"
			if got != want {
				t.Fatal("a command description was either cut before masking or lost")
			}
		})
	}
}
