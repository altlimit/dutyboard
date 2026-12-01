//go:build !windows

package withsecrets

import (
	"os"
	"syscall"
)

// forward passes a signal on to the command. The command stays in the session's process group, so a
// session being stopped signals it directly as well: it may be told twice, which a command being
// stopped takes as being told once.
func forward(p *os.Process, sig os.Signal) { _ = p.Signal(sig) }

// exitCode is the command's, as a shell answers it: 128 and the signal's number for a command a
// signal ended.
func exitCode(state *os.ProcessState) int {
	if status, ok := state.Sys().(syscall.WaitStatus); ok && status.Signaled() {
		return 128 + int(status.Signal())
	}
	return state.ExitCode()
}
