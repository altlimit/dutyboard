package worktree

import (
	"bytes"
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"

	"github.com/altlimit/dutyboard/cli/internal/state"
)

// Git must stay offline even in a promisor clone. Hooks and fsmonitor are unnecessary here.
var deliveryGitEnv = []string{"GIT_NO_LAZY_FETCH=1", "GIT_ALLOW_PROTOCOL="}

func deliveryGit(ctx context.Context, path string, args ...string) (string, error) {
	return gitEnv(ctx, path, deliveryGitEnv, deliveryGitArgs(args...)...)
}

func deliveryGitArgs(args ...string) []string {
	return append([]string{"--no-replace-objects", "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false",
		"-c", "core.trustctime=true", "-c", "core.checkStat=default", "-c", "submodule.recurse=false"}, args...)
}

func deliveryExit(err error, code int) bool {
	var exit *exec.ExitError
	return errors.As(err, &exit) && exit.ExitCode() == code
}

func deliveryRepoIdentity(ctx context.Context, s Spec) (*state.DeliveryRepo, error) {
	if !filepath.IsAbs(s.Repo) {
		return nil, errors.New("delivery requires an absolute path to the linked clone")
	}
	common, err := deliveryGit(ctx, s.Repo, "rev-parse", "--path-format=absolute", "--git-common-dir")
	if err != nil {
		return nil, err
	}
	common, err = filepath.EvalSymlinks(filepath.FromSlash(common))
	if err != nil {
		return nil, err
	}
	remotes, err := deliveryGit(ctx, s.Repo, "remote")
	if err != nil {
		return nil, err
	}
	remote, remoteConfig := preferredRemote(remotes), ""
	if remote != "" {
		for _, args := range [][]string{{"remote", "get-url", "--all", "--", remote}, {"remote", "get-url", "--push", "--all", "--", remote}} {
			urls, err := deliveryGit(ctx, s.Repo, args...)
			if err != nil {
				return nil, errors.New("cannot identify the linked clone's remote")
			}
			remoteConfig += "\x00" + urls
		}
	}
	base := s.Base
	if base == "" {
		base = DefaultBranch(ctx, s.Repo, remote)
	}
	if _, err := deliveryGit(ctx, s.Repo, "check-ref-format", "refs/heads/"+base); err != nil {
		return nil, errors.New("invalid delivery base branch")
	}
	baseRef := "refs/heads/" + base
	if remote != "" {
		baseRef = "refs/remotes/" + remote + "/" + base
		if _, err := deliveryGit(ctx, s.Repo, "check-ref-format", baseRef); err != nil {
			return nil, errors.New("invalid delivery remote or base branch")
		}
	}
	return &state.DeliveryRepo{GitDir: common, BaseRef: baseRef, RemoteHash: fmt.Sprintf("%x", sha256.Sum256([]byte(remote+remoteConfig)))}, nil
}

func deliverySameFile(a, b string) bool {
	left, err := os.Stat(a)
	if err != nil {
		return false
	}
	right, err := os.Stat(b)
	return err == nil && os.SameFile(left, right)
}

func (m *Manager) deliveryWorktree(ctx context.Context, s Spec, repo *state.DeliveryRepo) (string, error) {
	path := m.PathOf(s)
	if !m.Exists(s) {
		return "", fmt.Errorf("duty %s has no worktree for %s; restore its worktree before retrying", s.DutyID, deliveryRepoName(s.Name))
	}
	if err := validateDeliveryWorktree(ctx, path, s, repo); err != nil {
		return "", err
	}
	return path, nil
}

func validateDeliveryWorktree(ctx context.Context, path string, s Spec, repo *state.DeliveryRepo) error {
	out, err := deliveryGit(ctx, path, "rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir", "--show-toplevel")
	if err != nil {
		return err
	}
	parts := strings.Split(out, "\n")
	if len(parts) != 3 || !deliverySameFile(parts[1], repo.GitDir) || deliverySameFile(parts[0], parts[1]) || !deliverySameFile(parts[2], path) {
		return errors.New("delivery requires the duty's isolated worktree in the pinned clone")
	}
	branch, err := deliveryGit(ctx, path, "symbolic-ref", "--quiet", "HEAD")
	if err != nil || branch != "refs/heads/"+s.Branch() {
		return fmt.Errorf("delivery requires the worktree on %s", s.Branch())
	}
	return nil
}

// A moved checkout also retains its branch in the pinned clone.
func (m *Manager) requireUnopenedDeliveryRepo(ctx context.Context, s Spec) error {
	tip, err := deliveryRefHead(ctx, s.Repo, "refs/heads/"+s.Branch())
	if err != nil {
		return err
	}
	if tip != "" {
		return fmt.Errorf("delivery repository %s has retained branch %s; restore its worktree at \"%s\" before retrying", deliveryRepoName(s.Name), s.Branch(), m.PathOf(s))
	}
	return nil
}

func deliveryBranchWorktree(ctx context.Context, s Spec) (string, error) {
	return deliveryGit(ctx, s.Repo, "for-each-ref", "--format=%(worktreepath)", "--", "refs/heads/"+s.Branch())
}

