package mcpgateway

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

// httpUpstream speaks MCP over Streamable HTTP (2025-03-26+), with automatic fallback to legacy
// HTTP+SSE (2024-11-05) if the server rejects POST on initialize with 404 or 405.
type httpUpstream struct {
	cfg     Server
	baseURL *url.URL
	client  *http.Client

	mu              sync.Mutex
	sessionID       string
	protocolVersion string
	sse             *legacySSE
	closed          bool
}

func newHTTPUpstream(cfg Server) (*httpUpstream, error) {
	parsed, err := url.Parse(cfg.URL)
	if err != nil || parsed.Scheme == "" || parsed.Host == "" {
		return nil, fmt.Errorf("MCP server %q has an invalid URL", cfg.Name)
	}
	tr := &http.Transport{
		Proxy: http.ProxyFromEnvironment,
		DialContext: (&net.Dialer{
			Timeout:   30 * time.Second,
			KeepAlive: 30 * time.Second,
		}).DialContext,
		TLSHandshakeTimeout:   15 * time.Second,
		ExpectContinueTimeout: 1 * time.Second,
	}
	client := &http.Client{
		Transport: tr,
		CheckRedirect: func(req *http.Request, via []*http.Request) error {
			if len(via) >= 10 {
				return errors.New("stopped after 10 redirects")
			}
			// Never send configured secret headers to a different origin.
			if len(cfg.Secrets) > 0 && (!sameOrigin(req.URL.Scheme, parsed.Scheme) || !sameOrigin(req.URL.Host, parsed.Host)) {
				return fmt.Errorf("MCP server %q redirected to another origin (%s://%s)", cfg.Name, req.URL.Scheme, req.URL.Host)
			}
			return nil
		},
	}
	return &httpUpstream{cfg: cfg, baseURL: parsed, client: client}, nil
}

func (u *httpUpstream) Send(ctx context.Context, msg []byte, method string, origID json.RawMessage, notification bool) (json.RawMessage, error) {
	u.mu.Lock()
	if u.closed {
		u.mu.Unlock()
		return nil, errors.New("MCP connection closed")
	}
	if method == "initialize" {
		// Starting a fresh MCP session resets any stale session ID or legacy SSE stream.
		u.sessionID = ""
		u.protocolVersion = extractInitProtocolVersion(msg)
		if u.sse != nil {
			u.sse.close()
			u.sse = nil
		}
	}
	sse := u.sse
	u.mu.Unlock()

	if sse != nil {
		return sse.send(ctx, msg, origID, notification)
	}
	reply, status, err := u.sendStreamable(ctx, msg, method, origID, notification)
	if err != nil && method == "initialize" && (status == http.StatusMethodNotAllowed || status == http.StatusNotFound) {
		// Fall back to legacy HTTP+SSE transport (MCP 2024-11-05).
		legacy, sseErr := u.openLegacySSE(ctx)
		if sseErr == nil {
			return legacy.send(ctx, msg, origID, notification)
		}
	}
	return reply, err
}

func (u *httpUpstream) sendStreamable(ctx context.Context, msg []byte, method string, origID json.RawMessage, notification bool) (json.RawMessage, int, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, u.cfg.URL, bytes.NewReader(msg))
	if err != nil {
		return nil, 0, err
	}
	u.applyHeaders(req, true)

	res, err := u.client.Do(req)
	if err != nil {
		return nil, 0, fmt.Errorf("MCP server %q: %w", u.cfg.Name, err)
	}
	defer res.Body.Close()

	if sid := strings.TrimSpace(res.Header.Get("Mcp-Session-Id")); sid != "" {
		u.mu.Lock()
		u.sessionID = sid
		u.mu.Unlock()
	}

	if res.StatusCode == http.StatusAccepted || res.StatusCode == http.StatusNoContent {
		_, _ = io.Copy(io.Discard, io.LimitReader(res.Body, 64<<10))
		return nil, res.StatusCode, nil
	}
	if res.StatusCode >= 300 {
		raw, _ := io.ReadAll(io.LimitReader(res.Body, 4096))
		body := strings.TrimSpace(string(raw))
		if body != "" {
			return nil, res.StatusCode, fmt.Errorf("MCP server %q returned %s: %s", u.cfg.Name, res.Status, body)
		}
		return nil, res.StatusCode, fmt.Errorf("MCP server %q returned %s", u.cfg.Name, res.Status)
	}

	mediaType, _, _ := mime.ParseMediaType(res.Header.Get("Content-Type"))
	if strings.EqualFold(mediaType, "text/event-stream") {
		reply, err := readSSEResponse(res.Body, origID, notification)
		if err != nil {
			return nil, res.StatusCode, fmt.Errorf("MCP server %q: %w", u.cfg.Name, err)
		}
		if method == "initialize" {
			u.recordProtocolVersion(reply)
		}
		return reply, res.StatusCode, nil
	}

	raw, err := io.ReadAll(io.LimitReader(res.Body, maxMessageBytes+1))
	if err != nil {
		return nil, res.StatusCode, fmt.Errorf("MCP server %q: %w", u.cfg.Name, err)
	}
	if len(raw) > maxMessageBytes {
		return nil, res.StatusCode, fmt.Errorf("MCP server %q response exceeds %d bytes", u.cfg.Name, maxMessageBytes)
	}
	raw = bytes.TrimSpace(raw)
	if notification || len(raw) == 0 {
		return nil, res.StatusCode, nil
	}
	if method == "initialize" {
		u.recordProtocolVersion(raw)
	}
	return json.RawMessage(raw), res.StatusCode, nil
}

