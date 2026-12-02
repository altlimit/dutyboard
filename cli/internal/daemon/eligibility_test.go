package daemon

import (
	"context"
	"encoding/json"
	"io"
	"log"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	"github.com/altlimit/dutyboard/cli/internal/board"
	"github.com/altlimit/dutyboard/cli/internal/state"
)

func TestEligibilityServerClockAndCompatibility(t *testing.T) {
	for _, tc := range []struct {
		name, json string
		delay      time.Duration
		ok         bool
	}{
		{"old server", `{"boards":[{"project_id":"old"}]}`, 0, false},
		{"no future duties", `{"server_now":1000,"boards":[{"next_eligible_at":null}]}`, 0, false},
		{"earliest board", `{"server_now":1000,"boards":[{"next_eligible_at":9000},{"next_eligible_at":4000}]}`, 3 * time.Second, true},
		{"subsecond hint", `{"server_now":1000,"boards":[{"next_eligible_at":1200}]}`, 200 * time.Millisecond, true},
		{"past hint", `{"server_now":5000,"boards":[{"next_eligible_at":4000}]}`, time.Second, true},
		{"bounded corrupt hint", `{"server_now":1,"boards":[{"next_eligible_at":9223372036854775807}]}`, 365 * 24 * time.Hour, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var p board.Poll
			if err := json.Unmarshal([]byte(tc.json), &p); err != nil {
				t.Fatal(err)
			}
			if delay, ok := eligibilityDelay(&p); delay != tc.delay || ok != tc.ok {
				t.Fatalf("got %s, %v", delay, ok)
			}
		})
	}
	var old, current board.Duty
	if err := json.Unmarshal([]byte(`{"priority":"next"}`), &old); err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal([]byte(`{"priority":"delayed","delay_seconds":60,"eligible_at":1800000060000}`), &current); err != nil {
		t.Fatal(err)
	}
	if old.EligibleAt != 0 || current.DelaySeconds != 60 || current.EligibleAt != 1800000060000 {
		t.Fatal("optional duty fields lost")
	}
}

func TestEligibilityWakeLifecycle(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		var w eligibilityWake
		defer w.stop()
		poll := func(after int64) *board.Poll {
			return &board.Poll{ServerNow: 1000, Boards: []board.PollBoard{{NextEligibleAt: 1000 + after}}}
		}
		w.update(poll(10000))
		time.Sleep(2 * time.Second)
		w.update(poll(3000)) // replacement must wake at the new deadline
		time.Sleep(3 * time.Second)
		select {
		case <-w.channel():
			w.fired()
		default:
			t.Fatal("deadline did not wake without a live event")
		}
		if !w.due || w.channel() != nil {
			t.Fatal("fired timer not consumed")
		}
		for i := 0; i < 10; i++ {
			w.failed()
			want := min(time.Second<<i, time.Minute)
			if w.retry != want {
				t.Fatalf("retry %d: %s", i, w.retry)
			}
			time.Sleep(want)
			select {
			case <-w.channel():
				w.fired()
			default:
				t.Fatal("failed poll lost retry")
			}
		}
		w.update(&board.Poll{ServerNow: 1000})
		if w.channel() != nil || w.due || w.retry != 0 {
			t.Fatal("successful poll did not cancel/reset")
		}
		w.failed()
		if w.channel() != nil {
			t.Fatal("ordinary poll error unexpectedly arms timer")
		}
		w.update(poll(1000))
		w.stop()
		time.Sleep(2 * time.Second)
		if w.channel() != nil {
			t.Fatal("shutdown retained a timer")
		}
		var restarted eligibilityWake
		restarted.update(poll(2000)) // restart reconstructs exclusively from server hints
		time.Sleep(2 * time.Second)
		select {
		case <-restarted.channel():
			restarted.fired()
		default:
			t.Fatal("restart lost pending deadline")
		}
		restarted.update(&board.Poll{ServerNow: 5000}) // after expiry, normal poll carries runnable work
		if restarted.channel() != nil {
			t.Fatal("restart after expiry created a busy timer")
		}
	})
}

// A timer wake goes through tick's ordinary machine guards even after eligibility.
func TestEligibilityWakeHonorsPausedAndFullMachines(t *testing.T) {
	for _, paused := range []bool{true, false} {
		name := "full"
		if paused {
			name = "paused"
		}
		t.Run(name, func(t *testing.T) {
			var claims atomic.Int32
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Content-Type", "application/json")
				if r.URL.Path == "/machine/poll" {
					if err := json.NewEncoder(w).Encode(map[string]any{
						"server_now": 2000, "paused": paused,
						"boards": []any{map[string]any{"project_id": "b", "runnable": []any{map[string]any{"duty_id": "ready", "priority": "delayed", "eligible_at": 2000}}}},
					}); err != nil {
						t.Error(err)
					}
					return
				}
				if r.URL.Path == "/duty/claim" {
					claims.Add(1)
				}
				if _, err := w.Write([]byte(`{}`)); err != nil {
					t.Error(err)
				}
			}))
			defer srv.Close()
			me := &board.Me{}
			me.Machine.MaxSessions = 1
			d := &Daemon{
				api: board.New(srv.URL, "test"), me: me,
				opt: Options{Config: &state.Config{}}, log: log.New(io.Discard, "", 0),
				polled: map[string]board.PollBoard{}, views: map[string]board.BoardView{},
				workspaces: map[string]string{"b": t.TempDir()},
				runs:       map[string]*Run{}, reported: map[string]string{}, reportedAt: map[string]time.Time{},
				zoneChecked: map[string]time.Time{"b": time.Now()}, sweptAt: time.Now(), movedAt: time.Now(),
				readiness: readinessState{disabled: true},
			}
			if !paused {
				d.runs["occupied"] = &Run{Board: "another-board", DutyID: "occupied"}
			}
			d.eligibility.fired()
			if err := d.tick(context.Background()); err != nil {
				t.Fatal(err)
			}
			if claims.Load() != 0 {
				t.Fatal("deadline bypassed machine dispatch guards")
			}
			if d.eligibility.channel() != nil {
				t.Fatal("elapsed deadline kept a timer")
			}
		})
	}
}