// Use a published ancestor that the seed keeps reachable even if the base branch later moves.
func deliveryHistoryBase(ctx context.Context, path, baseRef, seed string) (string, error) {
	base, err := deliveryRefHead(ctx, path, baseRef)
	if err != nil || base == "" {
		return "", err
	}
	ancestor, err := deliveryGit(ctx, path, "merge-base", base, seed)
	if deliveryExit(err, 1) {
		return "", nil // no common history to exclude
	}
	if err != nil {
		return "", err
	}
	if !objectID(ancestor) {
		return "", errors.New("Git returned an invalid delivery history baseline")
	}
	return ancestor, nil
}

func deliveryCommit(ctx context.Context, path, ref string) (string, error) {
	return commitIDEnv(ctx, path, ref, deliveryGitEnv)
}

// An OID in the journal must name that exact commit, including in repositories with replace refs.
func deliveryObject(ctx context.Context, path, id string) error {
	if !objectID(id) || strings.Trim(id, "0") == "" {
		return errors.New("invalid delivery commit ID")
	}
	got, err := deliveryCommit(ctx, path, id)
	if err != nil || got != id {
		return fmt.Errorf("delivery commit %s is missing or invalid in the linked clone; recover its objects before retrying", id)
	}
	return nil
}

// Check new objects without materializing their paths or requiring the whole repository history.
// A recovery can have a readable commit object but be missing a tree or blob below it.
func deliveryConnected(ctx context.Context, path, base, head string) error {
	return verifyDeliveryObjects(ctx, path, head, head, "^"+base)
}

// Use the initial published baseline, which excludes only history predating any unpublished
// parent commits. Walk all reachable history if a safe baseline was unavailable or unrecorded.
func deliverySnapshotConnected(ctx context.Context, path, base, head string) error {
	ctx, cancel := context.WithTimeout(ctx, secretCheckTimeout)
	defer cancel()
	if base == "" {
		return verifyDeliveryObjects(ctx, path, head, head)
	}
	if !objectID(base) {
		return errors.New("invalid delivery history baseline; recover the journal before retrying")
	}
	if err := deliveryConnected(ctx, path, base, head); err != nil {
		return err
	}
	// The tip tree may still use objects excluded with the published history.
	return verifyDeliveryObjects(ctx, path, head, head+"^{tree}")
}

func verifyDeliveryObjects(ctx context.Context, path, head string, revisions ...string) error {
	ctx, cancel := context.WithTimeout(ctx, secretCheckTimeout)
	defer cancel()
	args := append([]string{"rev-list", "--objects", "--quiet", "--missing=error"}, revisions...)
	if _, err := deliveryGit(ctx, path, append(args, "--")...); err != nil {
		if ctx.Err() != nil {
			return fmt.Errorf("verification of delivery objects for %s was interrupted: %w", head, ctx.Err())
		}
		return fmt.Errorf("cannot verify retained delivery objects for %s; restore the missing objects in the linked clone on the bound machine before retrying: %w", head, err)
	}
	return nil
}

func deliveryRefHead(ctx context.Context, path, ref string) (string, error) {
	if target, err := deliveryGit(ctx, path, "symbolic-ref", "--quiet", "--no-recurse", ref); err == nil {
		return "", fmt.Errorf("delivery ref %s must be direct (found symbolic target %q)", ref, target)
	} else if !deliveryExit(err, 1) {
		return "", err
	}
	if _, err := deliveryGit(ctx, path, "show-ref", "--exists", ref); err != nil {
		if deliveryExit(err, 2) {
			return "", nil
		}
		return "", err
	}
	id, err := deliveryGit(ctx, path, "show-ref", "--verify", "--hash", ref)
	if err != nil {
		return "", fmt.Errorf("cannot read delivery ref %s: %w", ref, err)
	}
	return id, deliveryObject(ctx, path, id)
}

func deliveryCAS(ctx context.Context, path, ref, next, old string) error {
	if old == "" {
		old = strings.Repeat("0", len(next))
	}
	_, err := deliveryGit(ctx, path, "-c", "core.fsync=reference", "-c", "core.fsyncMethod=fsync",
		"update-ref", "--no-deref", ref, next, old)
	return err
}

func deliveryAncestor(ctx context.Context, path, ancestor, head string) (bool, error) {
	if !objectID(ancestor) || !objectID(head) {
		return false, errors.New("delivery ancestry requires full commit IDs")
	}
	_, err := deliveryGit(ctx, path, "merge-base", "--is-ancestor", ancestor, head)
	if deliveryExit(err, 1) {
		return false, nil
	}
	return err == nil, err
}

