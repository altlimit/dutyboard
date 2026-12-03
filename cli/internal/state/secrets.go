package state

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"time"

	"github.com/zalando/go-keyring"
)

// Credential names.
const (
	MachineKey   = "machine-key"
	AltengineKey = "altengine-key"
	// DeployKey is the altengine key the daemon deploys projects with — write on their sites and
	// nothing else — kept apart from the provisioning key, which can manage the whole deployment.
	DeployKey = "altengine-deploy-key"
)

// legacyKeyring is the keyring service every home's secrets were once kept under, and the default
// home's still are.
const legacyKeyring = "dutyboard"

// keyringService is the name this home's secrets are kept under in the OS keyring.
//
// A keyring belongs to the person, not to a folder, so one name for every home made two homes on one
// account share a machine key: a second home, pointed at another DutyBoard, read the first one's key,
// was refused with it, and — being told it was revoked — deleted it. The default home keeps the plain
// name, so nothing changes for an ordinary install; any other home gets a name of its own.
func keyringService() string {
	if IsDefaultHome() {
		return legacyKeyring
	}
	return legacyKeyring + "@" + canonical(Home())
}

// inheritsLegacy reports whether a secret kept under the plain name can only be this home's: this
// is not the default home, and nothing has ever been set up in the default one. That is a home that
// was already somewhere else before homes had keyring names of their own, and it must go on finding
// its secrets after the upgrade that gave them one.
func inheritsLegacy() bool {
	if IsDefaultHome() {
		return false
	}
	_, err := os.Stat(filepath.Join(defaultHome(), "config.json"))
	return errors.Is(err, os.ErrNotExist)
}

// ErrNoCredential is a credential that was never stored.
var ErrNoCredential = errors.New("not stored")

// Tests use these to simulate a keyring that refuses writes while still answering reads.
var keyringSet = keyring.Set
var keyringDelete = keyring.Delete

// SetCredential stores a secret in the OS keyring, or in credentials.json (0600) where there is no
// keyring — a headless Linux box or WSL without a secret service, which is common for exactly the
// machines this runs on — or where the keyring refuses the value, as one too large for it.
func SetCredential(name, value string) error {
	if os.Getenv("DUTYBOARD_NO_KEYRING") == "" {
		if err := keyringSet(keyringService(), name, value); err == nil {
			// A stale copy in the file would outlive a rotation in the keyring.
			if err := deleteFileCredential(name); err != nil {
				return fmt.Errorf("stored in the keyring, but could not remove the fallback copy: %w", err)
			}
			return nil
		}
		// Credential asks the keyring first, so a copy it kept from before would go on being the answer
		// and the value written to the file below would never be read.
		deleteKeyringCredential(name)
		if keyringHolds(name) {
			return errors.New("the keyring refused the new value and would not remove the old one")
		}
	}
	return setFileCredential(name, value)
}

// keyringHolds reports whether the keyring answers name under a name Credential reads it by.
func keyringHolds(name string) bool {
	if _, err := keyring.Get(keyringService(), name); err == nil {
		return true
	}
	if !inheritsLegacy() {
		return false
	}
	_, err := keyring.Get(legacyKeyring, name)
	return err == nil
}

// Credential reads a stored secret.
func Credential(name string) (string, error) {
	if os.Getenv("DUTYBOARD_NO_KEYRING") == "" {
		svc := keyringService()
		if v, err := keyring.Get(svc, name); err == nil {
			return v, nil
		}
		if inheritsLegacy() {
			if v, err := keyring.Get(legacyKeyring, name); err == nil {
				_ = keyring.Set(svc, name, v) // under its own name from now on
				return v, nil
			}
		}
	}
	creds, err := fileCredentials(Path("credentials.json"))
	if err != nil {
		return "", err
	}
	if v, ok := creds[name]; ok {
		return v, nil
	}
	return "", ErrNoCredential
}

// DeleteCredential removes a secret from wherever it is.
func DeleteCredential(name string) error {
	deleteKeyringCredential(name)
	return deleteFileCredential(name)
}

// deleteKeyringCredential removes a secret from the keyring, under every name Credential reads it by.
// Not there, or no keyring at all, is not a failure.
func deleteKeyringCredential(name string) {
	_ = keyringDelete(keyringService(), name)
	if inheritsLegacy() {
		// Or the next read would find it under the old name and bring it back.
		_ = keyringDelete(legacyKeyring, name)
	}
}

func fileCredentials(path string) (map[string]string, error) {
	creds := map[string]string{}
	err := readJSON(path, &creds)
	if errors.Is(err, os.ErrNotExist) {
		return creds, nil
	}
	var syntax *json.SyntaxError
	if errors.As(err, &syntax) {
		// Its message quotes the file, and the file is secrets: say where, not what.
		return creds, fmt.Errorf("%s is damaged at byte %d", path, syntax.Offset)
	}
	return creds, err
}

func setFileCredential(name, value string) error {
	return updateFileCredentials(func(creds map[string]string) bool {
		creds[name] = value
		return true
	})
}

func deleteFileCredential(name string) error {
	return updateFileCredentials(func(creds map[string]string) bool {
		if _, ok := creds[name]; !ok {
			return false
		}
		delete(creds, name)
		return true
	})
}

func updateFileCredentials(change func(map[string]string) bool) (err error) {
	path := Path("credentials.json")
	// Lock a stable file. WriteJSON replaces credentials.json, and another process could lock the
	// new file while this process still held a lock on the old one.
	lock, err := lockCredentialFile(path+".lock", 5*time.Second)
	if err != nil {
		return fmt.Errorf("locking the credentials file: %w", err)
	}
	defer func() { err = errors.Join(err, lock.Close()) }()
	creds, err := fileCredentials(path)
	if err != nil {
		return err
	}
	if !change(creds) {
		return nil
	}
	return WriteJSON(path, creds, 0o600)
}

// MCPSecret is the credential name a board's MCP server's secret is kept under on this machine.
func MCPSecret(board, server, name string) string {
	return "mcp:" + board + ":" + server + ":" + name
}
