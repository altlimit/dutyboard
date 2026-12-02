// Package withsecrets is `dutyboard with-secrets NAME [NAME…] -- command [args…]`: how a session the
// daemon started gives one command a board secret without the value reaching what the model reads.
//
// It asks the daemon for the values over the session's bridge, starts the command directly — never
// through a shell — with each value in the command's environment, or the path of a private file
// holding it, and masks every value of the board in what the command prints. It never takes a value
// on its command line and never prints one (docs/design/board-secrets.md).
package withsecrets

import (
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"slices"
	"sync"
	"syscall"
	"time"

	"github.com/altlimit/dutyboard/cli/internal/board"
	"github.com/altlimit/dutyboard/cli/internal/localmcp"
	"github.com/altlimit/dutyboard/cli/internal/redact"
)

const usage = "usage: dutyboard with-secrets NAME [NAME…] -- command [args…]"

// Exit codes of the wrapper itself; otherwise it exits with the command's code. 126 and 127 are what a
// shell answers for a command it could not start, or could not find.
const (
	exitRefused   = 2
	exitCannotRun = 126
	exitNotFound  = 127
)

// outputGrace is how long the command's output is waited for once it has exited. Something it left
// running in the background that still holds its output must not keep the session's command from
// returning.
const outputGrace = 5 * time.Second

// askWithin is how long the daemon is given to answer. It reads each value from the keyring, which is
// quick unless something is wrong. A variable, so tests can wait less.
var askWithin = 30 * time.Second

// Main is `dutyboard with-secrets` with this process's streams and signals. It returns the exit code.
func Main(args []string) int {
	// Caught from the start: one that comes while the daemon is asked ends the wrapper there, and one
	// after the command has started removes its files and reaches the command.
	signals := make(chan os.Signal, 4)
	signal.Notify(signals, stopSignals...)
	defer signal.Stop(signals)
	return Run(args, os.Stdin, os.Stdout, os.Stderr, signals)
}

// Run is Main with its streams and signals given.
func Run(args []string, stdin io.Reader, stdout, stderr io.Writer, signals <-chan os.Signal) int {
	names, command, err := parse(args)
	if err != nil {
		fmt.Fprintf(stderr, "dutyboard with-secrets: %v\n%s\n", err, usage)
		return exitRefused
	}
	runToken := os.Getenv("DUTYBOARD_RUN_TOKEN")
	if runToken == "" {
		fmt.Fprintln(stderr, "dutyboard with-secrets works only in a session the dutyboard daemon started: it gives that session's commands the secrets of the board it works.")
		return exitRefused
	}

	type answer struct {
		grant *localmcp.Grant
		err   error
	}
	answered := make(chan answer, 1)
	go func() {
		grant, err := ask(runToken, names)
		answered <- answer{grant, err}
	}()
	for {
		select {
		case sig := <-signals:
			if sig == syscall.SIGPIPE {
				// Nothing is written to the output yet: this is the daemon's connection breaking, which the
				// answer reports.
				continue
			}
			// Nothing has been given or written yet, so there is nothing to remove or to pass on.
			return signalled(sig)
		case a := <-answered:
			if a.err != nil {
				fmt.Fprintf(stderr, "dutyboard with-secrets: %v\n", a.err)
				return exitRefused
			}
			return run(a.grant, command, stdin, stdout, stderr, signals)
		}
	}
}

// parse splits the arguments into the secrets' names and the command.
func parse(args []string) (names, command []string, err error) {
	sep := slices.Index(args, "--")
	switch {
	case sep < 0:
		return nil, nil, errors.New("put -- between the secrets' names and the command")
	case sep == 0:
		return nil, nil, errors.New("name at least one secret before --")
	case sep == len(args)-1:
		return nil, nil, errors.New("give the command to run after --")
	}
	return args[:sep], args[sep+1:], nil
}

func ask(runToken string, names []string) (*localmcp.Grant, error) {
	c, err := localmcp.DialSession()
	if err != nil {
		return nil, err
	}
	defer c.Close()
	return c.Secrets(runToken, names, askWithin)
}

