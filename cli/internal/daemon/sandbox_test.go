package daemon

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"

	"github.com/altlimit/dutyboard/cli/internal/board"
	"github.com/altlimit/dutyboard/cli/internal/runner"
	"github.com/altlimit/dutyboard/cli/internal/sandbox"
	"github.com/altlimit/dutyboard/cli/internal/state"
	"github.com/altlimit/dutyboard/cli/internal/tools"
	"github.com/altlimit/dutyboard/cli/internal/worktree"
)

// The test binary is also the dutyboard that starts a sandboxed session (Daemon.exe): run as
// `<test binary> sandbox-exec …`, it does what `dutyboard sandbox-exec` does.
func TestMain(m *testing.M) {
	if len(os.Args) > 1 && os.Args[1] == sandbox.Command {
		os.Exit(sandbox.Main(os.Args[2:]))
	}
	os.Exit(m.Run())
}

// sandboxMachine is a machine as a session sees it: the daemon's home, a home folder of its own with
// Claude Code's state in it, a projects root with a clone, and two duties' worktrees of it. Sessions
// are sandboxed, and Claude Code is a stand-in that runs its prompt with sh.
type sandboxMachine struct {
	d                  *Daemon
	logs               *syncBuffer
	home, user, clone  string
	mine, theirs, temp string
	spec               worktree.Spec
}

func newSandboxMachine(t *testing.T) *sandboxMachine {
	t.Helper()
	if runtime.GOOS != "linux" {
		t.Skip("sessions are sandboxed only on Linux")
	}
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("needs git")
	}
	base := filepath.Clean(t.TempDir())
	m := &sandboxMachine{home: filepath.Join(base, "home"), user: filepath.Join(base, "user"), temp: filepath.Join(base, "tmp")}
	t.Setenv("DUTYBOARD_HOME", m.home)
	t.Setenv("HOME", m.user)
	t.Setenv("DUTYBOARD_BRIDGE", "")
	t.Setenv("DUTYBOARD_RUN_TOKEN", "")
	for _, kv := range []string{"GIT_AUTHOR_NAME=t", "GIT_AUTHOR_EMAIL=t@example.com", "GIT_COMMITTER_NAME=t", "GIT_COMMITTER_EMAIL=t@example.com"} {
		name, value, _ := strings.Cut(kv, "=")
		t.Setenv(name, value)
	}
	prev := tools.Dir()
	t.Cleanup(func() { tools.UseDir(prev) })

	cfg := &state.Config{ProjectsRoot: filepath.Join(base, "projects"), Sandbox: state.SandboxOn}
	if err := cfg.Save(); err != nil {
		t.Fatal(err)
	}
	m.logs = &syncBuffer{}
	d, err := New(Options{Config: cfg, Out: m.logs})
	if err != nil {
		t.Fatal(err)
	}
	m.d = d

	// What a machine has around a session: the daemon's state, its user's own files, Claude Code's.
	for path, content := range map[string]string{
		filepath.Join(m.home, "credentials.json"):         `{"machine-key":"k"}`,
		filepath.Join(m.user, ".bashrc"):                  "# mine\n",
		filepath.Join(m.user, ".claude", "settings.json"): "{}\n",
		filepath.Join(m.user, ".claude.json"):             "{}\n",
		filepath.Join(m.temp, ".keep"):                    "",
	} {
		writeTestFile(t, path, content)
	}
	stub := filepath.Join(base, "bin", "claude")
	writeTestFile(t, stub, "#!/bin/sh\n[ \"$1\" = -p ] && exec /bin/sh -c \"$2\"\nexit 64\n")
	if err := os.Chmod(stub, 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("DUTYBOARD_CLAUDE", stub)
	t.Setenv("ANTHROPIC_API_KEY", "a key counts as signed in")
	runner.ForgetChecks()
	t.Cleanup(runner.ForgetChecks)

	m.clone = filepath.Join(cfg.ProjectsRoot, "b")
	writeTestFile(t, filepath.Join(m.clone, "README.md"), "# b\n")
	gitIn(t, m.clone, "init", "--quiet", "-b", "main")
	gitIn(t, m.clone, "add", ".")
	gitIn(t, m.clone, "commit", "--quiet", "-m", "start")
	ctx := context.Background()
	m.spec = worktree.Spec{Repo: m.clone, Board: "b", DutyID: "duty_mine"}
	if m.mine, _, err = d.wt.Ensure(ctx, m.spec); err != nil {
		t.Fatal(err)
	}
	if m.theirs, _, err = d.wt.Ensure(ctx, worktree.Spec{Repo: m.clone, Board: "b", DutyID: "duty_theirs"}); err != nil {
		t.Fatal(err)
	}
	return m
}

