package daemon

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"time"

	"github.com/altlimit/dutyboard/cli/internal/board"
	"github.com/altlimit/dutyboard/cli/internal/deploy"
	"github.com/altlimit/dutyboard/cli/internal/state"
	"github.com/altlimit/dutyboard/cli/internal/worktree"
)

// A board's folder on this machine, all of it the daemon's own:
//
//	<projects root>/<board>/<repo>-<hash>/   its clone of the board's repository
//	<projects root>/<board>/local/           files the project needs that git does not carry
//
// The daemon never works in, or adds branches to, a checkout a person uses. The clone is named after
// the repository URL, so pointing a board at another repository makes a new clone next to the old
// one, and duties still in progress on the old one finish there.

var unsafeName = regexp.MustCompile(`[^A-Za-z0-9._-]+`)

func cloneDirName(url string) string {
	base := strings.TrimSuffix(filepath.Base(strings.TrimRight(strings.ReplaceAll(url, ":", "/"), "/")), ".git")
	base = unsafeName.ReplaceAllString(base, "-")
	if base == "" || base == "." {
		base = "repo"
	}
	sum := sha256.Sum256([]byte(url))
	return base + "-" + hex.EncodeToString(sum[:])[:6]
}

func (d *Daemon) boardDir(boardID string) string {
	return filepath.Join(ProjectsRoot(d.opt.Config), boardID)
}

// LocalDir is where a board's untracked files live on this machine.
func (d *Daemon) localDir(boardID string) string { return filepath.Join(d.boardDir(boardID), "local") }

// ensureWorkspaces makes sure every linked board has its clone, with the board's git settings, and
// records what stops a board being worked. Answers nothing: problems are reported, not returned.
func (d *Daemon) ensureWorkspaces(ctx context.Context) {
	d.mu.Lock()
	views := make([]board.BoardView, 0, len(d.views))
	for _, v := range d.views {
		views = append(views, v)
	}
	d.mu.Unlock()
	for _, v := range views {
		problem := ""
		choice, _, readyErr := d.chooseBoardAgent(ctx, v, false)
		if readyErr == nil {
			v = withChoice(v, choice)
		}
		_, missing := d.boardMCPServers(v)
		if readyErr != nil {
			problem = readyErr.Error()
		} else if v.Service() && len(missing) > 0 {
			// A board run through its MCP servers has nothing to work with without them: a session started
			// anyway could only fail, or go looking for another way into the account.
			problem = strings.Join(missing, "; ")
			missing = nil
		} else if v.Folder() {
			// A board with no repository has nothing to clone: each duty gets a folder of its own.
		} else if dir, err := d.ensureClone(ctx, v); err != nil {
			problem = err.Error()
		} else if err := commitIdentity(ctx, dir); err != nil {
			problem = err.Error()
		} else if v.Profile != nil && v.Profile.Git.Mode == "pr" && !d.ghReady(ctx, d.folder(v.ProjectID)) {
			problem = "this board opens pull requests, and the GitHub CLI (gh) is not installed or signed in on this machine — run `gh auth login`"
		}
		d.setProblem(ctx, v.ProjectID, problem)
		notices := []string{}
		if _, until, err := d.chooseBoardAgent(ctx, v, true); err == nil && !until.IsZero() {
			notices = append(notices, "All configured agent options are at their usage limit; next reset "+until.Format(time.RFC3339))
		}
		if n := d.deployNotice(ctx, v); n != "" {
			notices = append(notices, n)
		}
		notices = append(notices, missing...)
		if n := boardSecretsNotice(v); n != "" {
			notices = append(notices, n)
		}
		// The board refuses the machine's whole report on a notice over its limit.
		d.setNotice(ctx, v.ProjectID, shorten(strings.Join(notices, "; "), maxNotice))
	}
}

// maxNotice is the longest notice the board keeps.
const maxNotice = 300

func (d *Daemon) setNotice(ctx context.Context, boardID, notice string) {
	d.mu.Lock()
	changed := d.notices[boardID] != notice
	d.notices[boardID] = notice
	d.mu.Unlock()
	if changed {
		if notice != "" {
			d.log.Printf("%s: %s", boardID, notice)
		}
		d.report(ctx, boardID)
	}
}

// maxProblem is the longest problem the board keeps. An agent that is not installed is named by its
// path, twice, so a deep home folder alone can pass it.
const maxProblem = 300