// run starts the command with its secrets, passes its output on masked, and answers its exit code.
func run(grant *localmcp.Grant, command []string, stdin io.Reader, stdout, stderr io.Writer, signals <-chan os.Signal) int {
	files := &secretFiles{root: grant.Dir}
	defer files.remove()
	env, err := environment(grant.Secrets, files)
	if err != nil {
		fmt.Fprintf(stderr, "dutyboard with-secrets: %v\n", err)
		return exitRefused
	}

	mask := make([]redact.Entry, len(grant.Mask))
	for i, m := range grant.Mask {
		mask[i] = redact.Entry{Label: m.Label, Value: m.Value}
	}
	masker := redact.New(mask)
	out, errOut := masker.Writer(stdout), masker.Writer(stderr)

	cmd := exec.Command(command[0], command[1:]...)
	// The session's environment, so the command carries the session's mark and stopping the session
	// stops it too.
	cmd.Env = env
	cmd.Stdin, cmd.Stdout, cmd.Stderr = stdin, out, errOut
	cmd.WaitDelay = outputGrace
	// Stopped while its files were being written: the command is not started at all.
	select {
	case sig := <-signals:
		if sig != syscall.SIGPIPE {
			return signalled(sig)
		}
	default:
	}
	if err := cmd.Start(); err != nil {
		fmt.Fprintf(stderr, "dutyboard with-secrets: %s\n", masker.String(err.Error()))
		if errors.Is(err, exec.ErrNotFound) || errors.Is(err, fs.ErrNotExist) {
			return exitNotFound
		}
		return exitCannotRun
	}

	done := make(chan struct{})
	go func() {
		for {
			select {
			case sig := <-signals:
				// The command is being stopped, or what reads its output has gone (SIGPIPE): its files go
				// first, then it is told as it would have been without the wrapper.
				files.remove()
				forward(cmd.Process, sig)
			case <-done:
				return
			}
		}
	}()
	err = cmd.Wait()
	close(done)
	_ = out.Close()
	_ = errOut.Close()
	if cmd.ProcessState == nil {
		fmt.Fprintf(stderr, "dutyboard with-secrets: %s\n", masker.String(err.Error()))
		return exitCannotRun
	}
	return exitCode(cmd.ProcessState)
}

// signalled is the exit code of a process a signal ended, as a shell says it.
func signalled(sig os.Signal) int {
	if s, ok := sig.(syscall.Signal); ok {
		return 128 + int(s)
	}
	return exitRefused
}

// environment is this process's environment, with a variable for each secret: its value, or the path
// of a file holding it. Go's exec takes the last entry of a name, so one the session already had is
// replaced.
func environment(secrets []localmcp.Secret, files *secretFiles) ([]string, error) {
	env := os.Environ()
	for _, s := range secrets {
		// A name becomes a variable and a file name: what the daemon answers is held to what a board can
		// declare, so it can be neither a path nor a variable that changes how the command loads.
		if !board.ValidSecretName(s.Name) {
			return nil, errors.New("the daemon answered a name no secret can have")
		}
		value := s.Value
		if s.As == board.SecretFile {
			path, err := files.write(s.Name, s.Value)
			if err != nil {
				return nil, err
			}
			value = path
		}
		env = append(env, s.Name+"="+value)
	}
	return env, nil
}

// secretFiles is the folder one command's file secrets are written to, inside the session's folder for
// them, which the daemon removes when the session ends. It is removed when the command ends or the
// wrapper is signalled, whichever comes first; a removal that fails — on Windows, a file the command
// still holds open — is tried again at the end.
type secretFiles struct {
	root string
	mu   sync.Mutex
	dir  string
}

// write puts value in a file of its own, readable by this user only, and answers its path. The folder
// is made with the first: os.MkdirTemp makes it 0700.
func (f *secretFiles) write(name, value string) (string, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.dir == "" {
		if !filepath.IsAbs(f.root) {
			return "", errors.New("the daemon gave no folder to put file secrets in")
		}
		dir, err := os.MkdirTemp(f.root, "command-")
		if err != nil {
			return "", fmt.Errorf("making a private folder for %s: %w", name, err)
		}
		f.dir = dir
	}
	path := filepath.Join(f.dir, name)
	if err := os.WriteFile(path, []byte(value), 0o600); err != nil {
		return "", fmt.Errorf("writing %s to its file: %w", name, err)
	}
	return path, nil
}

// remove removes the folder. Removing one already gone succeeds, so it can be called again.
func (f *secretFiles) remove() {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.dir != "" {
		_ = os.RemoveAll(f.dir)
	}
}
