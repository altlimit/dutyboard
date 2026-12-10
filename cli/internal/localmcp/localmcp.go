// Package localmcp is the bridge between an agent and the daemon.
//
// Claude starts `dutyboard mcp` as an MCP server over stdio. That process holds no key and knows
// nothing about boards: it passes each JSON-RPC message to the running daemon, which decides what
// the message may do — which board, which duty, which agent — adds the machine key, and forwards it.
// So the key never leaves the daemon, and a session cannot reach a board or a duty it was not given.
//
// The daemon listens on a loopback TCP port and writes its address and a random secret to
// run/daemon.json, readable only by this user. A plain socket file would do on Unix; loopback plus a
// secret works the same on Windows, with one code path. Anything running as this user can read the
// secret, exactly as it could read the key itself — this guards against mistakes and other users,
// not against this user's own processes.
//
// A session the daemon started is not told where the daemon's home is: one that knew deleted it, and
// every worktree in it, with `rm -rf "$DUTYBOARD_HOME"`. Its own commands (`dutyboard hook`,
// `dutyboard with-secrets`) are given the bridge's address instead (BridgeEnv), and ask with the
// session's run token, which answers only what that session may ask.
package localmcp

import (
	"bufio"
	"context"
	"crypto/rand"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"strings"
	"sync"
	"time"

	"github.com/altlimit/dutyboard/cli/internal/state"
)

// Handler is the daemon's side.
type Handler interface {
	// MCP answers one JSON-RPC message; nil for a notification. runToken names a session the daemon
	// started (empty for an interactive session), and cwd is where that session is working.
	MCP(ctx context.Context, runToken, cwd string, message json.RawMessage) (json.RawMessage, error)
	// MCPProxy answers one JSON-RPC message for a board's registered MCP server, proxied through the
	// daemon so credentials never leave it.
	MCPProxy(ctx context.Context, runToken, server string, message json.RawMessage) (json.RawMessage, error)
	// Reload re-reads links and settings, after another invocation linked a folder.
	Reload()
	// Stop shuts the daemon down as Ctrl+C would: sessions end, and the duties they held are resumed
	// when it starts again.
	Stop()
	// Accept is a person at this machine agreeing to a setup the console asked for, on a machine set
	// to ask first.
	Accept(requestID string)
	// Notes is what a person has written on the duty of the session holding runToken since that
	// session was last shown it, as the session is to read it; "" when there is nothing.
	Notes(ctx context.Context, runToken string) string
	// Secrets answers `dutyboard with-secrets`: the values of the named board secrets for one command
	// of the session holding runToken, and every value of its board to mask. A refusal names names,
	// never a value.
	Secrets(ctx context.Context, runToken string, names []string) (*Grant, error)
}

// MaxSecretNames is as many secrets as one command may be given: as many as a board can declare.
const MaxSecretNames = 30

// Grant is what `dutyboard with-secrets` is given for one command.
type Grant struct {
	Secrets []Secret `json:"secrets"`
	// Mask is every value of the session's board, and its run token: masked in the command's output
	// whether or not the command was given it.
	Mask []Masked `json:"mask"`
	// Dir is the session's folder for file secrets, when one is given: the command's files go in a
	// folder of their own inside it, and the daemon removes it when the session ends.
	Dir string `json:"dir,omitempty"`
}

// Secret is one board secret's value, and how the command is given it: board.SecretEnv or
// board.SecretFile.
type Secret struct {
	Name  string `json:"name"`
	As    string `json:"as"`
	Value string `json:"value"`
}

// Masked is a value to mask, and the label that stands in its place.
type Masked struct {
	Label string `json:"label"`
	Value string `json:"value"`
}

// Endpoint is run/daemon.json.
type Endpoint struct {
	Addr   string `json:"addr"`
	Secret string `json:"secret"`
	PID    int    `json:"pid"`
	// Version is the dutyboard that is running, so running a newer one can say it is not this one.
	// Empty from a dutyboard older than the field.
	Version string `json:"version,omitempty"`
}

