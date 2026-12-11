package state

import (
	"context"
	"errors"
	"os"
	"time"
)

// ErrDaemonRunning is another daemon holding this home's daemon lock.
var ErrDaemonRunning = errors.New("another dutyboard is already running for this home")

// LockDaemon takes this home's daemon lock, held until the file is closed or the process ends. One
// daemon per home: a second resumes the same duties in the same worktrees, and its sessions cannot
// reach the board. run/daemon.json alone cannot say so, because a daemon writes it only after it has
// started, and a cron start in that window found nothing there and started a second daemon beside it.
// It waits up to wait for a daemon that is stopping, which holds the lock until its sessions end.
func LockDaemon(ctx context.Context, wait time.Duration) (*os.File, error) {
	waitCtx, cancel := context.WithTimeout(ctx, wait)
	defer cancel()
	f, err := lockStateFile(waitCtx, Path("run", "daemon.lock"))
	if err != nil && ctx.Err() == nil && errors.Is(err, context.DeadlineExceeded) {
		return nil, ErrDaemonRunning
	}
	return f, err
}
