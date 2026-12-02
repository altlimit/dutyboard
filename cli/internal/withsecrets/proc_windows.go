//go:build windows

package withsecrets

import (
	"os"
	"syscall"
)

// stopSignals are the console's Ctrl+C and close events, as Go delivers them.
var stopSignals = []os.Signal{os.Interrupt, syscall.SIGTERM}

// forward has nothing to do on Windows: a console's Ctrl+C or close reaches every process attached to
// it, the command included, and a session being stopped is ended with taskkill /T, which ends the
// command with it — the daemon then removes the files the command was given.
func forward(*os.Process, os.Signal) {}

func exitCode(state *os.ProcessState) int { return state.ExitCode() }
