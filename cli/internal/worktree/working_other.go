//go:build !linux

package worktree

// workingDirs is not known here without asking another program. On Windows a folder a process is
// working in will not move, and the move is tried again later; on macOS such a process is moved with
// its folder, as it is on Linux when a process started after the look.
func workingDirs() []string { return nil }