func (d *Daemon) setProblem(ctx context.Context, boardID, problem string) {
	// The board refuses the machine's whole report on a problem over its limit, and would then show
	// none at all. The log keeps all of it.
	full := problem
	problem = shorten(problem, maxProblem)
	d.mu.Lock()
	changed := d.problems[boardID] != problem
	d.problems[boardID] = problem
	d.mu.Unlock()
	if changed {
		if full != "" {
			d.log.Printf("%s: %s", boardID, full)
		}
		d.report(ctx, boardID)
	}
}

func (d *Daemon) problem(boardID string) string {
	d.mu.Lock()
	defer d.mu.Unlock()
	return d.problems[boardID]
}

// ensureClone answers the board's clone, making it when it is missing — and the clones of the board's
// other repositories too, so a duty can open any of them at once.
func (d *Daemon) ensureClone(ctx context.Context, v board.BoardView) (string, error) {
	if v.Profile == nil || v.Profile.RepoURL == "" {
		return "", fmt.Errorf("the board has no repository URL — set one in its settings")
	}
	dir, err := d.cloneRepo(ctx, v, v.ProjectID, v.Profile.RepoURL)
	if err != nil {
		return "", err
	}
	if err := d.seed(ctx, dir, v.Profile.DefaultBranch, v.Name, v.Profile.Description); err != nil {
		return "", err
	}
	for _, r := range v.Profile.Repos {
		rdir, err := d.cloneRepo(ctx, v, workspaceKey(v.ProjectID, r.Name), r.RepoURL)
		if err == nil {
			err = d.seed(ctx, rdir, r.DefaultBranch, v.Name+" — "+r.Name, "")
		}
		if err != nil {
			return "", fmt.Errorf("repository %q: %w", r.Name, err)
		}
	}
	return dir, nil
}

// seed gives an empty repository its first commit, so its duties have a branch to start from. A seed
// that fails leaves no clone behind: the next check clones again, and finds the remote as it is then.
func (d *Daemon) seed(ctx context.Context, dir, branch, title, about string) error {
	if err := commitIdentity(ctx, dir); err != nil {
		return err
	}
	seeded, err := worktree.Seed(ctx, dir, branch, title, about)
	if err != nil {
		_ = os.RemoveAll(dir)
		return fmt.Errorf("the repository is empty, and putting its first commit in it failed: %w", err)
	}
	if seeded {
		d.log.Printf("%s: the repository was empty; pushed its first commit", title)
	}
	return nil
}

// workspaceKey is how a clone is known: the board, or the board and the name of one of its other
// repositories.
func workspaceKey(boardID, name string) string {
	if name == "" {
		return boardID
	}
	return boardID + "@" + name
}

// cloneRepo makes sure the clone for key is of url, in the board's folder.
func (d *Daemon) cloneRepo(ctx context.Context, v board.BoardView, key, url string) (string, error) {
	dir := filepath.Join(d.boardDir(v.ProjectID), cloneDirName(url))
	if err := os.MkdirAll(d.localDir(v.ProjectID), 0o755); err != nil {
		return "", err
	}
	if top, err := worktree.Toplevel(ctx, dir); err != nil || filepath.Clean(top) != filepath.Clean(dir) {
		if _, statErr := os.Stat(dir); statErr == nil {
			_ = os.RemoveAll(dir) // a clone that failed half way
		}
		d.log.Printf("%s: cloning %s", key, url)
		args := []string{"clone", "--quiet"}
		if v.Profile.Git.SSHCommand != "" {
			args = append([]string{"-c", "core.sshCommand=" + v.Profile.Git.SSHCommand}, args...)
		}
		cctx, cancel := context.WithTimeout(ctx, 30*time.Minute)
		defer cancel()
		cmd := exec.CommandContext(cctx, "git", append(args, url, dir)...)
		cmd.Env = append(os.Environ(), "GIT_TERMINAL_PROMPT=0")
		if out, err := cmd.CombinedOutput(); err != nil {
			return "", fmt.Errorf("could not clone %s: %s%s", url, lastLine(string(out), err), cloneHint(url, string(out)))
		}
	}
	if err := applyGitSettings(ctx, dir, v); err != nil {
		return "", err
	}

	previous := d.folder(key)
	if filepath.Clean(previous) != filepath.Clean(dir) {
		if err := state.SetWorkspace(key, dir); err != nil {
			return "", err
		}
		d.mu.Lock()
		d.workspaces[key] = dir
		d.mu.Unlock()
		if previous != "" {
			d.retireClone(ctx, previous)
		}
	}
	return dir, nil
}