func endpointPath() string { return state.Path("run", "daemon.json") }

// BridgeEnv is the variable a session the daemon started is given the bridge's loopback address in.
const BridgeEnv = "DUTYBOARD_BRIDGE"

// sessionOps are what a session's own commands ask, which they may with its run token alone: they are
// given the bridge's address, never its secret. Each answers only for the live session holding that
// token, and nothing for a token no session holds. mcp is the session's own `dutyboard mcp`: the
// daemon answers it as the session the token names (Handler.MCP, MCPProxy), never as an interactive
// session, which needs the secret.
var sessionOps = map[string]bool{"notes": true, "secrets": true, "mcp": true}

// permitted reports whether a request may be answered: one with the bridge's secret, which this user's
// own `dutyboard` reads from the daemon's home, or a session's own, with its run token.
func permitted(req request, secret string) bool {
	if subtle.ConstantTimeCompare([]byte(req.Secret), []byte(secret)) == 1 {
		return true
	}
	return req.Secret == "" && req.RunToken != "" && sessionOps[req.Op]
}

type request struct {
	Secret   string          `json:"secret"`
	Op       string          `json:"op"`
	RunToken string          `json:"run_token,omitempty"`
	Cwd      string          `json:"cwd,omitempty"`
	Server   string          `json:"server,omitempty"`
	Message  json.RawMessage `json:"message,omitempty"`
	ID       string          `json:"id,omitempty"`
	Names    []string        `json:"names,omitempty"`
}

type response struct {
	Reply json.RawMessage `json:"reply,omitempty"`
	Error string          `json:"error,omitempty"`
}

// Bridge is the daemon's end of the bridge, listening.
type Bridge struct {
	ln   net.Listener
	ep   Endpoint
	path string
}

// Listen opens the bridge on a loopback port and writes run/daemon.json, where Dial reads it. version
// is the running dutyboard's. The address is known from here on, before Serve answers anything, so a
// session started at once is given it.
func Listen(version string) (*Bridge, error) {
	secretBytes := make([]byte, 32)
	if _, err := rand.Read(secretBytes); err != nil {
		return nil, err
	}
	if err := os.MkdirAll(state.Path("run"), 0o700); err != nil {
		return nil, err
	}
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return nil, err
	}
	ep := Endpoint{Addr: ln.Addr().String(), Secret: hex.EncodeToString(secretBytes), PID: os.Getpid(), Version: version}
	// The file written is the one removed, wherever DUTYBOARD_HOME points by then.
	path := endpointPath()
	if err := state.WriteJSON(path, ep, 0o600); err != nil {
		ln.Close()
		return nil, err
	}
	return &Bridge{ln: ln, ep: ep, path: path}, nil
}

// Addr is the bridge's loopback address, which sessions are given in BridgeEnv.
func (b *Bridge) Addr() string { return b.ep.Addr }

// Serve answers on the bridge until ctx ends, then closes it and removes its endpoint.
func (b *Bridge) Serve(ctx context.Context, h Handler) error {
	go func() {
		<-ctx.Done()
		b.ln.Close()
		removeEndpoint(b.path, b.ep.Secret)
	}()
	for {
		c, err := b.ln.Accept()
		if err != nil {
			if ctx.Err() != nil {
				return nil
			}
			continue
		}
		go serveConn(ctx, c, h, b.ep.Secret)
	}
}

// removeEndpoint removes the endpoint file a daemon wrote, unless another daemon has written its own
// there since: removing that would leave the running daemon unreachable, and the next start would run a
// second daemon beside it, resuming the same duties.
func removeEndpoint(path, secret string) {
	var ep Endpoint
	b, err := os.ReadFile(path)
	if err != nil || json.Unmarshal(b, &ep) != nil || ep.Secret != secret {
		return
	}
	_ = os.Remove(path)
}

