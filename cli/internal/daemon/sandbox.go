package daemon

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"github.com/altlimit/dutyboard/cli/internal/runner"
	"github.com/altlimit/dutyboard/cli/internal/sandbox"
	"github.com/altlimit/dutyboard/cli/internal/state"
	"github.com/altlimit/dutyboard/cli/internal/tools"
)

// A session can be started in a sandbox that keeps it, and everything it starts, from writing outside
// its own folders (docs/design/session-sandbox.md).

// probeSandbox is what the kernel says it can do, and everydayWrites the places every session may
// write: variables, so a test can stand in a kernel without Landlock, or temporary folders of its own.
var (
	probeSandbox   = sandbox.Probe
	everydayWrites = sandbox.Everyday
)

// sandboxing reports whether the next session is to be sandboxed: this machine asks for it, and its
// kernel can. A machine that asks and cannot runs its sessions without it, as a person decided: its
// Checklist warns (readiness), and the log says so once.
func (d *Daemon) sandboxing() bool {
	cfg, err := state.LoadConfig()
	if err != nil {
		d.log.Printf("reading this machine's settings for the sandbox; sessions run without it: %v", err)
		return false
	}
	if !cfg.Sandboxed() {
		d.sayChanged("sandbox", "")
		return false
	}
	s := probeSandbox()
	if !s.OK() {
		d.sayChanged("sandbox", "this machine asks for the write sandbox, but sessions run without it: "+s.Why)
		return false
	}
	d.sayChanged("sandbox", fmt.Sprintf("sessions are sandboxed: they write only in their own folders (Landlock ABI %d)", s.ABI))
	return true
}

// sayChanged logs line when it is not what was said last about topic, so each session starting adds
// nothing to the log, and turning the sandbox off and on again says so. "" says nothing.
func (d *Daemon) sayChanged(topic, line string) {
	d.mu.Lock()
	same := d.said[topic] == line
	if d.said == nil {
		d.said = map[string]string{}
	}
	d.said[topic] = line
	d.mu.Unlock()
	if !same && line != "" {
		d.log.Print(line)
	}
}

// sessionSandbox is the sandbox a session of j is started in: it may write its own folders (its
// worktree, run folder and j.Writable), the places every session may (everydayWrites) where the
// session's own environment puts them — a registered tool's GOCACHE, not the daemon's — and what this
// machine's owner added. The agent adds its own state (runner).
func (d *Daemon) sessionSandbox(j runner.Job) *runner.Sandbox {
	// Sessions install what this machine lacks in the tools folder, which they could not make.
	if err := os.MkdirAll(tools.Dir(), 0o755); err != nil {
		d.log.Printf("making the tools folder sandboxed sessions install in: %v", err)
	}
	write := append([]string{j.Dir, j.SessionDir}, j.Writable...)
	write = append(write, everydayWrites(j.Environ())...)
	if cfg, err := state.LoadConfig(); err == nil {
		write = append(write, ownerWrites(cfg.SandboxWrite, sandbox.Getenv(j.Environ(), "HOME"))...)
	}
	for _, w := range write {
		if filepath.IsAbs(w) && within(filepath.Clean(state.Home()), filepath.Clean(w)) {
			d.sayChanged("sandbox home", fmt.Sprintf("the sandbox cannot keep sessions out of dutyboard's own folder %s: it is inside %s, which they may write", state.Home(), w))
		}
	}
	return &runner.Sandbox{Exe: d.exe, Write: write}
}

// ownerWrites are the paths a machine's owner added to what sessions may write, with "~/" as home, the
// session's home folder.
func ownerWrites(paths []string, home string) []string {
	out := make([]string, 0, len(paths))
	for _, p := range paths {
		if rest, ok := strings.CutPrefix(p, "~/"); ok && home != "" {
			p = filepath.Join(home, rest)
		}
		out = append(out, p)
	}
	return out
}
