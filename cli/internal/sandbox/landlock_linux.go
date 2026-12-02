package sandbox

import (
	"errors"
	"fmt"
	"runtime"
	"unsafe"

	"golang.org/x/sys/unix"
)

// The kinds of write the ruleset refuses outside the paths it allows, every one Landlock ABI 3 knows
// of: moving or linking a file between folders (REFER) and truncating one by its path among them.
// Reads, running programs and device ioctls are left out of it, so they stay as open as they were: the
// sandbox is about writes.
const (
	handledAccess = unix.LANDLOCK_ACCESS_FS_WRITE_FILE |
		unix.LANDLOCK_ACCESS_FS_REMOVE_DIR |
		unix.LANDLOCK_ACCESS_FS_REMOVE_FILE |
		unix.LANDLOCK_ACCESS_FS_MAKE_CHAR |
		unix.LANDLOCK_ACCESS_FS_MAKE_DIR |
		unix.LANDLOCK_ACCESS_FS_MAKE_REG |
		unix.LANDLOCK_ACCESS_FS_MAKE_SOCK |
		unix.LANDLOCK_ACCESS_FS_MAKE_FIFO |
		unix.LANDLOCK_ACCESS_FS_MAKE_BLOCK |
		unix.LANDLOCK_ACCESS_FS_MAKE_SYM |
		unix.LANDLOCK_ACCESS_FS_REFER |
		unix.LANDLOCK_ACCESS_FS_TRUNCATE
	// fileAccess is what a rule on a file, rather than a folder, may allow.
	fileAccess = unix.LANDLOCK_ACCESS_FS_WRITE_FILE | unix.LANDLOCK_ACCESS_FS_TRUNCATE
)

// kernelABI asks the kernel which Landlock it offers; a variable, so a test can stand in an older one.
var kernelABI = landlockABI

func probe() Support {
	abi, err := kernelABI()
	switch {
	case err == nil:
		return ForABI(abi)
	case errors.Is(err, unix.ENOSYS):
		return Support{Why: "this Linux kernel was built without Landlock, which sandboxes sessions (Linux 6.2 or newer, with CONFIG_SECURITY_LANDLOCK)"}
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

// restrict refuses a kernel whose Landlock is older than MinABI rather than restrict less than it says.
func restrict(write []string) error {
	abi, err := kernelABI()
	if err != nil {
		return fmt.Errorf("this kernel cannot sandbox: %w", err)
	}
	if s := ForABI(abi); !s.OK() {
		return errors.New(s.Why)
	}
	// Only the first field: this ruleset restricts no network access and no scope.
	attr := unix.LandlockRulesetAttr{Access_fs: handledAccess}
	fd, _, errno := unix.Syscall(unix.SYS_LANDLOCK_CREATE_RULESET, uintptr(unsafe.Pointer(&attr)), unsafe.Sizeof(attr.Access_fs), 0)
	if errno != 0 {
		return fmt.Errorf("making the sandbox's rules: %w", errno)
	}
	ruleset := int(fd)
	defer unix.Close(ruleset)
	for _, p := range write {
		if err := allowWrite(ruleset, p); err != nil {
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
func allowWrite(ruleset int, p string) error {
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
	access := uint64(handledAccess)
	if st.Mode&unix.S_IFMT != unix.S_IFDIR {
		access &= fileAccess
	}
	rule := unix.LandlockPathBeneathAttr{Allowed_access: access, Parent_fd: int32(fd)}
	if _, _, errno := unix.Syscall6(unix.SYS_LANDLOCK_ADD_RULE, uintptr(ruleset), unix.LANDLOCK_RULE_PATH_BENEATH, uintptr(unsafe.Pointer(&rule)), 0, 0, 0); errno != 0 {
		return fmt.Errorf("allowing writes to %s: %w", p, errno)
	}
	return nil
}
