package state

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
)

const deliveryJournalLimit = 2 << 20

// DeliveryJournal survives worktree and RunRecord cleanup. The pending operation and the
// repository heads share one atomic write so a restart can recover any partially applied receipt.
type DeliveryJournal struct {
	Version    int                           `json:"version"`
	Repos      map[string]*DeliveryRepo      `json:"repos"`
	Pending    string                        `json:"pending,omitempty"`
	Operations map[string]*DeliveryOperation `json:"operations"`
}

type DeliveryRepo struct {
	GitDir      string `json:"git_dir"`
	BaseRef     string `json:"base_ref"`
	RemoteHash  string `json:"remote_hash"`
	HistoryBase string `json:"history_base,omitempty"` // published ancestor pinned before the first seed CAS
	Seed        string `json:"seed,omitempty"`
	Head        string `json:"head,omitempty"`
	SeedIntent  string `json:"seed_intent,omitempty"`
	Announced   bool   `json:"announced,omitempty"` // false for a lazy seed until acknowledged
}

type DeliveryOperation struct {
	Child      string                      `json:"child"`
	Generation int64                       `json:"generation"`
	Phase      string                      `json:"phase,omitempty"`
	Repos      map[string]*DeliveryGitStep `json:"repos"`
}

type DeliveryGitStep struct {
	Base      string `json:"base,omitempty"` // first head, for the protocol receipt
	Old       string `json:"old,omitempty"`  // actual CAS precondition for the tested candidate
	Child     string `json:"child,omitempty"`
	Candidate string `json:"candidate,omitempty"` // present only after test and secret check
	Applied   bool   `json:"applied,omitempty"`
	LazySeed  bool   `json:"lazy_seed,omitempty"`
}

// WithDeliveryJournal serializes repository writes within one bound group, including across
// processes. Release on process exit leaves the journal available for ref reconciliation.
// An empty journal is returned for a group with no saved state. Only save while holding the lock.
func WithDeliveryJournal(ctx context.Context, board, parent string, use func(*DeliveryJournal, func() error) error) (err error) {
	// The server IDs never become path components, including on case-insensitive filesystems.
	key := sha256.Sum256([]byte(board + "\x00" + parent))
	path := Path("delivery", fmt.Sprintf("%x.json", key))
	lock, err := lockStateFile(ctx, path+".lock")
	if err != nil {
		return fmt.Errorf("locking delivery journal: %w", err)
	}
	defer func() { err = errors.Join(err, lock.Close()) }()
	j, err := readDeliveryJournal(path)
	if err != nil {
		return err
	}
	return use(j, func() error { return writeJSON(path, j, 0o600, true) })
}

func readDeliveryJournal(path string) (*DeliveryJournal, error) {
	f, err := os.Open(path)
	if errors.Is(err, os.ErrNotExist) {
		return &DeliveryJournal{Version: 1, Repos: map[string]*DeliveryRepo{}, Operations: map[string]*DeliveryOperation{}}, nil
	}
	if err != nil {
		return nil, err
	}
	b, readErr := io.ReadAll(io.LimitReader(f, deliveryJournalLimit+1))
	if err := errors.Join(readErr, f.Close()); err != nil {
		return nil, err
	}
	var j DeliveryJournal
	if len(b) > deliveryJournalLimit {
		return nil, errors.New("delivery journal exceeds its size limit")
	}
	if err := json.Unmarshal(b, &j); err != nil {
		return nil, fmt.Errorf("reading delivery journal: %w", err)
	}
	if j.Version != 1 || j.Repos == nil || j.Operations == nil {
		return nil, errors.New("unsupported or incomplete delivery journal")
	}
	return &j, nil
}
