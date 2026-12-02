package worktree

import (
	"os"
	"path/filepath"
	"strconv"
)

// workingDirs are the folders this user's processes are working in: a shell left open in a worktree,
// or a session a daemon that died without stopping it left running there. Another user's are not
// readable, and could not be working in this user's worktrees anyway.
func workingDirs() []string {
	procs, err := os.ReadDir("/proc")
	if err != nil {
		return nil
	}
	var dirs []string
	for _, p := range procs {
		if _, err := strconv.Atoi(p.Name()); err != nil {
			continue
		}
		if cwd, err := os.Readlink(filepath.Join("/proc", p.Name(), "cwd")); err == nil {
			dirs = append(dirs, cwd)
		}
	}
	return dirs
}