func (u *httpUpstream) applyHeaders(req *http.Request, post bool) {
	for k, v := range u.cfg.Secrets {
		req.Header.Set(k, v)
	}
	if post {
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Accept", "application/json, text/event-stream")
	} else {
		req.Header.Set("Accept", "text/event-stream")
	}
	u.mu.Lock()
	sid := u.sessionID
	proto := u.protocolVersion
	u.mu.Unlock()
	if sid != "" {
		req.Header.Set("Mcp-Session-Id", sid)
	}
	if proto != "" {
		req.Header.Set("MCP-Protocol-Version", proto)
	}
}

func (u *httpUpstream) recordProtocolVersion(reply []byte) {
	var env struct {
		Result struct {
			ProtocolVersion string `json:"protocolVersion"`
		} `json:"result"`
	}
	if json.Unmarshal(reply, &env) == nil && env.Result.ProtocolVersion != "" {
		u.mu.Lock()
		u.protocolVersion = env.Result.ProtocolVersion
		u.mu.Unlock()
	}
}

func extractInitProtocolVersion(msg []byte) string {
	var req struct {
		Params struct {
			ProtocolVersion string `json:"protocolVersion"`
		} `json:"params"`
	}
	if json.Unmarshal(msg, &req) == nil {
		return req.Params.ProtocolVersion
	}
	return ""
}

func (u *httpUpstream) Close() error {
	u.mu.Lock()
	if u.closed {
		u.mu.Unlock()
		return nil
	}
	u.closed = true
	sid := u.sessionID
	sse := u.sse
	u.sse = nil
	u.mu.Unlock()

	if sse != nil {
		sse.close()
	}
	if sid != "" {
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		if req, err := http.NewRequestWithContext(ctx, http.MethodDelete, u.cfg.URL, nil); err == nil {
			u.applyHeaders(req, false)
			req.Header.Set("Mcp-Session-Id", sid)
			if res, err := u.client.Do(req); err == nil {
				_, _ = io.Copy(io.Discard, io.LimitReader(res.Body, 4096))
				_ = res.Body.Close()
			}
		}
	}
	u.client.CloseIdleConnections()
	return nil
}

// readSSEResponse reads an SSE response body from a Streamable HTTP POST and returns the JSON-RPC
// response matching origID (or nil for a notification).
func readSSEResponse(body io.Reader, origID json.RawMessage, notification bool) (json.RawMessage, error) {
	wantKey, hasWant := idKey(origID)
	var fallback json.RawMessage
	var found json.RawMessage
	err := readSSEEvents(body, func(ev sseEvent) bool {
		data := bytes.TrimSpace([]byte(ev.data))
		if len(data) == 0 {
			return true
		}
		if notification {
			return true
		}
		var head struct {
			ID     json.RawMessage `json:"id"`
			Result json.RawMessage `json:"result"`
			Error  json.RawMessage `json:"error"`
		}
		if json.Unmarshal(data, &head) != nil {
			return true
		}
		key, hasID := idKey(head.ID)
		if hasWant && hasID && key == wantKey {
			found = append(json.RawMessage(nil), data...)
			return false
		}
		if hasID && (len(head.Result) > 0 || len(head.Error) > 0) && len(fallback) == 0 {
			fallback = append(json.RawMessage(nil), data...)
		}
		return true
	})
	if err != nil && len(found) == 0 {
		return nil, err
	}
	if notification {
		return nil, nil
	}
	if len(found) > 0 {
		return found, nil
	}
	if len(fallback) > 0 {
		return fallback, nil
	}
	return nil, errors.New("SSE stream ended without a JSON-RPC response")
}

