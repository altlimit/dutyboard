//go:build !windows

package worktree

import (
	"os"
	"syscall"
)

// onOneDisk reports whether the folders a and b are on one filesystem, the only way a folder moves
// from one to the other by renaming it, as `git worktree move` does. Not knowing counts as one: the
// move is tried, and what fails is said.
func onOneDisk(a, b string) bool {
	ia, errA := os.Stat(a)
	ib, errB := os.Stat(b)
	if errA != nil || errB != nil {
		return true
	}
	sa, okA := ia.Sys().(*syscall.Stat_t)
	sb, okB := ib.Sys().(*syscall.Stat_t)
	return !okA || !okB || sa.Dev == sb.Dev
}
