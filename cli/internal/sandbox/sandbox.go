// Package sandbox keeps a session the daemon starts from writing anywhere but the folders it is given:
// its worktree, its clone's git folder, the tools and caches, the temporary folders and its run folder.
// It reads everything it could read before. On a session's mistake — `rm -rf "$DUTYBOARD_HOME"`, a
// script cleaning the wrong folder — the kernel refuses the write instead of the machine losing its
// state and every other duty's work (docs/design/session-sandbox.md).
//
// The daemon starts the agent as `dutyboard sandbox-exec --write DIR… -- agent args…`. That process
// asks the kernel to restrict it, then becomes the agent: the rules hold for the agent and for every
// process it starts, its tools, hooks and MCP servers included, and nothing in the session can lift
// them. Only Linux has a sandbox yet, with Landlock; elsewhere Probe says why not and the daemon starts
// sessions as before.
package sandbox

import (
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
)

// Command is the subcommand of dutyboard that runs a command sandboxed.
const Command = "sandbox-exec"

// MinABI is the oldest Landlock that can keep a session's writes to its folders: ABI 3 (Linux 6.2) is
// the first to refuse truncating a file by its path, which an older one lets a session do to any file
// this user can write. On an older one sessions are not sandboxed at all, rather than seemingly.
const MinABI = 3

// Support is whether this machine can sandbox a session.
type Support struct {
	// ABI is the version of Landlock the kernel offers, 0 for none.
	ABI int
	// Why is why sessions cannot be sandboxed here, when they cannot.
	Why string
}

// OK reports whether sessions can be sandboxed on this machine.
func (s Support) OK() bool { return s.ABI >= MinABI }

// ForABI is what a kernel offering Landlock ABI abi, 1 or newer, can do.
func ForABI(abi int) Support {
	if abi < MinABI {
		return Support{ABI: abi, Why: fmt.Sprintf("this Linux kernel's Landlock (ABI %d) cannot refuse emptying a file by its path; sessions are sandboxed from ABI %d, Linux 6.2", abi, MinABI)}
	}
	return Support{ABI: abi}
}

// Probe asks the kernel whether it can sandbox, and which version of it. It is cheap and changes only
// with the kernel, but is asked afresh each time: a machine can be booted into another.
func Probe() Support { return probe() }

// Wrap is the command line that runs argv sandboxed by exe — this dutyboard — given the paths it may
// write. A path that does not exist when the command starts cannot be written, nor made, by it. A
// relative path, which an unset variable can make of a setting, is left out, and so is a repeat.
func Wrap(exe string, write, argv []string) []string {
	out := []string{exe, Command}
	seen := map[string]bool{}
	for _, w := range write {
		if !filepath.IsAbs(w) || seen[filepath.Clean(w)] {
			continue
		}
		seen[filepath.Clean(w)] = true
		out = append(out, "--write", filepath.Clean(w))
	}
	return append(append(out, "--"), argv...)
}

const usage = "usage: dutyboard " + Command + " [--write PATH]… -- command [args…]"

// Exit codes of sandbox-exec itself, which never returns once the command has started: a shell's, for a
// command it could not start or could not find.
const (
	exitCannotRun = 126
	exitNotFound  = 127
)

// Main is `dutyboard sandbox-exec`, with the arguments after its name. It restricts this process to
// writing the given paths and replaces itself with the command, so it returns only when that fails —
// and then the command has not run at all: a session is never started unsandboxed after the daemon
// asked for a sandbox.
func Main(args []string) int { return run(args, os.Stderr) }

func run(args []string, stderr io.Writer) int {
	write, argv, err := parse(args)
	if err != nil {
		fmt.Fprintf(stderr, "dutyboard %s: %v\n%s\n", Command, err, usage)
		return exitCannotRun
	}
	bin, err := exec.LookPath(argv[0])
	if err != nil {
		fmt.Fprintf(stderr, "dutyboard %s: %v\n", Command, err)
		return exitNotFound
	}
	err = restrictAndExec(write, bin, argv, os.Environ())
	fmt.Fprintf(stderr, "dutyboard %s: %v\n", Command, err)
	return exitCannotRun
}

func parse(args []string) (write, argv []string, err error) {
	fs := flag.NewFlagSet(Command, flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	fs.Func("write", "a path the command may write", func(p string) error {
		if !filepath.IsAbs(p) {
			return fmt.Errorf("%q is not an absolute path", p)
		}
		write = append(write, p)
		return nil
	})
	if err := fs.Parse(args); err != nil {
		return nil, nil, err
	}
	if argv = fs.Args(); len(argv) == 0 {
		return nil, nil, errors.New("no command to run")
	}
	return write, argv, nil
}
