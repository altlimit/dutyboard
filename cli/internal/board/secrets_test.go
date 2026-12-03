package board

import (
	"encoding/json"
	"strings"
	"testing"
)

func TestDeclaredSecretsKeepsOnlyWhatAMachineMayHold(t *testing.T) {
	v := BoardView{ProjectID: "shop", Profile: &Profile{Secrets: []BoardSecret{
		{Name: "NPM_TOKEN"},
		{Name: "SIGNING_KEY", As: SecretFile, Note: "the release key"},
		{Name: "NPM_TOKEN", As: SecretFile}, // a second of the same name
		{Name: "PATH"},
		{Name: "LD_PRELOAD"},
		{Name: "DUTYBOARD_RUN_TOKEN"},
		{Name: "lower_case"},
		{Name: "SOCKET", As: "socket"}, // a kind this dutyboard cannot give
	}}}
	got := v.DeclaredSecrets()
	want := []BoardSecret{{Name: "NPM_TOKEN", As: SecretEnv}, {Name: "SIGNING_KEY", As: SecretFile, Note: "the release key"}}
	if len(got) != len(want) || got[0] != want[0] || got[1] != want[1] {
		t.Fatalf("DeclaredSecrets = %+v, want %+v", got, want)
	}
	if (BoardView{ProjectID: "gone"}).DeclaredSecrets() != nil {
		t.Fatal("a board with no profile declared secrets")
	}
}

func TestAProfileFromBeforeBoardSecretsDeclaresNone(t *testing.T) {
	var v BoardView
	if err := json.Unmarshal([]byte(`{"project_id":"shop","profile":{"repo_url":"git@example.com:shop.git","mcp_servers":[]}}`), &v); err != nil {
		t.Fatal(err)
	}
	if got := v.DeclaredSecrets(); len(got) != 0 {
		t.Fatalf("an old profile declared %+v", got)
	}
}

func TestCheckValueRefusesWhatCannotBeKeptWithoutRepeatingIt(t *testing.T) {
	env := BoardSecret{Name: "API_KEY", As: SecretEnv}
	file := BoardSecret{Name: "CERT", As: SecretFile}
	for _, c := range []struct {
		name  string
		s     BoardSecret
		value string
		want  string // "" is accepted
	}{
		{"empty", env, "", "is empty"},
		{"short", env, "abc1234", "shorter than 8"},
		{"padded short env", env, " abc1234 ", "shorter than 8"},
		{"padded short file", file, "abc1234\n", "shorter than 8"},
		{"padded short Unicode file", file, "\u0085é123456\u00a0", "shorter than 8"},
		{"whitespace only", file, " \t\r\n \t\r\n", "shorter than 8"},
		{"minimum file with newline", file, "abcd1234\n", ""},
		{"the floor", env, "abcd1234", ""},
		{"the env ceiling", env, strings.Repeat("k", MaxEnvSecretChars), ""},
		{"over the env ceiling", env, strings.Repeat("k", MaxEnvSecretChars+1), "one line of at most 8192"},
		{"several lines in env", env, "line-one-x\nline-two-y", "one line"},
		{"a carriage return in env", env, "token-abc\r", "one line"},
		{"a NUL in env", env, "token\x00abc", "NUL"},
		{"a NUL in a file", file, "abc1234\x00\n", "NUL"},
		{"several lines in a file", file, "-----BEGIN-----\nabc\n-----END-----\n", ""},
		{"the file ceiling", file, strings.Repeat("f", MaxFileSecretChars), ""},
		{"over the file ceiling", file, strings.Repeat("f", MaxFileSecretChars+1), "longer than 16384"},
		{"whitespace counts toward the file ceiling", file, strings.Repeat("f", MaxFileSecretChars) + "\n", "longer than 16384"},
		{"characters, not bytes", env, strings.Repeat("é", MaxEnvSecretChars), ""},
		{"not text", file, "binary\xff\xfe\x00data", "not text"},
	} {
		err := c.s.CheckValue(c.value)
		switch {
		case c.want == "" && err != nil:
			t.Errorf("%s: refused: %v", c.name, err)
		case c.want != "" && (err == nil || !strings.Contains(err.Error(), c.want)):
			t.Errorf("%s: err = %v, want it to say %q", c.name, err, c.want)
		case err != nil && len(c.value) > 0 && strings.Contains(err.Error(), c.value):
			t.Errorf("%s: the refusal repeats the value: %v", c.name, err)
		}
	}
}

func TestDeploySecretsFromProfile(t *testing.T) {
	var v BoardView
	if err := json.Unmarshal([]byte(`{"profile":{"deploy":{"method":"command","command":"npm run deploy","check_after":true,"check_note":"Check the version","secrets":["REMOVED","CERT","API_KEY","CERT","PATH","SOCKET"]},"secrets":[{"name":"API_KEY"},{"name":"CERT","as":"file"},{"name":"PATH"},{"name":"SOCKET","as":"socket"}]}}`), &v); err != nil {
		t.Fatal(err)
	}
	if got := strings.Join(v.DeploySecrets(), ","); got != "CERT,API_KEY" {
		t.Fatalf("deploy secrets = %q", got)
	}
	if !v.Profile.Deploy.CheckAfter || v.Profile.Deploy.CheckNote != "Check the version" {
		t.Fatal("lost deploy check fields")
	}
	if (BoardView{}).DeploySecrets() != nil {
		t.Fatal("missing profile has deploy secrets")
	}
	v.Profile.Secrets = nil
	if len(v.DeploySecrets()) != 0 {
		t.Fatal("removed declarations still given")
	}
}
