package app

import (
	"strings"
	"testing"

	"github.com/altlimit/dutyboard/cli/internal/state"
	"github.com/altlimit/dutyboard/cli/internal/ui"
)

// `dutyboard --sandbox on|off` keeps the setting in config.json, leaving the rest of it, and takes
// nothing else.
func TestTheSandboxIsTurnedOnAndOffForTheMachine(t *testing.T) {
	t.Setenv("DUTYBOARD_HOME", t.TempDir())
	t.Setenv("DUTYBOARD_BRIDGE", "")
	t.Setenv("DUTYBOARD_RUN_TOKEN", "")
	if err := (&state.Config{MachineName: "box", SandboxWrite: []string{"~/.pyenv"}}).Save(); err != nil {
		t.Fatal(err)
	}
	var out strings.Builder
	u := &ui.UI{Out: &out}
	for _, setting := range []string{state.SandboxOn, state.SandboxOff, state.SandboxOn} {
		if err := SetSandbox(u, setting); err != nil {
			t.Fatal(err)
		}
		cfg, err := state.LoadConfig()
		if err != nil {
			t.Fatal(err)
		}
		if cfg.Sandbox != setting || cfg.Sandboxed() != (setting == state.SandboxOn) || cfg.MachineName != "box" || len(cfg.SandboxWrite) != 1 {
			t.Fatalf("after --sandbox %s: %+v", setting, cfg)
		}
	}
	if !strings.Contains(out.String(), "sessions started from now on") && !strings.Contains(out.String(), "cannot sandbox its sessions") {
		t.Errorf("it said: %q", out.String())
	}
	if err := SetSandbox(u, "yes"); err == nil || !strings.Contains(err.Error(), `"on" or "off"`) {
		t.Errorf("--sandbox yes: %v", err)
	}
	if cfg, _ := state.LoadConfig(); cfg.Sandbox != state.SandboxOn {
		t.Errorf("a refused setting changed it to %q", cfg.Sandbox)
	}
}
