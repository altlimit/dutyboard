// Package mcpgateway terminates board MCP servers inside the daemon so agent sessions never hold
// third-party credentials. Every agent CLI connects to `dutyboard mcp --server <name>` over stdio
// with its run token, and the daemon forwards JSON-RPC messages to the real HTTP or stdio upstream
// with its secrets injected in memory only.
package mcpgateway

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"
	"sync"

	"github.com/altlimit/dutyboard/cli/internal/redact"
)

const maxMessageBytes = 16 << 20 // 16 MiB, matching board.Client.RawMCP

// Sandbox restricts a stdio upstream server to writing only Write paths, using Exe (`dutyboard`).
type Sandbox struct {
	Exe   string
	Write []string
}

// Server is one board MCP server's resolved upstream definition.
type Server struct {
	Name    string
	Command string
	Args    []string
	Env     map[string]string
	URL     string
	Secrets map[string]string
	Tools   []string
}

// Options are the per-session execution settings shared by all upstreams in a Gateway.
type Options struct {
	// Dir is the session's working directory (worktree), used as cwd for stdio upstreams.
	Dir string
	// BaseEnv is the clean environment inherited by stdio upstreams (without DUTYBOARD_HOME or
	// DUTYBOARD_RUN_TOKEN).
	BaseEnv []string
	// ExtraDirs are additional executable search directories (registered machine tools).
	ExtraDirs []string
	// Sandbox, when non-nil, wraps stdio upstreams in the session's write sandbox.
	Sandbox *Sandbox
	// Mask returns the current run's secret masker, used to redact upstream responses and errors.
	Mask func() *redact.Masker
}

type upstream interface {
	Send(ctx context.Context, msg []byte, method string, origID json.RawMessage, notification bool) (json.RawMessage, error)
	Close() error
}

type entry struct {
	cfg      Server
	mu       sync.Mutex
	upstream upstream
}

// Gateway proxies MCP JSON-RPC traffic for one session's board MCP servers.
type Gateway struct {
	opts    Options
	servers map[string]*entry

	closeMu sync.Mutex
	closed  bool
}

// New builds a Gateway for one session's board MCP servers. Upstreams are started lazily on their
// first message and torn down together on Close.
func New(servers []Server, opts Options) *Gateway {
	m := make(map[string]*entry, len(servers))
	for _, s := range servers {
		m[s.Name] = &entry{cfg: s}
	}
	return &Gateway{opts: opts, servers: m}
}

// Handle forwards one already-validated JSON-RPC message to the named server, enforcing the
// server's tool allowlist and masking secrets in any reply or error.
func (g *Gateway) Handle(ctx context.Context, server string, raw json.RawMessage) (json.RawMessage, error) {
	e := g.servers[server]
	if e == nil {
		return nil, fmt.Errorf("MCP server %q is not configured for this session", server)
	}
	var head struct {
		ID     json.RawMessage `json:"id"`
		Method string          `json:"method"`
		Params json.RawMessage `json:"params"`
	}
	if err := json.Unmarshal(raw, &head); err != nil {
		return nil, errors.New("not a JSON-RPC message")
	}
	notification := isNotification(head.ID)

	if head.Method == "tools/call" && len(e.cfg.Tools) > 0 {
		var p struct {
			Name string `json:"name"`
		}
		if err := json.Unmarshal(head.Params, &p); err == nil && p.Name != "" && !slices.Contains(e.cfg.Tools, p.Name) {
			if notification {
				return nil, nil
			}
			return toolError(head.ID, fmt.Sprintf("tool %q is not allowed on MCP server %q for this board", p.Name, e.cfg.Name)), nil
		}
	}

	u, err := g.upstreamFor(e)
	if err != nil {
		return nil, g.maskErr(err)
	}
	reply, err := u.Send(ctx, raw, head.Method, head.ID, notification)
	if err != nil {
		return nil, g.maskErr(err)
	}
	if notification || len(reply) == 0 {
		return nil, nil
	}
	if head.Method == "tools/list" && len(e.cfg.Tools) > 0 {
		reply = filterToolsList(reply, e.cfg.Tools)
	}
	return g.maskReply(reply), nil
}

func (g *Gateway) upstreamFor(e *entry) (upstream, error) {
	g.closeMu.Lock()
	if g.closed {
		g.closeMu.Unlock()
		return nil, errors.New("this session has ended")
	}
	g.closeMu.Unlock()

	e.mu.Lock()
	defer e.mu.Unlock()
	if e.upstream != nil {
		return e.upstream, nil
	}
	if e.cfg.URL != "" {
		u, err := newHTTPUpstream(e.cfg)
		if err != nil {
			return nil, err
		}
		e.upstream = u
		return u, nil
	}
	u := newStdioUpstream(e.cfg, g.opts)
	e.upstream = u
	return u, nil
}

