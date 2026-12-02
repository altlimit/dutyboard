package runner

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"
)

// sessionFile is a file the runner puts in a worktree for one session, for an agent that reads its
// config only from there (Cursor's .cursor/mcp.json, Antigravity's .agents/mcp_config.json). While
// the session runs, git looks away from it — through the repository's info/exclude, or skip-worktree
// when the repository tracks the file — so the worktree still looks unchanged to integration; after
// it, the file is put back as it was.
//
// Nothing outside the worktree is written, or changed in any way. The file and every folder between
// it and the worktree must be the worktree's own, not symbolic links, and the file is only ever
// replaced by renaming a new file onto its name, which replaces a link rather than following it. A
// file that cannot be read is refused rather than replaced, since it could not be put back.
type sessionFile struct {
	dir, rel string // the worktree, and the file's slash-separated path in it
	original []byte
	mode     os.FileMode
	existed  bool
	madeDir  bool // the file's folder was made for the session, to be removed after it
}

// openSessionFile reads what the worktree has at rel now, to merge into and to put back. Only a file
// that is not there is absent: one that cannot be looked at or read is an error.
func openSessionFile(dir, rel string) (*sessionFile, error) {
	f := &sessionFile{dir: dir, rel: rel}
	if err := f.checkFolders(); err != nil {
		return nil, err
	}
	fi, err := os.Lstat(f.path())
	switch {
	case errors.Is(err, fs.ErrNotExist):
		return f, nil
	case err != nil:
		return nil, fmt.Errorf("cannot look at %s in the worktree: %w", rel, err)
	case fi.Mode()&os.ModeSymlink != 0:
		return nil, fmt.Errorf("%s in the worktree is a symbolic link: the runner writes a session's config only inside the worktree — replace the link with the file itself", rel)
	case !fi.Mode().IsRegular():
		return nil, fmt.Errorf("%s in the worktree is not a file", rel)
	}
	b, err := os.ReadFile(f.path())
	if err != nil {
		return nil, fmt.Errorf("cannot read %s in the worktree, so it could not be put back after the session — make it readable: %w", rel, err)
	}
	f.original, f.mode, f.existed = b, fi.Mode().Perm(), true
	return f, nil
}

func (f *sessionFile) path() string { return filepath.Join(f.dir, filepath.FromSlash(f.rel)) }

// checkFolders makes sure every folder between the worktree and the file is the worktree's own: one
// that is a symbolic link would have the file written wherever it points.
func (f *sessionFile) checkFolders() error {
	parts := strings.Split(f.rel, "/")
	at := f.dir
	for i, part := range parts[:len(parts)-1] {
		at = filepath.Join(at, part)
		fi, err := os.Lstat(at)
		switch {
		case errors.Is(err, fs.ErrNotExist):
			return nil
		case err != nil:
			return fmt.Errorf("cannot look at %s in the worktree: %w", strings.Join(parts[:i+1], "/"), err)
		case fi.Mode()&os.ModeSymlink != 0:
			return fmt.Errorf("%s in the worktree is a symbolic link: the runner writes a session's config only inside the worktree — replace the link with a folder", strings.Join(parts[:i+1], "/"))
		case !fi.IsDir():
			return fmt.Errorf("%s in the worktree is not a folder", strings.Join(parts[:i+1], "/"))
		}
	}
	return nil
}

// mcpServers is the repository's own MCP config, when it has one, and its servers, for the session's
// to be added beside them. A config that is not a JSON object, or whose servers are not one, is
// refused: the session's servers cannot be added to it without losing what it says.
func (f *sessionFile) mcpServers() (config, servers map[string]any, err error) {
	config = map[string]any{}
	if f.existed {
		if err := json.Unmarshal(f.original, &config); err != nil || config == nil {
			return nil, nil, fmt.Errorf("%s in the worktree is not a JSON object, so the session's MCP servers cannot be added to it — fix or remove it", f.rel)
		}
	}
	servers = map[string]any{}
	if raw := config["mcpServers"]; raw != nil {
		s, ok := raw.(map[string]any)
		if !ok {
			return nil, nil, fmt.Errorf("mcpServers in %s in the worktree is not a JSON object — fix or remove it", f.rel)
		}
		servers = s
	}
	return config, servers, nil
}

// write puts data in the file, readable only by this user, and answers how to put things back. Git
// is told to look away first; when it cannot be, nothing is written, since the session's config would
// show as a change to the work and could be committed with it. Whatever fails part-way is undone.
// agent names the sessions an info/exclude entry is for.
func (f *sessionFile) write(ctx context.Context, data []byte, agent string) (func(), error) {
	noop := func() {}
	if err := f.checkFolders(); err != nil {
		return noop, err
	}
	folder := filepath.Dir(f.path())
	if _, err := os.Lstat(folder); errors.Is(err, fs.ErrNotExist) {
		if err := os.MkdirAll(folder, 0o755); err != nil {
			return noop, err
		}
		f.madeDir = true
	}
	unmake := func() {
		if f.madeDir {
			_ = os.Remove(folder)
		}
	}
	hidden, err := hideFromGit(ctx, f.dir, f.rel, agent)
	if err != nil {
		unmake()
		return noop, err
	}
	if err := f.replace(data, 0o600); err != nil {
		hidden.undo()
		unmake()
		return noop, err
	}
	return func() {
		// A session that left the file where it cannot be put back without writing outside the worktree
		// keeps git looking away from it: its config is not to be committed either way.
		if f.putBack() == nil {
			hidden.undo()
		}
	}, nil
}