func serveConn(ctx context.Context, c net.Conn, h Handler, secret string) {
	defer c.Close()
	r := bufio.NewReaderSize(c, 1<<20)
	enc := json.NewEncoder(c)
	for {
		line, err := r.ReadBytes('\n')
		if err != nil {
			return
		}
		var req request
		if json.Unmarshal(line, &req) != nil || !permitted(req, secret) {
			_ = enc.Encode(response{Error: "refused"})
			return
		}
		switch req.Op {
		case "mcp":
			var (
				reply json.RawMessage
				err   error
			)
			if req.Server != "" {
				reply, err = h.MCPProxy(ctx, req.RunToken, req.Server, req.Message)
			} else {
				reply, err = h.MCP(ctx, req.RunToken, req.Cwd, req.Message)
			}
			res := response{Reply: reply}
			if err != nil {
				res.Error = err.Error()
			}
			_ = enc.Encode(res)
		case "reload":
			h.Reload()
			_ = enc.Encode(response{})
		case "stop":
			_ = enc.Encode(response{})
			h.Stop()
		case "accept":
			h.Accept(req.ID)
			_ = enc.Encode(response{})
		case "notes":
			text, _ := json.Marshal(h.Notes(ctx, req.RunToken))
			_ = enc.Encode(response{Reply: text})
		case "secrets":
			var res response
			if grant, err := h.Secrets(ctx, req.RunToken, req.Names); err != nil {
				res.Error = err.Error()
			} else {
				res.Reply, _ = json.Marshal(grant)
			}
			_ = enc.Encode(res)
		case "ping":
			_ = enc.Encode(response{})
		default:
			_ = enc.Encode(response{Error: "unknown op " + req.Op})
		}
	}
}

// Client is a connection to the running daemon.
type Client struct {
	mu     sync.Mutex
	ep     Endpoint
	conn   net.Conn
	reader *bufio.Reader
}

// ErrNotRunning is no daemon on this machine.
var ErrNotRunning = errors.New("the dutyboard daemon is not running on this machine — start it with `dutyboard`")

// Dial connects to the running daemon.
func Dial() (*Client, error) {
	var ep Endpoint
	b, err := os.ReadFile(endpointPath())
	if err != nil {
		return nil, ErrNotRunning
	}
	if json.Unmarshal(b, &ep) != nil {
		return nil, ErrNotRunning
	}
	c := &Client{ep: ep}
	if err := c.connect(); err != nil {
		return nil, ErrNotRunning
	}
	return c, nil
}

// DialSession connects a command of a session the daemon started to that daemon, at the address the
// session was given. A session a dutyboard older than BridgeEnv started was given the daemon's home
// instead, and is connected the way Dial connects.
func DialSession() (*Client, error) {
	addr := os.Getenv(BridgeEnv)
	if addr == "" {
		return Dial()
	}
	if !loopback(addr) {
		return nil, fmt.Errorf("%s is not an address on this machine's loopback, where the dutyboard daemon listens", BridgeEnv)
	}
	c := &Client{ep: Endpoint{Addr: addr}}
	if err := c.connect(); err != nil {
		return nil, ErrNotRunning
	}
	return c, nil
}

// loopback reports whether addr is a host:port on the loopback interface. The bridge listens nowhere
// else, and a session's run token is not to be sent anywhere else, whatever its environment was
// changed to.
func loopback(addr string) bool {
	host, _, err := net.SplitHostPort(addr)
	if err != nil {
		return false
	}
	ip := net.ParseIP(host)
	return ip != nil && ip.IsLoopback()
}

func (c *Client) connect() error {
	conn, err := net.DialTimeout("tcp", c.ep.Addr, 3*time.Second)
	if err != nil {
		return err
	}
	c.conn, c.reader = conn, bufio.NewReaderSize(conn, 1<<20)
	return nil
}

