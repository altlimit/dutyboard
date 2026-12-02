//go:build !linux

package sandbox

import (
	"errors"
	"runtime"
)

// Seatbelt on macOS and a restricted token or AppContainer on Windows are later work
// (docs/design/session-sandbox.md); until then sessions there start as they always have.
func probe() Support {
	return Support{Why: "dutyboard sandboxes sessions only on Linux so far; on " + runtime.GOOS + " they write wherever this user can"}
}

func restrictAndExec(write []string, bin string, argv, env []string) error {
	return errors.New("this dutyboard cannot sandbox a command on " + runtime.GOOS)
}
