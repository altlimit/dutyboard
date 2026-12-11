package runner

import (
	"context"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
)

const agentsConfig = ".agents/mcp_config.json"

// sessionRepo is a repository with the session's DutyBoard server to give, its run token in the
// session's environment, as the daemon's is.
func sessionRepo(t *testing.T) Job {
	t.Helper()
	noUserConfig(t)
	dir := t.TempDir()
	gitIn(t, dir, "init", "-q")
	return Job{
		Dir: dir, Inherit: []string{"PATH=/usr/bin:/bin"}, Env: []string{"DUTYBOARD_RUN_TOKEN=tok"},
		SessionDir: filepath.Join(t.TempDir(), "session"),
		MCPServers: []MCPServer{{Name: "dutyboard", Command: "/bin/dutyboard", Args: []string{"mcp"}, Secrets: map[string]string{"DUTYBOARD_RUN_TOKEN": "tok"}}},
	}
}

func writeIn(t *testing.T, dir, rel, body string, mode os.FileMode) string {
	t.Helper()
	path := filepath.Join(dir, filepath.FromSlash(rel))
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(body), mode); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(path, mode); err != nil {
		t.Fatal(err)
	}
	return path
}

func commitAll(t *testing.T, dir string) {
	t.Helper()
	gitIn(t, dir, "add", "-A")
	gitIn(t, dir, "commit", "-q", "-m", "start")
}

// unchanged fails the test unless the file at path still holds body with mode.
func unchanged(t *testing.T, path, body string, mode os.FileMode) {
	t.Helper()
	fi, err := os.Lstat(path)
	if err != nil {
		t.Fatalf("%s: %v", path, err)
	}
	if !permIs(fi.Mode(), mode) || fi.Mode()&os.ModeSymlink != 0 {
		t.Errorf("%s: mode %v, want %v", path, fi.Mode(), mode)
	}
	if err := os.Chmod(path, 0o600); err != nil {
		t.Fatal(err)
	}
	b, _ := os.ReadFile(path)
	_ = os.Chmod(path, mode)
	if string(b) != body {
		t.Errorf("%s was changed: %q", path, b)
	}
}

// noLeftovers fails the test if a temporary file of the runner's is left in dir.
func noLeftovers(t *testing.T, dir string) {
	t.Helper()
	entries, _ := os.ReadDir(dir)
	for _, e := range entries {
		if strings.Contains(e.Name(), ".dutyboard-") {
			t.Errorf("left %s behind", e.Name())
		}
	}
}

func skipWorktreeFlag(t *testing.T, dir, rel string) string {
	t.Helper()
	return strings.Fields(gitIn(t, dir, "ls-files", "-v", "--", rel) + " ?")[0]
}

func notRoot(t *testing.T) {
	t.Helper()
	if runtime.GOOS == "windows" || os.Geteuid() == 0 {
		t.Skip("needs file modes that bind this user")
	}
}

// A config the session's servers cannot be merged into is refused, not replaced, and left as it was.
func TestSessionFileRefusesAConfigItCannotMergeInto(t *testing.T) {
	for _, body := range []string{"null", "[]", `"text"`, "{", "", `{"mcpServers":[]}`, `{"mcpServers":"x"}`} {
		j := sessionRepo(t)
		path := writeIn(t, j.Dir, agentsConfig, body, 0o644)
		restore, err := writeAntigravityMCP(context.Background(), j)
		if err == nil {
			restore()
			t.Errorf("%q: accepted", body)
			continue
		}
		if !strings.Contains(err.Error(), "fix or remove it") {
			t.Errorf("%q: the error should say what to do: %v", body, err)
		}
		unchanged(t, path, body, 0o644)
		noLeftovers(t, filepath.Dir(path))
	}
	j := sessionRepo(t)
	path := writeIn(t, j.Dir, ".cursor/mcp.json", "null", 0o644)
	if _, err := writeCursorMCP(context.Background(), j); err == nil {
		t.Error("Cursor accepted a config that is not an object")
	}
	unchanged(t, path, "null", 0o644)
	if _, err := os.Stat(j.SessionDir); err == nil {
		t.Error("Cursor wrote its secrets down for a session that cannot start")
	}
}

