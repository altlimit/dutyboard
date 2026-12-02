package runner

import (
	"os"
	"slices"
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
