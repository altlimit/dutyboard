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
