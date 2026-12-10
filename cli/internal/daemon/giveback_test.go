package daemon

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"

	"github.com/altlimit/dutyboard/cli/internal/board"
)

// giveBackBoard records the checkpoints a machine sends, and refuses a give-back when it is too old to
// take one.
type giveBackBoard struct {
	mu     sync.Mutex
	old    bool
	posted []map[string]any
}

func (b *giveBackBoard) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	body, _ := io.ReadAll(r.Body)
	var msg map[string]any
	_ = json.Unmarshal(body, &msg)
	b.mu.Lock()
	defer b.mu.Unlock()
	if r.URL.Path == "/duty/checkpoint" {
		b.posted = append(b.posted, msg)
		if b.old && msg["set_status"] == "queued" {
			w.WriteHeader(http.StatusBadRequest)
			_, _ = io.WriteString(w, `{"error":"set_status must be one of needs_decision, blocked, active"}`)
			return
		}
	}
	_, _ = io.WriteString(w, `{"ok":true}`)
}

func (b *giveBackBoard) checkpoints() []map[string]any {
	b.mu.Lock()
	defer b.mu.Unlock()
	return append([]map[string]any(nil), b.posted...)
}

// A duty whose sessions keep stopping short goes back to the queue, open to any machine; a board too
// old to take it back has it parked for a person, as before.
func TestADutyThatKeepsStoppingShortGoesBackToTheQueue(t *testing.T) {
	for _, old := range []bool{false, true} {
		b := &giveBackBoard{old: old}
		srv := httptest.NewServer(b)
		d, run := redactionDaemon(t, srv.URL, io.Discard)
		d.giveBack(context.Background(), run, board.BoardView{ProjectID: run.Board}, "Three sessions stopped short.")
		srv.Close()

		got := b.checkpoints()
		if got[0]["set_status"] != "queued" || got[0]["affinity"] != nil || got[0]["message"] != "Three sessions stopped short." {
			t.Fatalf("old=%v: gave back with %v", old, got[0])
		}
		if !old {
			if len(got) != 1 {
				t.Fatalf("a give-back the board took was followed by %v", got[1:])
			}
			continue
		}
		if len(got) != 2 || got[1]["set_status"] != "needs_decision" || got[1]["kind"] != "question" || got[1]["affinity"] != true ||
			!strings.HasSuffix(got[1]["message"].(string), "What should change before it is tried again?") {
			t.Fatalf("an old board's refusal was followed by %v", got[1:])
		}
	}
}

// Giving a duty back is the daemon's call: a session asking for it is refused, and the board never
// hears of it.
func TestASessionCannotGiveItsDutyBack(t *testing.T) {
	b := &giveBackBoard{}
	srv := httptest.NewServer(b)
	t.Cleanup(srv.Close)
	d, run := redactionDaemon(t, srv.URL, io.Discard)
	reply, err := redactionCall(d, run, "duty_checkpoint", map[string]any{"duty_id": run.DutyID, "set_status": "queued", "message": "Try later"})
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(reply), `"isError":true`) || !strings.Contains(string(reply), "not a session") {
		t.Fatalf("a session's give-back was answered %s", reply)
	}
	if got := b.checkpoints(); len(got) != 0 {
		t.Fatalf("the board heard %v", got)
	}
}
