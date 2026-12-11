package daemon

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/altlimit/dutyboard/cli/internal/board"
	"github.com/altlimit/dutyboard/cli/internal/runner"
	"github.com/altlimit/dutyboard/cli/internal/state"
)

func TestChatTask(t *testing.T) {
	turn := &board.ChatTurn{
		Pending: []board.ChatMessage{{Role: "user", Text: "And Beta?", Seq: 4}, {Role: "user", Text: "Also Gamma.", Seq: 5}},
		Recent: []board.ChatMessage{
			{Role: "user", Text: "What is on Alpha?", Seq: 1},
			{Role: "agent", Text: "One duty.", Seq: 2},
			{Role: "error", Text: "Stopped.", Seq: 3},
			{Role: "user", Text: "And Beta?", Seq: 4},
			{Role: "user", Text: "Also Gamma.", Seq: 5},
		},
	}
	if got := chatTask(turn, false); got != "And Beta?\n\nAlso Gamma." {
		t.Fatalf("a resumed conversation gets only what is new: %q", got)
	}
	fresh := chatTask(turn, true)
	for _, want := range []string{"**Them:** What is on Alpha?", "**You:** One duty.", "Now they say:\n\nAnd Beta?\n\nAlso Gamma."} {
		if !strings.Contains(fresh, want) {
			t.Errorf("a conversation starting again is told what was said: missing %q in %q", want, fresh)
		}
	}
	if strings.Contains(fresh, "Stopped.") {
		t.Error("errors are the board's, not the conversation's")
	}
	decided := &board.ChatTurn{
		Pending:   turn.Pending[:1],
		Recent:    []board.ChatMessage{{Role: "card", Text: "Cancel 'Add export'", Seq: 3}, turn.Pending[0]},
		Decisions: []board.ChatDecision{{Summary: "Cancel 'Add export'", State: "declined"}, {Summary: "Rewrite the memory", State: "failed", Error: "only the owner"}},
	}
	got := chatTask(decided, false)
	if want := "They decided on your proposals:\n- declined: Cancel 'Add export'\n- failed: Rewrite the memory (only the owner)\n\nAnd Beta?"; got != want {
		t.Errorf("a turn is told what the person decided before what they say:\n%q\nwant\n%q", got, want)
	}
	if fresh := chatTask(decided, true); !strings.Contains(fresh, "**You (a card):** Cancel 'Add export'") {
		t.Errorf("a card is the agent's own, in the history: %q", fresh)
	}
	first := &board.ChatTurn{Pending: turn.Pending[:1], Recent: turn.Pending[:1]}
	if got := chatTask(first, true); got != "And Beta?" {
		t.Errorf("a chat's first turn is just its message: %q", got)
	}
}

func TestChatAnswer(t *testing.T) {
	opt := board.AgentOption{Agent: "claude-code", Model: "opus"}
	cases := []struct {
		o       runner.Outcome
		stopped bool
		want    string
		failed  bool
	}{
		{runner.Outcome{Result: " Alpha has one duty. "}, false, "Alpha has one duty.", false},
		{runner.Outcome{Result: "partial"}, true, "Stopped.", true},
		{runner.Outcome{Limited: true, ResetsAt: time.Date(2026, 12, 11, 15, 0, 0, 0, time.UTC)}, false, "usage limit", true},
		{runner.Outcome{TimedOut: true}, false, "longer than 30 minutes", true},
		{runner.Outcome{Err: errors.New("boom")}, false, "The agent failed: boom", true},
		{runner.Outcome{IsError: true, Result: "bad request"}, false, "bad request", true},
	}
	for _, c := range cases {
		got, failed := chatAnswer(c.o, c.stopped, opt)
		if !strings.Contains(got, c.want) || failed != c.failed {
			t.Errorf("%+v: got %q failed=%v, want %q failed=%v", c.o, got, failed, c.want, c.failed)
		}
	}
}

