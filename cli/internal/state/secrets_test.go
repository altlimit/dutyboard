package state

import (
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"github.com/zalando/go-keyring"
)

// account is a person's account for a test: a keyring of its own, and a default home that is a
// temporary folder. It answers that default home.
func account(t *testing.T) string {
	t.Helper()
	keyring.MockInit()
	t.Setenv("DUTYBOARD_NO_KEYRING", "")
	t.Setenv("DUTYBOARD_HOME", "")
	base := t.TempDir()
	if runtime.GOOS == "windows" {
		t.Setenv("LOCALAPPDATA", base)
		return filepath.Join(base, "DutyBoard")
	}
	t.Setenv("HOME", base)
	return filepath.Join(base, ".dutyboard")
}

func installed(t *testing.T, home string) {
	t.Helper()
	if err := os.MkdirAll(home, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(home, "config.json"), []byte("{}"), 0o600); err != nil {
		t.Fatal(err)
	}
}

func TestTheDefaultHomeKeepsItsSecretsWhereTheyAlwaysWere(t *testing.T) {
	def := account(t)
	if err := SetCredential(MachineKey, "dbm_default"); err != nil {
		t.Fatal(err)
	}
	if v, err := keyring.Get(legacyKeyring, MachineKey); err != nil || v != "dbm_default" {
		t.Fatalf("under the plain name: %q, %v", v, err)
	}
	// A service names the default home in its environment; it is the default home all the same.
	t.Setenv("DUTYBOARD_HOME", def)
	if v, err := Credential(MachineKey); err != nil || v != "dbm_default" {
		t.Fatalf("with the home named: %q, %v", v, err)
	}
}

func TestASecondHomeNeitherReadsNorRemovesTheFirstOnesKey(t *testing.T) {
	def := account(t)
	installed(t, def)
	if err := SetCredential(MachineKey, "dbm_real"); err != nil {
		t.Fatal(err)
	}

	t.Setenv("DUTYBOARD_HOME", t.TempDir())
	if v, err := Credential(MachineKey); err == nil {
		t.Fatalf("a second home read the first one's key: %q", v)
	}
	if err := SetCredential(MachineKey, "dbm_second"); err != nil {
		t.Fatal(err)
	}
	if v, _ := Credential(MachineKey); v != "dbm_second" {
		t.Fatalf("the second home reads %q, want its own", v)
	}
	// What a daemon does when its board answers 401.
	if err := DeleteCredential(MachineKey); err != nil {
		t.Fatal(err)
	}
	if _, err := Credential(MachineKey); err == nil {
		t.Fatal("the second home's key is still there")
	}

	t.Setenv("DUTYBOARD_HOME", "")
	if v, err := Credential(MachineKey); err != nil || v != "dbm_real" {
		t.Fatalf("the first home's key is now %q, %v", v, err)
	}
}

func TestAHomeThatWasAlwaysSomewhereElseGoesOnFindingItsSecrets(t *testing.T) {
	account(t) // nothing was ever set up in the default home
	// As an older dutyboard stored it, whatever the home.
	if err := keyring.Set(legacyKeyring, MachineKey, "dbm_old"); err != nil {
		t.Fatal(err)
	}
	t.Setenv("DUTYBOARD_HOME", t.TempDir())
	if v, err := Credential(MachineKey); err != nil || v != "dbm_old" {
		t.Fatalf("after the upgrade it reads %q, %v", v, err)
	}
	if v, err := keyring.Get(keyringService(), MachineKey); err != nil || v != "dbm_old" {
		t.Fatalf("it was not moved under the home's own name: %q, %v", v, err)
	}
	// Revoked: gone under both names, or the next read would bring it back.
	if err := DeleteCredential(MachineKey); err != nil {
		t.Fatal(err)
	}
	if v, err := Credential(MachineKey); err == nil {
		t.Fatalf("a removed key came back: %q", v)
	}
}

// A keyring that refuses a value too large for it, as Windows' does over 2560 bytes.
func smallKeyring(t *testing.T) {
	t.Helper()
	keyringSet = func(service, user, password string) error {
		if len(password) > 2560 {
			return keyring.ErrSetDataTooBig
		}
		return keyring.Set(service, user, password)
	}
	t.Cleanup(func() { keyringSet = keyring.Set })
}

func TestAValueTheKeyringRefusesReplacesTheOneItKept(t *testing.T) {
	account(t)
	home := t.TempDir()
	t.Setenv("DUTYBOARD_HOME", home)
	smallKeyring(t)
	name := BoardSecret("shop", "SIGNING_KEY")

	if err := SetCredential(name, "small-old-value"); err != nil {
		t.Fatal(err)
	}
	if v, err := keyring.Get(keyringService(), name); err != nil || v != "small-old-value" {
		t.Fatalf("a small value went to the keyring: %q, %v", v, err)
	}

	big := strings.Repeat("k", 3000)
	if err := SetCredential(name, big); err != nil {
		t.Fatal(err)
	}
	if v, err := Credential(name); err != nil || v != big {
		t.Fatalf("after the keyring refused the new value, Credential answers %d characters starting %q, %v", len(v), firstOf(v), err)
	}
	if _, err := keyring.Get(keyringService(), name); err == nil {
		t.Fatal("the keyring still holds the old value")
	}

	// And back: a small value goes to the keyring again, and the file forgets the large one.
	if err := SetCredential(name, "small-new-value"); err != nil {
		t.Fatal(err)
	}
	if v, _ := Credential(name); v != "small-new-value" {
		t.Fatalf("after a small value again: %q", firstOf(v))
	}
	if b, _ := os.ReadFile(filepath.Join(home, "credentials.json")); strings.Contains(string(b), big) {
		t.Fatal("credentials.json still holds the large value")
	}
}

