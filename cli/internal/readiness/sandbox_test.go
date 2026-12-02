package readiness

import (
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

	probeSandbox = func() sandbox.Support { return sandbox.Support{Why: "Landlock is not turned on"} }
	it, ok = sandboxItem()
	if !ok || it.State != Todo || !it.Needed || !strings.Contains(it.Detail, "sessions run without it: Landlock is not turned on") {
		t.Errorf("on a kernel that cannot: %+v", it)
	}
	// What the board keeps of an item's detail, with the longest reason a kernel gives.
	probeSandbox = func() sandbox.Support {
		return sandbox.Support{Why: "this Linux kernel was built without Landlock, which sandboxes sessions (Linux 5.13 or newer, with CONFIG_SECURITY_LANDLOCK)"}
	}
	if it, _ := sandboxItem(); len([]rune(it.Detail)) > 400 {
		t.Errorf("the warning is %d characters, more than the board keeps", len([]rune(it.Detail)))
	}
}