// The file, or its folder, being a link out of the worktree stops the session before anything is
// written: what the link points at is not touched.
func TestSessionFileNeverWritesThroughALink(t *testing.T) {
	for _, linked := range []string{"file", "folder"} {
		j := sessionRepo(t)
		outside := t.TempDir()
		target := writeIn(t, outside, "mcp_config.json", `{"theirs":"must not change"}`, 0o644)
		if linked == "folder" {
			if err := os.Symlink(outside, filepath.Join(j.Dir, ".agents")); err != nil {
				t.Skip(err)
			}
		} else {
			os.MkdirAll(filepath.Join(j.Dir, ".agents"), 0o755)
			if err := os.Symlink(target, filepath.Join(j.Dir, agentsConfig)); err != nil {
				t.Skip(err)
			}
		}
		restore, err := writeAntigravityMCP(context.Background(), j)
		if err == nil {
			restore()
			t.Errorf("%s link: the session was started", linked)
		} else if !strings.Contains(err.Error(), "symbolic link") {
			t.Errorf("%s link: %v", linked, err)
		}
		unchanged(t, target, `{"theirs":"must not change"}`, 0o644)
		noLeftovers(t, outside)
	}
}

// A link the session itself leaves where the config was is not followed when it is put back.
func TestSessionFilePutsBackWithoutFollowingALinkTheSessionMade(t *testing.T) {
	ctx := context.Background()
	for _, existed := range []bool{false, true} {
		j := sessionRepo(t)
		writeIn(t, j.Dir, "a.txt", "a", 0o644)
		if existed {
			writeIn(t, j.Dir, agentsConfig, `{"mcpServers":{}}`, 0o644)
		}
		commitAll(t, j.Dir)
		outside := t.TempDir()
		target := writeIn(t, outside, "mcp_config.json", "outside", 0o644)

		restore, err := writeAntigravityMCP(ctx, j)
		if err != nil {
			t.Fatal(err)
		}
		path := filepath.Join(j.Dir, filepath.FromSlash(agentsConfig))
		os.Remove(path)
		if err := os.Symlink(target, path); err != nil {
			t.Skip(err)
		}
		restore()
		unchanged(t, target, "outside", 0o644)
		if existed {
			unchanged(t, path, `{"mcpServers":{}}`, 0o644)
			if flag := skipWorktreeFlag(t, j.Dir, agentsConfig); flag != "H" {
				t.Errorf("git still looks away from the config: %q", flag)
			}
		} else if _, err := os.Lstat(path); err == nil {
			t.Error("the link the session left was not removed")
		}

		// The folder made a link to somewhere else: nothing is put back through it.
		restore, err = writeAntigravityMCP(ctx, j)
		if err != nil {
			t.Fatal(err)
		}
		if err := os.RemoveAll(filepath.Join(j.Dir, ".agents")); err != nil {
			t.Fatal(err)
		}
		os.Symlink(outside, filepath.Join(j.Dir, ".agents"))
		restore()
		unchanged(t, target, "outside", 0o644)
		noLeftovers(t, outside)
	}
}

// A config that cannot be read could not be put back: it is left alone, and the session not started.
func TestSessionFileRefusesAConfigItCannotRead(t *testing.T) {
	notRoot(t)
	j := sessionRepo(t)
	body := `{"mcpServers":{"theirs":{"command":"theirs"}}}`
	path := writeIn(t, j.Dir, agentsConfig, body, 0o200)
	restore, err := writeAntigravityMCP(context.Background(), j)
	if err == nil {
		restore()
		t.Fatal("a config that cannot be read was replaced")
	}
	if !strings.Contains(err.Error(), "cannot read") {
		t.Errorf("error: %v", err)
	}
	unchanged(t, path, body, 0o200)
}

