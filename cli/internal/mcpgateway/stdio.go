package mcpgateway

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"

	"github.com/altlimit/dutyboard/cli/internal/sandbox"
)

// stdioUpstream manages one stdio MCP server child process spawned inside the daemon with the
// server's secrets in its environment only.
type stdioUpstream struct {
	cfg  Server
	opts Options

	mu     sync.Mutex
	proc   *stdioProc
	closed bool
}

type stdioProc struct {
	name   string
	cmd    *exec.Cmd
	stdin  io.WriteCloser
	stderr *tailBuffer

	writeMu sync.Mutex
	nextID  atomic.Int64

	mu      sync.Mutex
	pending map[int64]chan json.RawMessage
	done    chan struct{}
	exitErr error
}

func newStdioUpstream(cfg Server, opts Options) *stdioUpstream {
	return &stdioUpstream{cfg: cfg, opts: opts}
}

func (u *stdioUpstream) Send(ctx context.Context, msg []byte, method string, origID json.RawMessage, notification bool) (json.RawMessage, error) {
	p, err := u.ensureProc(method == "initialize")
	if err != nil {
		return nil, err
	}
	return p.send(ctx, msg, origID, notification)
}

func (u *stdioUpstream) ensureProc(restart bool) (*stdioProc, error) {
	u.mu.Lock()
	defer u.mu.Unlock()
	if u.closed {
		return nil, errors.New("MCP connection closed")
	}
	if u.proc != nil {
		select {
		case <-u.proc.done:
			u.proc = nil
		default:
			if restart {
				old := u.proc
				u.proc = nil
				go old.close()
			} else {
				return u.proc, nil
			}
		}
	}
	p, err := startStdioProc(u.cfg, u.opts)
	if err != nil {
		return nil, err
	}
	u.proc = p
	return p, nil
}

func (u *stdioUpstream) Close() error {
	u.mu.Lock()
	u.closed = true
	p := u.proc
	u.proc = nil
	u.mu.Unlock()
	if p != nil {
		p.close()
	}
	return nil
}

func startStdioProc(cfg Server, opts Options) (*stdioProc, error) {
	bin, err := resolveCommand(cfg.Command, opts.ExtraDirs)
	if err != nil {
		return nil, fmt.Errorf("MCP server %q command %q: %w", cfg.Name, cfg.Command, err)
	}
	argv := append([]string{bin}, cfg.Args...)
	if opts.Sandbox != nil {
		argv = sandbox.Wrap(opts.Sandbox.Exe, opts.Sandbox.Write, argv)
	}
	cmd := exec.Command(argv[0], argv[1:]...)
	if opts.Dir != "" {
		cmd.Dir = opts.Dir
	}
	cmd.Env = mergeEnv(opts.BaseEnv, cfg.Env, cfg.Secrets)
	isolate(cmd)

	stdin, err := cmd.StdinPipe()
	if err != nil {
		return nil, fmt.Errorf("MCP server %q stdin: %w", cfg.Name, err)
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		_ = stdin.Close()
		return nil, fmt.Errorf("MCP server %q stdout: %w", cfg.Name, err)
	}
	stderr := &tailBuffer{limit: 8 << 10}
	cmd.Stderr = stderr

	if err := cmd.Start(); err != nil {
		_ = stdin.Close()
		return nil, fmt.Errorf("starting MCP server %q: %w", cfg.Name, err)
	}

	p := &stdioProc{
		name:    cfg.Name,
		cmd:     cmd,
		stdin:   stdin,
		stderr:  stderr,
		pending: map[int64]chan json.RawMessage{},
		done:    make(chan struct{}),
	}
	go p.readLoop(stdout)
	return p, nil
}

func (p *stdioProc) readLoop(stdout io.Reader) {
	defer close(p.done)
	br := bufio.NewReaderSize(stdout, 64<<10)
	for {
		line, err := readLineLimited(br, maxMessageBytes)
		if len(line) > 0 {
			line = bytes.TrimSpace(line)
			if len(line) > 0 && line[0] == '{' {
				var head struct {
					ID json.RawMessage `json:"id"`
				}
				if json.Unmarshal(line, &head) == nil && len(head.ID) > 0 {
					if seq, parseErr := strconv.ParseInt(strings.TrimSpace(string(head.ID)), 10, 64); parseErr == nil {
						p.mu.Lock()
						ch := p.pending[seq]
						delete(p.pending, seq)
						p.mu.Unlock()
						if ch != nil {
							ch <- append(json.RawMessage(nil), line...)
						}
					}
				}
			}
		}
		if err != nil {
			break
		}
	}
	waitErr := p.cmd.Wait()
	p.mu.Lock()
	p.exitErr = waitErr
	for seq, ch := range p.pending {
		close(ch)
		delete(p.pending, seq)
	}
	p.mu.Unlock()
}

