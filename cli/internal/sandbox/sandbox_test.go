package sandbox

import (
	"fmt"
	"slices"
	"strings"
	"testing"
)

// Landlock older than ABI 3 cannot refuse truncating a file by its path, so it sandboxes nothing:
// sessions there run without it, as on a kernel with none, and are told why.
func TestOnlyLandlockABI3OrNewerSandboxes(t *testing.T) {
	for _, abi := range []int{1, 2} {
		s := ForABI(abi)
		if s.OK() || !strings.Contains(s.Why, fmt.Sprintf("Landlock (ABI %d) cannot refuse emptying a file", abi)) {
			t.Errorf("ABI %d: %+v", abi, s)
		}
	}
	for _, abi := range []int{3, 6} {
		if s := ForABI(abi); !s.OK() || s.Why != "" {
			t.Errorf("ABI %d: %+v", abi, s)
		}
	}
	if (Support{}).OK() {
		t.Error("no Landlock sandboxes")
	}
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