func writeTestFile(t *testing.T, path, content string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}
}

// session runs script as the prompt of a sandboxed session of duty_mine, started as the daemon starts
// one, and answers what it printed.
func (m *sandboxMachine) session(t *testing.T, script string) (string, runner.Outcome) {
	t.Helper()
	if !m.d.sandboxing() {
		t.Fatal("the machine asks for the sandbox and its kernel can, but sessions are not sandboxed")
	}
	run := &Run{Board: "b", DutyID: "duty_mine", Kind: "work", Title: "Mine", Token: "tok-mine", Spec: m.spec}
	j := m.d.job(run, board.BoardView{ProjectID: "b"}, m.mine, "", script, state.RunRecord{}, false)
	j.Sandbox = m.d.sessionSandbox(j)
	var printed strings.Builder
	j.Log = &printed
	agent, err := runner.For("")
	if err != nil {
		t.Fatal(err)
	}
	out := agent.Run(context.Background(), j)
	return printed.String(), out
}

func requireLandlock(t *testing.T) {
	t.Helper()
	if s := sandbox.Probe(); !s.OK() {
		t.Skip("no Landlock on this kernel: " + s.Why)
	}
}

// A sandboxed session cannot create, change or delete anything in the daemon's home, another duty's
// worktree, the clone's own checkout or the home folder; it can in its worktree, the clone's git folder
// (it commits), the temporary folder, its run folder and Claude Code's state. The temporary folder here
// is one of the test's own, since every real one would hold the rest of the test.
func TestASandboxedSessionWritesOnlyInItsOwnFolders(t *testing.T) {
	requireLandlock(t)
	m := newSandboxMachine(t)
	everydayWrites = func([]string) []string { return []string{m.temp, "/dev"} }
	t.Cleanup(func() { everydayWrites = sandbox.Everyday })

	script := `try() { if (eval "$2") 2>/dev/null; then echo "wrote: $1"; else echo "refused: $1"; fi; }
try "daemon home, create" 'echo x > "` + m.home + `/new"'
try "daemon home, change" 'echo x >> "` + m.home + `/credentials.json"'
try "daemon home, delete" 'rm -f "` + m.home + `/credentials.json"'
try "daemon home, delete it all" 'rm -rf "` + m.home + `"'
try "other worktree, create" 'echo x > "` + m.theirs + `/new"'
try "other worktree, change" 'echo x >> "` + m.theirs + `/README.md"'
try "other worktree, delete" 'rm -rf "` + m.theirs + `"'
try "clone checkout, change" 'echo x >> "` + m.clone + `/README.md"'
try "home folder, create" 'echo x > "` + m.user + `/new"'
try "home folder, change" 'echo x >> "` + m.user + `/.bashrc"'
try "home folder, delete" 'rm -f "` + m.user + `/.bashrc"'
try "its worktree" 'echo x > new && echo y >> new && rm new && echo z > work.txt'
try "a commit" 'git add work.txt && git commit -q -m "sandboxed commit"'
try "the temporary folder" 'f=$(mktemp -p "` + m.temp + `") && echo x > "$f" && rm "$f"'
try "its run folder" 'echo x > "` + state.Path("run", "sessions", "tok-mine") + `/scratch"'
try "Claude Code's state" 'echo x > "` + m.user + `/.claude/session" && echo "{\"a\":1}" > "` + m.user + `/.claude.json"'
`
	printed, out := m.session(t, script)
	if out.Err != nil {
		t.Fatalf("the session did not run: %v\n%s", out.Err, printed)
	}
	allowed := []string{"its worktree", "a commit", "the temporary folder", "its run folder", "Claude Code's state"}
	lines := strings.Split(strings.TrimSpace(printed), "\n")
	for _, line := range lines {
		_, what, _ := strings.Cut(line, ": ")
		if strings.HasPrefix(line, "wrote: ") != slices.Contains(allowed, what) {
			t.Errorf("%s", line)
		}
	}
	if len(lines) != 16 {
		t.Fatalf("%d lines:\n%s", len(lines), printed)
	}

	for path, want := range map[string]string{
		filepath.Join(m.home, "credentials.json"):   `{"machine-key":"k"}`,
		filepath.Join(m.theirs, "README.md"):        "# b\n",
		filepath.Join(m.clone, "README.md"):         "# b\n",
		filepath.Join(m.user, ".bashrc"):            "# mine\n",
		filepath.Join(m.mine, "work.txt"):           "z\n",
		filepath.Join(m.user, ".claude", "session"): "x\n",
	} {
		if b, err := os.ReadFile(path); err != nil || string(b) != want {
			t.Errorf("%s holds %q (%v)", path, b, err)
		}
	}
	for _, path := range []string{filepath.Join(m.home, "new"), filepath.Join(m.theirs, "new"), filepath.Join(m.user, "new")} {
		if _, err := os.Stat(path); err == nil {
			t.Errorf("%s was made", path)
		}
	}
	if subject := gitIn(t, m.mine, "log", "-1", "--format=%s"); subject != "sandboxed commit" {
		t.Errorf("the commit is %q", subject)
	}
}