func TestChatInstructions(t *testing.T) {
	turn := &board.ChatTurn{Person: "Sam", Boards: []board.ChatBoard{{ProjectID: "alpha", Name: "Alpha"}, {ProjectID: "beta", Name: "Beta"}}}
	got := chatInstructions(turn, "studio", "/p/_chats/chat_1", map[string]string{"alpha": "/p/alpha"})
	for _, want := range []string{"chatting with Sam", `"studio"`, "Alpha (alpha) — its files: /p/alpha", "Beta (beta)\n", "duty_enqueue", "/p/_chats/chat_1"} {
		if !strings.Contains(got, want) {
			t.Errorf("missing %q in %q", want, got)
		}
	}
	if strings.Contains(got, "started this chat about") {
		t.Error("no board named when the chat is about none")
	}
	turn.Focus = "beta"
	if got := chatInstructions(turn, "studio", "/p/_chats/chat_1", nil); !strings.Contains(got, "started this chat about the board beta") {
		t.Errorf("the board a chat is about is named: %q", got)
	}
}

// A chat's session reaches the chat's tools by its token, and nothing a duty session has.
func TestChatSessionAtTheBridge(t *testing.T) {
	d := &Daemon{tokens: map[string]*Run{}, chatTokens: map[string]*chatRun{}, chats: map[string]*chatRun{}}
	c := &chatRun{ID: "chat_1", Token: "tok"}
	d.chatTokens[c.Token] = c
	s, err := d.sessionFor("tok", "/anywhere")
	if err != nil || s.chat != c || s.run != nil || s.board != "" {
		t.Fatalf("got %+v, %v", s, err)
	}
	if _, err := d.sessionFor("other", "/anywhere"); err == nil {
		t.Fatal("an unknown token is refused")
	}
}

func TestSteerText(t *testing.T) {
	if steerText(nil) != "" {
		t.Error("nothing written, nothing said")
	}
	got := steerText([]board.ChatMessage{{Role: "user", Text: "Keep it short."}, {Role: "user", Text: "Line one\nline two"}})
	for _, want := range []string{"wrote while you are answering", "- Keep it short.\n", "- Line one\n  line two\n", "answer it in this reply"} {
		if !strings.Contains(got, want) {
			t.Errorf("missing %q in %q", want, got)
		}
	}
}