// When git cannot be told to look away from the config, it is not written: it would show as a change
// to the work, and could be committed with it.
func TestSessionFileIsNotWrittenWhenGitCannotLookAway(t *testing.T) {
	ctx := context.Background()
	t.Run("tracked, index locked", func(t *testing.T) {
		for _, agent := range []string{"Antigravity", "Cursor"} {
			j := sessionRepo(t)
			rel := map[string]string{"Antigravity": agentsConfig, "Cursor": ".cursor/mcp.json"}[agent]
			path := writeIn(t, j.Dir, rel, `{"mcpServers":{}}`, 0o644)
			commitAll(t, j.Dir)
			lock := filepath.Join(j.Dir, ".git", "index.lock")
			os.WriteFile(lock, nil, 0o600)
			write := map[string]func(context.Context, Job) (func(), error){"Antigravity": writeAntigravityMCP, "Cursor": writeCursorMCP}[agent]
			restore, err := write(ctx, j)
			os.Remove(lock)
			if err == nil {
				restore()
				t.Errorf("%s: written with git unable to look away", agent)
				continue
			}
			unchanged(t, path, `{"mcpServers":{}}`, 0o644)
			if status := gitIn(t, j.Dir, "status", "--porcelain"); status != "" {
				t.Errorf("%s: %q", agent, status)
			}
		}
	})
	t.Run("untracked, exclude unwritable", func(t *testing.T) {
		j := sessionRepo(t)
		info := filepath.Join(j.Dir, ".git", "info")
		os.RemoveAll(info)
		os.WriteFile(info, []byte("not a folder"), 0o644)
		restore, err := writeAntigravityMCP(ctx, j)
		if err == nil {
			restore()
			t.Fatal("written with git unable to look away")
		}
		if _, err := os.Stat(filepath.Join(j.Dir, ".agents")); err == nil {
			t.Error("the folder made for the session was left behind")
		}
	})
	t.Run("rolled back when writing fails", func(t *testing.T) {
		notRoot(t)
		j := sessionRepo(t)
		path := writeIn(t, j.Dir, agentsConfig, `{"mcpServers":{}}`, 0o644)
		commitAll(t, j.Dir)
		folder := filepath.Dir(path)
		os.Chmod(folder, 0o555)
		defer os.Chmod(folder, 0o755)
		restore, err := writeAntigravityMCP(ctx, j)
		if err == nil {
			restore()
			t.Fatal("written into a folder it cannot write")
		}
		if flag := skipWorktreeFlag(t, j.Dir, agentsConfig); flag != "H" {
			t.Errorf("git was left looking away from the config: %q", flag)
		}
		unchanged(t, path, `{"mcpServers":{}}`, 0o644)
	})
}

// A moment's lock on git's index when the session ends does not leave git looking away for good.
func TestSessionFileWaitsForABusyIndexToPutBack(t *testing.T) {
	j := sessionRepo(t)
	writeIn(t, j.Dir, agentsConfig, `{"mcpServers":{}}`, 0o644)
	commitAll(t, j.Dir)
	restore, err := writeAntigravityMCP(context.Background(), j)
	if err != nil {
		t.Fatal(err)
	}
	lock := filepath.Join(j.Dir, ".git", "index.lock")
	os.WriteFile(lock, nil, 0o600)
	go func() {
		time.Sleep(700 * time.Millisecond)
		os.Remove(lock)
	}()
	restore()
	if flag := skipWorktreeFlag(t, j.Dir, agentsConfig); flag != "H" {
		t.Errorf("git still looks away from the config: %q", flag)
	}
}

// A board without a repository has nothing to hide the config from; a folder inside one has its own
// path excluded, not the repository root's.
func TestSessionFileOutsideAndInsideARepository(t *testing.T) {
	ctx := context.Background()
	j := sessionRepo(t)
	j.Dir = t.TempDir()
	restore, err := writeAntigravityMCP(ctx, j)
	if err != nil {
		t.Fatalf("a folder in no repository: %v", err)
	}
	if _, err := os.Stat(filepath.Join(j.Dir, agentsConfig)); err != nil {
		t.Fatal(err)
	}
	restore()
	if _, err := os.Stat(filepath.Join(j.Dir, ".agents")); err == nil {
		t.Error("not cleaned up")
	}

	repo := sessionRepo(t)
	writeIn(t, repo.Dir, "sub/keep.txt", "x", 0o644)
	commitAll(t, repo.Dir)
	repo.Dir = filepath.Join(repo.Dir, "sub")
	restore, err = writeAntigravityMCP(ctx, repo)
	if err != nil {
		t.Fatal(err)
	}
	defer restore()
	if status := gitIn(t, repo.Dir, "status", "--porcelain"); status != "" {
		t.Errorf("the config in a subfolder shows to git: %q", status)
	}
}
