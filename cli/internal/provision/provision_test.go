package provision

import (
	"bytes"
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/altlimit/dutyboard/cli/internal/altengine"
	"github.com/altlimit/dutyboard/cli/internal/ui"
)

// emulator is an admin API with auth, datastore and channel, and tasks only when withTasks is set.
// Without it, every tasks path is answered the way an emulator before 0.2.35 answers a path it does
// not know: 200 with its web UI.
func emulator(t *testing.T, withTasks bool, tasks string) (*altengine.Client, *atomic.Int32) {
	t.Helper()
	var creates atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.URL.Path == "/admin/tasks" && !withTasks:
			if r.Method == http.MethodPost {
				creates.Add(1)
			}
			w.Header().Set("content-type", "text/html; charset=utf-8")
			_, _ = w.Write([]byte("<!doctype html><title>altengine — local console</title>"))
		case r.URL.Path == "/admin/tasks" && r.Method == http.MethodPost:
			creates.Add(1)
			w.Header().Set("content-type", "application/json")
			_, _ = w.Write([]byte(`{"id":"t1","name":"dutyboard-tasks"}`))
		case r.URL.Path == "/admin/tasks":
			w.Header().Set("content-type", "application/json")
			_, _ = w.Write([]byte(`{"instances":[` + tasks + `]}`))
		case strings.HasPrefix(r.URL.Path, "/admin/"):
			w.Header().Set("content-type", "application/json")
			_, _ = w.Write([]byte(`{"instances":[]}`))
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv.Close)
	return altengine.New(srv.URL, ""), &creates
}

func ensureOn(t *testing.T, c *altengine.Client) (string, string) {
	t.Helper()
	inv, err := c.ListInstances(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	var out bytes.Buffer
	got := ensureTasks(context.Background(), c, &ui.UI{Out: &out}, inv, "dutyboard-tasks")
	return got, out.String()
}

func TestEnsureTasksOnAnEmulatorWithoutTheServiceSaysWebhooksAreOff(t *testing.T) {
	c, creates := emulator(t, false, "")
	got, said := ensureOn(t, c)
	if got != "" {
		t.Fatalf("ensureTasks = %q, want none: there is no tasks service to grant or queue on", got)
	}
	if creates.Load() != 0 {
		t.Fatalf("asked the web UI to create a tasks instance %d times", creates.Load())
	}
	if !strings.Contains(said, "no tasks service") || !strings.Contains(said, "webhooks stay off") || strings.Contains(said, "created") {
		t.Fatalf("said %q, want a warning that webhooks are off", said)
	}
}

func TestEnsureTasksCreatesTheInstanceOnAnEmulatorThatHasTheService(t *testing.T) {
	c, creates := emulator(t, true, "")
	got, said := ensureOn(t, c)
	if got != "dutyboard-tasks" || creates.Load() != 1 || !strings.Contains(said, "created") {
		t.Fatalf("ensureTasks = %q after %d creates, said %q", got, creates.Load(), said)
	}
}

func TestEnsureTasksKeepsTheInstanceAlreadyThere(t *testing.T) {
	c, creates := emulator(t, true, `{"id":"t1","name":"dutyboard-tasks"}`)
	got, said := ensureOn(t, c)
	if got != "dutyboard-tasks" || creates.Load() != 0 || !strings.Contains(said, "already there") {
		t.Fatalf("ensureTasks = %q after %d creates, said %q", got, creates.Load(), said)
	}
}