// A deleted chat's folder goes: at once when no turn runs, after the turn when one does.
func TestChatDeleted(t *testing.T) {
	root := t.TempDir()
	d := &Daemon{opt: Options{Config: &state.Config{ProjectsRoot: root}}, log: log.New(io.Discard, "", 0), chats: map[string]*chatRun{}, chatTokens: map[string]*chatRun{}}
	idle, busy := filepath.Join(root, "_chats", "chat_1"), filepath.Join(root, "_chats", "chat_2")
	for _, dir := range []string{idle, busy} {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	d.chatDeleted("chat_1")
	if _, err := os.Stat(idle); !os.IsNotExist(err) {
		t.Errorf("an idle chat's folder is removed: %v", err)
	}
	stopped := false
	c := &chatRun{ID: "chat_2", cancel: func() { stopped = true }}
	d.chats["chat_2"] = c
	d.chatDeleted("chat_2")
	if !stopped || !c.deleted.Load() {
		t.Error("a running turn is stopped, and marked to have its folder removed")
	}
	if _, err := os.Stat(busy); err != nil {
		t.Errorf("not while the agent may still be in it: %v", err)
	}
	d.chatDeleted("../x")
	d.removeChatFolder("chat_..")
	if _, err := os.Stat(root); err != nil {
		t.Error("an id that is not a chat's removes nothing")
	}
}

// The hourly sweep removes the folders of chats the board says are no longer this machine's, but not
// one whose turn runs here; a chat moved away while idle lets go of its folder at once.
func TestSweepChatFolders(t *testing.T) {
	root := t.TempDir()
	var asked []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			ChatIDs []string `json:"chat_ids"`
		}
		_ = json.NewDecoder(r.Body).Decode(&body)
		asked = append(asked, body.ChatIDs...)
		_ = json.NewEncoder(w).Encode(map[string]any{"chat_ids": []string{"chat_kept"}})
	}))
	defer srv.Close()
	d := &Daemon{opt: Options{Config: &state.Config{ProjectsRoot: root}}, api: board.New(srv.URL, "key"), log: log.New(io.Discard, "", 0), chats: map[string]*chatRun{}, chatTokens: map[string]*chatRun{}}
	for _, id := range []string{"chat_kept", "chat_gone", "chat_busy", "chat_moved", "notachat"} {
		if err := os.MkdirAll(filepath.Join(root, "_chats", id), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	d.chats["chat_busy"] = &chatRun{ID: "chat_busy"}
	d.chatMoved("chat_moved")
	d.sweepChatFolders(context.Background())
	for id, want := range map[string]bool{"chat_kept": true, "chat_gone": false, "chat_busy": true, "chat_moved": false, "notachat": true} {
		_, err := os.Stat(filepath.Join(root, "_chats", id))
		if (err == nil) != want {
			t.Errorf("%s kept: %v, want %v", id, err == nil, want)
		}
	}
	if len(asked) != 3 {
		t.Errorf("asked about %v; want the three chat folders", asked)
	}
	asked = nil
	d.sweepChatFolders(context.Background())
	if asked != nil {
		t.Error("not again within the hour")
	}
}

// The agent shares files from its own folder only: they are uploaded, and named on its answer.
func TestShareChatFile(t *testing.T) {
	root := t.TempDir()
	dir := filepath.Join(root, "_chats", "chat_1")
	outside := filepath.Join(root, "secret.txt")
	for path, body := range map[string]string{filepath.Join(dir, "out", "report.csv"): "a,b\n1,2\n", outside: "nope"} {
		if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	linked := os.Symlink(outside, filepath.Join(dir, "link.txt")) == nil
	var put []byte
	var asked map[string]any
	var srv *httptest.Server
	srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodPut {
			put, _ = io.ReadAll(r.Body)
			return
		}
		_ = json.NewDecoder(r.Body).Decode(&asked)
		_ = json.NewEncoder(w).Encode(map[string]any{"file_id": "cf_1", "upload_url": srv.URL + "/upload"})
	}))
	defer srv.Close()
	d := &Daemon{api: board.New(srv.URL, "key"), log: log.New(io.Discard, "", 0)}
	c := &chatRun{ID: "chat_1", dir: dir}
	c.setTurn("turn_1")
	text := func(reply json.RawMessage) string { return string(reply) }

	got := text(d.shareChatFile(context.Background(), c, json.RawMessage("1"), map[string]any{"path": "out/report.csv"}))
	if !strings.Contains(got, "file_id cf_1") || string(put) != "a,b\n1,2\n" || asked["name"] != "report.csv" || asked["turn_id"] != "turn_1" {
		t.Fatalf("shared: %s; uploaded %q; asked %v", got, put, asked)
	}
	if ids := c.sharedFiles(); len(ids) != 1 || ids[0] != "cf_1" {
		t.Errorf("on the answer: %v", ids)
	}
	put = nil
	for _, p := range []string{"../../secret.txt", outside, "missing.txt", "out"} {
		if got := text(d.shareChatFile(context.Background(), c, json.RawMessage("1"), map[string]any{"path": p})); !strings.Contains(got, "is not a file in your folder") || put != nil {
			t.Errorf("%s: %s", p, got)
		}
	}
	if linked {
		if got := text(d.shareChatFile(context.Background(), c, json.RawMessage("1"), map[string]any{"path": "link.txt"})); !strings.Contains(got, "is not a file in your folder") || put != nil {
			t.Errorf("a link out of the folder: %s", got)
		}
	}
	// A file holding a secret value this machine keeps for a board is not shared.
	d.logOutput = &daemonLog{out: io.Discard}
	d.logOutput.mask.Store(makeMask([]secretValue{{Label: "DEPLOY_TOKEN", Value: "tok-9f8e7d6c5b4a"}}))
	if err := os.WriteFile(filepath.Join(dir, "env.txt"), []byte("token=tok-9f8e7d6c5b4a\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if got := text(d.shareChatFile(context.Background(), c, json.RawMessage("1"), map[string]any{"path": "env.txt"})); !strings.Contains(got, "[secret:DEPLOY_TOKEN]") || put != nil {
		t.Errorf("a secret's file: %s", got)
	}
	c.setTurn("turn_2")
	if ids := c.sharedFiles(); len(ids) != 0 {
		t.Errorf("a new turn starts with none: %v", ids)
	}
}

