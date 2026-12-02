package sandbox

import (
	"errors"
	"fmt"
	"runtime"
	"unsafe"

	"golang.org/x/sys/unix"
)

// The kinds of write Landlock can refuse. Reads, running programs and device ioctls are left out of
// the ruleset, so they stay as open as they were: the sandbox is about writes.
const (
	writeAccess = unix.LANDLOCK_ACCESS_FS_WRITE_FILE |
		unix.LANDLOCK_ACCESS_FS_REMOVE_DIR |
		unix.LANDLOCK_ACCESS_FS_REMOVE_FILE |
		unix.LANDLOCK_ACCESS_FS_MAKE_CHAR |
		unix.LANDLOCK_ACCESS_FS_MAKE_DIR |
		unix.LANDLOCK_ACCESS_FS_MAKE_REG |
		unix.LANDLOCK_ACCESS_FS_MAKE_SOCK |
		unix.LANDLOCK_ACCESS_FS_MAKE_FIFO |
		unix.LANDLOCK_ACCESS_FS_MAKE_BLOCK |
		unix.LANDLOCK_ACCESS_FS_MAKE_SYM
	// fileAccess is what a rule on a file, rather than a folder, may allow.
	fileAccess = unix.LANDLOCK_ACCESS_FS_WRITE_FILE | unix.LANDLOCK_ACCESS_FS_TRUNCATE
)

// handledAccess is what the ruleset restricts on a kernel offering ABI abi. Version 1 cannot allow a
// file to be moved or linked from one folder to another at all, so there such a move answers EXDEV and
// tools copy instead, as they would across disks. Version 2 lets one be moved between the folders a
// session may write. Version 3 adds truncating a file by its path, which version 2 cannot refuse.
func handledAccess(abi int) uint64 {
	access := uint64(writeAccess)
	if abi >= 2 {
		access |= unix.LANDLOCK_ACCESS_FS_REFER
	}
	if abi >= 3 {
		access |= unix.LANDLOCK_ACCESS_FS_TRUNCATE
	}
	return access
}

func probe() Support {
	abi, err := landlockABI()
	switch {
	case err == nil:
		return Support{ABI: abi}
	case errors.Is(err, unix.ENOSYS):
		return Support{Why: "this Linux kernel was built without Landlock, which sandboxes sessions (Linux 5.13 or newer, with CONFIG_SECURITY_LANDLOCK)"}
	case errors.Is(err, unix.EOPNOTSUPP):
		return Support{Why: "Landlock is built into this Linux kernel but not turned on: add landlock to the lsm= kernel boot parameter"}
	default:
		return Support{Why: fmt.Sprintf("asking the kernel for Landlock: %v", err)}
	}
}

func landlockABI() (int, error) {
	abi, _, errno := unix.Syscall(unix.SYS_LANDLOCK_CREATE_RULESET, 0, 0, unix.LANDLOCK_CREATE_RULESET_VERSION)
	if errno != 0 {
		return 0, errno
	}
	return int(abi), nil
}

// restrictAndExec restricts this process to writing the paths in write, then becomes bin. Landlock
// restricts the thread that asks, and every process that thread starts; so the thread is held from the
// asking to the exec, which makes the whole process the restricted thread.
func restrictAndExec(write []string, bin string, argv, env []string) error {
	runtime.LockOSThread()
	if err := restrict(write); err != nil {
		return err
	}
	return unix.Exec(bin, argv, env)
}

func restrict(write []string) error {
	abi, err := landlockABI()
	if err != nil {
		return fmt.Errorf("this kernel cannot sandbox: %w", err)
	}
	handled := handledAccess(abi)
	// Only the first field: a kernel older than the others refuses a larger struct with them set, and
	// this ruleset restricts no network access and no scope.
	attr := unix.LandlockRulesetAttr{Access_fs: handled}
	fd, _, errno := unix.Syscall(unix.SYS_LANDLOCK_CREATE_RULESET, uintptr(unsafe.Pointer(&attr)), unsafe.Sizeof(attr.Access_fs), 0)
	if errno != 0 {
		return fmt.Errorf("making the sandbox's rules: %w", errno)
	}
	ruleset := int(fd)
	defer unix.Close(ruleset)
	for _, p := range write {
		if err := allowWrite(ruleset, p, handled); err != nil {
			return err
		}
	}
	// Required of an unprivileged process before it restricts itself; it also keeps a setuid program the
	// session runs from gaining what the sandbox took away.
	if err := unix.Prctl(unix.PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0); err != nil {
		return fmt.Errorf("setting no_new_privs: %w", err)
	}
	if _, _, errno := unix.Syscall(unix.SYS_LANDLOCK_RESTRICT_SELF, uintptr(ruleset), 0, 0); errno != 0 {
		return fmt.Errorf("applying the sandbox: %w", errno)
	}
	return nil
}

// allowWrite allows every write the ruleset handles beneath p, or to p itself when it is a file. A
// path that is not there is skipped: there is nothing to attach a rule to, and its parent is not one
// the session may write in, so it cannot be made either.
func allowWrite(ruleset int, p string, handled uint64) error {
	fd, err := unix.Open(p, unix.O_PATH|unix.O_CLOEXEC, 0)
	if errors.Is(err, unix.ENOENT) {
		return nil
	}
	if err != nil {
		return fmt.Errorf("opening %s for the sandbox: %w", p, err)
	}
	defer unix.Close(fd)
	var st unix.Stat_t
	if err := unix.Fstat(fd, &st); err != nil {
		return fmt.Errorf("reading %s for the sandbox: %w", p, err)
	}
	access := handled
	if st.Mode&unix.S_IFMT != unix.S_IFDIR {
		access &= fileAccess
	}
	rule := unix.LandlockPathBeneathAttr{Allowed_access: access, Parent_fd: int32(fd)}
	if _, _, errno := unix.Syscall6(unix.SYS_LANDLOCK_ADD_RULE, uintptr(ruleset), unix.LANDLOCK_RULE_PATH_BENEATH, uintptr(unsafe.Pointer(&rule)), 0, 0, 0); errno != 0 {
		return fmt.Errorf("allowing writes to %s: %w", p, errno)
	}
	return nil
}