type sseEvent struct {
	name string
	data string
}

func readSSEEvents(r io.Reader, onEvent func(sseEvent) bool) error {
	br := bufio.NewReaderSize(r, 64<<10)
	var eventName string
	var dataLines []string
	var totalBytes int

	dispatch := func() bool {
		if len(dataLines) == 0 && eventName == "" {
			return true
		}
		ev := sseEvent{name: eventName, data: strings.Join(dataLines, "\n")}
		eventName = ""
		dataLines = dataLines[:0]
		totalBytes = 0
		if ev.data == "" {
			return true
		}
		return onEvent(ev)
	}

	for {
		line, err := br.ReadString('\n')
		if len(line) > 0 {
			line = strings.TrimRight(line, "\r\n")
			if line == "" {
				if !dispatch() {
					return nil
				}
			} else if !strings.HasPrefix(line, ":") {
				field, val, hasColon := strings.Cut(line, ":")
				if hasColon {
					val = strings.TrimPrefix(val, " ")
				}
				switch field {
				case "event":
					eventName = val
				case "data":
					totalBytes += len(val) + 1
					if totalBytes > maxMessageBytes {
						return fmt.Errorf("SSE event exceeds %d bytes", maxMessageBytes)
					}
					dataLines = append(dataLines, val)
				}
			}
		}
		if err != nil {
			if errors.Is(err, io.EOF) {
				dispatch()
				return nil
			}
			return err
		}
	}
}

// legacySSE implements the MCP 2024-11-05 HTTP+SSE transport (GET SSE stream + POST endpoint).
type legacySSE struct {
	parent   *httpUpstream
	endpoint string
	cancel   context.CancelFunc
	body     io.ReadCloser

	nextID  atomic.Int64
	mu      sync.Mutex
	pending map[int64]chan json.RawMessage
	done    chan struct{}
	err     error
}

func (u *httpUpstream) openLegacySSE(ctx context.Context) (*legacySSE, error) {
	sctx, cancel := context.WithCancel(context.Background())
	req, err := http.NewRequestWithContext(sctx, http.MethodGet, u.cfg.URL, nil)
	if err != nil {
		cancel()
		return nil, err
	}
	u.applyHeaders(req, false)

	res, err := u.client.Do(req)
	if err != nil {
		cancel()
		return nil, err
	}
	if res.StatusCode >= 300 {
		_ = res.Body.Close()
		cancel()
		return nil, fmt.Errorf("SSE connect returned %s", res.Status)
	}
	mediaType, _, _ := mime.ParseMediaType(res.Header.Get("Content-Type"))
	if !strings.EqualFold(mediaType, "text/event-stream") {
		_ = res.Body.Close()
		cancel()
		return nil, fmt.Errorf("expected text/event-stream, got %q", mediaType)
	}

	s := &legacySSE{
		parent:  u,
		cancel:  cancel,
		body:    res.Body,
		pending: map[int64]chan json.RawMessage{},
		done:    make(chan struct{}),
	}
	endpointCh := make(chan string, 1)
	go s.readLoop(endpointCh)

	select {
	case ep, ok := <-endpointCh:
		if !ok || ep == "" {
			s.close()
			return nil, errors.New("SSE server did not advertise a message endpoint")
		}
		target, err := u.baseURL.Parse(strings.TrimSpace(ep))
		if err != nil {
			s.close()
			return nil, fmt.Errorf("invalid SSE endpoint %q: %w", ep, err)
		}
		if len(u.cfg.Secrets) > 0 && (!sameOrigin(target.Scheme, u.baseURL.Scheme) || !sameOrigin(target.Host, u.baseURL.Host)) {
			s.close()
			return nil, fmt.Errorf("MCP server %q SSE endpoint points to another origin (%s://%s)", u.cfg.Name, target.Scheme, target.Host)
		}
		s.endpoint = target.String()
	case <-ctx.Done():
		s.close()
		return nil, ctx.Err()
	case <-time.After(15 * time.Second):
		s.close()
		return nil, errors.New("timed out waiting for SSE endpoint")
	}

	u.mu.Lock()
	if u.closed {
		u.mu.Unlock()
		s.close()
		return nil, errors.New("MCP connection closed")
	}
	u.sse = s
	u.mu.Unlock()
	return s, nil
}

