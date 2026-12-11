package sandbox

import (
	"fmt"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"
)

// abs is the absolute path p, written with slashes, names on this system: on Windows, on drive C.
func abs(p string) string {
	if runtime.GOOS == "windows" {
		return `C:` + filepath.FromSlash(p)
	}
	return p
}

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
	got := Wrap("/bin/dutyboard", []string{abs("/w/tree"), "", "relative/dir", abs("/w/tree/"), abs("/tmp")}, []string{"/bin/agent", "-p", "--write"})
	want := []string{"/bin/dutyboard", Command, "--write", abs("/w/tree"), "--write", abs("/tmp"), "--", "/bin/agent", "-p", "--write"}
	if !slices.Equal(got, want) {
		t.Fatalf("got %q\nwant %q", got, want)
	}
	write, argv, err := parse(got[2:])
	if err != nil || !slices.Equal(write, []string{abs("/w/tree"), abs("/tmp")}) || !slices.Equal(argv, []string{"/bin/agent", "-p", "--write"}) {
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
		{[]string{"--write", abs("/tmp")}, exitCannotRun, "no command to run"},
		{[]string{"--write", "relative", "--", "true"}, exitCannotRun, "not an absolute path"},
		{[]string{"--read", abs("/tmp"), "--", "true"}, exitCannotRun, "flag provided but not defined"},
		{[]string{"--", "dutyboard-sandbox-test-no-such-command"}, exitNotFound, "not found"},
	} {
		var stderr strings.Builder
		if code := run(c.args, &stderr); code != c.code || !strings.Contains(stderr.String(), c.says) {
			t.Errorf("%q: exit %d, said %q", c.args, code, stderr.String())
		}
	}
}
