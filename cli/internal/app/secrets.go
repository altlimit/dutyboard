package app

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"

	"github.com/altlimit/dutyboard/cli/internal/board"
	"github.com/altlimit/dutyboard/cli/internal/state"
	"github.com/altlimit/dutyboard/cli/internal/ui"
)

// maxSecretFileBytes is the most a file read for a secret may hold: its longest value, at the most
// bytes a character takes.
const maxSecretFileBytes = 4 * board.MaxFileSecretChars

// SetBoardSecrets asks for the values of the secrets this machine's boards name, and keeps them here —
// in the OS keyring where there is one. They never go to the board: its members read its profile.
// A value typed as @path is read from that file, which is how a file kept on disk today is moved in, and
// the only way to give a value of several lines.
func SetBoardSecrets(ctx context.Context, u *ui.UI) error {
	if !u.Interactive {
		return errors.New("--secrets asks for the values: run it in a terminal")
	}
	boards, err := linkedBoards(ctx)
	if err != nil {
		return err
	}
	type secret struct {
		board  string
		spec   board.BoardSecret
		stored bool
		usable bool
	}
	var all []*secret
	for _, b := range boards {
		for _, s := range b.DeclaredSecrets() {
			v, _ := state.Credential(state.BoardSecret(b.ProjectID, s.Name))
			all = append(all, &secret{board: b.ProjectID, spec: s, stored: v != "", usable: s.CheckValue(v) == nil})
		}
	}
	if len(all) == 0 {
		u.OK("no board this machine works names a secret")
		return nil
	}
	u.Say("Type each value, or @path to read it from a file — the way to give a value of several lines.")
	u.Say("For a value that starts with @, put the value in a file and enter @path to that file.")

	shown := ""
	// ask asks for one secret until it is given a value that secret can take, or Enter, or -.
	ask := func(x *secret, question string) error {
		if x.board != shown {
			shown = x.board
			u.Step("%s — board secrets", x.board)
		}
		if x.spec.Note != "" {
			u.Note("%s: %s", x.spec.Name, x.spec.Note)
		}
		for {
			typed, err := u.Secret(fmt.Sprintf("%s, %s (%s)", x.spec.Name, x.spec.Kind(), question))
			if err != nil {
				return err
			}
			switch {
			case typed == "":
				return nil
			case typed == "-" && x.stored:
				if err := state.DeleteBoardSecret(x.board, x.spec.Name); err != nil {
					return fmt.Errorf("removing %s: %w", x.spec.Name, err)
				}
				u.OK("removed %s for %s", x.spec.Name, x.board)
				return nil
			case typed == "-":
				return nil
			}
			value, err := secretInput(x.spec, typed)
			if err == nil {
				err = x.spec.CheckValue(value)
			}
			if err != nil {
				u.Warn("%v", err)
				continue
			}
			if err := state.SetBoardSecret(x.board, x.spec.Name, value); err != nil {
				return fmt.Errorf("storing %s: %w", x.spec.Name, err)
			}
			u.OK("stored %s for %s", x.spec.Name, x.board)
			return nil
		}
	}

	// What is missing first: one already set is kept without asking, so running this again after a
	// board names a new secret asks only for that one.
	var kept []*secret
	for _, x := range all {
		if x.usable {
			kept = append(kept, x)
			continue
		}
		question := "not set — Enter skips it"
		if x.stored {
			question = "needs replacement — Enter skips it, - removes it"
		}
		if err := ask(x, question); err != nil {
			return err
		}
	}
	if len(kept) > 0 {
		names := make([]string, len(kept))
		for i, x := range kept {
			names[i] = x.spec.Name + " for " + x.board
		}
		u.Say("Already set: %s.", strings.Join(names, ", "))
		change, err := u.Confirm("Replace or remove any of them?", false)
		if err != nil {
			return err
		}
		for _, x := range kept {
			if !change {
				break
			}
			if err := ask(x, "set — Enter keeps it, - removes it"); err != nil {
				return err
			}
		}
	}
	return reloadDaemon(u)
}

// secretInput is the value typed for a secret: as typed, or — typed as @path — what that file holds.
// A file read for an environment variable loses the line break it ends with.
func secretInput(s board.BoardSecret, typed string) (string, error) {
	path, fromFile := strings.CutPrefix(typed, "@")
	if !fromFile {
		return typed, nil
	}
	if rest, ok := strings.CutPrefix(path, "~"); ok && (rest == "" || os.IsPathSeparator(rest[0])) {
		home, err := os.UserHomeDir()
		if err != nil {
			return "", errors.New("cannot find your home folder; use an absolute path after @")
		}
		path = filepath.Join(home, rest)
	}
	f, err := os.Open(path)
	if err != nil {
		return "", errors.New("cannot open the secret file; check the path after @")
	}
	defer f.Close()
	// Bounded, so a path to something without end is not read without end.
	b, err := io.ReadAll(io.LimitReader(f, maxSecretFileBytes+1))
	if err != nil {
		return "", errors.New("cannot read the secret file")
	}
	if len(b) > maxSecretFileBytes {
		return "", fmt.Errorf("the secret file holds more than %s can", s.Name)
	}
	value := string(b)
	if s.As != board.SecretFile {
		value = strings.TrimSuffix(strings.TrimSuffix(value, "\n"), "\r")
	}
	return value, nil
}