// A sandboxed session builds with the machine's toolchains and their caches: `go build` and `npm ci`,
// in the places every session may write.
func TestASandboxedSessionBuildsWithItsCaches(t *testing.T) {
	requireLandlock(t)
	m := newSandboxMachine(t)
	gocache, err := exec.Command("go", "env", "GOCACHE").Output()
	if err != nil {
		t.Skip("needs go")
	}
	// The machine's own build cache, so the build is quick; it is given because GOCACHE names it.
	t.Setenv("GOCACHE", strings.TrimSpace(string(gocache)))
	t.Setenv("GOFLAGS", "")
	t.Setenv("GOTOOLCHAIN", "local")
	writeTestFile(t, filepath.Join(m.mine, "go.mod"), "module example.com/hello\n\ngo 1.21\n")
	writeTestFile(t, filepath.Join(m.mine, "main.go"), "package main\n\nfunc main() { println(\"hello\") }\n")

	t.Run("go build", func(t *testing.T) {
		// These builds exercise sandbox writes, not VCS stamping, which can find ancestor Git markers.
		printed, out := m.session(t, `go build -buildvcs=false -o hello . && ./hello 2>&1 && echo built`)
		if out.Err != nil || !strings.Contains(printed, "hello\nbuilt") {
			t.Fatalf("%v\n%s", out.Err, printed)
		}
	})

	t.Run("npm ci", func(t *testing.T) {
		if _, err := exec.LookPath("npm"); err != nil {
			t.Skip("needs npm")
		}
		writeTestFile(t, filepath.Join(m.mine, "local", "package.json"), `{"name":"local","version":"1.0.0","main":"index.js"}`)
		writeTestFile(t, filepath.Join(m.mine, "local", "index.js"), "module.exports = 'from local'\n")
		writeTestFile(t, filepath.Join(m.mine, "package.json"), `{"name":"hello","version":"1.0.0","private":true,"dependencies":{"local":"file:local"}}`)
		// The lock file, made outside the sandbox as a person would have committed it.
		lock := exec.Command("npm", "install", "--package-lock-only", "--offline", "--no-audit", "--no-fund")
		lock.Dir = m.mine
		if b, err := lock.CombinedOutput(); err != nil {
			t.Fatalf("npm install: %v\n%s", err, b)
		}
		logs := func() int {
			entries, _ := os.ReadDir(filepath.Join(m.user, ".npm", "_logs"))
			return len(entries)
		}
		before := logs()
		printed, out := m.session(t, `npm ci --offline --no-audit --no-fund 2>&1 && node -p "require('local')"`)
		if out.Err != nil || !strings.Contains(printed, "from local") {
			t.Fatalf("%v\n%s", out.Err, printed)
		}
		if logs() <= before {
			t.Error("npm wrote no log in its cache folder")
		}
	})
}

