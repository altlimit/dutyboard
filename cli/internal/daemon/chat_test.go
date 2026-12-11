package daemon

import (
	"errors"
	"io"
	"log"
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
