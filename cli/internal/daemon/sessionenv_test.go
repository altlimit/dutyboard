package daemon

import (
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/altlimit/dutyboard/cli/internal/localmcp"
	"github.com/altlimit/dutyboard/cli/internal/state"
	"github.com/altlimit/dutyboard/cli/internal/tools"
)

// No session is told where the daemon's home is: not by DUTYBOARD_HOME, which a service sets for the
// daemon itself, nor by any other variable naming a folder in it. One that knew deleted the home, and
// every worktree in it, with `rm -rf "$DUTYBOARD_HOME"`. Its own commands reach the daemon at the bridge.
func TestASessionsEnvironmentLeadsNowhereNearTheDaemonsHome(t *testing.T) {
	d, logs := grantingDaemon(t)
	// Cleaned, as every path joined to it is, so that finding it in a value is a plain search.
	home := filepath.Clean(state.Home())
	elsewhere := filepath.Join(t.TempDir(), "bin")
	// What a daemon run as a service inherits, and what an older one put in tools' settings.
	t.Setenv(homeVar, home)
	t.Setenv("DUTYBOARD_STATE_COPY", filepath.Join(home, "logs"))
	t.Setenv("PATH", strings.Join([]string{filepath.Join(home, "tools", "gh", "bin"), elsewhere}, string(os.PathListSeparator)))
	t.Setenv("LANG", "en_US.UTF-8")
	d.tools = &tools.Registry{Tools: []tools.Tool{
		{Name: "kept", Path: filepath.Join(home, "tools", "kept"), Env: map[string]string{"KEPT_HOME": filepath.Join(home, "tools", "kept")}},
		{Name: "node", Path: filepath.Join(t.TempDir(), "node", "bin")},
	}}
	d.bridge = "127.0.0.1:4242"
	run := d.tokens["tok-work"]

	j := d.job(run, d.views["shop"], t.TempDir(), "", "", state.RunRecord{}, false)
	if j.Inherit == nil {
		t.Fatal("the session would inherit the daemon's whole environment")
	}
	env := append(slices.Clone(j.Inherit), j.Env...)
	for _, kv := range env {
		name, value, _ := strings.Cut(kv, "=")
		if strings.EqualFold(name, homeVar) {
			t.Errorf("the session is given %s", name)
		}
		if strings.Contains(value, home) {
			t.Errorf("the session's %s leads to the daemon's home", name)
		}
	}

	last := func(name string) string {
		value := ""
		for _, kv := range env {
			if n, v, _ := strings.Cut(kv, "="); n == name {
				value = v
			}
		}
		return value
	}
	if last("DUTYBOARD_RUN_TOKEN") != run.Token || last(localmcp.BridgeEnv) != "127.0.0.1:4242" {
		t.Errorf("the session cannot reach the daemon: token %t, bridge %q", last("DUTYBOARD_RUN_TOKEN") == run.Token, last(localmcp.BridgeEnv))
	}
	path := filepath.SplitList(last("PATH"))
	if !slices.Contains(path, elsewhere) || !slices.Contains(path, d.tools.Tools[1].Path) {
		t.Errorf("the session's PATH lost what is outside the home: %v", path)
	}
	if last("LANG") != "en_US.UTF-8" || last("DUTYBOARD_TOOLS") != tools.Dir() {
		t.Errorf("the session lost what leads nowhere near the home: LANG=%q DUTYBOARD_TOOLS=%q", last("LANG"), last("DUTYBOARD_TOOLS"))
	}
	// The bridge's own server, which the agent starts, is the one thing told where the home is.
	if j.MCPServers[0].Name != "dutyboard" || j.MCPServers[0].Env[homeVar] != home {
		t.Errorf("the dutyboard MCP server is not told the home: %+v", j.MCPServers[0].Env)
	}

	// The prompt lists only the tools the session is given, and the daemon says which it hides.
	listed := d.tools.Describe(d.hidden)
	if strings.Contains(listed, home) || strings.Contains(listed, "kept") || !strings.Contains(listed, "node") {
		t.Errorf("the prompt lists a tool the session is not given:\n%s", listed)
	}
	d.sayWhatIsHidden()
	if said := logs.String(); !strings.Contains(said, "tool kept ") || strings.Contains(said, "tool node ") {
		t.Errorf("the daemon did not say which tool it hides: %q", said)
	}
}

// A machine that keeps its projects root in the daemon's home is warned, and its sessions are still
// given what is in the root — they work inside it, so hiding it hides nothing.
func TestAProjectsRootInTheHomeIsWarnedOfAndStillGiven(t *testing.T) {
	d, logs := grantingDaemon(t)
	home := filepath.Clean(state.Home())
	d.opt.Config.ProjectsRoot = filepath.Join(home, "projects")
	tool := filepath.Join(home, "projects", "_tools", "node", "bin")
	d.tools = &tools.Registry{Tools: []tools.Tool{{Name: "node", Path: tool}}}
	if env := d.withoutHome([]string{"PATH=" + tool, "STATE=" + filepath.Join(home, "logs")}); !slices.Equal(env, []string{"PATH=" + tool}) {
		t.Errorf("the session's environment is %v", env)
	}
	if !strings.Contains(d.tools.Describe(d.hidden), tool) {
		t.Error("a tool in the projects root is not listed")
	}
	d.sayWhatIsHidden()
	if !strings.Contains(logs.String(), "is inside dutyboard's own folder") {
		t.Errorf("a projects root in the home is not warned of: %q", logs.String())
	}
}