func TestSetCredentialRefusesWhenTheKeyringKeepsTheOldValue(t *testing.T) {
	account(t)
	smallKeyring(t)
	name := BoardSecret("shop", "SIGNING_KEY")
	const old = "small-old-value"
	if err := SetCredential(name, old); err != nil {
		t.Fatal(err)
	}
	keyringDelete = func(_, _ string) error { return errors.New("keyring is read-only") }
	t.Cleanup(func() { keyringDelete = keyring.Delete })

	if err := SetCredential(name, strings.Repeat("k", 3000)); err == nil || !strings.Contains(err.Error(), "would not remove the old one") {
		t.Fatalf("expected refusal, got %v", err)
	}
	if got, err := Credential(name); err != nil || got != old {
		t.Fatal("the old keyring entry should still be available")
	}
	t.Setenv("DUTYBOARD_NO_KEYRING", "1")
	if _, err := Credential(name); !errors.Is(err, ErrNoCredential) {
		t.Fatal("the rejected value must not be stored in the fallback file")
	}
}

func firstOf(s string) string {
	if len(s) > 20 {
		return s[:20]
	}
	return s
}

func TestBoardSecretsAreListedByNameOnly(t *testing.T) {
	account(t)
	home := t.TempDir()
	t.Setenv("DUTYBOARD_HOME", home)
	t.Setenv("DUTYBOARD_NO_KEYRING", "1")

	for _, s := range []StoredSecret{{"shop", "NPM_TOKEN"}, {"blog", "API_KEY"}, {"shop", "NPM_TOKEN"}} {
		if err := SetBoardSecret(s.Board, s.Name, "value-of-"+s.Name); err != nil {
			t.Fatal(err)
		}
	}
	list, err := StoredBoardSecrets()
	if err != nil || len(list) != 2 || list[0] != (StoredSecret{"blog", "API_KEY"}) || list[1] != (StoredSecret{"shop", "NPM_TOKEN"}) {
		t.Fatalf("StoredBoardSecrets = %+v, %v", list, err)
	}
	if v, _ := Credential(BoardSecret("shop", "NPM_TOKEN")); v != "value-of-NPM_TOKEN" {
		t.Fatalf("read back %q", v)
	}
	path := filepath.Join(home, "secrets.json")
	b, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(b), "value-of-") {
		t.Fatalf("secrets.json holds a value: %s", b)
	}
	if fi, _ := os.Stat(path); runtime.GOOS != "windows" && fi.Mode().Perm() != 0o600 {
		t.Fatalf("secrets.json is %v, want 0600", fi.Mode().Perm())
	}

	if err := DeleteBoardSecret("shop", "NPM_TOKEN"); err != nil {
		t.Fatal(err)
	}
	if _, err := Credential(BoardSecret("shop", "NPM_TOKEN")); err == nil {
		t.Fatal("a deleted value is still there")
	}
	if list, _ := StoredBoardSecrets(); len(list) != 1 || list[0].Name != "API_KEY" {
		t.Fatalf("after deleting one: %+v", list)
	}
}

func TestADamagedCredentialsFileIsNotQuoted(t *testing.T) {
	account(t)
	home := t.TempDir()
	t.Setenv("DUTYBOARD_HOME", home)
	t.Setenv("DUTYBOARD_NO_KEYRING", "1")
	if err := os.WriteFile(filepath.Join(home, "credentials.json"), []byte(`{"machine-key": Zsecret}`), 0o600); err != nil {
		t.Fatal(err)
	}
	_, err := Credential(MachineKey)
	if err == nil || !strings.Contains(err.Error(), "is damaged at byte") || strings.Contains(err.Error(), "'Z'") {
		t.Fatalf("err = %v", err)
	}
}

func TestWithoutAKeyringSecretsAreInTheHomesOwnFile(t *testing.T) {
	account(t)
	home := t.TempDir()
	t.Setenv("DUTYBOARD_HOME", home)
	t.Setenv("DUTYBOARD_NO_KEYRING", "1")
	if err := SetCredential(MachineKey, "dbm_file"); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(home, "credentials.json")); err != nil {
		t.Fatal(err)
	}
	if v, _ := Credential(MachineKey); v != "dbm_file" {
		t.Fatalf("read %q", v)
	}
	if _, err := keyring.Get(keyringService(), MachineKey); err == nil {
		t.Fatal("it went to the keyring as well")
	}
}
