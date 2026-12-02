package runner

import (
	"context"
	"fmt"
	"os"
	"slices"
	"strings"
	"testing"
)

// A session starts from what the job says it inherits, not from this process's environment, which the
// daemon's caller may have filled with what a session must not see.
func TestASessionInheritsOnlyWhatItIsGiven(t *testing.T) {
	t.Setenv("RUNNER_TEST_PARENT_ONLY", "the daemon's")
	inherit := []string{"PATH=/usr/bin", "LANG=C"}
	j := Job{Inherit: inherit, Env: []string{"DUTYBOARD_RUN_TOKEN=tok"}}
	got := sessionEnv(j)
	if !slices.Equal(got, []string{"PATH=/usr/bin", "LANG=C", "DUTYBOARD_RUN_TOKEN=tok"}) {
		t.Fatalf("the session's environment is %v", got)
	}
	if len(inherit) != 2 {
		t.Fatal("the job's inherited environment was changed")
	}

	j.Inherit = nil
	if got := sessionEnv(j); !slices.Contains(got, "RUNNER_TEST_PARENT_ONLY=the daemon's") || got[len(got)-1] != "DUTYBOARD_RUN_TOKEN=tok" || len(got) != len(os.Environ())+1 {
		t.Fatalf("a job that names nothing to inherit does not inherit this process's environment: %d entries", len(got))
	}
}

// lines keeps what a process printed, a line at a time.
type lines struct{ seen []string }

func (l *lines) Read(line []byte, _ *Outcome) string {
	l.seen = append(l.seen, string(line))
	return ""
}

// The agent a session starts is started with what the job says it inherits, not with the daemon's own
// environment: it is the agent's process that has to be without what leads to the daemon's home.
func TestTheAgentStartsWithWhatTheJobSaysItInherits(t *testing.T) {
	t.Setenv("RUNNER_TEST_PARENT_ONLY", "the daemon's own")
	inherit := slices.DeleteFunc(os.Environ(), func(kv string) bool { return strings.HasPrefix(kv, "RUNNER_TEST_PARENT_ONLY=") })
	j := Job{Dir: t.TempDir(), Inherit: append(inherit, "RUNNER_TEST_INHERITED=yes"), Env: []string{"RUNNER_TEST_PRINT_ENV=1", "RUNNER_TEST_ADDED=yes"}}
	printed := &lines{}
	out := runProcess(context.Background(), j, os.Args[0], []string{"-test.run=^TestHelperPrintsItsEnvironment$"}, nil, printed)
	if out.Err != nil {
		t.Fatal(out.Err)
	}
	if !slices.Contains(printed.seen, "env: RUNNER_TEST_INHERITED=yes") || !slices.Contains(printed.seen, "env: RUNNER_TEST_ADDED=yes") {
		t.Fatalf("the agent was not started with the job's environment: %d lines", len(printed.seen))
	}
	for _, line := range printed.seen {
		if strings.HasPrefix(line, "env: RUNNER_TEST_PARENT_ONLY=") {
			t.Fatal("the agent inherited the daemon's own environment")
		}
	}
}

// TestHelperPrintsItsEnvironment is the process TestTheAgentStartsWithWhatTheJobSaysItInherits starts.
func TestHelperPrintsItsEnvironment(t *testing.T) {
	if os.Getenv("RUNNER_TEST_PRINT_ENV") == "" {
		t.Skip("started only as a session's process")
	}
	for _, kv := range os.Environ() {
		fmt.Println("env: " + kv)
	}
}
