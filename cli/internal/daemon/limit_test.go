package daemon

import (
	"context"
	"encoding/json"
	"io"
	"log"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/altlimit/dutyboard/cli/internal/board"
)

// fakeStateBoard records the paths a daemon calls and the runs it last reported.
type fakeStateBoard struct {
	mu      sync.Mutex
	paths   []string
	runs    []board.Run
	problem string
}

func (f *fakeStateBoard) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.paths = append(f.paths, r.URL.Path)
	if r.URL.Path == "/machine/state" {
		var body struct {
			Runs    []board.Run `json:"runs"`
			Problem string      `json:"problem"`
		}
		_ = json.NewDecoder(r.Body).Decode(&body)
		f.runs, f.problem = body.Runs, body.Problem
		// As the board does: a report it cannot keep is refused whole.
		if utf8.RuneCountInString(body.Problem) > 300 {
			w.WriteHeader(http.StatusBadRequest)
			_, _ = w.Write([]byte(`{"error":{"code":"INVALID_ARGUMENT","message":"'problem' must be at most 300 characters"}}`))
			return
		}
	}
	_, _ = w.Write([]byte(`{"ok":true}`))
}

func TestALongProblemIsShortenedToWhatTheBoardKeeps(t *testing.T) {
	f := &fakeStateBoard{}
	srv := httptest.NewServer(f)
	t.Cleanup(srv.Close)
	var logged strings.Builder
	d := &Daemon{
		api:        board.New(srv.URL, "key"),
		log:        log.New(&logged, "", 0),
		runs:       map[string]*Run{},
		problems:   map[string]string{},
		reported:   map[string]string{},
		reportedAt: map[string]time.Time{},
	}
	path := "/home/someone/" + strings.Repeat("deep/", 40) + "codex"
	problem := `Codex is not installed on this machine (exec: "` + path + `": stat ` + path + `: no such file or directory) — install it`
	d.setProblem(context.Background(), "b", problem)

	f.mu.Lock()
	defer f.mu.Unlock()
	if n := utf8.RuneCountInString(f.problem); n == 0 || n > 300 || !strings.HasPrefix(f.problem, "Codex is not installed") {
		t.Fatalf("reported a %d-character problem %q; want it shortened to at most 300", n, f.problem)
	}
	if !strings.Contains(logged.String(), problem) {
		t.Fatalf("the log should keep the whole problem; it has %q", logged.String())
	}
}

func TestUsageLimitIsLiveStatusNotAThreadNote(t *testing.T) {
	t.Setenv("DUTYBOARD_HOME", t.TempDir())
	f := &fakeStateBoard{}
	srv := httptest.NewServer(f)
	t.Cleanup(srv.Close)
	run := &Run{Board: "b", DutyID: "duty_1", Agent: "m/1", Kind: "work", Token: "tok"}
	d := &Daemon{
		api:        board.New(srv.URL, "key"),
		log:        log.New(io.Discard, "", 0),
		runs:       map[string]*Run{run.DutyID: run},
		reported:   map[string]string{},
		reportedAt: map[string]time.Time{},
	}
	limited := board.AgentOption{Agent: "claude-code", Model: "opus", Effort: "high"}
	d.hitLimit(context.Background(), run, limited, time.Now().Add(time.Hour))

	f.mu.Lock()
	for _, p := range f.paths {
		if p != "/machine/state" {
			t.Errorf("a usage limit called %s; it must only report live state", p)
		}
	}
	if len(f.runs) != 1 || f.runs[0].State != "waiting" || f.runs[0].Detail != "claude-code (opus) reached its usage limit; trying the next configured option" {
		t.Fatalf("live state not updated: %+v", f.runs)
	}
	f.mu.Unlock()
	if d.limits[limitKey(limited)].IsZero() {
		t.Fatal("the limited option was not put on cooldown")
	}

	// The next session's choice is shown beside its activity, which replaces Detail as it works.
	run.setFallback(run.fellBack(limited, board.AgentOption{Agent: "codex"}))
	run.set("working", "reading files")
	d.report(context.Background(), run.Board)
	f.mu.Lock()
	defer f.mu.Unlock()
	if len(f.runs) != 1 || f.runs[0].Fallback != "claude-code (opus) at its limit, now on codex" || f.runs[0].Detail != "reading files" {
		t.Fatalf("fallback not reported beside activity: %+v", f.runs)
	}
}

func TestFallbackFitsTheServerLimit(t *testing.T) {
	long := board.AgentOption{Agent: "claude-code", Model: strings.Repeat("m", 160)}
	if got := (&Run{}).fellBack(long, long); utf8.RuneCountInString(got) > 300 {
		t.Fatalf("fallback is %d characters; /machine/state refuses more than 300", utf8.RuneCountInString(got))
	}
}

func TestOptionNameLeavesOutAnEmptyModel(t *testing.T) {
	if got := optionName(board.AgentOption{Agent: "codex"}); got != "codex" {
		t.Fatalf("empty model: %q", got)
	}
	if got := optionName(board.AgentOption{Agent: "codex", Model: "gpt-6-astra", Effort: "high"}); got != "codex (gpt-6-astra)" {
		t.Fatalf("named model: %q", got)
	}
}
