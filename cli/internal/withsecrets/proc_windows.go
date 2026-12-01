//go:build windows

package withsecrets

import "os"

// forward has nothing to do on Windows: a console's Ctrl+C or close reaches every process attached to
// it, the command included, and a session being stopped is ended with taskkill /T, which ends the
// command with it.
func forward(*os.Process, os.Signal) {}

func exitCode(state *os.ProcessState) int { return state.ExitCode() }