func TestChatFiles(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/missing" {
			http.NotFound(w, r)
			return
		}
		io.WriteString(w, "bytes of "+r.URL.Path)
	}))
	defer srv.Close()
	dir := t.TempDir()
	msgs := []board.ChatMessage{{Role: "user", Text: "See these.", Files: []board.ChatFile{
		{FileID: "cf_01ABCDEF", Name: "../../shot.png", ContentType: "image/png", Size: 2048, URL: srv.URL + "/a"},
		{FileID: "cf_01GHIJKL", Name: "shot.png", ContentType: "image/png", Size: 10, URL: srv.URL + "/b"},
		{FileID: "cf_01MNOPQR", Name: "gone.txt", ContentType: "text/plain", Size: 10, URL: srv.URL + "/missing"},
	}}}
	fetchChatFiles(context.Background(), dir, msgs)
	f := msgs[0].Files
	if f[0].Path != "files/shot.png" || f[1].Path != "files/shot-ghijkl.png" || f[2].Path != "" {
		t.Fatalf("paths: %q %q %q", f[0].Path, f[1].Path, f[2].Path)
	}
	if b, _ := os.ReadFile(filepath.Join(dir, "files", "shot.png")); string(b) != "bytes of /a" {
		t.Errorf("a file is put in the chat's folder, nowhere above it: %q", b)
	}
	got := chatTask(&board.ChatTurn{Pending: msgs}, false)
	for _, want := range []string{"See these.\n\nAttached:\n", "- files/shot.png — image/png, 2 KB, file_id cf_01ABCDEF", "- gone.txt (could not be fetched to this machine) — text/plain, 10 bytes, file_id cf_01MNOPQR"} {
		if !strings.Contains(got, want) {
			t.Errorf("missing %q in %q", want, got)
		}
	}
	if chatFileName(`a<b>:c|d?.txt`) != "a_b__c_d_.txt" || chatFileName("..") != "file" {
		t.Error("names are made safe on every system")
	}
}

func TestChatTrail(t *testing.T) {
	var tr chatTrail
	tr.add("text", "Let me look.")
	tr.add("tool", "Reading README.md")
	tr.add("tool", "Reading README.md") // said twice
	tr.add("tool", "  ")
	if got := tr.unsent(); len(got) != 2 || got[1].Text != "Reading README.md" {
		t.Fatalf("unsent: %+v", got)
	}
	if got := tr.unsent(); len(got) != 0 {
		t.Fatalf("sent once: %+v", got)
	}
	tr.add("thinking", "It is the parser.")
	tr.add("text", "The parser drops quotes.")
	final := tr.final(" The parser drops quotes. ")
	if len(final) != 3 || final[2].Kind != "thinking" {
		t.Errorf("the answer is not kept twice: %+v", final)
	}
	for i := 0; i < maxTrail+10; i++ {
		tr.add("tool", fmt.Sprintf("step %d", i))
	}
	if len(tr.steps) != maxTrail || tr.sent < 0 {
		t.Errorf("capped at %d, got %d", maxTrail, len(tr.steps))
	}
}