func (p *stdioProc) send(ctx context.Context, msg []byte, origID json.RawMessage, notification bool) (json.RawMessage, error) {
	var seq int64
	var ch chan json.RawMessage
	outbound := msg
	if !notification {
		seq = p.nextID.Add(1)
		var err error
		outbound, err = rewriteID(msg, json.RawMessage(strconv.FormatInt(seq, 10)))
		if err != nil {
			return nil, err
		}
		ch = make(chan json.RawMessage, 1)
		p.mu.Lock()
		select {
		case <-p.done:
			err := p.closedErrorLocked()
			p.mu.Unlock()
			return nil, err
		default:
			p.pending[seq] = ch
		}
		p.mu.Unlock()
	}

	var compact bytes.Buffer
	if err := json.Compact(&compact, outbound); err != nil {
		p.cancelPending(seq)
		return nil, err
	}
	compact.WriteByte('\n')

	p.writeMu.Lock()
	_, err := p.stdin.Write(compact.Bytes())
	p.writeMu.Unlock()
	if err != nil {
		p.cancelPending(seq)
		return nil, fmt.Errorf("writing to MCP server %q: %w", p.name, err)
	}
	if notification {
		return nil, nil
	}

	select {
	case reply, ok := <-ch:
		if !ok {
			p.mu.Lock()
			err := p.closedErrorLocked()
			p.mu.Unlock()
			return nil, err
		}
		restored, err := rewriteID(reply, origID)
		if err != nil {
			return reply, nil
		}
		return restored, nil
	case <-ctx.Done():
		p.cancelPending(seq)
		return nil, ctx.Err()
	}
}

func (p *stdioProc) cancelPending(seq int64) {
	if seq == 0 {
		return
	}
	p.mu.Lock()
	delete(p.pending, seq)
	p.mu.Unlock()
}

func (p *stdioProc) closedErrorLocked() error {
	detail := strings.TrimSpace(p.stderr.String())
	if detail != "" {
		if len(detail) > 400 {
			detail = detail[len(detail)-400:]
		}
		return fmt.Errorf("MCP server %q exited before answering: %s", p.name, detail)
	}
	if p.exitErr != nil {
		return fmt.Errorf("MCP server %q exited before answering: %v", p.name, p.exitErr)
	}
	return fmt.Errorf("MCP server %q closed before answering", p.name)
}

func (p *stdioProc) close() {
	_ = p.stdin.Close()
	killTree(p.cmd, p.done)
}

func resolveCommand(command string, extraDirs []string) (string, error) {
	if strings.ContainsAny(command, `/\`) {
		if _, err := os.Stat(command); err != nil {
			return "", err
		}
		return command, nil
	}
	if found, err := exec.LookPath(command); err == nil {
		return found, nil
	}
	names := []string{command}
	if runtime.GOOS == "windows" {
		names = []string{command, command + ".exe", command + ".cmd", command + ".bat"}
	} else {
		names = []string{command, command + ".exe", command + ".cmd"}
	}
	for _, dir := range extraDirs {
		if dir == "" {
			continue
		}
		for _, name := range names {
			p := filepath.Join(dir, name)
			if fi, err := os.Stat(p); err == nil && !fi.IsDir() {
				return p, nil
			}
		}
	}
	return "", exec.ErrNotFound
}

func mergeEnv(base []string, plain, secrets map[string]string) []string {
	if base == nil {
		base = os.Environ()
	}
	out := make([]string, 0, len(base)+len(plain)+len(secrets))
	out = append(out, base...)
	set := func(k, v string) {
		for i, kv := range out {
			name, _, ok := strings.Cut(kv, "=")
			if !ok {
				continue
			}
			if sameEnvKey(name, k) {
				out[i] = k + "=" + v
				return
			}
		}
		out = append(out, k+"="+v)
	}
	for k, v := range plain {
		set(k, v)
	}
	for k, v := range secrets {
		set(k, v)
	}
	return out
}

func sameEnvKey(a, b string) bool {
	if runtime.GOOS == "windows" {
		return strings.EqualFold(a, b)
	}
	return a == b
}

func readLineLimited(br *bufio.Reader, limit int) ([]byte, error) {
	var buf []byte
	for {
		part, isPrefix, err := br.ReadLine()
		if len(buf)+len(part) > limit {
			// Drain the oversized line so subsequent lines stay aligned.
			for isPrefix && err == nil {
				_, isPrefix, err = br.ReadLine()
			}
			return nil, fmt.Errorf("line exceeds %d bytes", limit)
		}
		buf = append(buf, part...)
		if err != nil {
			return buf, err
		}
		if !isPrefix {
			return buf, nil
		}
	}
}

type tailBuffer struct {
	mu    sync.Mutex
	limit int
	buf   []byte
}

func (b *tailBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.buf = append(b.buf, p...)
	if len(b.buf) > b.limit {
		b.buf = append([]byte(nil), b.buf[len(b.buf)-b.limit:]...)
	}
	return len(p), nil
}

func (b *tailBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return string(b.buf)
}