func deliveryHeadClean(ctx context.Context, path string) (string, error) {
	markers := []string{"MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "rebase-merge", "rebase-apply", "sequencer"}
	args := []string{"rev-parse", "--path-format=absolute"}
	for _, marker := range markers {
		args = append(args, "--git-path", marker)
	}
	out, err := deliveryGit(ctx, path, args...)
	if err != nil {
		return "", err
	}
	files := strings.Split(out, "\n")
	if len(files) != len(markers) {
		return "", errors.New("cannot verify Git operation state in the delivery worktree")
	}
	for i, file := range files {
		if _, err := os.Stat(filepath.FromSlash(file)); err == nil {
			return "", fmt.Errorf("finish or abort the Git operation (%s) in this worktree before retrying", markers[i])
		} else if !errors.Is(err, os.ErrNotExist) {
			return "", err
		}
	}
	status, err := deliveryGit(ctx, path, "status", "--porcelain", "--untracked-files=normal", "--ignore-submodules=none")
	if err != nil {
		return "", err
	}
	if status != "" {
		return "", errors.New("delivery requires a clean worktree; commit your changes before retrying")
	}
	if err := deliveryCheckIndex(ctx, path); err != nil {
		return "", err
	}
	return deliveryCommit(ctx, path, "HEAD")
}

func deliveryCheckIndex(ctx context.Context, path string) error {
	// These flags can hide working-tree edits from git status. Tests would then see content
	// other than what the commit contains. Stream the index once without collecting path names.
	index := deliveryIndexFlags{atEntry: true}
	cmd := gitCommand(ctx, path, deliveryGitEnv, deliveryGitArgs("ls-files", "-v", "-z")...)
	cmd.Stdout = &index
	if err := cmd.Run(); err != nil {
		return fmt.Errorf("cannot verify the delivery worktree index: %w", err)
	}
	if index.hidden {
		return errors.New("delivery requires a full worktree; clear assume-unchanged and skip-worktree flags before retrying")
	}
	return nil
}

type deliveryIndexFlags struct {
	atEntry bool
	hidden  bool
}

func (f *deliveryIndexFlags) Write(chunk []byte) (int, error) {
	size := len(chunk)
	for len(chunk) != 0 && !f.hidden {
		if f.atEntry {
			tag := chunk[0]
			f.hidden = tag == 'S' || (tag >= 'a' && tag <= 'z')
		}
		end := bytes.IndexByte(chunk, 0)
		if end < 0 {
			f.atEntry = false
			break
		}
		f.atEntry = true
		chunk = chunk[end+1:]
	}
	return size, nil
}

// DeliveryConflict leaves the Git merge in the named worktree so the duty can resolve it there.
type DeliveryConflict struct {
	Repo  string
	Files []string
}

func (e *DeliveryConflict) Error() string {
	return fmt.Sprintf("delivery merge in %s has conflicts; resolve them, git add, and git commit before retrying", e.Repo)
}

func deliveryMerge(ctx context.Context, path string, s Spec, head string) error {
	_, err := deliveryGit(ctx, path, "-c", "rerere.enabled=false", "-c", "branch."+s.Branch()+".mergeOptions=",
		"merge", "--ff", "--commit", "--no-edit", "--no-gpg-sign", "--no-autostash", "--", head)
	if err == nil || ctx.Err() != nil {
		return err
	}
	if files := unmergedEnv(ctx, path, deliveryGitEnv); len(files) > 0 {
		return &DeliveryConflict{Repo: deliveryRepoName(s.Name), Files: files}
	}
	return err
}

// With no starting head, reopen only the retained branch of an existing reservation.
func (m *Manager) ensureDeliveryWorktree(ctx context.Context, s Spec, repo *state.DeliveryRepo, head string) (string, error) {
	if m.Exists(s) {
		path, err := m.deliveryWorktree(ctx, s, repo)
		if err != nil {
			return "", err
		}
		return path, m.prepIfNeeded(ctx, s, path, false)
	}
	path := filepath.Join(m.Root, s.Board, s.DutyID+suffix(s))
	if !filepath.IsAbs(path) {
		return "", errors.New("delivery requires an absolute worktree root")
	}
	boardDir := filepath.Dir(path)
	if err := os.MkdirAll(boardDir, 0o755); err != nil {
		return "", err
	}
	// The daemon can create empty placeholders for additional worktrees before opening them.
	for _, dir := range []string{boardDir, path} {
		if info, err := os.Lstat(dir); err == nil && !info.IsDir() {
			return "", errors.New("delivery worktree path must be a real directory")
		} else if err != nil && !errors.Is(err, os.ErrNotExist) {
			return "", err
		}
	}
	branch := "refs/heads/" + s.Branch()
	existing, err := deliveryRefHead(ctx, s.Repo, branch)
	if err != nil {
		return "", err
	}
	args := []string{"worktree", "add", "--no-guess-remote", "--", path, s.Branch()}
	if existing == "" {
		if head == "" {
			return "", fmt.Errorf("restore the retained branch %s in delivery repository %s before reopening its worktree", s.Branch(), deliveryRepoName(s.Name))
		}
		args = []string{"worktree", "add", "-b", s.Branch(), "--", path, head}
	} else if contains, err := deliveryAncestor(ctx, s.Repo, repo.Seed, existing); err != nil || !contains {
		return "", errors.Join(errors.New("retained duty branch does not contain its original delivery seed"), err)
	}
	if _, err := deliveryGit(ctx, s.Repo, args...); err != nil {
		return "", err
	}
	if _, err := m.deliveryWorktree(ctx, s, repo); err != nil {
		return "", err
	}
	return path, m.prepareNew(ctx, s, path)
}
