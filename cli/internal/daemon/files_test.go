package daemon

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/altlimit/dutyboard/cli/internal/board"
	"github.com/altlimit/dutyboard/cli/internal/worktree"
)

func TestFileNames(t *testing.T) {
	for in, want := range map[string]string{
		"menu.pdf": "menu.pdf", "../../etc/passwd": "passwd", `C:\Users\me\scan.png`: "scan.png", "a:b?.txt": "a_b_.txt", "..": "file",
	} {
		if got := safeFileName(in); got != want {
			t.Errorf("safeFileName(%q) = %q, want %q", in, got, want)
		}
	}
	have := map[string]int64{"menu.pdf": 10}
	if name, fetched := fileNameFor(have, "menu.pdf", 10); name != "menu.pdf" || !fetched {
		t.Errorf("the same file is not fetched again: %q %v", name, fetched)
	}
	if name, fetched := fileNameFor(have, "menu.pdf", 20); name != "menu (2).pdf" || fetched {
		t.Errorf("another file of the same name goes beside it: %q %v", name, fetched)
	}
	have["menu (2).pdf"] = 20
	if name, fetched := fileNameFor(have, "menu.pdf", 20); name != "menu (2).pdf" || !fetched {
		t.Errorf("and is found there next time: %q %v", name, fetched)
	}
}

func TestCompleteFilesDutySummary(t *testing.T) {
	for _, tc := range []struct {
		name    string
		claimed bool
		mark    bool
		summary string
		want    string
	}{
		{"claimed report", true, false, strings.Repeat("a", 4000), strings.Repeat("a", 4000)},
		{"marked at completion", false, true, strings.Repeat("a", 4000), strings.Repeat("a", 4000)},
		{"ordinary task", false, false, "Produced evidence.", "Produced evidence.\n\nAttached: evidence.txt"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			api := board.New("http://test", "")
			d := &Daemon{api: api, wt: &worktree.Manager{Root: t.TempDir()}}
			run := &Run{Board: "b", DutyID: "d1", Agent: "a1", Kind: "work", Files: true, Report: tc.claimed}
			_, _, out := d.filesFolder(run)
			if err := os.MkdirAll(out, 0o755); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(out, "evidence.txt"), []byte("evidence\n"), 0o644); err != nil {
				t.Fatal(err)
			}

			var paths []string
			api.HTTP.Transport = choiceTransport(func(r *http.Request) (*http.Response, error) {
				paths = append(paths, r.URL.Path)
				response := `{}`
				if r.URL.Path == "/mcp" {
					var request struct {
						Params struct {
							Arguments struct {
								Summary string `json:"outcome_summary"`
							} `json:"arguments"`
						} `json:"params"`
					}
					if err := json.NewDecoder(r.Body).Decode(&request); err != nil {
						t.Fatal(err)
					}
					summary := request.Params.Arguments.Summary
					if summary != tc.want {
						t.Errorf("forwarded summary length %d, want %d", len(summary), len(tc.want))
					}
					response = `{"jsonrpc":"2.0","id":1,"result":{}}`
				}
				return &http.Response{StatusCode: http.StatusOK, Body: io.NopCloser(strings.NewReader(response)), Header: make(http.Header)}, nil
			})
			params, err := json.Marshal(map[string]any{"name": "duty_complete", "arguments": map[string]any{"duty_id": "d1", "outcome_summary": tc.summary, "report": tc.mark}})
			if err != nil {
				t.Fatal(err)
			}
			s := &session{board: run.Board, agent: run.Agent, run: run}
			if _, err := d.callTool(context.Background(), s, rpc{JSONRPC: "2.0", ID: json.RawMessage("1"), Method: "tools/call", Params: params}); err != nil {
				t.Fatal(err)
			}
			if !slices.Equal(paths, []string{"/duty/attachments", "/duty/attach", "/mcp"}) {
				t.Fatalf("expected attachment before completion, got %v", paths)
			}
		})
	}
}
