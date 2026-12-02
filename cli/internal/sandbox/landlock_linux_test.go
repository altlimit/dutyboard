package sandbox

import (
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
)

// requireLandlock skips a test on a kernel that cannot sandbox, which says why.
func requireLandlock(t *testing.T) Support {
	t.Helper()
	s := Probe()
	if !s.OK() {
		t.Skip("no Landlock on this kernel: " + s.Why)
	}
	return s
}

// sandboxed runs script with sh through sandbox-exec, allowed to write write; $1, $2… are args. It
// answers what the script printed and how it exited.
func sandboxed(t *testing.T, write []string, script string, args ...string) (string, error) {
	t.Helper()
	argv := Wrap(os.Args[0], write, append([]string{"/bin/sh", "-c", script, "sh"}, args...))
	cmd := exec.Command(argv[0], argv[1:]...)
	cmd.Env = append(os.Environ(), "SANDBOX_TEST_EXEC=1")
	out, err := cmd.CombinedOutput()
	return string(out), err
}

func mkdirs(t *testing.T, base string, names ...string) []string {
	t.Helper()
	out := make([]string, len(names))
	for i, n := range names {
		out[i] = filepath.Join(base, n)
		if err := os.MkdirAll(out[i], 0o755); err != nil {
			t.Fatal(err)
		}
	}
	return out
}

func writeFile(t *testing.T, path, content string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}
}

func TestProbeSaysWhichLandlock(t *testing.T) {
	s := Probe()
	if s.OK() == (s.Why != "") || s.ABI < 0 {
		t.Fatalf("%+v", s)
	}
	t.Logf("this kernel: %+v", s)
}

// Every kind of write to a folder the command was not given is refused, from the command and from what
// it starts, and what was there is left as it was.
func TestASandboxedCommandCannotWriteWhereItWasNotAllowed(t *testing.T) {
	s := requireLandlock(t)
	dirs := mkdirs(t, t.TempDir(), "mine", "theirs")
	mine, theirs := dirs[0], dirs[1]
	cases := []struct{ name, script string }{
		{"create a file", `echo x > "$2/new"`},
		{"append to a file", `echo x >> "$2/keep"`},
		{"empty a file", `: > "$2/keep"`},
		{"truncate a file", `truncate -s 0 "$2/keep"`},
		{"delete a file", `rm -f "$2/keep"`},
		{"delete a folder and all in it", `rm -rf "$2/sub"`},
		{"remove an empty folder", `rmdir "$2/empty"`},
		{"make a folder", `mkdir "$2/made"`},
		{"make a symbolic link", `ln -s /etc/hostname "$2/link"`},
		{"make a pipe", `mkfifo "$2/pipe"`},
		{"move a file out", `mv "$2/keep" "$1/"`},
		{"move a file in", `echo x > "$1/in" && mv "$1/in" "$2/in"`},
		{"replace a file by renaming over it", `echo x > "$1/over" && mv -f "$1/over" "$2/keep"`},
		{"hard-link a file out to change it there", `ln "$2/keep" "$1/hard" && echo x >> "$1/hard"`},
		{"from a command it starts", `sh -c 'echo x > "$1/new"' sh "$2"`},
		{"from a background job it waits for", `(echo x > "$2/new") & wait $!`},
	}
	if _, err := exec.LookPath("setsid"); err == nil {
		cases = append(cases, struct{ name, script string }{"from a process in a session of its own", `setsid -w sh -c 'echo x > "$1/new"' sh "$2"`})
	}
	// truncate(2) by path, without opening the file: refused from Landlock ABI 3.
	if _, err := exec.LookPath("python3"); err == nil && s.ABI >= 3 {
		cases = append(cases, struct{ name, script string }{"truncate a file by its path", `python3 -c 'import os, sys; os.truncate(sys.argv[1], 0)' "$2/keep"`})
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			writeFile(t, filepath.Join(theirs, "keep"), "keep\n")
			writeFile(t, filepath.Join(theirs, "sub", "file"), "deep\n")
			if err := os.MkdirAll(filepath.Join(theirs, "empty"), 0o755); err != nil {
				t.Fatal(err)
			}
			out, err := sandboxed(t, []string{mine}, c.script, mine, theirs)
			if err == nil {
				t.Errorf("the command succeeded: %s", out)
			}
			if b, _ := os.ReadFile(filepath.Join(theirs, "keep")); string(b) != "keep\n" {
				t.Errorf("their file is now %q", b)
			}
			if b, _ := os.ReadFile(filepath.Join(theirs, "sub", "file")); string(b) != "deep\n" {
				t.Errorf("the file in their folder is now %q", b)
			}
			entries, _ := os.ReadDir(theirs)
			var names []string
			for _, e := range entries {
				names = append(names, e.Name())
			}
			if strings.Join(names, " ") != "empty keep sub" {
				t.Errorf("their folder holds %v", names)
			}
		})
	}
}

