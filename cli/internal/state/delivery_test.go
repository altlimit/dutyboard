package state

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestDeliveryJournalRefusesUnreadableState(t *testing.T) {
	for _, tc := range []struct{ title, body, want string }{
		{"torn JSON", `{"version":`, "reading delivery journal"},
		{"unknown version", `{"version":2,"repos":{},"operations":{}}`, "unsupported or incomplete"},
		{"missing repos", `{"version":1,"operations":{}}`, "unsupported or incomplete"},
		{"missing operations", `{"version":1,"repos":{}}`, "unsupported or incomplete"},
		{"oversized", strings.Repeat(" ", deliveryJournalLimit+1), "exceeds its size limit"},
	} {
		t.Run(tc.title, func(t *testing.T) {
			p := filepath.Join(t.TempDir(), "journal.json")
			if err := os.WriteFile(p, []byte(tc.body), 0o600); err != nil {
				t.Fatal(err)
			}
			if j, err := readDeliveryJournal(p); err == nil || !strings.Contains(err.Error(), tc.want) || j != nil {
				t.Fatalf("damaged journal read as %+v, %v", j, err)
			}
		})
	}
}

// A publication's pushes are its intents and its pushed or squashed outcomes; what went to review or
// changed nothing is not one.
func TestDeliveryPublicationPushes(t *testing.T) {
	var none *DeliveryPublication
	if got := none.Pushes(); got != nil {
		t.Fatalf("no publication pushed %v", got)
	}
	if got := (&DeliveryPublication{Seal: "s"}).Pushes(); got != nil {
		t.Fatalf("a publication that pushed nothing pushed %v", got)
	}
	p := &DeliveryPublication{
		Intents: map[string]string{"_main": "a", "web": "b"},
		Outcomes: map[string]DeliveryOutcome{
			"web": {Head: "c", Mode: "push"}, "api": {Head: "d", Mode: "squash"},
			"docs": {Head: "e", Mode: "pr"}, "ops": {Head: "f", Mode: "no_changes"}, "site": {Head: "g", Mode: "branch"},
		},
	}
	got := p.Pushes()
	want := map[string]string{"_main": "a", "web": "c", "api": "d"}
	if len(got) != len(want) {
		t.Fatalf("pushes %v; want %v", got, want)
	}
	for k, v := range want {
		if got[k] != v {
			t.Fatalf("pushes %v; want %v", got, want)
		}
	}
	got["_main"] = "z"
	if p.Intents["_main"] != "a" {
		t.Fatal("changing the pushes changed the publication's intents")
	}
}
