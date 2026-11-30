package app

import (
	"context"
	"fmt"
	"github.com/altlimit/dutyboard/cli/internal/state"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestIndependentDeploymentVersions(t *testing.T) {
	original := Version
	defer func() { Version = original }()
	for _, binary := range []string{"2.1.0", "2.900.0"} {
		Version = binary
		for _, tc := range []struct {
			name, body string
			status     int
			latest     string
			behind     bool
		}{
			{"update", `{"current":"2.40.0","latest":"2.41.0","update_available":true}`, 200, "2.41.0", true},
			{"current", `{"current":"2.40.0","latest":"2.40.0","update_available":false}`, 200, "2.40.0", false},
			{"old server", `{}`, 404, "", false},
			{"offline upstream", `{}`, 503, "", false},
			{"unknown", `{"current":"2.40.0","latest":null,"update_available":false}`, 200, "", false},
			{"malformed", `{`, 200, "", false},
			{"wrong type", `{"current":"2.40.0","latest":"2.41.0","update_available":"yes"}`, 200, "", false},
			{"missing decision", `{"current":"2.40.0","latest":"2.41.0"}`, 200, "", false},
			{"invalid version", `{"current":"2.40.0","latest":"<script>","update_available":true}`, 200, "", false},
			{"changing deployment", `{"current":"2.39.0","latest":"2.41.0","update_available":true}`, 200, "", false},
			{"oversize", strings.Repeat(" ", 16385) + `{}`, 200, "", false},
		} {
			t.Run(binary+"/"+tc.name, func(t *testing.T) {
				server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					if r.URL.Path == "/health" {
						fmt.Fprint(w, `{"ok":true,"service":"dutyboard","version":"2.40.0","console_url":"https://console.example","app":"my-board"}`)
						return
					}
					if r.URL.Path != "/release" || r.Method != "GET" || r.Header.Get("Authorization") != "" {
						t.Errorf("unexpected request: %s %s", r.Method, r.URL.Path)
					}
					w.WriteHeader(tc.status)
					fmt.Fprint(w, tc.body)
				}))
				defer server.Close()
				d, err := CheckDeployment(context.Background(), &state.Config{Server: server.URL}, "/source/must/not/control/hosted/advice")
				if err != nil {
					t.Fatal(err)
				}
				if d.Version != "2.40.0" || d.Ours != tc.latest || d.Behind != tc.behind || d.Ahead || d.App != "my-board" {
					t.Fatalf("unexpected deployment: %+v", d)
				}
			})
		}
	}
}