// Close closes the connection.
func (c *Client) Close() error {
	if c.conn != nil {
		return c.conn.Close()
	}
	return nil
}

// ErrNoAnswer is a daemon that took a request and did not answer it in time.
var ErrNoAnswer = errors.New("the dutyboard daemon did not answer")

func (c *Client) do(req request) (*response, error) { return c.doWithin(req, 0) }

// doWithin is do, giving up once within has passed. Zero waits as long as the answer takes: an MCP
// call can run a project's whole test suite.
func (c *Client) doWithin(req request, within time.Duration) (*response, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	req.Secret = c.ep.Secret
	b, _ := json.Marshal(req)
	for attempt := 0; attempt < 2; attempt++ {
		if c.conn == nil {
			if err := c.connect(); err != nil {
				return nil, ErrNotRunning
			}
		}
		var deadline time.Time
		if within > 0 {
			deadline = time.Now().Add(within)
		}
		_ = c.conn.SetDeadline(deadline)
		_, err := c.conn.Write(append(b, '\n'))
		if err == nil {
			var line []byte
			if line, err = c.reader.ReadBytes('\n'); err == nil {
				var res response
				if err := json.Unmarshal(line, &res); err != nil {
					return nil, err
				}
				return &res, nil
			}
		}
		c.conn.Close()
		c.conn = nil
		if errors.Is(err, os.ErrDeadlineExceeded) {
			// Asking again would only wait as long again.
			return nil, fmt.Errorf("%w within %s", ErrNoAnswer, within)
		}
	}
	return nil, ErrNotRunning
}

// Reload tells the daemon its links changed.
func (c *Client) Reload() error {
	res, err := c.do(request{Op: "reload"})
	if err != nil {
		return err
	}
	if res.Error != "" {
		return errors.New(res.Error)
	}
	return nil
}

// Version is the running dutyboard's version; "" for one too old to say.
func (c *Client) Version() string { return c.ep.Version }

// Accept tells the daemon a person here agreed to the setup request id.
func (c *Client) Accept(id string) error {
	res, err := c.do(request{Op: "accept", ID: id})
	if err != nil {
		return err
	}
	if res.Error != "" {
		return errors.New(res.Error)
	}
	return nil
}

// Secrets asks the daemon for the named board secrets, for one command of the session holding
// runToken, and gives up once within has passed.
func (c *Client) Secrets(runToken string, names []string, within time.Duration) (*Grant, error) {
	res, err := c.doWithin(request{Op: "secrets", RunToken: runToken, Names: names}, within)
	if err != nil {
		return nil, err
	}
	if strings.HasPrefix(res.Error, "unknown op") {
		return nil, errors.New("the dutyboard running on this machine is older than this command and cannot give secrets — restart it once it is updated")
	}
	if res.Error != "" {
		return nil, errors.New(res.Error)
	}
	var grant Grant
	if err := json.Unmarshal(res.Reply, &grant); err != nil {
		return nil, err
	}
	return &grant, nil
}

// Stop asks the daemon to shut down, and waits up to `within` for it to be gone.
func (c *Client) Stop(within time.Duration) error {
	res, err := c.do(request{Op: "stop"})
	if err != nil {
		return err
	}
	if res.Error != "" {
		return errors.New(res.Error)
	}
	c.Close()
	deadline := time.Now().Add(within)
	for Running() {
		if time.Now().After(deadline) {
			return fmt.Errorf("dutyboard was asked to stop and is still running after %s", within)
		}
		time.Sleep(300 * time.Millisecond)
	}
	return nil
}

// Running reports whether a daemon answers.
func Running() bool {
	c, err := Dial()
	if err != nil {
		return false
	}
	defer c.Close()
	_, err = c.do(request{Op: "ping"})
	return err == nil
}

