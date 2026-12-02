//go:build !windows

package withsecrets

import (
	"os"
	"syscall"
)

// stopSignals are those that end the wrapper when a terminal, a stopped session or a closed pipe sends
// them. Caught, the command's files are removed first, however the wrapper is ended short of SIGKILL —
// and then the daemon removes them when the session ends.
var stopSignals = []os.Signal{os.Interrupt, syscall.SIGTERM, syscall.SIGHUP, syscall.SIGQUIT, syscall.SIGPIPE}

// forward passes a signal on to the command. The command stays in the session's process group, so a
// session being stopped signals it directly as well: it may be told twice, which a command being
// stopped takes as being told once. SIGPIPE is what the command would have had itself from the closed
// pipe it writes to.
func forward(p *os.Process, sig os.Signal) { _ = p.Signal(sig) }

// exitCode is the command's, as a shell answers it: 128 and the signal's number for a command a
// signal ended.
func exitCode(state *os.ProcessState) int {
	if status, ok := state.Sys().(syscall.WaitStatus); ok && status.Signaled() {
		return signalled(status.Signal())
	}
	return state.ExitCode()
}
