package daemon

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"

	"github.com/altlimit/dutyboard/cli/internal/board"
	"github.com/altlimit/dutyboard/cli/internal/mcpgateway"
	"github.com/altlimit/dutyboard/cli/internal/runner"
	"github.com/altlimit/dutyboard/cli/internal/state"
)

// boardMCPServers are the MCP servers a board's sessions get on this machine, with this machine's
// secrets filled in, and a line for each one it cannot give them: a secret not set here, a command
// not installed, or a name shadowed by the agent's own global config. Secrets stay inside the daemon
// (proxied via `dutyboard mcp --server <name>`), so every CLI can use HTTP and stdio servers with
// secrets alike.
func (d *Daemon) boardMCPServers(v board.BoardView) (servers []runner.MCPServer, missing []string) {
	if v.Profile == nil {
		return nil, nil
	}
	for _, s := range v.Profile.MCPServers {
		var unset []string
		values := map[string]string{}
		for _, name := range s.Secrets {
			val, err := state.Credential(state.MCPSecret(v.ProjectID, s.Name, name))
			if err != nil || val == "" {
				unset = append(unset, name)
				continue
			}
			values[name] = val
		}
		if len(unset) > 0 {
			missing = append(missing, fmt.Sprintf("MCP server %q needs %s for this board on this machine — set it on the console's Machines page, or run `dutyboard --mcp-secrets`", s.Name, strings.Join(unset, ", ")))
			continue
		}
		if s.Command != "" && !d.commandExists(s.Command) {
			missing = append(missing, fmt.Sprintf("MCP server %q runs `%s`, which is not installed on this machine", s.Name, s.Command))
			continue
		}
		if agentName(v) == "antigravity" {
			if why := runner.AntigravityShadowed(s.Name); why != "" {
				missing = append(missing, fmt.Sprintf("MCP server %q %s — left out of Antigravity sessions", s.Name, why))
				continue
			}
		}
		out := runner.MCPServer{Name: s.Name, Command: s.Command, Args: s.Args, URL: s.URL, Tools: s.Tools, Secrets: values}
		if s.URL == "" {
			out.Env = s.Env
		}
		servers = append(servers, out)
	}
	return servers, missing
}

// agentMCPProblem reports an agent-specific MCP blocker on this machine (such as Antigravity's
// global config shadowing "dutyboard" or a board's MCP server) so chooseAgent skips that agent in
// favor of one that can expose every server, on both service and repository/folder boards.
func (d *Daemon) agentMCPProblem(v board.BoardView) string {
	if agentName(v) != "antigravity" {
		return ""
	}
	var problems []string
	if why := runner.AntigravityShadowed("dutyboard"); why != "" {
		problems = append(problems, fmt.Sprintf(`MCP server "dutyboard" %s — remove or rename it in Antigravity's global MCP config`, why))
	}
	if v.Profile != nil {
		for _, s := range v.Profile.MCPServers {
			if why := runner.AntigravityShadowed(s.Name); why != "" {
				problems = append(problems, fmt.Sprintf("MCP server %q %s — left out of Antigravity sessions", s.Name, why))
			}
		}
	}
	return strings.Join(problems, "; ")
}

// proxiedMCPServers builds the secret-free stdio MCP server specs handed to any agent CLI: each
// board server is served by `dutyboard mcp --server <name>` talking to this daemon's gateway.
func (d *Daemon) proxiedMCPServers(run *Run, servers []runner.MCPServer) []runner.MCPServer {
	out := make([]runner.MCPServer, 0, len(servers)+1)
	out = append(out, runner.MCPServer{
		Name: "dutyboard", Command: d.exe, Args: []string{"mcp"},
		Env:     map[string]string{homeVar: state.Home()},
		Secrets: map[string]string{"DUTYBOARD_RUN_TOKEN": run.Token},
	})
	for _, s := range servers {
		out = append(out, runner.MCPServer{
			Name: s.Name, Command: d.exe, Args: []string{"mcp", "--server", s.Name},
			Env:     map[string]string{homeVar: state.Home()},
			Secrets: map[string]string{"DUTYBOARD_RUN_TOKEN": run.Token},
			Tools:   s.Tools,
		})
	}
	return out
}

// newMCPGateway constructs the daemon-side MCP gateway for one session attempt.
func (d *Daemon) newMCPGateway(run *Run, servers []runner.MCPServer, job runner.Job) *mcpgateway.Gateway {
	if len(servers) == 0 {
		return nil
	}
	gwServers := make([]mcpgateway.Server, 0, len(servers))
	for _, s := range servers {
		gwServers = append(gwServers, mcpgateway.Server{
			Name:    s.Name,
			Command: s.Command,
			Args:    s.Args,
			Env:     s.Env,
			URL:     s.URL,
			Secrets: s.Secrets,
			Tools:   s.Tools,
		})
	}
	var sb *mcpgateway.Sandbox
	if job.Sandbox != nil {
		sb = &mcpgateway.Sandbox{Exe: job.Sandbox.Exe, Write: job.Sandbox.Write}
	}
	return mcpgateway.New(gwServers, mcpgateway.Options{
		Dir:       job.Dir,
		BaseEnv:   d.gatewayBaseEnv(),
		ExtraDirs: d.toolDirs(),
		Sandbox:   sb,
		Mask:      run.masker,
	})
}

// gatewayBaseEnv is the clean environment inherited by daemon-spawned stdio MCP servers: no
// DUTYBOARD_HOME, no DUTYBOARD_RUN_TOKEN, no DUTYBOARD_BRIDGE, with registered machine tools on PATH.
func (d *Daemon) gatewayBaseEnv() []string {
	base := d.withoutHome(os.Environ())
	extra := d.withoutHome(d.tools.SessionEnv(d.hidden))
	out := make([]string, 0, len(base)+len(extra))
	out = append(out, base...)
	for _, kv := range extra {
		k, _, ok := strings.Cut(kv, "=")
		if !ok {
			continue
		}
		replaced := false
		for i, existing := range out {
			ek, _, ok := strings.Cut(existing, "=")
			if !ok {
				continue
			}
			if (runtime.GOOS == "windows" && strings.EqualFold(ek, k)) || ek == k {
				out[i] = kv
				replaced = true
				break
			}
		}
		if !replaced {
			out = append(out, kv)
		}
	}
	return out
}

func (d *Daemon) toolDirs() []string {
	if d.tools == nil {
		return nil
	}
	var dirs []string
	for _, t := range d.tools.List() {
		if !t.Missing && t.Path != "" {
			dirs = append(dirs, t.Path)
		}
	}
	return dirs
}

// commandExists looks a server's command up the way a session will find it: on PATH, or among the
// tools registered on this machine.
func (d *Daemon) commandExists(command string) bool {
	if strings.ContainsAny(command, `/\`) {
		_, err := os.Stat(command)
		return err == nil
	}
	if _, err := exec.LookPath(command); err == nil {
		return true
	}
	for _, t := range d.tools.List() {
		if t.Missing {
			continue
		}
		for _, name := range []string{command, command + ".exe", command + ".cmd"} {
			if fi, err := os.Stat(filepath.Join(t.Path, name)); err == nil && !fi.IsDir() {
				return true
			}
		}
	}
	return false
}