// Close shuts down every upstream opened by this Gateway. Safe to call more than once.
func (g *Gateway) Close() {
	g.closeMu.Lock()
	if g.closed {
		g.closeMu.Unlock()
		return
	}
	g.closed = true
	g.closeMu.Unlock()

	for _, e := range g.servers {
		e.mu.Lock()
		u := e.upstream
		e.upstream = nil
		e.mu.Unlock()
		if u != nil {
			_ = u.Close()
		}
	}
}

func (g *Gateway) masker() *redact.Masker {
	if g.opts.Mask == nil {
		return nil
	}
	return g.opts.Mask()
}

func (g *Gateway) maskErr(err error) error {
	if err == nil {
		return nil
	}
	m := g.masker()
	if m == nil || m.Empty() {
		return err
	}
	return errors.New(m.String(err.Error()))
}

func (g *Gateway) maskReply(raw json.RawMessage) json.RawMessage {
	m := g.masker()
	if m == nil || m.Empty() || len(raw) == 0 {
		return raw
	}
	var obj map[string]any
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()
	if err := dec.Decode(&obj); err != nil {
		return json.RawMessage(m.String(string(raw)))
	}
	// Preserve JSON-RPC envelope ID verbatim so caller correlation never changes.
	origID, hasID := obj["id"]
	clean, changed := maskValue(m, obj)
	if !changed {
		return raw
	}
	if out, ok := clean.(map[string]any); ok && hasID {
		out["id"] = origID
	}
	b, err := json.Marshal(clean)
	if err != nil {
		return raw
	}
	return b
}

func maskValue(m *redact.Masker, value any) (any, bool) {
	switch v := value.(type) {
	case string:
		safe := m.String(v)
		return safe, safe != v
	case json.Number:
		safe := m.String(v.String())
		if safe != v.String() {
			return safe, true
		}
	case map[string]any:
		clean := make(map[string]any, len(v))
		changed := false
		for key, child := range v {
			safeKey := m.String(key)
			safeChild, masked := maskValue(m, child)
			clean[safeKey] = safeChild
			changed = changed || masked || safeKey != key
		}
		return clean, changed
	case []any:
		changed := false
		for i, child := range v {
			safe, masked := maskValue(m, child)
			v[i] = safe
			changed = changed || masked
		}
		return v, changed
	}
	return value, false
}

func filterToolsList(reply json.RawMessage, allowed []string) json.RawMessage {
	var env map[string]json.RawMessage
	if err := json.Unmarshal(reply, &env); err != nil || len(env["error"]) > 0 || len(env["result"]) == 0 {
		return reply
	}
	var result map[string]json.RawMessage
	if err := json.Unmarshal(env["result"], &result); err != nil || len(result["tools"]) == 0 {
		return reply
	}
	var tools []map[string]any
	if err := json.Unmarshal(result["tools"], &tools); err != nil {
		return reply
	}
	kept := make([]map[string]any, 0, len(tools))
	for _, t := range tools {
		name, _ := t["name"].(string)
		if slices.Contains(allowed, name) {
			kept = append(kept, t)
		}
	}
	encodedTools, err := json.Marshal(kept)
	if err != nil {
		return reply
	}
	result["tools"] = encodedTools
	encodedResult, err := json.Marshal(result)
	if err != nil {
		return reply
	}
	env["result"] = encodedResult
	encodedEnv, err := json.Marshal(env)
	if err != nil {
		return reply
	}
	return encodedEnv
}

func toolError(id json.RawMessage, text string) json.RawMessage {
	b, _ := json.Marshal(map[string]any{
		"jsonrpc": "2.0",
		"id":      id,
		"result": map[string]any{
			"content": []any{map[string]any{"type": "text", "text": text}},
			"isError": true,
		},
	})
	return b
}

func isNotification(id json.RawMessage) bool {
	trimmed := bytes.TrimSpace(id)
	return len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null"))
}

// idKey canonically keys a JSON-RPC id so numbers and strings cannot collide and whitespace does
// not matter.
func idKey(raw json.RawMessage) (string, bool) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		return "", false
	}
	var s string
	if err := json.Unmarshal(trimmed, &s); err == nil {
		return "s:" + s, true
	}
	var n json.Number
	dec := json.NewDecoder(bytes.NewReader(trimmed))
	dec.UseNumber()
	if err := dec.Decode(&n); err == nil && n.String() != "" {
		return "n:" + n.String(), true
	}
	return "r:" + string(trimmed), true
}

// rewriteID replaces the top-level "id" field in a JSON-RPC object with newID.
func rewriteID(msg []byte, newID json.RawMessage) ([]byte, error) {
	var obj map[string]json.RawMessage
	if err := json.Unmarshal(msg, &obj); err != nil {
		return nil, err
	}
	obj["id"] = newID
	return json.Marshal(obj)
}

func sameOrigin(a, b string) bool {
	return strings.EqualFold(a, b)
}
