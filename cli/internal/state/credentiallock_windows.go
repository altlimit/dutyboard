package state

import (
	"os"
	"syscall"
	"unsafe"
)

var lockFileEx = syscall.NewLazyDLL("kernel32.dll").NewProc("LockFileEx")

func tryLockCredentialFile(f *os.File) (bool, error) {
	const (
		lockfileFailImmediately = 1
		lockfileExclusiveLock   = 2
		errorLockViolation      = syscall.Errno(33)
	)
	var offset syscall.Overlapped
	// Windows allows locking past EOF, so the sidecar stays empty.
	ok, _, err := lockFileEx.Call(f.Fd(), lockfileFailImmediately|lockfileExclusiveLock, 0, 1, 0, uintptr(unsafe.Pointer(&offset)))
	if ok != 0 {
		return true, nil
	}
	if err == errorLockViolation {
		return false, nil
	}
	return false, err
}
