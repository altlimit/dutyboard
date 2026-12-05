package daemon

import (
	"encoding/json"
	"testing"
)

// completeWith is the session calling duty_complete with these arguments besides the duty's id.
func (f *waitFixture) completeWith(args map[string]any) (string, bool) {
	f.t.Helper()
	args["duty_id"] = f.run.DutyID
	params, _ := json.Marshal(map[string]any{"name": "duty_complete", "arguments": args})
	raw, _ := json.Marshal(map[string]any{"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": json.RawMessage(params)})
	reply, err := f.d.MCP(f.ctx, f.run.Token, "", raw)
	if err != nil {
		f.t.Fatal(err)
	}
	var out struct {
		Result struct {
			IsError bool `json:"isError"`
			Content []struct{ Text string }
		}
	}
	if err := json.Unmarshal(reply, &out); err != nil || len(out.Result.Content) == 0 {
		f.t.Fatalf("duty_complete reply = %s (%v)", reply, err)
	}
	return out.Result.Content[0].Text, out.Result.IsError
}

// A complete held for its deploy that says the duty is a report asks the hold with it, so the board
// keeps it for the duty's finish (report-duties acceptance: it was dropped). One that says nothing
// sends nothing; asked again after a lost answer, the hold says the same.
func TestAHeldCompleteKeepsWhatItSaidOfBeingAReport(t *testing.T) {
	for _, tc := range []struct {
		name string
		args map[string]any
		want any // the hold's report: nil when absent
	}{
		{"a report", map[string]any{"outcome_summary": "Findings in the summary.", "report": true}, true},
		{"not a report", map[string]any{"outcome_summary": "Shipped it", "report": false}, false},
		{"nothing said", map[string]any{"outcome_summary": "Shipped it"}, nil},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newWaitFixture(t)
			f.net.add("/duty/deploy-wait", fault{lose: true})
			if text, isError := f.completeWith(tc.args); !isError || text == heldText {
				t.Fatalf("the first try answered %q (error %t); want its answer lost", text, isError)
			}
			args := map[string]any{"outcome_summary": tc.args["outcome_summary"]}
			if r, ok := tc.args["report"]; ok {
				args["report"] = r
			}
			if text, _ := f.completeWith(args); text != heldText {
				t.Fatalf("duty_complete answered %q; want it held", text)
			}
			seen := f.board.seen()
			if len(seen.holds) != 1 || seen.holdAsks != 2 {
				t.Fatalf("holds %d after %d asked", len(seen.holds), seen.holdAsks)
			}
			if got, ok := seen.holds[0]["report"]; got != tc.want || ok != (tc.want != nil) {
				t.Fatalf("the hold said report = %v (present %t); want %v", got, ok, tc.want)
			}
		})
	}
}

// Each complete says for itself: a report asked, its answer lost, then a complete that says nothing of
// it asks without it — the board keeps what the first said, as a complete leaves the flag.
func TestAHeldCompleteSaysForItselfWhetherItIsAReport(t *testing.T) {
	f := newWaitFixture(t)
	f.net.add("/duty/deploy-wait", fault{never: true})
	f.completeWith(map[string]any{"outcome_summary": "Findings.", "report": true})
	if text, _ := f.completeWith(map[string]any{"outcome_summary": "Findings."}); text != heldText {
		t.Fatalf("duty_complete answered %q; want it held", text)
	}
	seen := f.board.seen()
	if len(seen.asks) != 1 {
		t.Fatalf("%d holds reached the board", len(seen.asks))
	}
	if _, said := seen.asks[0]["report"]; said {
		t.Fatalf("the second complete's hold said report = %v; it said nothing", seen.asks[0]["report"])
	}
}
