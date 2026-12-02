package readiness

import (
	"fmt"
	"strings"
	"testing"

	"github.com/altlimit/dutyboard/cli/internal/sandbox"
	"github.com/altlimit/dutyboard/cli/internal/state"
)

// The Checklist shows the sandbox only on a machine that asks for it: ready where the kernel can, and a
// warning, with why, where sessions run without it.
func TestTheSandboxIsInTheChecklistOfAMachineThatAsks(t *testing.T) {
	t.Setenv("DUTYBOARD_HOME", t.TempDir())
	t.Cleanup(func() { probeSandbox = sandbox.Probe })
	set := func(setting string) {
		if err := (&state.Config{Sandbox: setting}).Save(); err != nil {
			t.Fatal(err)
		}
	}
	probeSandbox = func() sandbox.Support { return sandbox.Support{ABI: 6} }

	for _, setting := range []string{"", state.SandboxOff} {
		set(setting)
		if it, ok := sandboxItem(); ok {
			t.Errorf("sandbox %q: %+v", setting, it)
		}
	}

	set(state.SandboxOn)
	it, ok := sandboxItem()
	if !ok || it.Key != "sandbox" || it.State != OK || !it.Needed || !strings.Contains(it.Detail, "Landlock ABI 6") {
		t.Errorf("on a kernel that can: %+v", it)
	}

	// Landlock ABI 1 and 2 cannot refuse emptying a file by its path: the Checklist warns, as for none.
	for abi := 1; abi <= 3; abi++ {
		probeSandbox = func() sandbox.Support { return sandbox.ForABI(abi) }
		it, ok := sandboxItem()
		switch {
		case !ok || !it.Needed:
			t.Errorf("ABI %d: %+v", abi, it)
		case abi < sandbox.MinABI && (it.State != Todo || !strings.Contains(it.Detail, fmt.Sprintf("sessions run without it: this Linux kernel's Landlock (ABI %d) cannot refuse", abi))):
			t.Errorf("ABI %d is not warned of: %+v", abi, it)
		case abi >= sandbox.MinABI && (it.State != OK || !strings.Contains(it.Detail, "Landlock ABI 3")):
			t.Errorf("ABI %d: %+v", abi, it)
		}
	}

	probeSandbox = func() sandbox.Support { return sandbox.Support{Why: "Landlock is not turned on"} }
	it, ok = sandboxItem()
	if !ok || it.State != Todo || !it.Needed || !strings.Contains(it.Detail, "sessions run without it: Landlock is not turned on") {
		t.Errorf("on a kernel that cannot: %+v", it)
	}
	// What the board keeps of an item's detail, with the longest reasons a kernel gives.
	for _, s := range []sandbox.Support{
		{Why: "this Linux kernel was built without Landlock, which sandboxes sessions (Linux 6.2 or newer, with CONFIG_SECURITY_LANDLOCK)"},
		sandbox.ForABI(2),
	} {
		probeSandbox = func() sandbox.Support { return s }
		if it, _ := sandboxItem(); len([]rune(it.Detail)) > 400 {
			t.Errorf("the warning is %d characters, more than the board keeps", len([]rune(it.Detail)))
		}
	}
}