func (s *legacySSE) readLoop(endpointCh chan<- string) {
	defer close(s.done)
	sentEndpoint := false
	err := readSSEEvents(s.body, func(ev sseEvent) bool {
		if ev.name == "endpoint" && !sentEndpoint {
			sentEndpoint = true
			endpointCh <- strings.TrimSpace(ev.data)
			return true
		}
		data := bytes.TrimSpace([]byte(ev.data))
		if len(data) == 0 {
			return true
		}
		var head struct {
			ID json.RawMessage `json:"id"`
		}
		if json.Unmarshal(data, &head) != nil || len(head.ID) == 0 {
			return true
		}
		seq, err := strconv.ParseInt(strings.TrimSpace(string(head.ID)), 10, 64)
		if err != nil {
			return true
		}
		s.mu.Lock()
		ch := s.pending[seq]
		delete(s.pending, seq)
		s.mu.Unlock()
		if ch != nil {
			ch <- append(json.RawMessage(nil), data...)
		}
		return true
	})
	if !sentEndpoint {
		close(endpointCh)
	}
	s.mu.Lock()
	s.err = err
	for seq, ch := range s.pending {
		close(ch)
		delete(s.pending, seq)
	}
	s.mu.Unlock()
}

func (s *legacySSE) send(ctx context.Context, msg []byte, origID json.RawMessage, notification bool) (json.RawMessage, error) {
	var seq int64
	var ch chan json.RawMessage
	outbound := msg
	if !notification {
		seq = s.nextID.Add(1)
		var err error
		outbound, err = rewriteID(msg, json.RawMessage(strconv.FormatInt(seq, 10)))
		if err != nil {
			return nil, err
		}
		ch = make(chan json.RawMessage, 1)
		s.mu.Lock()
		select {
		case <-s.done:
			s.mu.Unlock()
			return nil, fmt.Errorf("MCP server %q SSE stream closed", s.parent.cfg.Name)
		default:
			s.pending[seq] = ch
		}
		s.mu.Unlock()
	}

	req, err := http.NewRequestWithContext(ctx, http.MethodPost, s.endpoint, bytes.NewReader(outbound))
	if err != nil {
		s.cancelPending(seq)
		return nil, err
	}
	s.parent.applyHeaders(req, true)
	res, err := s.parent.client.Do(req)
	if err != nil {
		s.cancelPending(seq)
		return nil, fmt.Errorf("MCP server %q: %w", s.parent.cfg.Name, err)
	}
	defer res.Body.Close()

	if res.StatusCode >= 300 {
		s.cancelPending(seq)
		raw, _ := io.ReadAll(io.LimitReader(res.Body, 4096))
		return nil, fmt.Errorf("MCP server %q returned %s: %s", s.parent.cfg.Name, res.Status, strings.TrimSpace(string(raw)))
	}
	if notification {
		_, _ = io.Copy(io.Discard, io.LimitReader(res.Body, 64<<10))
		return nil, nil
	}
	if res.StatusCode == http.StatusOK {
		raw, _ := io.ReadAll(io.LimitReader(res.Body, maxMessageBytes+1))
		raw = bytes.TrimSpace(raw)
		if len(raw) > 0 && len(raw) <= maxMessageBytes {
			s.cancelPending(seq)
			restored, err := rewriteID(raw, origID)
			if err != nil {
				return json.RawMessage(raw), nil
			}
			return restored, nil
		}
	}

	select {
	case reply, ok := <-ch:
		if !ok {
			return nil, fmt.Errorf("MCP server %q SSE stream closed before answering", s.parent.cfg.Name)
		}
		restored, err := rewriteID(reply, origID)
		if err != nil {
			return reply, nil
		}
		return restored, nil
	case <-ctx.Done():
		s.cancelPending(seq)
		return nil, ctx.Err()
	}
}

func (s *legacySSE) cancelPending(seq int64) {
	if seq == 0 {
		return
	}
	s.mu.Lock()
	delete(s.pending, seq)
	s.mu.Unlock()
}

func (s *legacySSE) close() {
	s.cancel()
	if s.body != nil {
		_ = s.body.Close()
	}
	<-s.done
}
