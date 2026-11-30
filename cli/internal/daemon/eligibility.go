package daemon

import (
	"time"

	"github.com/altlimit/dutyboard/cli/internal/board"
)

// eligibilityWake only asks the ordinary loop to poll again. The server remains
// authoritative about eligibility, reservations, pause, capacity and claims.
// Run owns this state, so replacing a timer cannot race a callback from an old one.
type eligibilityWake struct {
	timer *time.Timer
	due   bool
	retry time.Duration
}

func (w *eligibilityWake) channel() <-chan time.Time {
	if w.timer == nil {
		return nil
	}
	return w.timer.C
}

func (w *eligibilityWake) stop() {
	if w.timer != nil {
		w.timer.Stop()
		w.timer = nil
	}
}

func (w *eligibilityWake) fired() {
	w.stop()
	w.due = true
}

func (w *eligibilityWake) update(p *board.Poll) {
	w.stop()
	w.due = false
	w.retry = 0
	if delay, ok := eligibilityDelay(p); ok {
		w.timer = time.NewTimer(delay)
	}
}

func eligibilityDelay(p *board.Poll) (time.Duration, bool) {
	// An older server sends neither field. Never compare with the machine's
	// wall clock: it may be hours ahead of or behind the server.
	if p.ServerNow <= 0 {
		return 0, false
	}
	var earliest int64
	for _, b := range p.Boards {
		if b.NextEligibleAt > 0 && (earliest == 0 || b.NextEligibleAt < earliest) {
			earliest = b.NextEligibleAt
		}
	}
	if earliest == 0 {
		return 0, false
	}
	ms := earliest - p.ServerNow
	// Bound malformed hints before converting to nanoseconds; past hints must
	// not turn a stale server response into a busy poll loop.
	if ms <= 0 {
		ms = 1000
	}
	if ms > 31536000000 {
		ms = 31536000000
	}
	return time.Duration(ms) * time.Millisecond, true
}

func (w *eligibilityWake) failed() {
	if !w.due {
		return
	}
	w.stop()
	if w.retry == 0 {
		w.retry = time.Second
	} else {
		w.retry = min(w.retry*2, time.Minute)
	}
	w.timer = time.NewTimer(w.retry)
}
