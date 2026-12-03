package state

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"time"
)

var errCredentialsBusy = errors.New("another process is updating credentials; try again")

func lockCredentialFile(path string, wait time.Duration) (*os.File, error) {
	ctx, cancel := context.WithTimeout(context.Background(), wait)
	defer cancel()
	f, err := lockStateFile(ctx, path)
	if errors.Is(err, context.DeadlineExceeded) {
		return nil, errCredentialsBusy
	}
	return f, err
}

// Closing the handle, including on process exit, releases the lock. The empty lock file stays so
// concurrent processes always lock the same file.
func lockStateFile(ctx context.Context, path string) (*os.File, error) {
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return nil, err
	}
	f, err := os.OpenFile(path, os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return nil, err
	}
	ticker := time.NewTicker(25 * time.Millisecond)
	defer ticker.Stop()
	for {
		if err := ctx.Err(); err != nil {
			return nil, errors.Join(err, f.Close())
		}
		locked, err := tryLockStateFile(f)
		if err != nil {
			return nil, errors.Join(err, f.Close())
		}
		if locked {
			return f, nil
		}
		select {
		case <-ctx.Done():
			return nil, errors.Join(ctx.Err(), f.Close())
		case <-ticker.C:
		}
	}
}
