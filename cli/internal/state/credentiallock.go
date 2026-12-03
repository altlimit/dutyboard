package state

import (
	"errors"
	"os"
	"path/filepath"
	"time"
)

var errCredentialsBusy = errors.New("another process is updating credentials; try again")

// Closing the handle, including on process exit, releases the lock. The empty lock file stays so
// concurrent processes always lock the same file.
func lockCredentialFile(path string, wait time.Duration) (*os.File, error) {
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return nil, err
	}
	f, err := os.OpenFile(path, os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return nil, err
	}
	deadline := time.Now().Add(wait)
	for {
		locked, err := tryLockCredentialFile(f)
		if err != nil {
			return nil, errors.Join(err, f.Close())
		}
		if locked {
			return f, nil
		}
		if time.Now().After(deadline) {
			return nil, errors.Join(errCredentialsBusy, f.Close())
		}
		time.Sleep(25 * time.Millisecond)
	}
}