// replace writes data to a new file beside the session file and renames it onto the file's name: a
// rename replaces whatever has that name, a symbolic link put there included, and never writes
// through it.
func (f *sessionFile) replace(data []byte, mode os.FileMode) error {
	if err := f.checkFolders(); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(filepath.Dir(f.path()), "."+filepath.Base(f.path())+".dutyboard-*")
	if err != nil {
		return err
	}
	name := tmp.Name()
	_, werr := tmp.Write(data)
	if err := errors.Join(werr, tmp.Close(), os.Chmod(name, mode)); err != nil {
		_ = os.Remove(name)
		return err
	}
	if err := os.Rename(name, f.path()); err != nil {
		_ = os.Remove(name)
		return err
	}
	return nil
}

// putBack restores what the worktree had before the session: the original file, with its own mode, or
// nothing — and the folder made for the session, if the session left it empty.
func (f *sessionFile) putBack() error {
	if err := f.checkFolders(); err != nil {
		return err
	}
	if f.existed {
		return f.replace(f.original, f.mode)
	}
	// Removing a name removes a link put there, never what it points at.
	if err := os.Remove(f.path()); err != nil && !errors.Is(err, fs.ErrNotExist) {
		return err
	}
	if f.madeDir {
		_ = os.Remove(filepath.Dir(f.path()))
	}
	return nil
}

// gitHiding is how git was told to look away from a session file, to be undone after the session.
type gitHiding struct {
	dir, rel     string
	skipWorktree bool
}

// hideFromGit tells git to look away from rel for the session: skip-worktree when the repository
// tracks it, an info/exclude entry when it does not. A folder in no repository — a board without
// one — has nothing to hide from. Any other failure is an error.
func hideFromGit(ctx context.Context, dir, rel, agent string) (gitHiding, error) {
	h := gitHiding{dir: dir, rel: rel}
	prefix, inRepo, err := gitPrefix(ctx, dir)
	if err != nil || !inRepo {
		return h, err
	}
	tracked, err := git(ctx, dir, "ls-files", "-z", "--", rel)
	if err != nil {
		return h, fmt.Errorf("cannot ask git whether it tracks %s: %w", rel, err)
	}
	if tracked != "" {
		if _, err := git(ctx, dir, "update-index", "--skip-worktree", "--", rel); err != nil {
			return h, fmt.Errorf("cannot have git look away from %s for the session, so it is not written: %w", rel, err)
		}
		h.skipWorktree = true
		return h, nil
	}
	if err := excludeFromGit(ctx, dir, "/"+prefix+rel, agent); err != nil {
		return h, fmt.Errorf("cannot have git look away from %s for the session, so it is not written: %w", rel, err)
	}
	return h, nil
}

// undo has git look at the file again. Another git command can hold the index for a moment, so it
// is tried a few times; an info/exclude entry is shared by every session and stays.
func (h gitHiding) undo() {
	if !h.skipWorktree {
		return
	}
	for attempt := 0; attempt < 5; attempt++ {
		if _, err := git(context.Background(), h.dir, "update-index", "--no-skip-worktree", "--", h.rel); err == nil {
			return
		}
		time.Sleep(500 * time.Millisecond)
	}
}

// gitPrefix is dir's path inside its repository's working tree, and whether it is in one at all. A
// machine without git has no repository a config could be committed to.
func gitPrefix(ctx context.Context, dir string) (prefix string, inRepo bool, err error) {
	out, err := git(ctx, dir, "rev-parse", "--show-prefix")
	if err != nil {
		if errors.Is(err, exec.ErrNotFound) || strings.Contains(err.Error(), "not a git repository") {
			return "", false, nil
		}
		return "", false, err
	}
	return strings.TrimSpace(out), true, nil
}

// git runs a git command in dir, in English so its errors can be read, and answers what it printed.
func git(ctx context.Context, dir string, args ...string) (string, error) {
	cmd := exec.CommandContext(ctx, "git", append([]string{"-C", dir}, args...)...)
	cmd.Env = append(os.Environ(), "LC_ALL=C")
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	out, err := cmd.Output()
	if err != nil {
		return "", fmt.Errorf("git %s: %w: %s", args[0], err, strings.TrimSpace(stderr.String()))
	}
	return string(out), nil
}

// excludeFromGit adds a pattern to the repository's info/exclude, which every worktree shares, once.
func excludeFromGit(ctx context.Context, dir, pattern, agent string) error {
	out, err := git(ctx, dir, "rev-parse", "--git-common-dir")
	if err != nil {
		return err
	}
	common := strings.TrimSpace(out)
	if !filepath.IsAbs(common) {
		common = filepath.Join(dir, common)
	}
	file := filepath.Join(common, "info", "exclude")
	have, err := os.ReadFile(file)
	if err != nil && !errors.Is(err, fs.ErrNotExist) {
		return err
	}
	for _, line := range strings.Split(string(have), "\n") {
		if strings.TrimSpace(line) == pattern {
			return nil
		}
	}
	if err := os.MkdirAll(filepath.Dir(file), 0o755); err != nil {
		return err
	}
	f, err := os.OpenFile(file, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o644)
	if err != nil {
		return err
	}
	entry := fmt.Sprintf("# written by dutyboard for %s sessions\n%s\n", agent, pattern)
	if len(have) > 0 && !bytes.HasSuffix(have, []byte("\n")) {
		entry = "\n" + entry
	}
	_, werr := f.WriteString(entry)
	return errors.Join(werr, f.Close())
}
