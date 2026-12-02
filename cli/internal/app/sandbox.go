package app

import (
	"fmt"

	"github.com/altlimit/dutyboard/cli/internal/sandbox"
	"github.com/altlimit/dutyboard/cli/internal/state"
	"github.com/altlimit/dutyboard/cli/internal/ui"
)

// SetSandbox turns this machine's write sandbox for sessions on or off, says what its kernel can do,
// and has a running daemon show it in the Checklist now. A session reads the setting when it starts,
// so the next one is started the new way.
func SetSandbox(u *ui.UI, setting string) error {
	if setting != state.SandboxOn && setting != state.SandboxOff {
		return fmt.Errorf("--sandbox takes %q or %q, not %q", state.SandboxOn, state.SandboxOff, setting)
	}
	cfg, err := state.LoadConfig()
	if err != nil {
		return err
	}
	cfg.Sandbox = setting
	if err := cfg.Save(); err != nil {
		return err
	}
	if setting == state.SandboxOff {
		u.OK("sessions started from now on write wherever this user can, as before")
		return reloadDaemon(u)
	}
	if s := sandbox.Probe(); s.OK() {
		u.OK("sessions started from now on write only in their own folders, the tools, caches and temporary folders (Landlock ABI %d)", s.ABI)
	} else {
		u.Warn("this machine cannot sandbox its sessions, so they run without it and its Checklist says so: %s", s.Why)
	}
	return reloadDaemon(u)
}