// applyGitSettings writes the board's commit author and SSH command into the clone's own config, and
// removes them when the board no longer sets them, so the machine user's identity applies again.
func applyGitSettings(ctx context.Context, dir string, v board.BoardView) error {
	set := func(key, value string) error {
		var cmd *exec.Cmd
		if value == "" {
			cmd = exec.CommandContext(ctx, "git", "-C", dir, "config", "--local", "--unset-all", key)
			_ = cmd.Run() // unsetting what is not set fails, and is fine
			return nil
		}
		cmd = exec.CommandContext(ctx, "git", "-C", dir, "config", "--local", key, value)
		if out, err := cmd.CombinedOutput(); err != nil {
			return fmt.Errorf("setting %s on the clone: %s", key, lastLine(string(out), err))
		}
		return nil
	}
	g := v.Profile.Git
	for _, kv := range [][2]string{{"user.name", g.AuthorName}, {"user.email", g.AuthorEmail}, {"core.sshCommand", g.SSHCommand}} {
		if err := set(kv[0], kv[1]); err != nil {
			return err
		}
	}
	return nil
}

// commitIdentity says why commits made in the clone would fail for want of an author: the board sets
// none, and neither does this machine's git. Found now, not when a finished duty cannot land.
func commitIdentity(ctx context.Context, dir string) error {
	if err := exec.CommandContext(ctx, "git", "-C", dir, "var", "GIT_COMMITTER_IDENT").Run(); err != nil {
		return fmt.Errorf("git on this machine has no commit author, and the board sets none — set the commit author in the board's settings, or on this machine run `git config --global user.name \"Your Name\"` and `git config --global user.email you@example.com`")
	}
	return nil
}

// retireClone removes a clone the board no longer uses, once no duty's worktree still needs it.
func (d *Daemon) retireClone(ctx context.Context, dir string) {
	out, err := exec.CommandContext(ctx, "git", "-C", dir, "worktree", "list", "--porcelain").Output()
	if err != nil {
		return
	}
	if strings.Count(string(out), "worktree ") > 1 {
		d.log.Printf("keeping %s until the duties working in it finish", dir)
		return
	}
	if err := os.RemoveAll(dir); err == nil {
		d.log.Printf("removed %s, which the board no longer uses", dir)
	}
}

// ghReady reports whether the GitHub CLI is signed in, remembered for a few minutes.
func (d *Daemon) ghReady(ctx context.Context, repo string) bool {
	d.mu.Lock()
	if time.Since(d.ghCheckedAt) < 5*time.Minute {
		ok := d.ghOK
		d.mu.Unlock()
		return ok
	}
	d.mu.Unlock()
	ok := deploy.Available(ctx, repo)
	d.mu.Lock()
	d.ghOK, d.ghCheckedAt = ok, time.Now()
	d.mu.Unlock()
	return ok
}

func lastLine(out string, err error) string {
	lines := strings.Split(strings.TrimSpace(out), "\n")
	if l := strings.TrimSpace(lines[len(lines)-1]); l != "" {
		return l
	}
	return err.Error()
}

// cloneHint says what to do about the clone failures a machine can fix, in words for its owner.
func cloneHint(url, out string) string {
	switch {
	case strings.Contains(out, "could not read Username") || strings.Contains(out, "Authentication failed"):
		return " — this machine has no GitHub credentials for a private repository over https. On it, run `gh auth login` then `gh auth setup-git`, or add an SSH key to GitHub and use the git@github.com: URL"
	case strings.Contains(out, "Host key verification failed"):
		return " — this machine has never connected to the host over SSH. On it, run `ssh-keyscan " + sshHost(url) + " >> ~/.ssh/known_hosts`"
	case strings.Contains(out, "Permission denied (publickey)"):
		return " — the repository's host did not accept this machine's SSH key. Add ~/.ssh/id_ed25519.pub to the repository's deploy keys (with write access) or to your account"
	case strings.Contains(out, "Repository not found"):
		return " — the URL is wrong, or this machine's credentials cannot see the repository"
	}
	return ""
}

func sshHost(url string) string {
	if at := strings.Index(url, "@"); at >= 0 {
		rest := url[at+1:]
		if i := strings.IndexAny(rest, ":/"); i >= 0 {
			return rest[:i]
		}
	}
	return "github.com"
}
