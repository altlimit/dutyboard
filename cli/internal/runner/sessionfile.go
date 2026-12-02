package runner

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
)

// sessionFile is a file the runner puts in a worktree for one session, for an agent that reads its
// config only from there (Cursor's .cursor/mcp.json, Antigravity's .agents/mcp_config.json). While
// the session runs, git looks away from it — through the repository's info/exclude, or skip-worktree
// when the repository tracks the file — so the worktree still looks unchanged to integration; after
// it, the file is put back as it was.
type sessionFile struct {
	dir, rel string // the worktree, and the file's slash-separated path in it
	original []byte
	mode     os.FileMode
	existed  bool
}

// openSessionFile reads what the worktree has at rel now, to merge into and to put back.
func openSessionFile(dir, rel string) sessionFile {
	f := sessionFile{dir: dir, rel: rel}
	b, err := os.ReadFile(f.path())
	f.original, f.existed = b, err == nil
	if fi, err := os.Stat(f.path()); err == nil {
		f.mode = fi.Mode().Perm()
	}
	return f
}

func (f sessionFile) path() string { return filepath.Join(f.dir, filepath.FromSlash(f.rel)) }

// mcpServers is the repository's own MCP config, when it has one, and its servers, for the session's
// to be added beside them.
func (f sessionFile) mcpServers() (config, servers map[string]any) {
	config = map[string]any{}
	if f.existed {
		_ = json.Unmarshal(f.original, &config)
	}
	servers, _ = config["mcpServers"].(map[string]any)
	if servers == nil {
		servers = map[string]any{}
	}
	return config, servers
}

// write puts data in the file, readable only by this user, and answers how to put things back. agent
// names whose sessions the info/exclude entry is for.
func (f sessionFile) write(ctx context.Context, data []byte, agent string) (func(), error) {
	noop := func() {}
	path := f.path()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return noop, err
	}
	tracked := exec.CommandContext(ctx, "git", "-C", f.dir, "ls-files", "--error-unmatch", f.rel).Run() == nil
	if tracked {
		_ = exec.CommandContext(ctx, "git", "-C", f.dir, "update-index", "--skip-worktree", f.rel).Run()
	} else {
		excludeFromGit(ctx, f.dir, "/"+f.rel, agent)
	}
	// A file the repository has keeps its mode when written over: it is made private for the session,
	// and given its own mode back after.
	if err := os.WriteFile(path, data, 0o600); err != nil {
		return noop, err
	}
	if err := os.Chmod(path, 0o600); err != nil {
		return noop, err
	}
	return func() {
		if f.existed {
			_ = os.WriteFile(path, f.original, f.mode)
			_ = os.Chmod(path, f.mode)
		} else {
			_ = os.Remove(path)
			_ = os.Remove(filepath.Dir(path)) // only if the session left it empty
		}
		if tracked {
			_ = exec.Command("git", "-C", f.dir, "update-index", "--no-skip-worktree", f.rel).Run()
		}
	}, nil
}

// excludeFromGit adds a pattern to the repository's info/exclude, which every worktree shares, once.
func excludeFromGit(ctx context.Context, dir, pattern, agent string) {
	out, err := exec.CommandContext(ctx, "git", "-C", dir, "rev-parse", "--git-common-dir").Output()
	if err != nil {
		return
	}
	common := strings.TrimSpace(string(out))
	if !filepath.IsAbs(common) {
		common = filepath.Join(dir, common)
	}
	file := filepath.Join(common, "info", "exclude")
	have, _ := os.ReadFile(file)
	for _, line := range strings.Split(string(have), "\n") {
		if strings.TrimSpace(line) == pattern {
			return
		}
	}
	_ = os.MkdirAll(filepath.Dir(file), 0o755)
	f, err := os.OpenFile(file, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o644)
	if err != nil {
		return
	}
	defer f.Close()
	if len(have) > 0 && !bytes.HasSuffix(have, []byte("\n")) {
		fmt.Fprintln(f)
	}
	fmt.Fprintf(f, "# written by dutyboard for %s sessions\n%s\n", agent, pattern)
}
