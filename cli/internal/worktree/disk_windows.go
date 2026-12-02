package worktree

import (
	"path/filepath"
	"strings"
)

// onOneDisk reports whether the folders a and b are on one drive, the only way a folder moves from one
// to the other by renaming it, as `git worktree move` does.
func onOneDisk(a, b string) bool {
	if abs, err := filepath.Abs(a); err == nil {
		a = abs
	}
	if abs, err := filepath.Abs(b); err == nil {
		b = abs
	}
	return strings.EqualFold(filepath.VolumeName(a), filepath.VolumeName(b))
}