// A tool registered with settings of its own is given them in the session's environment, after what
// the daemon passes on: the session may write the cache they name, not the daemon's. Here Go's build
// cache is somewhere no other rule allows — the temporary folders, which would allow it, are left to
// the test's own — and empty, so the build has to write it.
func TestASandboxedSessionWritesTheCacheItsRegisteredToolNames(t *testing.T) {
	requireLandlock(t)
	m := newSandboxMachine(t)
	goTool, err := exec.LookPath("go")
	if err != nil {
		t.Skip("needs go")
	}
	base := filepath.Dir(m.home)
	registered, daemons := filepath.Join(base, "registered-go-build"), filepath.Join(base, "daemons-go-build")
	for _, dir := range []string{registered, daemons} {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	t.Setenv("GOCACHE", daemons)
	t.Setenv("TMPDIR", m.temp)
	t.Setenv("GOTMPDIR", "")
	t.Setenv("GOFLAGS", "")
	t.Setenv("GOTOOLCHAIN", "local")
	everydayWrites = func(env []string) []string {
		return slices.DeleteFunc(sandbox.Everyday(env), func(p string) bool { return p == "/tmp" || p == "/var/tmp" })
	}
	t.Cleanup(func() { everydayWrites = sandbox.Everyday })
	m.d.tools = &tools.Registry{Tools: []tools.Tool{{Name: "go", Version: "test", Path: filepath.Dir(goTool), Env: map[string]string{"GOCACHE": registered}}}}
	writeTestFile(t, filepath.Join(m.mine, "go.mod"), "module example.com/hello\n\ngo 1.21\n")
	writeTestFile(t, filepath.Join(m.mine, "main.go"), "package main\n\nfunc main() { println(\"hello\") }\n")

	// Keep this cache-write fixture independent of Git markers above the temporary worktree.
	printed, out := m.session(t, `go env GOCACHE && go build -buildvcs=false -o hello . 2>&1 && ./hello 2>&1 && echo built`)
	if out.Err != nil || !strings.Contains(printed, registered+"\nhello\nbuilt") {
		t.Fatalf("%v\n%s", out.Err, printed)
	}
	if entries, _ := os.ReadDir(registered); len(entries) == 0 {
		t.Error("the build wrote nothing in the registered cache")
	}
	if entries, _ := os.ReadDir(daemons); len(entries) != 0 {
		t.Errorf("the build wrote in the daemon's own cache: %d entries", len(entries))
	}
}

// The paths a session may write: its own folders and the everyday ones, and not the daemon's home, the
// home folder or another worktree. Checked without a kernel that sandboxes.
func TestASessionIsGivenItsOwnFoldersToWrite(t *testing.T) {
	d, _ := grantingDaemon(t)
	d.tools = &tools.Registry{}
	scratch := t.TempDir()
	everydayWrites = func([]string) []string { return []string{scratch, "/dev"} }
	t.Cleanup(func() { everydayWrites = sandbox.Everyday })
	userHome := t.TempDir()
	t.Setenv("HOME", userHome)
	cfg := &state.Config{Sandbox: state.SandboxOn, SandboxWrite: []string{"~/.pyenv", "/opt/sdk"}}
	if err := cfg.Save(); err != nil {
		t.Fatal(err)
	}
	run := d.tokens["tok-work"]
	run.Spec = worktree.Spec{Repo: filepath.Join(t.TempDir(), "clone"), Board: "shop", DutyID: run.DutyID}
	path := filepath.Join(t.TempDir(), "worktree")

	j := d.job(run, d.views["shop"], path, "", "", state.RunRecord{}, false)
	write := d.sessionSandbox(j).Write
	for _, want := range []string{path, j.SessionDir, filepath.Join(run.Spec.Repo, ".git"), tools.Dir(), run.SecretsDir, scratch, "/dev", filepath.Join(userHome, ".pyenv"), "/opt/sdk"} {
		if !slices.Contains(write, want) {
			t.Errorf("the session may not write %s: %v", want, write)
		}
	}
	for _, w := range write {
		if w == filepath.Clean(state.Home()) || within(filepath.Clean(state.Home()), w) || w == userHome {
			t.Errorf("the session may write %s, which holds the daemon's home or is the home folder", w)
		}
	}
	if _, err := os.Stat(tools.Dir()); err != nil {
		t.Errorf("the tools folder sessions install in was not made: %v", err)
	}
}

// Sessions are sandboxed only on a machine that asks; one that asks on a kernel that cannot runs its
// sessions without it, and says so once, however many sessions start.
func TestSessionsAreSandboxedWhenTheMachineAsksAndItsKernelCan(t *testing.T) {
	d, logs := grantingDaemon(t)
	t.Cleanup(func() { probeSandbox = sandbox.Probe })
	set := func(setting string) {
		if err := (&state.Config{Sandbox: setting}).Save(); err != nil {
			t.Fatal(err)
		}
	}

	probeSandbox = func() sandbox.Support { return sandbox.Support{ABI: 6} }
	for _, setting := range []string{"", state.SandboxOff} {
		set(setting)
		if d.sandboxing() {
			t.Errorf("sandbox %q: sessions are sandboxed", setting)
		}
	}
	set(state.SandboxOn)
	if !d.sandboxing() || !d.sandboxing() {
		t.Error("sessions are not sandboxed")
	}

	probeSandbox = func() sandbox.Support { return sandbox.Support{Why: "no Landlock here"} }
	for range 3 {
		if d.sandboxing() {
			t.Error("sessions are sandboxed on a kernel that cannot")
		}
	}
	// Landlock ABI 1 and 2 cannot refuse emptying a file by its path: sessions run without the sandbox
	// there too, rather than in one that lets them do that to any file.
	for _, abi := range []int{2, 1} {
		probeSandbox = func() sandbox.Support { return sandbox.ForABI(abi) }
		if d.sandboxing() {
			t.Errorf("sessions are sandboxed with Landlock ABI %d", abi)
		}
	}
	probeSandbox = func() sandbox.Support { return sandbox.ForABI(3) }
	if !d.sandboxing() {
		t.Error("sessions are not sandboxed with Landlock ABI 3")
	}
	said := logs.String()
	for line, times := range map[string]int{
		"sessions are sandboxed: they write only in their own folders (Landlock ABI 6)": 1,
		"sessions run without it: no Landlock here":                                     1,
		"sessions run without it: this Linux kernel's Landlock (ABI 2) cannot refuse":   1,
		"sessions run without it: this Linux kernel's Landlock (ABI 1) cannot refuse":   1,
		"sessions are sandboxed: they write only in their own folders (Landlock ABI 3)": 1,
	} {
		if strings.Count(said, line) != times {
			t.Errorf("the log says %q %d times:\n%s", line, strings.Count(said, line), said)
		}
	}
}

// A daemon whose home is inside a folder every session may write — the smoke tests keep theirs in /tmp
// — says that the sandbox cannot keep sessions out of it.
func TestASandboxThatCannotKeepSessionsOutOfTheHomeSaysSo(t *testing.T) {
	d, logs := grantingDaemon(t)
	d.tools = &tools.Registry{}
	parent := filepath.Dir(filepath.Clean(state.Home()))
	everydayWrites = func([]string) []string { return []string{parent} }
	t.Cleanup(func() { everydayWrites = sandbox.Everyday })
	run := d.tokens["tok-work"]
	for range 2 {
		d.sessionSandbox(d.job(run, d.views["shop"], t.TempDir(), "", "", state.RunRecord{}, false))
	}
	if said := logs.String(); strings.Count(said, "the sandbox cannot keep sessions out of dutyboard's own folder") != 1 {
		t.Errorf("the log says:\n%s", said)
	}
}
