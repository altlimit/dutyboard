package board

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

// Every request that may touch a delivery group's duty says the protocol, and a delivery answer that
// does not match what was asked — or an older board that does not know the route — is an error.
func TestDeliveryProtocolOnTheWire(t *testing.T) {
	var bodies = map[string]map[string]any{}
	reply := map[string]any{}
	status := http.StatusOK
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body map[string]any
		_ = json.NewDecoder(r.Body).Decode(&body)
		bodies[r.URL.Path] = body
		if status != http.StatusOK && strings.HasPrefix(r.URL.Path, "/duty/delivery/") {
			http.Error(w, "404 page not found", status)
			return
		}
		_ = json.NewEncoder(w).Encode(reply)
	}))
	defer srv.Close()
	c := New(srv.URL, "key")
	ctx := context.Background()
	_, _ = c.Claim(ctx, "b", "d", "m/1")
	_, _ = c.Poll(ctx)
	_ = c.Checkpoint(ctx, "b", "d", "m/1", "note", "m", "", false)
	_ = c.ReportUsage(ctx, "b", "d", 0)
	_, _ = c.HoldForDeploy(ctx, "b", "d", "m/1", "w", "s", "f", 5, nil)
	_, _ = c.ReportDeploy(ctx, "b", "d", "m/1", "w", "r", "x", false)
	_, _ = c.NewNotes(ctx, "b", "d", "m/1")
	for _, path := range []string{"/duty/claim", "/machine/poll", "/duty/checkpoint", "/duty/usage", "/duty/deploy-wait", "/duty/deploy-report", "/duty/notes"} {
		if bodies[path]["delivery_protocol"] != float64(DeliveryProtocol) {
			t.Errorf("%s was sent without the delivery protocol: %v", path, bodies[path])
		}
	}
	if bodies["/duty/deploy-wait"]["landing_fence"] != float64(5) {
		t.Errorf("a hold was sent without its landing fence: %v", bodies["/duty/deploy-wait"])
	}

	good := map[string]any{"ok": true, "duty_id": "d", "parent_id": "p", "delivery_protocol": 1, "generation": 3, "operation_id": "op", "phase": "open", "reserved_generation": 4}
	for _, tc := range []struct {
		action string
		change map[string]any
		ok     bool
	}{
		{"begin", nil, true},
		{"begin", map[string]any{"reserved_generation": nil}, false},
		{"ack", map[string]any{"operation_id": "other"}, false},
		{"ack", map[string]any{"delivery_protocol": 2}, false},
		{"ack", map[string]any{"duty_id": "other"}, false},
		{"seal", nil, false},
		{"seal", map[string]any{"phase": "sealed"}, true},
		{"result", map[string]any{"phase": "delivered"}, true},
		{"abandon", nil, false},
		{"abandon", map[string]any{"phase": "abandoned"}, true},
		{"seal", map[string]any{"phase": "delivered"}, false},
		{"prepare", map[string]any{"ok": false}, false},
	} {
		reply = map[string]any{}
		for k, v := range good {
			reply[k] = v
		}
		for k, v := range tc.change {
			reply[k] = v
		}
		_, err := c.Delivery(ctx, "b", tc.action, "d", "m/1", 3, "op", map[string]any{"x": 1})
		if (err == nil) != tc.ok {
			t.Errorf("%s answered %v: err %v, want ok %t", tc.action, tc.change, err, tc.ok)
		}
		if sent := bodies["/duty/delivery/"+tc.action]; sent["delivery_protocol"] != float64(1) || sent["generation"] != float64(3) || sent["operation_id"] != "op" || sent["x"] != float64(1) {
			t.Errorf("%s sent %v", tc.action, sent)
		}
	}
	status = http.StatusNotFound
	if _, err := c.Delivery(ctx, "b", "prepare", "d", "m/1", 0, "op", nil); !IsStatus(err, http.StatusNotFound) {
		t.Errorf("an older board's prepare = %v; want its 404", err)
	}
}
