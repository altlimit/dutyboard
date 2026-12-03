package worktree

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"time"

	"github.com/altlimit/dutyboard/cli/internal/redact"
)

const secretCheckTimeout = 2 * time.Minute

// SecretInCommit reports where a value was found without including the value or file contents.
type SecretInCommit struct {
	Commit string
	Path   string
	Line   int
	Label  string
}

func (e *SecretInCommit) Error() string {
	return fmt.Sprintf("commit %s, %q line %d contains [secret:%s]", e.Commit, e.Path, e.Line, e.Label)
}

// CheckSecrets checks a fixed HEAD against the integration base, before any repository in a duty
// integrates. Integrate compares HEAD with this ID and checks the final commit again before pushing.
func (m *Manager) CheckSecrets(ctx context.Context, s Spec, mask *redact.Masker) (string, error) {
	ctx, cancel := context.WithTimeout(ctx, secretCheckTimeout)
	defer cancel()
	path := m.PathOf(s)
	head, err := commitID(ctx, path, "HEAD")
	if err != nil {
		return "", err
	}
	if mask.Empty() {
		return head, nil
	}
	remote := Remote(ctx, s.Repo)
	base := baseRef(ctx, s, remote)
	if remote != "" {
		if _, err := git(ctx, path, "fetch", "--quiet", "--", remote); err != nil {
			return "", err
		}
	}
	return head, scanSecrets(ctx, path, base, head, mask)
}

func baseRef(ctx context.Context, s Spec, remote string) string {
	base := s.Base
	if base == "" {
		base = DefaultBranch(ctx, s.Repo, remote)
	}
	if remote == "" {
		return "refs/heads/" + base
	}
	return "refs/remotes/" + remote + "/" + base
}

func commitID(ctx context.Context, path, ref string) (string, error) {
	return commitIDEnv(ctx, path, ref, nil)
}

func commitIDEnv(ctx context.Context, path, ref string, env []string) (string, error) {
	id, err := gitEnv(ctx, path, env, "--no-replace-objects", "rev-parse", "--verify", "--end-of-options", ref+"^{commit}")
	if err != nil {
		return "", err
	}
	if !objectID(id) {
		return "", errors.New("Git returned an invalid commit ID")
	}
	return id, nil
}

func objectID(id string) bool {
	if len(id) != 40 && len(id) != 64 {
		return false
	}
	for _, b := range id {
		if !('0' <= b && b <= '9') && !('a' <= b && b <= 'f') {
			return false
		}
	}
	return true
}

// scanSecrets reads a NUL-delimited raw diff and streams each newly referenced blob and commit
// object from one cat-file process. Full blobs catch binary data and values crossing the boundary
// between changed and unchanged lines. No working-tree path is opened during the check.
func scanSecrets(ctx context.Context, path, base, head string, mask *redact.Masker) error {
	return scanSecretsEnv(ctx, path, base, head, mask, nil)
}

func scanSecretsEnv(ctx context.Context, path, base, head string, mask *redact.Masker, env []string) error {
	if mask.Empty() {
		return nil
	}
	ctx, cancel := context.WithTimeout(ctx, secretCheckTimeout)
	defer cancel()
	baseID, err := commitIDEnv(ctx, path, base, env)
	if err != nil {
		return fmt.Errorf("cannot verify the base for secret checking: %w", err)
	}
	diff, err := startSecretGit(ctx, path, env, "log", "--format=%x00%H", "--raw", "-z", "--root",
		"--no-decorate", "--no-notes", "--no-show-signature", "--no-ext-diff", "--no-textconv",
		"--no-color", "--no-relative", "--no-abbrev", "--no-renames", "--diff-merges=first-parent",
		baseID+".."+head, "--")
	if err != nil {
		return err
	}
	defer diff.stop()
	objects, err := startSecretGit(ctx, path, env, "cat-file", "--batch")
	if err != nil {
		return err
	}
	defer objects.stop()

	scanner := mask.Scanner()
	var commit string
	for {
		record, err := diff.out.ReadSlice(0)
		if errors.Is(err, io.EOF) && len(record) == 0 {
			break
		}
		if err != nil {
			return fmt.Errorf("reading Git diff for secret checking: %w", err)
		}
		if len(record) == 1 {
			commit, err = diff.field()
			if err != nil {
				return err
			}
			body, err := objects.object(commit, "commit")
			if err != nil {
				return err
			}
			if err := scanCommit(mask, scanner, body, commit); err != nil {
				return err
			}
			if err := objects.endObject(body); err != nil {
				return err
			}
			continue
		}
		fields := strings.Fields(string(record[:len(record)-1]))
		if commit == "" || len(fields) != 5 || !strings.HasPrefix(fields[0], ":") {
			return errors.New("Git returned an invalid diff for secret checking")
		}
		name, err := diff.field()
		if err != nil {
			return err
		}
		if fields[1] == "000000" {
			continue // deletion, with no object added
		}
		if label, found := mask.Contains(name); found {
			return &SecretInCommit{Commit: commit, Path: mask.String(name), Line: 1, Label: label}
		}
		if fields[1] == "160000" || fields[2] == fields[3] {
			continue // a submodule reference or a mode-only change
		}
		body, err := objects.object(fields[3], "blob")
		if err != nil {
			return err
		}
		label, line, err := scanner.Scan(body)
		if err != nil {
			return err
		}
		if line != 0 {
			return &SecretInCommit{Commit: commit, Path: mask.String(name), Line: line, Label: label}
		}
		if err := objects.endObject(body); err != nil {
			return err
		}
	}
	return diff.wait()
}

