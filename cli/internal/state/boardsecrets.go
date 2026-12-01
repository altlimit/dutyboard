package state

import (
	"errors"
	"os"
	"sort"
	"sync"
)

// BoardSecret is the credential name a board's own secret is kept under on this machine.
func BoardSecret(board, name string) string {
	return "secret:" + board + ":" + name
}

// StoredSecret is a board secret this machine keeps a value for, by name only.
type StoredSecret struct {
	Board string `json:"board"`
	Name  string `json:"name"`
}

// secretIndex is secrets.json: the names of the board secrets kept here. A keyring cannot be listed,
// and a value nothing lists could never be forgotten when its board stops naming it.
type secretIndex struct {
	BoardSecrets []StoredSecret `json:"board_secrets"`
}

// indexMu orders this process's writes to secrets.json. `dutyboard --secrets` is another process: two
// writes at the same instant can lose one name, which the daemon lists again from the keyring the next
// time it refreshes its boards (see IndexBoardSecret).
var indexMu sync.Mutex

// SetBoardSecret keeps a board secret's value and lists its name.
func SetBoardSecret(board, name, value string) error {
	// Listed first: stopped between the two, what is left is a name with no value, which is forgotten in
	// time — never a value that nothing lists.
	if err := IndexBoardSecret(board, name); err != nil {
		return err
	}
	return SetCredential(BoardSecret(board, name), value)
}

// DeleteBoardSecret forgets a board secret's value, then its name.
func DeleteBoardSecret(board, name string) error {
	if err := DeleteCredential(BoardSecret(board, name)); err != nil {
		return err
	}
	return updateIndex(func(list []StoredSecret) []StoredSecret {
		kept := list[:0]
		for _, s := range list {
			if s.Board != board || s.Name != name {
				kept = append(kept, s)
			}
		}
		return kept
	})
}

// IndexBoardSecret lists a board secret's name, once.
func IndexBoardSecret(board, name string) error {
	return updateIndex(func(list []StoredSecret) []StoredSecret {
		for _, s := range list {
			if s.Board == board && s.Name == name {
				return list
			}
		}
		return append(list, StoredSecret{Board: board, Name: name})
	})
}

// StoredBoardSecrets lists the board secrets this machine keeps values for, by board and name.
func StoredBoardSecrets() ([]StoredSecret, error) {
	indexMu.Lock()
	defer indexMu.Unlock()
	return readIndex()
}

func readIndex() ([]StoredSecret, error) {
	var idx secretIndex
	err := readJSON(Path("secrets.json"), &idx)
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	return idx.BoardSecrets, err
}

func updateIndex(change func([]StoredSecret) []StoredSecret) error {
	indexMu.Lock()
	defer indexMu.Unlock()
	list, err := readIndex()
	if err != nil {
		return err
	}
	list = change(list)
	sort.Slice(list, func(i, j int) bool {
		if list[i].Board != list[j].Board {
			return list[i].Board < list[j].Board
		}
		return list[i].Name < list[j].Name
	})
	return WriteJSON(Path("secrets.json"), secretIndex{BoardSecrets: list}, 0o600)
}
