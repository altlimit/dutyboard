package board

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"unicode/utf16"
)

// A session's last words longer than the board takes are shortened, not left to refuse the report.
func TestReportStateFitsTheBoardsLimits(t *testing.T) {
	var body struct {
		Runs    []Run  `json:"runs"`
		Problem string `json:"problem"`
		Notice  string `json:"notice"`
	}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_ = json.NewDecoder(r.Body).Decode(&body)
		_, _ = w.Write([]byte(`{"ok":true}`))
	}))
	t.Cleanup(srv.Close)
	long := "  " + strings.Repeat("word ", 100)
	emoji := strings.Repeat("😀", 200) // two JavaScript characters each
	runs := []Run{{DutyID: "d1", State: "running", Detail: long, Fallback: emoji}, {DutyID: "d2", State: "running", Detail: " short "}}
	if err := New(srv.URL, "dbm_key").ReportState(context.Background(), "b", runs, emoji, long); err != nil {
		t.Fatal(err)
	}
	jsLen := func(s string) int { return len(utf16.Encode([]rune(s))) }
	for _, s := range []string{body.Runs[0].Detail, body.Runs[0].Fallback, body.Problem, body.Notice} {
		if jsLen(s) > stateMax || !strings.HasSuffix(s, "…") || strings.HasPrefix(s, " ") {
			t.Fatalf("not fitted (%d): %q", jsLen(s), s)
		}
	}
	if body.Runs[1].Detail != "short" {
		t.Fatalf("short detail changed: %q", body.Runs[1].Detail)
	}
	if runs[0].Detail != long {
		t.Fatal("the caller's runs were changed")
	}
}