func scanCommit(mask *redact.Masker, scanner *redact.Scanner, body io.Reader, commit string) error {
	// Read the header with a bounded buffer. In a commit, the first blank line begins the message.
	br := bufio.NewReader(body)
	for line := 1; ; line++ {
		header, err := br.ReadSlice('\n')
		if err != nil {
			return fmt.Errorf("reading Git commit headers for secret checking: %w", err)
		}
		if len(header) == 1 {
			break
		}
		if label, found := mask.ContainsBytes(header); found {
			return &SecretInCommit{Commit: commit, Path: "(commit header)", Line: line, Label: label}
		}
	}
	label, line, err := scanner.Scan(br)
	if line != 0 {
		return &SecretInCommit{Commit: commit, Path: "(commit message)", Line: line, Label: label}
	}
	return err
}

type secretGit struct {
	cmd *exec.Cmd
	in  io.WriteCloser
	out *bufio.Reader
}

func startSecretGit(ctx context.Context, path string, env []string, args ...string) (*secretGit, error) {
	cmd := exec.CommandContext(ctx, "git", append([]string{"--no-replace-objects"}, args...)...)
	cmd.Dir = path
	cmd.Env = append(append(os.Environ(), "GIT_TERMINAL_PROMPT=0"), env...)
	cmd.WaitDelay = 5 * time.Second
	in, err := cmd.StdinPipe()
	if err != nil {
		return nil, err
	}
	out, err := cmd.StdoutPipe()
	if err != nil {
		in.Close()
		return nil, err
	}
	if err := cmd.Start(); err != nil {
		in.Close()
		out.Close()
		return nil, err
	}
	return &secretGit{cmd: cmd, in: in, out: bufio.NewReaderSize(out, 64<<10)}, nil
}

func (g *secretGit) stop() {
	if g.cmd.ProcessState == nil {
		_ = g.cmd.Process.Kill()
		_ = g.wait()
	}
}

func (g *secretGit) wait() error {
	_ = g.in.Close()
	if err := g.cmd.Wait(); err != nil {
		return fmt.Errorf("Git secret check failed: %w", err)
	}
	return nil
}

func (g *secretGit) field() (string, error) {
	b, err := g.out.ReadSlice(0)
	if err != nil {
		return "", fmt.Errorf("reading Git diff field for secret checking: %w", err)
	}
	return string(b[:len(b)-1]), nil
}

func (g *secretGit) object(id, kind string) (*io.LimitedReader, error) {
	if !objectID(id) {
		return nil, errors.New("Git returned an invalid object ID")
	}
	if _, err := fmt.Fprintln(g.in, id); err != nil {
		return nil, err
	}
	h, err := g.out.ReadSlice('\n')
	if err != nil {
		return nil, err
	}
	fields := strings.Fields(string(h))
	if len(fields) != 3 || fields[0] != id || fields[1] != kind {
		return nil, fmt.Errorf("cannot read Git %s %s for secret checking", kind, id)
	}
	size, err := strconv.ParseInt(fields[2], 10, 64)
	if err != nil || size < 0 {
		return nil, errors.New("Git returned an invalid object size")
	}
	return &io.LimitedReader{R: g.out, N: size}, nil
}

func (g *secretGit) endObject(body *io.LimitedReader) error {
	b, err := g.out.ReadByte()
	if err != nil || body.N != 0 || b != '\n' {
		return errors.New("Git returned an incomplete object during secret checking")
	}
	return nil
}