// Hook is `dutyboard hook`, which an agent runs between steps of a session the daemon started: it
// asks the daemon what a person has written on the duty since the session last looked, and prints
// it in the agent's terms (reply). With no daemon, no session, or nothing new, it prints nothing — a
// hook that fails must not stop the work.
func Hook(in io.Reader, out io.Writer, reply func(event, text string) []byte) {
	runToken := os.Getenv("DUTYBOARD_RUN_TOKEN")
	var ev struct {
		Event string `json:"hook_event_name"`
	}
	_ = json.NewDecoder(io.LimitReader(in, 1<<20)).Decode(&ev)
	if runToken == "" {
		return
	}
	c, err := DialSession()
	if err != nil {
		return
	}
	defer c.Close()
	res, err := c.do(request{Op: "notes", RunToken: runToken})
	if err != nil || res.Error != "" {
		return
	}
	var text string
	if json.Unmarshal(res.Reply, &text) != nil {
		return
	}
	if b := reply(ev.Event, text); len(b) > 0 {
		_, _ = out.Write(append(b, '\n'))
	}
}

// ServeStdio is `dutyboard mcp`: MCP over stdio, one JSON-RPC message per line, each answered by
// the daemon. A daemon that is not running is reported to the agent as an error on every request,
// rather than the server failing to start — an agent can say "the daemon is down"; a missing
// server it cannot explain.
func ServeStdio(ctx context.Context, in io.Reader, out io.Writer) error {
	return ServeStdioServer(ctx, "", in, out)
}

// ServeStdioServer is `dutyboard mcp [--server <name>]`: when server is empty it speaks DutyBoard's
// own MCP server; otherwise it proxies the named board MCP server through the running daemon.
func ServeStdioServer(ctx context.Context, server string, in io.Reader, out io.Writer) error {
	runToken := os.Getenv("DUTYBOARD_RUN_TOKEN")
	cwd, _ := os.Getwd()
	sc := bufio.NewScanner(in)
	sc.Buffer(make([]byte, 1<<20), 16<<20)
	w := bufio.NewWriter(out)
	// A session the daemon started reaches that daemon at the address it was given, not whichever
	// daemon run/daemon.json names: it is not told the daemon's home, so that file is the default
	// home's, and another daemon's there answers no run token of this one.
	dial := Dial
	if runToken != "" {
		dial = DialSession
	}
	var client *Client
	for sc.Scan() {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		line := append([]byte(nil), sc.Bytes()...)
		if len(line) == 0 {
			continue
		}
		var head struct {
			ID     json.RawMessage `json:"id"`
			Method string          `json:"method"`
		}
		_ = json.Unmarshal(line, &head)
		notification := len(head.ID) == 0 || string(head.ID) == "null"

		if client == nil {
			client, _ = dial()
		}
		req := request{Op: "mcp", RunToken: runToken, Cwd: cwd, Server: server, Message: line}
		var reply json.RawMessage
		var failure string
		var res *response
		var err error
		if client != nil {
			res, err = client.do(req)
			// A daemon older than this dutyboard answers mcp only with its secret: ask it the old way.
			if err == nil && res.Error == "refused" && client.ep.Secret == "" {
				client.Close()
				dial = Dial
				if client, _ = dial(); client != nil {
					res, err = client.do(req)
				}
			}
		}
		if client == nil {
			failure = ErrNotRunning.Error()
		} else if err != nil {
			failure = err.Error()
			client = nil
		} else if res.Error != "" {
			failure = res.Error
		} else {
			reply = res.Reply
		}
		if notification {
			continue
		}
		if failure != "" {
			reply, _ = json.Marshal(map[string]any{
				"jsonrpc": "2.0", "id": head.ID,
				"error": map[string]any{"code": -32000, "message": failure},
			})
		}
		if len(reply) == 0 {
			continue
		}
		if _, err := fmt.Fprintf(w, "%s\n", reply); err != nil {
			return err
		}
		if err := w.Flush(); err != nil {
			return err
		}
	}
	return sc.Err()
}
