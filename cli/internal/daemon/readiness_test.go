package daemon

import (
	"net/http"
	"testing"
	"time"

	"github.com/altlimit/dutyboard/cli/internal/board"
	"github.com/altlimit/dutyboard/cli/internal/live"
)

func TestBoardEventsRequestReadinessOnlyAfterAProfileRefresh(t *testing.T) {
	for _, tc := range []struct {
		name, what string
		down, due  bool
	}{
		{name: "profile", what: "profile", due: true},
		{name: "rules", what: "rules"},
		{name: "failed profile refresh", what: "profile", down: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := &secretsBoardServer{links: []board.BoardView{declaring("shop")}, down: tc.down}
			d, _ := secretsDaemon(t, f)
			d.wakeCh = make(chan struct{}, 1)
			d.onEvent(live.Event{Channel: "board.shop", Data: map[string]any{"t": "board", "what": tc.what}})
			waitForReadinessWake(t, d)
			if refreshed := d.view("shop").Profile != nil; refreshed == tc.down {
				t.Fatalf("profile was refreshed: %v, board down: %v", refreshed, tc.down)
			}
			if d.readiness.due != tc.due {
				t.Fatalf("readiness due = %v, want %v", d.readiness.due, tc.due)
			}
		})
	}
}

func TestReadinessWakesAgainWhenRequestedDuringAReport(t *testing.T) {
	// Run the real checklist with no locally installed agents or GitHub CLI.
	missing := t.TempDir()
	for _, name := range []string{"PATH", "DUTYBOARD_CLAUDE", "DUTYBOARD_CODEX", "DUTYBOARD_CURSOR", "DUTYBOARD_ANTIGRAVITY"} {
		t.Setenv(name, missing)
	}
	f := &secretsBoardServer{links: []board.BoardView{declaring("shop")}}
	reporting, finishReport := make(chan struct{}), make(chan struct{})
	d, _ := secretsDaemon(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/machine/readiness" {
			close(reporting)
			select {
			case <-finishReport:
			case <-r.Context().Done():
				return
			}
		}
		f.ServeHTTP(w, r)
	}))
	d.wakeCh = make(chan struct{}, 1)
	if err := d.refresh(t.Context()); err != nil {
		t.Fatal(err)
	}
	d.checkReadiness(t.Context())
	select {
	case <-reporting:
	case <-time.After(3 * time.Second):
		t.Fatal("readiness report did not start")
	}

	d.onEvent(live.Event{Channel: "board.shop", Data: map[string]any{"t": "board", "what": "profile"}})
	// Drain the event wake while the old report is still in flight.
	waitForReadinessWake(t, d)
	close(finishReport)
	waitForReadinessWake(t, d)
}

func waitForReadinessWake(t *testing.T, d *Daemon) {
	t.Helper()
	select {
	case <-d.wakeCh:
	case <-time.After(2 * time.Second):
		t.Fatal("the daemon did not wake")
	}
}
