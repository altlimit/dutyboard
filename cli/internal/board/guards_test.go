package board

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"testing"
)

// The board lets a machine's sessions link duties only on a request that carries this header.
func TestEveryCallSaysWhatTheBridgeGuards(t *testing.T) {
	got := map[string]string{}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		got[r.URL.Path] = r.Header.Get("x-dutyboard-guards")
		_, _ = io.WriteString(w, `{"ok":true}`)
	}))
	t.Cleanup(srv.Close)
	c := New(srv.URL, "dbm_key")
	if _, err := c.RawMCP(context.Background(), "b", []byte(`{"jsonrpc":"2.0","id":1,"method":"tools/list"}`)); err != nil {
		t.Fatal(err)
	}
	if err := c.ReportReadiness(context.Background(), []any{}, 1, ""); err != nil {
		t.Fatal(err)
	}
	if got["/mcp"] != "duty_links" || got["/machine/readiness"] != "duty_links" || len(got) != 2 {
		t.Fatalf("guards sent: %v", got)
	}
}
