package daemon

import (
	"io"
	"os"
	"path/filepath"
	"sync/atomic"

	"github.com/altlimit/dutyboard/cli/internal/redact"
	"github.com/altlimit/dutyboard/cli/internal/runner"
)

// A runner and its bridge calls can outlive a reload. They see an immutable matcher, and its entries
// grow so a value already given to the runner is still masked after it rotates or is removed.
type runRedactions struct {
	entries []secretValue // guarded by Daemon.mu
	mask    atomic.Pointer[redact.Masker]
}

func (r *runRedactions) add(values ...secretValue) bool {
	before := len(r.entries)
	for _, value := range values {
		// Keep one label per value, including when the owner reuses one under a new name.
		seen := false
		for _, old := range r.entries {
			if old.Value == value.Value {
				seen = true
				break
			}
		}
		if !seen {
			r.entries = append(r.entries, value)
		}
	}
	if len(r.entries) != before {
		r.mask.Store(makeMask(r.entries))
		return true
	}
	return false
}

func makeMask(values []secretValue) *redact.Masker {
	if len(values) == 0 {
		return nil
	}
	entries := make([]redact.Entry, 0, len(values))
	for _, v := range values {
		entries = append(entries, redact.Entry{Label: v.Label, Value: v.Value})
	}
	return redact.New(entries)
}

func (r *Run) masker() *redact.Masker { return r.redactions.mask.Load() }

func (r *Run) mask(s string) string { return r.masker().String(s) }

// Retain the matchers of active runs alongside the current values of the machine's linked boards.
// This writer also catches messages emitted by code that has no run, such as MCP setup and Git logs.
type daemonLog struct {
	out  io.Writer
	mask atomic.Pointer[redact.Masker]
}

func (l *daemonLog) Write(p []byte) (int, error) {
	return writeMasked(l.out, p, l.mask.Load())
}

type sessionLog struct {
	out io.Writer
	run *Run
}

func (l sessionLog) Write(p []byte) (int, error) {
	return writeMasked(l.out, p, l.run.masker())
}

func (r *Run) logEvents(job *runner.Job, path string) (func() error, error) {
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return nil, err
	}
	f, err := os.Create(path)
	if err != nil {
		return nil, err
	}
	job.Log = sessionLog{out: f, run: r}
	return f.Close, nil
}

func writeMasked(w io.Writer, p []byte, mask *redact.Masker) (int, error) {
	safe := mask.Bytes(p)
	n, err := w.Write(safe)
	if err != nil {
		return 0, err
	}
	if n != len(safe) {
		return 0, io.ErrShortWrite
	}
	return len(p), nil
}

// extendRunMask registers values before the session can receive them, including a local CLI
// rotation between refreshes. Tokens are also covered when the daemon logs this run's output.
func (d *Daemon) extendRunMask(run *Run, values ...secretValue) {
	d.mu.Lock()
	defer d.mu.Unlock()
	if run.redactions.add(values...) {
		d.rebuildLogMask()
	}
}

// rebuildLogMask is called under d.mu. Active runs extend their entries under the same lock.
func (d *Daemon) rebuildLogMask() {
	if d.logOutput == nil {
		return
	}
	var entries []secretValue
	for _, values := range d.secretValues {
		entries = append(entries, values...)
	}
	for _, run := range d.runs {
		entries = append(entries, run.redactions.entries...)
	}
	d.logOutput.mask.Store(makeMask(entries))
}