// Everything a session does to its own folders still works, a file moved between two of them too.
func TestASandboxedCommandWritesWhereItWasAllowed(t *testing.T) {
	requireLandlock(t)
	dirs := mkdirs(t, t.TempDir(), "mine", "also")
	mine, also := dirs[0], dirs[1]
	script := `set -e
echo x > "$1/f"; echo y >> "$1/f"; : > "$1/f"; truncate -s 3 "$1/f"
mkdir -p "$1/a/b"; echo z > "$1/a/b/c"; rm -rf "$1/a"
ln -s f "$1/l"; mkfifo "$1/p"; rm "$1/l" "$1/p"
echo m > "$1/m"; mv "$1/m" "$2/m"
echo n > /dev/null
echo done`
	out, err := sandboxed(t, []string{mine, also, "/dev"}, script, mine, also)
	if err != nil || strings.TrimSpace(out) != "done" {
		t.Fatalf("%v: %s", err, out)
	}
	if b, _ := os.ReadFile(filepath.Join(also, "m")); string(b) != "m\n" {
		t.Fatalf("the moved file holds %q", b)
	}
}

// A file given alone — Claude Code's ~/.claude.json — can be changed in place, and nothing else around
// it: it cannot be replaced, removed, or have anything made beside it.
func TestAFileGivenAloneCanOnlyBeChangedInPlace(t *testing.T) {
	requireLandlock(t)
	dir := t.TempDir()
	settings := filepath.Join(dir, "settings.json")
	writeFile(t, settings, "{}\n")
	if out, err := sandboxed(t, []string{settings}, `echo '{"a":1}' > "$1"`, settings); err != nil {
		t.Fatalf("changing it in place: %v: %s", err, out)
	}
	for _, script := range []string{`echo x > "$1.tmp"`, `rm -f "$1"`, `mv "$1" "$1.old"`} {
		if out, err := sandboxed(t, []string{settings}, script, settings); err == nil {
			t.Errorf("%s succeeded: %s", script, out)
		}
	}
	if b, _ := os.ReadFile(settings); string(b) != "{\"a\":1}\n" {
		t.Fatalf("it holds %q", b)
	}
	if entries, _ := os.ReadDir(dir); len(entries) != 1 {
		t.Fatalf("its folder holds %d entries", len(entries))
	}
}

// A path that is not there when the command starts is left out of the rules, and cannot be made.
func TestAPathThatIsNotThereIsLeftOut(t *testing.T) {
	requireLandlock(t)
	base := t.TempDir()
	mine, missing := filepath.Join(base, "mine"), filepath.Join(base, "missing")
	mkdirs(t, base, "mine")
	if out, err := sandboxed(t, []string{missing, mine}, `echo x > "$1/f"`, mine); err != nil {
		t.Fatalf("%v: %s", err, out)
	}
	if out, err := sandboxed(t, []string{missing, mine}, `mkdir "$1"`, missing); err == nil {
		t.Fatalf("it was made: %s", out)
	}
	if _, err := os.Stat(missing); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("it is there: %v", err)
	}
}

func TestTheTemporaryFolderCanBeWritten(t *testing.T) {
	requireLandlock(t)
	out, err := sandboxed(t, []string{os.TempDir()}, `set -e; f=$(mktemp -p "$1"); echo x > "$f"; cat "$f"; rm "$f"`, os.TempDir())
	if err != nil || out != "x\n" {
		t.Fatalf("%v: %s", err, out)
	}
}

// sandbox-exec becomes the command: same process, so the runner stops a session by its process group
// as before, and the command's exit status is the session's.
func TestTheCommandTakesSandboxExecsPlace(t *testing.T) {
	requireLandlock(t)
	argv := Wrap(os.Args[0], []string{t.TempDir()}, []string{"/bin/sh", "-c", `echo $$; exit 7`})
	cmd := exec.Command(argv[0], argv[1:]...)
	cmd.Env = append(os.Environ(), "SANDBOX_TEST_EXEC=1")
	out, err := cmd.Output()
	var exit *exec.ExitError
	if !errors.As(err, &exit) || exit.ExitCode() != 7 {
		t.Fatalf("exit: %v", err)
	}
	if pid, _ := strconv.Atoi(strings.TrimSpace(string(out))); pid != cmd.Process.Pid {
		t.Fatalf("the command ran as pid %d, sandbox-exec as %d", pid, cmd.Process.Pid)
	}
}
