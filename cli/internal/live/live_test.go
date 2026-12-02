package live

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
)

func TestSocketURLPrefersTheEndpointOverTheURLCarryingTheToken(t *testing.T) {
	tok := &Token{Token: "t.o.k", WSEndpoint: "wss://ch.example/v1/channel/live/subscribe", WSURL: "wss://ch.example/v1/channel/live/subscribe?token=t.o.k"}
	got, err := socketURL(tok, "https://fn.example/board")
	if err != nil || got != "wss://ch.example/v1/channel/live/subscribe" {
		t.Fatalf("socketURL = %q, %v; want the endpoint, with no token in it", got, err)
	}
}

func TestSocketURLFallsBackToTheURLAnOlderEmulatorNames(t *testing.T) {
	// The emulator names its own bind address; the server we reached it on wins, and the query stays.
	tok := &Token{Token: "t.o.k", WSURL: "ws://0.0.0.0:9191/v1/channel/live/subscribe?token=t.o.k"}
	got, err := socketURL(tok, "http://127.0.0.1:9391/fn/dutyboard/board")
	if err != nil || got != "ws://127.0.0.1:9391/v1/channel/live/subscribe?token=t.o.k" {
		t.Fatalf("socketURL = %q, %v", got, err)
	}
}

func TestSocketURLWithNeitherIsAnError(t *testing.T) {
	if got, err := socketURL(&Token{Token: "t.o.k"}, "http://127.0.0.1:9191"); err == nil {
		t.Fatalf("socketURL = %q, want an error", got)
	}
}

// An emulator before 0.2.32: the token is read from the query and nowhere else, and the mint names
// only `ws_url`. The daemon must still subscribe there.
func TestDialSubscribesOnAnEmulatorThatReadsOnlyTheQuery(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Query().Get("token") != "t.o.k" {
			http.Error(w, `{"error":{"code":"UNAUTHENTICATED","message":"missing token"}}`, http.StatusUnauthorized)
			return
		}
		ws, err := websocket.Accept(w, r, nil)
		if err != nil {
			return
		}
		defer ws.CloseNow()
		if _, msg, err := ws.Read(r.Context()); err != nil || !strings.Contains(string(msg), `"subscribe"`) {
			return
		}
		_ = ws.Write(r.Context(), websocket.MessageText, []byte(`{"type":"subscribed"}`))
		_, _, _ = ws.Read(r.Context())
	}))
	defer srv.Close()

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	o := Options{
		Server: srv.URL,
		Mint: func(context.Context) (*Token, error) {
			return &Token{Token: "t.o.k", WSURL: "ws://localhost:1/v1/channel/live/subscribe?token=t.o.k", Channels: []string{"board.x"}}, nil
		},
	}
	c, err := o.dial(ctx)
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	c.close()
}
