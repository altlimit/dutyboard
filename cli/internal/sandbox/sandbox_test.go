package sandbox

import (
	"os"
	"slices"
	"strings"
	"testing"
)

// The test binary is also sandbox-exec: with SANDBOX_TEST_EXEC set it is the wrapper, run as a process
// of its own, and becomes the command it is given.
func TestMain(m *testing.M) {
	if os.Getenv("SANDBOX_TEST_EXEC") != "" && len(os.Args) > 1 && os.Args[1] == Command {
		_ = os.Unsetenv("SANDBOX_TEST_EXEC")
		os.Exit(Main(os.Args[2:]))
	}
	os.Exit(m.Run())
}

func TestWrapNamesEachPathOnceAndLeavesOutRelativeOnes(t *testing.T) {
	got := Wrap("/bin/dutyboard", []string{"/w/tree", "", "relative/dir", "/w/tree/", "/tmp"}, []string{"/bin/agent", "-p", "--write"})
	want := []string{"/bin/dutyboard", Command, "--write", "/w/tree", "--write", "/tmp", "--", "/bin/agent", "-p", "--write"}
	if !slices.Equal(got, want) {
		t.Fatalf("got %q\nwant %q", got, want)
	}
	write, argv, err := parse(got[2:])
	if err != nil || !slices.Equal(write, []string{"/w/tree", "/tmp"}) || !slices.Equal(argv, []string{"/bin/agent", "-p", "--write"}) {
		t.Fatalf("read back as %q %q (%v)", write, argv, err)
	}
}

func TestSandboxExecRunsNothingItCannotSandbox(t *testing.T) {
	for _, c := range []struct {
		args []string
		code int
		says string
	}{
		{nil, exitCannotRun, "no command to run"},
		{[]string{"--write", "/tmp"}, exitCannotRun, "no command to run"},
		{[]string{"--write", "relative", "--", "true"}, exitCannotRun, "not an absolute path"},
		{[]string{"--read", "/tmp", "--", "true"}, exitCannotRun, "flag provided but not defined"},
		{[]string{"--", "dutyboard-sandbox-test-no-such-command"}, exitNotFound, "not found"},
	} {
		var stderr strings.Builder
		if code := run(c.args, &stderr); code != c.code || !strings.Contains(stderr.String(), c.says) {
			t.Errorf("%q: exit %d, said %q", c.args, code, stderr.String())
		}
	}
}
